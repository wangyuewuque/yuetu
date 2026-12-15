/* 透视几何：纯函数，渲染层与主进程导出共用一份口径
 *
 * 与 shared/rotate.ts 的分工：rotate 管「整张图怎么转」，这里管「四个点应该变成矩形」。
 * 两者都不碰像素 —— 但**导出的算法不同**：旋转能交给 sharp（像素置换 / 仿射），
 * 投影变换 sharp 没有（实测 `sharp.prototype.perspective` 为 undefined，vips 8.18.7），
 * 所以透视的导出是主进程按这里算出的矩阵逐像素反采样。
 *
 * 坐标约定（四句话，后面所有代码都按这个来）：
 *   1. `Quad = [TL, TR, BR, BL]`，**语义固定**：第 0 个永远是「左上角」。
 *      拖动时不重排顺序 —— 一重排，用户在拖的那个点会突然变成别的角。
 *   2. 单位是**文档像素**（EXIF 已转正），原点在文档左上角，y 向下。
 *   3. 输出尺寸 = 对边长的最大值（`max(上边,下边) × max(左边,右边)`），
 *      不是平均值：平均值会把最长的那条边上的细节压掉。
 *   4. 输出画布只装四边形**内部**。四边形外（或落到源图之外的）像素是透明的 ——
 *      这是「透视矫正」的语义：用户框住的那块纸，拉正后就是输出。
 *      不做旧壳的「整图重投影 + 外接矩形」：那会让一个 10% 的框把整图放大 10 倍。
 *
 * 为什么矩阵方向要写死在这里、并且导出时由**渲染层算好传给主进程**：
 *   主进程要是自己再算一遍，就回到了「两处各算一遍」的老毛病（rotate 那段注释里写过）。
 *   所以 op 里直接带 9 个数（src→out 的 3×3），主进程只做「逆矩阵 + 双线性 + 边界判断」，
 *   再校验一次尺寸是否与 `expect` 一致。几何错在渲染层就能被门禁抓到。
 */

export interface Point { x: number; y: number }
export interface Size { w: number; h: number }
export type Quad = [Point, Point, Point, Point];

/** 面积下限：文档面积的 1%。再小就没有可看的像素了，输出也会被放大到糊 */
export const MIN_AREA_RATIO = 0.01;
/** 最短边（像素）。4 以下四边形退化成线，矩阵接近奇异 */
export const MIN_EDGE = 8;
/** 输出总像素上限，超了整体缩小（内容仍然完整，和旧壳 MAX_OUT 同一思路） */
export const MAX_OUT_PIXELS = 40e6;
/** 角点命中半径（**屏幕**像素，调用方换算），面板用 */
export const HIT_RADIUS = 14;
/**
 * 顶点最多能拖出图外多少（相对边长）。
 *
 * 为什么要允许出界：**「透明角」不是 bug，是需求**。拍书页时纸角经常被裁掉，
 * 用户知道「那个角在图外 3cm 的地方」—— 只许在图内点，他就没法表达这个已知角，
 * 只能把角放在图片边缘，结果整页被压扁一点。
 * 上限 20% 是防呆：拖出太远会让输出尺寸暴涨（四边形很小、位置很远时尤其明显），
 * 而且四角全空白的图也不是用户想要的。
 *
 * 这条决定是 2026-11-30 判据顶出来的：一开始 clamp 到 [0,w]×[0,h]，
 * 结果 `persp/export-alpha` 永远绿不了 —— 四边形全在图内时，输出四角必然有内容，
 * 「透明角」这条 DoD 形同虚设。判据没错，是我把产品语义收窄了。
 */
export const OUTSIDE_MAX = 0.2;

export interface QuadCheck { ok: boolean; why: string; area: number; ratio: number }

/* 角/边的名字。错误文案必须说「右上角」「右边」，不能说「第 2 个角」——
 * 用户对着画面数角，第几个是歧义的（尤其是他自己拖乱之后）。
 * 顺序与 Quad 的 [TL, TR, BR, BL] 对齐。 */
const CORNER_NAME = ['左上角', '右上角', '右下角', '左下角'];
const EDGE_NAME = ['上边', '右边', '下边', '左边'];

export const area = (q: Quad): number => {
  /* 鞋带公式，取绝对值（点序反了也算面积） */
  let s = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4];
    s += a.x * b.y - b.x * a.y;
  }
  return Math.abs(s) / 2;
};

/** 有向面积的符号：>0 顺时针（y 向下时屏幕上是顺时针），用来判「有没有翻面」 */
function signedArea(q: Quad): number {
  let s = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4];
    s += a.x * b.y - b.x * a.y;
  }
  return s / 2;
}

const cross = (o: Point, a: Point, b: Point): number =>
  (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

/**
 * 四边形校验。**这是「完成」按钮的唯一开关** —— 不允许「先让用户点，点了再报错」。
 *
 * 检查顺序刻意从「最容易理解」到「最容易忽略」：
 *   坐标有效 → 顶点在文档内 → 凸（等价于不自交）→ 面积 → 边长。
 * 凸四边形一定不自交，所以不单独跑线段求交：跑一遍还要处理共线退化，
 * 反而比叉积同号多三种边界。
 */
export function quadValid(q: Quad, doc: Size): QuadCheck {
  const a0 = area(q);
  const ratio = doc.w > 0 && doc.h > 0 ? a0 / (doc.w * doc.h) : 0;
  const bad = (why: string): QuadCheck => ({ ok: false, why, area: a0, ratio });

  const mx = doc.w * OUTSIDE_MAX;
  const my = doc.h * OUTSIDE_MAX;
  for (let i = 0; i < 4; i++) {
    const p = q[i];
    if (!p || !isFinite(p.x) || !isFinite(p.y)) return bad(`${CORNER_NAME[i]}的坐标无效`);
    if (p.x < -mx - 0.5 || p.y < -my - 0.5 || p.x > doc.w + mx + 0.5 || p.y > doc.h + my + 0.5) {
      return bad(`${CORNER_NAME[i]}拖得太远了（最多出图 ${Math.round(OUTSIDE_MAX * 100)}%）`);
    }
  }

  /* 凸性：四个相邻叉积必须同号。有 0（三点共线）也算不合格 —— 共线时
     矩阵退化，输出会是一整片拉伸的糊。 */
  const s = signedArea(q);
  if (Math.abs(s) < 1e-6) return bad('四个点几乎在一条线上');
  const sign = s > 0 ? 1 : -1;
  for (let i = 0; i < 4; i++) {
    /* cross(q[i], q[i+1], q[i+2]) 判的是**中间那个点** q[i+1] 处的转向 */
    const c = cross(q[i], q[(i + 1) % 4], q[(i + 2) % 4]) * sign;
    /* 共线（c≈0）和凹（c<0）要分开说：用户把三个点拖到一条直线上时，
       「凹进去了」完全不对路 —— 他会去找哪个角「凹」了，而画面是一条直线。
       叉积单位是 px²，坐标是像素级，1e-6 已经是「严格共线」。 */
    if (Math.abs(c) <= 1e-6) {
      return bad(`${CORNER_NAME[(i + 1) % 4]}和相邻两边成了一条直线`);
    }
    if (c < 0) {
      return bad(`${CORNER_NAME[(i + 1) % 4]}凹进去了，四点要连成一个凸四边形`);
    }
  }

  if (ratio < MIN_AREA_RATIO) {
    return bad(`框太小了（占画面 ${(ratio * 100).toFixed(2)}%，至少 1%）`);
  }
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4];
    if (Math.hypot(a.x - b.x, a.y - b.y) < MIN_EDGE) {
      return bad(`${EDGE_NAME[i]}太短（至少 ${MIN_EDGE} 像素）`);
    }
  }
  return { ok: true, why: '', area: a0, ratio };
}

/**
 * 源四边形 → 单位正方形 (u,v)∈[0,1]² 的 8 系数（Heckbert, Graphics Gems）。
 *
 * 方向必须记住：`given (u,v) → 源点 (x,y)`，即**这个方向是「单位 → 源」**。
 * 反采样要的是「源 → 单位」，用 invert() 反过来；急着写代码时最容易在这里写反，
 * 表现是「输出整片空白」（采样全落在源图外）。
 */
export function quadCoeffs(q: Quad): number[] {
  const [p0, p1, p2, p3] = q;
  const dx1 = p1.x - p2.x, dx2 = p3.x - p2.x;
  const dy1 = p1.y - p2.y, dy2 = p3.y - p2.y;
  const sx = p0.x - p1.x + p2.x - p3.x;
  const sy = p0.y - p1.y + p2.y - p3.y;
  let g = 0, h = 0;
  if (Math.abs(sx) > 1e-9 || Math.abs(sy) > 1e-9) {
    const det = dx1 * dy2 - dx2 * dy1;
    if (Math.abs(det) < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0];
    g = (sx * dy2 - dx2 * sy) / det;
    h = (dx1 * sy - sx * dy1) / det;
  }
  return [
    p1.x - p0.x + g * p1.x, p3.x - p0.x + h * p3.x, p0.x,
    p1.y - p0.y + g * p1.y, p3.y - p0.y + h * p3.y, p0.y,
    g, h
  ];
}

/** 3×3 逆（行优先 9 元）。奇异返回 null —— 调用方必须处理，不许「差不多就行」 */
export function invert3(m: number[]): number[] | null {
  const [a, b, c, d, e, f, g, h, i] = m;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (!isFinite(det) || Math.abs(det) < 1e-14) return null;
  const k = 1 / det;
  return [
    (e * i - f * h) * k, (c * h - b * i) * k, (b * f - c * e) * k,
    (f * g - d * i) * k, (a * i - c * g) * k, (c * d - a * f) * k,
    (d * h - e * g) * k, (b * g - a * h) * k, (a * e - b * d) * k
  ];
}

export function mul3(a: number[], b: number[]): number[] {
  const r = new Array<number>(9);
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < 3; x++) {
      r[y * 3 + x] = a[y * 3] * b[x] + a[y * 3 + 1] * b[3 + x] + a[y * 3 + 2] * b[6 + x];
    }
  }
  return r;
}

/** 源文档坐标 → 输出像素坐标 */
export function srcToOut(q: Quad, out: Size): number[] | null {
  const k = quadCoeffs(q);
  /* 单位 → 源的 3×3（分母项是 g*u+h*v+1） */
  const kToSrc = [k[0], k[1], k[2], k[3], k[4], k[5], k[6], k[7], 1];
  const srcToUnit = invert3(kToSrc);
  if (!srcToUnit) return null;
  /* 单位 → 输出：只缩放（y 向下、无翻转），所以是 diag(w,h,1) */
  return mul3([out.w, 0, 0, 0, out.h, 0, 0, 0, 1], srcToUnit);
}

/** 输出像素 → 源文档坐标（反采样用；主进程导出时算的就是它） */
export function outToSrc(q: Quad, out: Size): number[] | null {
  const m = srcToOut(q, out);
  return m ? invert3(m) : null;
}

export function mapPoint(m: number[], p: Point): Point {
  const w = m[6] * p.x + m[7] * p.y + m[8];
  if (!w) return { x: NaN, y: NaN };
  return {
    x: (m[0] * p.x + m[1] * p.y + m[2]) / w,
    y: (m[3] * p.x + m[4] * p.y + m[5]) / w
  };
}

/**
 * 输出尺寸 = 对边长的最大值，再按 MAX_OUT_PIXELS 等比缩小。
 * 取 max 不取平均：最长的那条边承载最多细节，压掉它等于降低输出分辨率。
 */
export function outSizeOf(q: Quad): Size {
  const d = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);
  let w = Math.max(d(q[0], q[1]), d(q[3], q[2]));
  let h = Math.max(d(q[0], q[3]), d(q[1], q[2]));
  w = Math.max(1, Math.round(w));
  h = Math.max(1, Math.round(h));
  const px = w * h;
  if (px > MAX_OUT_PIXELS) {
    const k = Math.sqrt(MAX_OUT_PIXELS / px);
    w = Math.max(1, Math.round(w * k));
    h = Math.max(1, Math.round(h * k));
  }
  return { w, h };
}

/** 文档四角（恒等四边形）。默认状态就是它，此时输出 = 原尺寸、无重采样 */
export function fullQuad(doc: Size): Quad {
  return [{ x: 0, y: 0 }, { x: doc.w, y: 0 }, { x: doc.w, y: doc.h }, { x: 0, y: doc.h }];
}

/** 是否恒等（四点 == 文档四角，容差 0.01px）—— 「完成」要据此禁用，不许产生空 op */
export function isFullQuad(q: Quad, doc: Size): boolean {
  const f = fullQuad(doc);
  return q.every((p, i) => Math.abs(p.x - f[i].x) <= 0.01 && Math.abs(p.y - f[i].y) <= 0.01);
}

/** 命中哪个角（文档坐标 + **文档空间的**最大距离）。返回 -1 = 没命中 */
export function nearestCorner(q: Quad, p: Point, maxDist: number): number {
  let best = -1;
  let bd = maxDist;
  for (let i = 0; i < 4; i++) {
    const d = Math.hypot(q[i].x - p.x, q[i].y - p.y);
    if (d <= bd) { bd = d; best = i; }
  }
  return best;
}

/**
 * 把点夹进允许范围（文档外扩 OUTSIDE_MAX）。**不是夹进图内** ——
 * 见 OUTSIDE_MAX 的注释：出界是合法表达，只是不许出太远。
 */
export function clampPoint(p: Point, doc: Size): Point {
  const mx = doc.w * OUTSIDE_MAX;
  const my = doc.h * OUTSIDE_MAX;
  return {
    x: Math.min(doc.w + mx, Math.max(-mx, p.x)),
    y: Math.min(doc.h + my, Math.max(-my, p.y))
  };
}

/**
 * 反采样一次：输出像素 → 源像素 → 双线性。
 *
 * **这是透视唯一的像素实现**，三处共用：
 *   1. 渲染层提交时把预览位图烘成结果（tools/gate.js 的 persp/commit 判它）
 *   2. 主进程导出时从源文件重放（main.js 的 'persp' 分支）
 *   3. tools/persp-bench.js 量性能
 * 分成两份写过一次（旧壳的 straighten.js 与 doc.js 各一份），结果两边边界处理不同，
 * 「预览没黑边、导出有黑边」。所以只留这一份，主进程 require 编译后的 CJS。
 *
 * `m` 是**输出→源**的 3×3（行优先 9 元）。源在四边形外 → 该像素保持全 0（alpha=0）。
 * 用 Uint8ClampedArray 而不是 Uint8Array：后者对浮点赋值是取模，会把 260 变成 4 ——
 * 双线性在锐利边缘上轻易超过 255，取模会在「白云挨着黑边」的地方炸出彩色噪点。
 *
 * 时间（本机，scripts/persp-bench.js）：17.7MP 输出 / 24MP 源 ≈ 400ms。
 * 这个数决定导出走 JS 而不是 GPU：走 GPU 要把 96MB 的 RGBA 从渲染进程搬回主进程，
 * 省下的算力还不够搬运费。
 */
export function warpRGBA(
  src: Uint8Array | Uint8ClampedArray,
  sw: number,
  sh: number,
  ch: number,
  m: number[],
  ow: number,
  oh: number
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(ow * oh * 4);
  const [A, B, C, D, E, F, G, H, I] = m;
  for (let y = 0; y < oh; y++) {
    const yc = y + 0.5;
    /* 分母是 x 的线性函数，逐行只算常数项：每像素省三次乘法 */
    const denC = H * yc + I;
    const numC = B * yc + C;
    const numF = E * yc + F;
    let o = y * ow * 4;
    for (let x = 0; x < ow; x++) {
      const xc = x + 0.5;
      const den = G * xc + denC;
      const u = (A * xc + numC) / den;
      const v = (D * xc + numF) / den;
      /* 容差 1e-9：四边形正好贴着图边时，浮点会让 u 算出 −1e-16，
         不放容差的话贴边的输出会有一列/一行无故透明（实测内部四边形漏 7 个像素）。 */
      if (u < -1e-9 || v < -1e-9 || u > sw + 1e-9 || v > sh + 1e-9) { o += 4; continue; }
      /* 关键：u 是**边界坐标**（像素 i 覆盖 [i, i+1)），而双线性要在像素中心对齐 ——
         像素 i 的中心是 i+0.5。所以先把 u 挪半格再取整，否则恒等映射下
         每个像素都会吃到左右邻居各 50%，整张图糊一层（新旧壳都踩过这个）。 */
      const ux = u - 0.5;
      const vy2 = v - 0.5;
      let x0 = Math.floor(ux);
      let y0 = Math.floor(vy2);
      const fx = ux - x0;
      const fy = vy2 - y0;
      if (x0 < 0) x0 = 0;
      if (y0 < 0) y0 = 0;
      if (x0 > sw - 1) x0 = sw - 1;
      if (y0 > sh - 1) y0 = sh - 1;
      const x1 = x0 + 1 < sw ? x0 + 1 : x0;
      const y1 = y0 + 1 < sh ? y0 + 1 : y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      const i00 = (y0 * sw + x0) * ch;
      const i10 = (y0 * sw + x1) * ch;
      const i01 = (y1 * sw + x0) * ch;
      const i11 = (y1 * sw + x1) * ch;
      out[o] = w00 * src[i00] + w10 * src[i10] + w01 * src[i01] + w11 * src[i11];
      out[o + 1] = w00 * src[i00 + 1] + w10 * src[i10 + 1] + w01 * src[i01 + 1] + w11 * src[i11 + 1];
      out[o + 2] = w00 * src[i00 + 2] + w10 * src[i10 + 2] + w01 * src[i01 + 2] + w11 * src[i11 + 2];
      out[o + 3] = ch === 4
        ? w00 * src[i00 + 3] + w10 * src[i10 + 3] + w01 * src[i01 + 3] + w11 * src[i11 + 3]
        : 255;
      o += 4;
    }
  }
  return out;
}
