/* 细节层：清晰度 / 锐化（P1-26 第三轮，2026-12-03）
 *
 * **为什么它不能折进 lut**：色阶与曲线是逐通道一维函数，可以抄进 256×3 的表；
 * 锐化要看邻域 —— 输出依赖像素的**位置**，任何「查表得像素」的路径都表达不了。
 * 所以这一层必须真的逐像素扫（这也是它与 A1/A4 那两轮最根本的区别）。
 *
 * **为什么预览与导出共用这一份代码**：B10（预览与导出差 17/255）的根因就是
 * 两边各有一套系数。这里同 shared/scan 的做法 —— 渲染层点「应用」时算预览、
 * 主进程导出时算成品，调用的是**同一个函数**（build/shared/conv.cjs）。
 * 预览的分辨率更低（位图长边 ≤1825），但数学完全一致；差别只是采样密度，
 * 不是两套算法。这一点在面板提示里写明。
 *
 * 位置：**几何之后、调色之前**（与扫描同层）。清晰度/锐化是图像本身的处理，
 * 调色是在它之上做明暗与色彩；用户的心智也是「先把图弄利索，再调色」。
 *
 * **降噪（3×3 中值）这一轮没做**，不是忘了：实测 1825×1369 的预览位图上
 * 一次中值要 657ms（插入排序版），24MP 导出按像素数线性放大是 6–7 秒 ——
 * 一个滑杆让导出多等 6 秒，比"没有降噪"更糟。要做得先换算法（rank filter /
 * 分离近似）或接 libvips 的 rank，两条都要重新设计"预览与导出同核"，
 * 属于单独一轮。记在 docs/p1-26-conv-2026-12-03.md §5。
 */

export interface ConvParams {
  /** 清晰度（0..100）：大半径（r=6）局部对比，管「通透感」 */
  clarity: number;
  /** 锐化（0..100）：小半径（r=1）反锐化掩模，管边缘 */
  sharpen: number;
}

export const CONV0: ConvParams = { clarity: 0, sharpen: 0 };
export const CONV_KEYS: Array<keyof ConvParams> = ['clarity', 'sharpen'];

/** 半径：锐化 r=1（3 像素窗口，管 1–2px 的边缘）；清晰度 r=6（13 像素窗口，管"团块感"） */
export const SHARPEN_R = 1;
export const CLARITY_R = 6;
/** 满强度下的反锐化量。1.2 是实测选的：再大 100% 时白边明显（见 docs §3） */
export const SHARPEN_MAX = 1.2;
export const CLARITY_MAX = 0.55;

/**
 * 「没动」的判法：两个键都 < 0.5（= 取整后为 0）。
 *
 * 为什么要它：中性时导出链里**不该有** conv 这条 op —— 24MP 白扫两遍要 1 秒左右，
 * 而且 raw 往返一次就是 96MB。与 tone/neutral 同一条道理。
 */
export function isConvNeutral(p: ConvParams | null | undefined): boolean {
  if (!p) return true;
  return CONV_KEYS.every((k) => (Number(p[k]) || 0) < 0.5);
}

/** 参数洗法：非数字/越界一律夹到 0..100 并取整。**不合法不当错误**，退回 0 即可 */
export function sanitizeConv(raw: unknown): ConvParams {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const one = (v: unknown): number => {
    const n = Number(v);
    if (!isFinite(n)) return 0;
    return Math.max(0, Math.min(100, Math.round(n)));
  };
  return { clarity: one(o.clarity), sharpen: one(o.sharpen) };
}

export function cloneConv(p: ConvParams): ConvParams {
  return { clarity: p.clarity, sharpen: p.sharpen };
}

/**
 * 可分离盒式模糊，半径 r，**两边都夹边**（clamp-to-edge）。
 *
 * 为什么盒式而不是高斯：① 可分离且只用加减；② 两遍盒式已经足够接近高斯
 * （中心极限），而这个滑杆的观感差别肉眼分不出。
 * 为什么不用 libvips 的 blur：那样预览侧就没有同一个核了 —— 又回到 B10。
 *
 * 性能（24MP RGBA，本机实测）：单遍 ~470ms。关键有两处，都是踩出来的：
 *   · **垂直方向不能按列遍历**：列主序在 24MP 上是缓存灾难，实测 1.2s；
 *     改成"列累加器 + 行主序"之后降到 0.47s。
 *   · **水平方向用滑动窗**，不要每点重算 2r+1 个样本：r=6 时那是 13 倍差距。
 */
function boxBlur(src: Uint8ClampedArray, w: number, h: number, c: number, r: number): Uint8Array {
  const span = r * 2 + 1;
  const inv = 1 / span;
  const tmp = new Uint8Array(src.length);
  for (let y = 0; y < h; y++) {
    const row = y * w * c;
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    for (let i = -r; i <= r; i++) {
      const xx = i < 0 ? 0 : i >= w ? w - 1 : i;
      const o = row + xx * c;
      s0 += src[o];
      s1 += src[o + 1];
      s2 += src[o + 2];
    }
    for (let x = 0; x < w; x++) {
      const d = row + x * c;
      tmp[d] = s0 * inv;
      tmp[d + 1] = s1 * inv;
      tmp[d + 2] = s2 * inv;
      if (c > 3) tmp[d + 3] = src[d + 3];
      const ox = x - r < 0 ? 0 : x - r;
      const ix = x + r + 1 >= w ? w - 1 : x + r + 1;
      const a = row + ix * c;
      const b = row + ox * c;
      s0 += src[a] - src[b];
      s1 += src[a + 1] - src[b + 1];
      s2 += src[a + 2] - src[b + 2];
    }
  }
  const out = new Uint8Array(src.length);
  /* 列累加器（w×3）：只维护"当前列在当前窗口里的和"，行主序推进 —— 顺序访问 */
  const acc = new Float64Array(w * 3);
  for (let x = 0; x < w; x++) {
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    for (let i = -r; i <= r; i++) {
      const yy = i < 0 ? 0 : i >= h ? h - 1 : i;
      const o = (yy * w + x) * c;
      s0 += tmp[o];
      s1 += tmp[o + 1];
      s2 += tmp[o + 2];
    }
    acc[x * 3] = s0;
    acc[x * 3 + 1] = s1;
    acc[x * 3 + 2] = s2;
  }
  for (let y = 0; y < h; y++) {
    const oy = y - r < 0 ? 0 : y - r;
    const iy = y + r + 1 >= h ? h - 1 : y + r + 1;
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * c;
      out[o] = acc[x * 3] * inv;
      out[o + 1] = acc[x * 3 + 1] * inv;
      out[o + 2] = acc[x * 3 + 2] * inv;
      if (c > 3) out[o + 3] = tmp[o + 3];
      const a = (iy * w + x) * c;
      const b = (oy * w + x) * c;
      acc[x * 3] += tmp[a] - tmp[b];
      acc[x * 3 + 1] += tmp[a + 1] - tmp[b + 1];
      acc[x * 3 + 2] += tmp[a + 2] - tmp[b + 2];
    }
  }
  return out;
}

/** 反锐化：out = src + amount × (src − blur(src))，三通道独立，alpha 原样 */
function unsharp(src: Uint8ClampedArray, w: number, h: number, c: number, r: number, amount: number): Uint8ClampedArray {
  const blur = boxBlur(src, w, h, c, r);
  const out = new Uint8ClampedArray(src.length);
  const n = w * h * c;
  for (let i = 0; i < n; i += c) {
    for (let k = 0; k < 3; k++) {
      const v = src[i + k];
      /* Uint8ClampedArray 的写入自带 0..255 夹取与四舍五入 —— 这也保证两边
         （预览 canvas 与导出 raw）落进同一个整数格，不会"一边取整一边截断" */
      out[i + k] = v + (v - blur[i + k]) * amount;
    }
    if (c > 3) out[i + 3] = src[i + 3];
  }
  return out;
}

export interface ConvStat {
  /** 实际跑了几段（空 = 参数全 0，什么都没做） */
  passes: string[];
}

/**
 * 跑一遍细节层，返回**新 buffer**（不改入参：预览与导出可能拿着同一份底图）。
 *
 * 顺序：先小半径锐化，再大半径清晰度。反过来（先大后小）会把清晰度拉出来的
 * 过渡带再用小半径强调一次，边缘出现双线（"光晕"）。
 */
export function applyConv(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  c: number,
  p: ConvParams
): { data: Uint8ClampedArray; stat: ConvStat } {
  if (!(w > 0) || !(h > 0) || !(c >= 3)) {
    const same = new Uint8ClampedArray(rgba.length);
    same.set(rgba);
    return { data: same, stat: { passes: [] } };
  }
  const passes: string[] = [];
  let cur = rgba;
  if (p.sharpen > 0) {
    cur = unsharp(cur, w, h, c, SHARPEN_R, (p.sharpen / 100) * SHARPEN_MAX);
    passes.push('sharpen');
  }
  if (p.clarity > 0) {
    cur = unsharp(cur, w, h, c, CLARITY_R, (p.clarity / 100) * CLARITY_MAX);
    passes.push('clarity');
  }
  if (!passes.length) {
    const same = new Uint8ClampedArray(rgba.length);
    same.set(rgba);
    cur = same;
  }
  return { data: cur, stat: { passes } };
}
