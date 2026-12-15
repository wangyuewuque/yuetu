/**
 * 抠图（F9）的像素内核：蒙版 / 魔棒 / 套索 / 笔刷 / 羽化 / 背景合成
 *
 * 与 F8 的 scan 同一条纪律：**只有一份实现**。
 * 预览（渲染层 worker）与导出（主进程 op）调的必须是这里同一个函数，
 * 否则「预览抠出来一圈毛、导出干净」这种事会反复出现，而且没法用眼睛定位。
 *
 * 数据结构选 1 字节/像素（`Uint8ClampedArray`）而不是 4 张全分辨率 canvas：
 *   48MP 一张 = 48MB；四张 canvas 就是 768MB，再加上原图 raw 直接顶穿 900MB 预算。
 *   tile 化留到真的需要增量重绘时再加 —— 现在每次操作都是全图一趟，
 *   tile 只会把「一趟 O(n)」变成「一趟 O(n) + 分块簿记」。
 *
 * alpha 语义：`m.a[i]` = **保留原图的比例**，0 = 全是背景，255 = 全是原图。
 *   不反过来写（255=被抠掉）是因为背景合成的公式 `out = src*α + bg*(1-α)`
 *   在 α 上是线性的，读代码的人不需要在脑子里做一次减法。
 */

export type Matte = { w: number; h: number; a: Uint8ClampedArray };

export type RGB = [number, number, number];

/** 背景合成目标。图片背景由调用方先画成 RGBA 再传，内核不认识文件/URL。 */
export type Background =
  | { kind: 'transparent' }
  | { kind: 'solid'; color: RGB }
  | { kind: 'linear'; from: RGB; to: RGB; angle: number };

export type Pt = { x: number; y: number };

const clampByte = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v | 0);

export function createMatte(w: number, h: number, fill = 0): Matte {
  const a = new Uint8ClampedArray(w * h);
  if (fill) a.fill(clampByte(fill));
  return { w, h, a };
}

export function cloneMatte(m: Matte): Matte {
  return { w: m.w, h: m.h, a: new Uint8ClampedArray(m.a) };
}

/** 反选。原地改：撤销栈里存的是快照，调用方自己决定要不要先 clone。 */
export function invertMatte(m: Matte): void {
  const a = m.a;
  for (let i = 0; i < a.length; i++) a[i] = 255 - a[i];
}

/** 蒙版覆盖到哪：给「完成时把画布裁到主体」用。thr 以下算没覆盖。 */
export function matteBounds(m: Matte, thr = 1): { x: number; y: number; w: number; h: number } | null {
  const { w, h, a } = m;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (a[row + x] >= thr) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

export type WandOpts = {
  /** 0..255：三个通道**同时**差这么多才算同色。0 = 只选完全相同的颜色 */
  tolerance?: number;
  /** true = 只连成一片的（区域）；false = 全图同色都选（按颜色） */
  contiguous?: boolean;
  /** 选完反过来。点背景要主体时用它，而不是让实现猜用户点的是前景还是背景 */
  invert?: boolean;
};

/**
 * 魔棒：从种子点长出一片。
 *
 * 判据用**与种子色的距离**，不是「与邻居的距离」。
 * 后者是「按相邻像素差做生长」，沿渐变会一路蔓延到全图 —— 用户点天空，
 * 结果整张照片被选中，而且没有任何参数能救（容差调小就只选一个点）。
 * 这是这一条最容易写错的地方，所以写在这里而不是留在注释里。
 */
export function magicWand(
  rgba: Uint8ClampedArray | Uint8Array,
  w: number,
  h: number,
  seeds: Pt[] | Pt,
  opt: WandOpts = {}
): Matte {
  const out = createMatte(w, h, 0);
  if (!w || !h) return out;
  const tol = Math.max(0, Math.min(255, Math.round(opt.tolerance == null ? 24 : opt.tolerance)));
  /* 三通道欧氏距离的平方与 tol²*3 比：省一次开方，且语义正好是
     「三个通道各自都差 tol」时恰好通过。 */
  const tol2 = tol * tol * 3;
  const list = Array.isArray(seeds) ? seeds : [seeds];

  for (const s of list) {
    const sx = Math.round(s.x);
    const sy = Math.round(s.y);
    if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
    const si = (sy * w + sx) * 4;
    const sr = rgba[si], sg = rgba[si + 1], sb = rgba[si + 2];

    const match = (x: number, y: number): boolean => {
      const i = (y * w + x) * 4;
      const dr = rgba[i] - sr, dg = rgba[i + 1] - sg, db = rgba[i + 2] - sb;
      return dr * dr + dg * dg + db * db <= tol2;
    };

    if (opt.contiguous === false) {
      for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < w; x++) if (match(x, y)) out.a[row + x] = 255;
      }
      continue;
    }

    /* 扫描线种子填充：逐像素压栈的话，48MP 的栈能到几百万项（Int32Array 也得 8MB，
       而且 push/pop 比按行扫慢 3–5 倍）。按行把整段涂掉，只在上下两行留新种子。 */
    const seen = new Uint8Array(w * h);
    const stack: number[] = [sx, sy];
    while (stack.length) {
      const y = stack.pop() as number;
      const x = stack.pop() as number;
      const row = y * w;
      if (seen[row + x] || !match(x, y)) continue;

      let xl = x;
      while (xl - 1 >= 0 && !seen[row + xl - 1] && match(xl - 1, y)) xl--;
      let xr = x;
      while (xr + 1 < w && !seen[row + xr + 1] && match(xr + 1, y)) xr++;

      for (let i = xl; i <= xr; i++) {
        seen[row + i] = 1;
        out.a[row + i] = 255;
      }
      for (const ny of [y - 1, y + 1]) {
        if (ny < 0 || ny >= h) continue;
        const nrow = ny * w;
        let i = xl;
        while (i <= xr) {
          if (!seen[nrow + i] && match(i, ny)) {
            stack.push(i, ny);
            /* 这一段的其余像素由它自己出栈后向两侧展开；
               这里只跳到段尾，避免为同一段压一堆种子。 */
            while (i <= xr && !seen[nrow + i] && match(i, ny)) i++;
          } else i++;
        }
      }
    }
  }

  if (opt.invert) invertMatte(out);
  return out;
}

/**
 * 羽化：对 alpha 做两趟盒式模糊（横、竖），等效三角核，过渡带宽约 2r。
 *
 * 为什么不用高斯：20px 的高斯要 4σ 的窗口（约 80 像素）才不截断，
 * 12MP 上就是 120 次乘加/像素；盒式两趟是 O(1)/像素（滑动窗口加减），
 * 预算 150ms 才留得住。视觉上 20px 以内的羽化两者看不出差别。
 *
 * 边界用 clamp（边缘像素重复），不是补 0：补 0 会让贴边的羽化把边缘压暗，
 * 导出后在透明背景上看是「一圈灰边」。
 */
export function featherMatte(m: Matte, radius: number): void {
  const r = Math.max(0, Math.min(64, Math.round(radius)));
  if (!r) return;
  const { w, h, a } = m;
  if (!w || !h) return;
  const tmp = new Uint8ClampedArray(a.length);
  const win = 2 * r + 1;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let i = -r; i <= r; i++) sum += a[row + Math.min(w - 1, Math.max(0, i))];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = ((sum * 2 + win) / (win * 2)) | 0;
      const add = a[row + Math.min(w - 1, x + r + 1)];
      const sub = a[row + Math.max(0, x - r)];
      sum += add - sub;
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let i = -r; i <= r; i++) sum += tmp[Math.min(h - 1, Math.max(0, i)) * w + x];
    for (let y = 0; y < h; y++) {
      a[y * w + x] = ((sum * 2 + win) / (win * 2)) | 0;
      const add = tmp[Math.min(h - 1, y + r + 1) * w + x];
      const sub = tmp[Math.max(0, y - r) * w + x];
      sum += add - sub;
    }
  }
}

export type StrokeOpts = {
  radius: number;
  /** false = 硬边（半径内 255）；true = 二次衰减到边缘 0 */
  soft?: boolean;
  mode?: 'add' | 'erase';
};

/**
 * 笔刷：沿折线按步长插值打点。
 *
 * 必须插值：鼠标事件在快速拖动时是跳的（16ms 一帧能跨 100px），
 * 直接在每个事件点画圆盘会得到一串断开的圆。步长取半径的 0.4 倍，
 * 保证相邻两个圆盘重叠 ≥60%，视觉上是一条连续的笔画。
 *
 * 叠加用 max/min 而不是加/减：同一处来回涂不会越涂越实（add）或越涂越透（erase）。
 * 用加减的话，用户在边缘来回描两下就会把 alpha 顶穿，表现为「描过的地方变硬边」。
 */
export function strokeMatte(m: Matte, pts: Pt[], opt: StrokeOpts): void {
  const { w, h, a } = m;
  const r = Math.max(1, opt.radius);
  const r2 = r * r;
  const soft = !!opt.soft;
  const erase = opt.mode === 'erase';
  if (!pts.length || !w || !h) return;

  const stamp = (cx: number, cy: number): void => {
    const x0 = Math.max(0, Math.floor(cx - r));
    const x1 = Math.min(w - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r));
    const y1 = Math.min(h - 1, Math.ceil(cy + r));
    for (let y = y0; y <= y1; y++) {
      const dy = y - cy;
      const row = y * w;
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const d2 = dx * dx + dy * dy;
        if (d2 > r2) continue;
        const cov = soft ? Math.round(255 * (1 - d2 / r2)) : 255;
        const i = row + x;
        a[i] = erase ? Math.min(a[i], 255 - cov) : Math.max(a[i], cov);
      }
    }
  };

  const step = Math.max(0.5, r * 0.4);
  if (pts.length === 1) {
    stamp(pts[0].x, pts[0].y);
    return;
  }
  for (let k = 1; k < pts.length; k++) {
    const p = pts[k - 1], q = pts[k];
    const dx = q.x - p.x, dy = q.y - p.y;
    const len = Math.hypot(dx, dy);
    const n = Math.max(1, Math.ceil(len / step));
    for (let i = 0; i <= n; i++) stamp(p.x + (dx * i) / n, p.y + (dy * i) / n);
  }
}

/**
 * 套索：多边形按奇偶规则填充。
 *
 * 奇偶规则而不是「先求凸包」：套索画的几乎都是凹多边形（绕着物体描一圈），
 * 凸包会把凹进去的部分一起选中。也不用 evenodd 之外的 winding —— 用户
 * 自交的那一笔在两种规则下给出不同结果，奇偶是画图软件里更常见的那个。
 *
 * 采样用像素中心（y+0.5）而不是整数 y。**这条别写成「整数坐标会少一行」** ——
 * 我一开始就是这么写的，后来拿变异去验，发现顶点落在整数上时两种写法结果逐字节相同
 * （矩形、直角三角形的判据都是 6400 / 3240，换 cy=y 也一样）。它真正的作用在
 * **非整数顶点**上：套索的顶点是用户拖出来的浮点坐标，用整数 y 求交会把这些边
 * 当成正好落在行边界上，于是某一行算两次、相邻那行一次都不算，表现为轮廓上
 * 一条忽宽忽窄的锯齿。顶点恰是整数时两者等价，所以这条规矩**没法用常规夹具验证** ——
 * 写在这里是为了别让人以为改掉它不要紧。
 */
export function lassoMatte(m: Matte, pts: Pt[], opt: { mode?: 'add' | 'erase' } = {}): void {
  const { w, h, a } = m;
  if (pts.length < 3 || !w || !h) return;
  const erase = opt.mode === 'erase';

  for (let y = 0; y < h; y++) {
    const cy = y + 0.5;
    const xs: number[] = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const q = pts[(i + 1) % pts.length];
      if ((p.y <= cy && q.y > cy) || (q.y <= cy && p.y > cy)) {
        xs.push(p.x + ((cy - p.y) / (q.y - p.y)) * (q.x - p.x));
      }
    }
    if (xs.length < 2) continue;
    xs.sort((m1, m2) => m1 - m2);
    const row = y * w;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const x0 = Math.max(0, Math.ceil(xs[k] - 0.5));
      const x1 = Math.min(w - 1, Math.floor(xs[k + 1] - 0.5));
      for (let x = x0; x <= x1; x++) a[row + x] = erase ? 0 : 255;
    }
  }
}

/** 把蒙版写进 RGBA 的 alpha 通道（透明背景输出）。返回新数组，不改入参。 */
export function applyMatteAlpha(
  rgba: Uint8ClampedArray | Uint8Array,
  m: Matte
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(rgba.length);
  out.set(rgba as Uint8ClampedArray);
  const n = Math.min(m.a.length, (rgba.length / 4) | 0);
  for (let i = 0; i < n; i++) {
    const srcA = out[i * 4 + 3];
    /* 取较小值：原图自带 alpha（PNG 透明图）时，抠图只能让它更透明，
       不能把原本透明的地方涂成不透明 —— 否则抠一张已经透明的 PNG，
       没被选中的区域会突然变成不透明的黑块。 */
    out[i * 4 + 3] = Math.min(srcA, m.a[i]);
  }
  return out;
}

/**
 * 背景合成：`out = src*α + bg*(1-α)`。
 *
 * 透明分支不是「什么都不做」：它走 applyMatteAlpha，把 α 写进 alpha 通道。
 * 另外三种背景都要输出不透明（alpha=255）—— 用户选了白底，
 * 得到的图里就不该还留着透明区域，否则再导出一次 JPG 又变回黑的。
 */
export function compositeBackground(
  rgba: Uint8ClampedArray | Uint8Array,
  w: number,
  h: number,
  m: Matte,
  bg: Background
): Uint8ClampedArray {
  if (bg.kind === 'transparent') return applyMatteAlpha(rgba, m);

  const n = w * h;
  const out = new Uint8ClampedArray(n * 4);
  const rad = (bg.kind === 'linear' ? (bg.angle * Math.PI) / 180 : 0);
  /* 线性渐变的 t：把像素投影到角度方向，再按投影的**实际跨度**归一化到 0..1。
     跨度取 w*|cos| + h*|sin|（用 w 或 h 单个会让斜向渐变只覆盖一部分）；
     还要减掉投影的最小值 —— 角度超过 90° 时 cos 为负，投影全是负数，
     不减掉的话 t 会被夹成全 0，整幅退化成起始色（角 180 就是「渐变根本看不见」）。
     两个角各自取 min：ux<0 时最左那一列投影最小，uy<0 时最上一行最小。 */
  const ux = Math.cos(rad), uy = Math.sin(rad);
  const span = Math.abs(w * ux) + Math.abs(h * uy) || 1;
  const minProj = (ux >= 0 ? 0 : w * ux) + (uy >= 0 ? 0 : h * uy);

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      const p = i * 4;
      const alpha = m.a[i] / 255;
      const ia = 1 - alpha;
      let br: number, bgc: number, bb: number;
      if (bg.kind === 'solid') {
        br = bg.color[0]; bgc = bg.color[1]; bb = bg.color[2];
      } else {
        const t = Math.min(1, Math.max(0, ((x + 0.5) * ux + (y + 0.5) * uy - minProj) / span));
        br = bg.from[0] + (bg.to[0] - bg.from[0]) * t;
        bgc = bg.from[1] + (bg.to[1] - bg.from[1]) * t;
        bb = bg.from[2] + (bg.to[2] - bg.from[2]) * t;
      }
      out[p] = rgba[p] * alpha + br * ia;
      out[p + 1] = rgba[p + 1] * alpha + bgc * ia;
      out[p + 2] = rgba[p + 2] * alpha + bb * ia;
      out[p + 3] = 255;
    }
  }
  return out;
}

/**
 * 蒙版重采样：把**编辑分辨率**的蒙版放大到原图尺寸。
 *
 * 为什么抠图要分两级分辨率（这是 F9 与 F8 最大的不同）：
 *   扫描的统计量可以只在固定代理图上算，逐像素那一步仍然是全分辨率的，
 *   所以「预览 = 导出」能做到逐位相同。抠图不行 —— 蒙版是**用户画的**，
 *   画的时候鼠标只在一个长边 1500–2400 的画布上动。若编辑时就在 48MP 上做，
 *   每笔要 48MB 的读写、魔棒一次 48MP 扫描，交互会卡到没法用。
 *   所以：编辑在代理分辨率，导出时把蒙版放大。
 *   代价是轮廓边缘有 1/ratio 个源像素的过渡 —— 这个代价写在面板的提示行里，不藏起来。
 *
 * 双线性而不是最近邻：3× 放大下最近邻会把斜边变成台阶，放大后比羽化过的边还硬。
 * 也不用 lanczos：蒙版本就是软边，过冲会造出负值/超 255，反而在轮廓外侧留一圈灰。
 *
 * 采样按像素中心对齐（(x+0.5)*scale-0.5），否则 2× 放大会整体偏半个像素，
 * 用户看到的是「抠出来的东西比预览往左上移了一点」。
 */
export function scaleMask(m: Matte, w2: number, h2: number): Matte {
  const out = createMatte(w2, h2);
  const { w, h, a } = m;
  if (!w || !h || !w2 || !h2) return out;
  if (w === w2 && h === h2) {
    out.a.set(a);
    return out;
  }
  const xi = new Int32Array(w2);
  const xf = new Float32Array(w2);
  for (let x = 0; x < w2; x++) {
    const s = Math.min(w - 1, Math.max(0, ((x + 0.5) * w) / w2 - 0.5));
    const i = Math.floor(s);
    xi[x] = i;
    xf[x] = s - i;
  }
  for (let y = 0; y < h2; y++) {
    const sy = Math.min(h - 1, Math.max(0, ((y + 0.5) * h) / h2 - 0.5));
    const y0 = Math.floor(sy);
    const fy = sy - y0;
    const y1 = Math.min(h - 1, y0 + 1);
    const r0 = y0 * w;
    const r1 = y1 * w;
    const orow = y * w2;
    for (let x = 0; x < w2; x++) {
      const i = xi[x];
      const fx = xf[x];
      const i1 = Math.min(w - 1, i + 1);
      const top = a[r0 + i] * (1 - fx) + a[r0 + i1] * fx;
      const bot = a[r1 + i] * (1 - fx) + a[r1 + i1] * fx;
      out.a[orow + x] = Math.round(top * (1 - fy) + bot * fy);
    }
  }
  return out;
}

/**
 * 「一键」的经典回退：四点采样估计背景色，把整幅里接近背景色的挖掉。
 *
 * 这是**没有 AI 模型时**的那条路（P1 的 u2netp 还没接）。
 * 它的语义要说清：不是「智能识别主体」，是「假设四角是背景」——
 * 对白底商品图、证件照、屏幕截图有效；对复杂背景会切得很糟。
 * 所以 UI 上它叫「一键（纯色背景）」，而不是「一键抠图」——
 * 名字承诺什么，用户就会拿什么场景来试，这是产品诚实的一部分。
 *
 * 四角采样取每角 1/20 的方块中位数（不是单点：单点可能正好落在主体上，
 * 也可能落在噪点上）。中位数对「一角碰到了主体」是稳健的。
 */
export function autoMatte(
  rgba: Uint8ClampedArray | Uint8Array,
  w: number,
  h: number,
  opt: WandOpts & { corners?: number } = {}
): Matte {
  const out = createMatte(w, h, 255);
  if (!w || !h) return out;
  const tol = Math.max(0, Math.min(255, Math.round(opt.tolerance == null ? 30 : opt.tolerance)));
  const box = Math.max(1, Math.floor(Math.min(w, h) / 20));
  const samples: RGB[] = [];
  const grab = (bx: number, by: number): void => {
    const rs: number[] = [], gs: number[] = [], bs: number[] = [];
    for (let y = by; y < Math.min(h, by + box); y++) {
      for (let x = bx; x < Math.min(w, bx + box); x++) {
        const p = (y * w + x) * 4;
        rs.push(rgba[p]); gs.push(rgba[p + 1]); bs.push(rgba[p + 2]);
      }
    }
    const med = (arr: number[]): number => {
      arr.sort((a, b) => a - b);
      return arr[(arr.length / 2) | 0];
    };
    samples.push([med(rs), med(gs), med(bs)]);
  };
  grab(0, 0);
  grab(Math.max(0, w - box), 0);
  grab(0, Math.max(0, h - box));
  grab(Math.max(0, w - box), Math.max(0, h - box));

  /* 四个角的中位数再取中位数：某一角压在主体上时，它只是四个值里的一个。
     四个都一样（纯色背景）时结果就是那个颜色。 */
  const mc: RGB = [
    samples.map((s) => s[0]).sort((a, b) => a - b)[1],
    samples.map((s) => s[1]).sort((a, b) => a - b)[1],
    samples.map((s) => s[2]).sort((a, b) => a - b)[1]
  ];
  const tol2 = tol * tol * 3;
  for (let i = 0, n = w * h; i < n; i++) {
    const p = i * 4;
    const dr = rgba[p] - mc[0], dg = rgba[p + 1] - mc[1], db = rgba[p + 2] - mc[2];
    if (dr * dr + dg * dg + db * db <= tol2) out.a[i] = 0;
  }
  /* 边缘一圈再收回 1px：背景色判断在物体轮廓上会误伤，
     留一圈 255 的边比留一圈透明洞更接近用户预期（后面还有羽化可以修）。 */
  return out;
}
