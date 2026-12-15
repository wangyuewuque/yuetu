/* F5 拉平：纯几何 + 自动找主轴（渲染层与 spec 共用）
 *
 * 「拉平」和「旋转」是同一件事的两种输入方式：
 *   旋转 —— 用户知道角度，直接给数字；
 *   拉平 —— 用户指一条「应该水平（或垂直）的线」，角度由这条线算出来。
 * 所以这里**不产生新的变换**，只把一条线换算成一个角度；画与落盘仍然走
 * shared/rotate.ts 的 outSize / quad / paintInto，导出仍然是一条 rotate op。
 * 这也是「拉平复用旋转的几何层与单步撤销槽」的具体含义。
 *
 * 符号与 rotate 完全一致：屏幕坐标（y 向下），顺时针为正，步进 0.1°。
 * 屏幕里一条向右下斜的线（f > 0）要**逆时针**转回来，所以拉平角 = −f。
 *
 * 为什么只做 ±45°：拉平是「把歪了几度扶正」，不是「转 90°」。
 * 超过 45° 的线要么是用户指错了轴（该切垂直），要么该用旋转面板。
 * 硬把它算成 60° 会让输出尺寸暴涨、透明角一大片，用户看到的不是「扶正」。
 */

import { STEP } from './rotate';
import type { Point } from './rotate';

/** 拉平的最大角度。超过就拒绝并说明，不悄悄夹住 */
export const LEVEL_MAX = 45;
/** 参考线短于这个长度不做拟合：两三个像素的方向全是噪声 */
export const MIN_LINE = 4;
/** 小于这个角度直接归零：0.1° 的残差肉眼看不见，留着只会挡住「完成」 */
export const DEAD_BAND = 0.15;
/**
 * 自动检测的可用范围。**比手动的 ±45 窄**，因为实测在 ±45 附近两种梯度算子都会失真：
 * 合成条纹 44° 时 Sobel 差 6.2°、Scharr 差 8.0°（等相位线在 45° 折半边界上被劈开，
 * 峰值跨了直方图两端）。30° 以内误差 ≤0.1°，30–40° 还能用但没判据，45° 附近放弃。
 * 实用上「拉平」本来就是几度以内的事；更大的角度应该用手拖或旋转面板。
 */
export const AUTO_MAX = 30;

const DEG = 180 / Math.PI;

/** 线的方向角（屏幕坐标，y 向下，顺时针为正）。退化线返回 0 */
export function lineDeg(a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (!isFinite(dx) || !isFinite(dy)) return 0;
  if (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9) return 0;
  return Math.atan2(dy, dx) * DEG;
}

/** 折进 (−90, 90]：一条线没有方向，从右往左画和从左往右画是同一条 */
export function foldDeg(d: number): number {
  let x = d % 180;
  if (x <= -90) x += 180;
  else if (x > 90) x -= 180;
  return x;
}

/** 量化到 0.1°，整数域里做（避免 −12.300000000000011 那种尾巴） */
export function quantDeg(a: number, step: number = STEP): number {
  const t = Math.round(a / step);
  return t === 0 ? 0 : t * step;
}

/** 归零死区：|a| < DEAD_BAND 记作 0 */
export function deadZero(a: number, band: number = DEAD_BAND): number {
  return Math.abs(a) < band ? 0 : a;
}

export interface LevelFit {
  /** 量化后的拉平角（可直接喂给旋转） */
  angle: number;
  /** 量化前的原始角度，仅供诊断/文案 */
  raw: number;
  /** false = 这条线不能用来拉平（太短 / 太斜），angle 仍是「假如硬用」的值 */
  ok: boolean;
  why: string;
}

/**
 * 一条线 → 拉平角。
 *
 * axis='h'：把这条线转成水平（用户沿着地平线/桌沿画）
 * axis='v'：把这条线转成垂直（用户沿着门框/墙边画）
 *
 * 竖直轴用 90 − f 而不是 −f：差的这 90° 是「垂直」本身的定义，
 * 折半之后它自然落回 (−45, 45]，和水平轴共用同一个上限。
 */
export function fitLevel(a: Point, b: Point, axis: 'h' | 'v'): LevelFit {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (!(len >= MIN_LINE)) {
    return { angle: 0, raw: 0, ok: false, why: `参考线太短（至少 ${MIN_LINE}px）` };
  }
  const f = foldDeg(lineDeg(a, b));
  const raw = foldDeg(axis === 'h' ? -f : 90 - f);
  const angle = deadZero(quantDeg(raw));
  if (Math.abs(raw) > LEVEL_MAX + 1e-6) {
    return {
      angle, raw, ok: false,
      why: axis === 'h'
        ? '这条线离水平太远（拉平只做 ±45°；要大角度请用旋转）'
        : '这条线离垂直太远（拉平只做 ±45°；要大角度请用旋转）'
    };
  }
  return { angle, raw, ok: true, why: '' };
}

/* ---------------- 自动找主轴 ---------------- */

export interface DetectOpts {
  /** 梯度模长下限：低于它的像素算平坦区/噪声，不参与投票 */
  minMag?: number;
  /** 直方图 bin 宽（度）。0.25 → 360 个 bin 覆盖 [−45, 45) */
  binDeg?: number;
  /** 峰值显著度下限（峰值 / 平均 bin），低于它判「没有明显主轴」 */
  minProminent?: number;
}

export interface DetectResult {
  /** 让主轴变水平需要转的角度（0.1 量化 + 死区） */
  angle: number;
  /** 量化前的角度 */
  raw: number;
  /** 峰值 bin 权重占比（0–1） */
  share: number;
  /** 峰值 / 平均 bin：方向越集中越大 */
  prominent: number;
  /** 计入投票的像素数 */
  n: number;
}

/** 3×3 二项式模糊（[1,2,1]⊗[1,2,1] / 16）。边缘像素原样保留，不做边界填充 */
export function blur3(g: Uint8Array | Uint8ClampedArray, w: number, h: number): Uint8Array {
  const o = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) { o[i] = g[i]; continue; }
      o[i] = (g[i - w - 1] + 2 * g[i - w] + g[i - w + 1]
        + 2 * g[i - 1] + 4 * g[i] + 2 * g[i + 1]
        + g[i + w - 1] + 2 * g[i + w] + g[i + w + 1]) >> 4;
    }
  }
  return o;
}

/**
 * 自动找主轴：Scharr 梯度方向直方图。
 *
 * 为什么不用 Hough：Hough 要在 1024 代理图上枚举 ρ/θ，几十毫秒起，而且对
 * 细碎纹理（树叶、砖墙）会出一堆假峰。这里要的只是「整张图的边缘是否整体歪了」，
 * 方向直方图的峰值就够，而且一次遍历 O(n)。
 *
 * 算子与预模糊是量出来的，数字在 `tools/f5-detect-ab.js`（四个组合 × 12 组夹具，
 * 每次跑都会打印并能落 docs/f5-detect-ab.json）：
 *
 *   条纹 ±10 噪声    sobel 无模糊 2.77 / sobel+模糊 0.07 / scharr 无模糊 0.67 / scharr+模糊 0.07
 *   真照片 −1.7°     sobel 无模糊 0.09 / sobel+模糊 0.07 / scharr 无模糊 1.59 / scharr+模糊 0.10
 *   真照片 8.5°      sobel 无模糊 0.87 / sobel+模糊 0.39 / scharr 无模糊 0.11 / scharr+模糊 0.12
 *
 * 结论分两层，别混：
 *   ① **预模糊是决定性的** —— 噪声档上不模糊 2.7–2.8°，模糊后 0.07°（差 40 倍）；
 *   ② **算子是次要的** —— 两者在照片上都 ≤0.4°（Sobel 在 −1.7° 上略好、Scharr 在 8.5° 上略好），
 *      选 Scharr 是因为它在无模糊时对斜边缘的方向偏差更小（Sobel 的 3×3 核旋转对称性差），
 *      而不是因为它在这组夹具上更准。改回 Sobel 不会立刻红 —— 所以这条不是判据，
 *      只是选型记录；真正守住精度的是 C9（±10 噪声 ≤0.4°）与 D 组（照片 ≤0.5°）。
 * 代价只是多一遍 3×3 卷积（1024 代理图上 ~1ms）。
 *
 * 为什么取向模 90°：水平边和垂直边都能用来扶正（歪 3° 时两者都歪 3°），
 * 合成一个直方图等于把投票数翻倍，弱纹理下更稳。
 *
 * 返回值不替调用方做决定：share/prominent 都交出去，UI 自己说「置信不足」。
 * 这里只负责「如果有主轴，是几度」。
 */
export function detectLevel(
  gray: Uint8Array | Uint8ClampedArray,
  w: number,
  h: number,
  opts: DetectOpts = {}
): DetectResult | null {
  if (!gray || !(w >= 8) || !(h >= 8) || gray.length < w * h) return null;
  const binDeg = opts.binDeg && opts.binDeg > 0 ? opts.binDeg : 0.25;
  const nb = Math.max(36, Math.round(90 / binDeg));
  const minMag = opts.minMag == null ? 24 : opts.minMag;

  /* 先做一次 3×3 二项式模糊。理由不是「好看」：逐像素噪声（扫描/JPEG 块）
     的梯度方向和真实边缘一样强。实测同一张 3.2° 条纹加 ±10 灰度噪声：
     不模糊时检出 2.7–2.8°（等于全错），模糊后 0.07°。差 40 倍，不是调参问题。
     代价是 1024×768 多 ~1ms，相对整段 <20ms 可忽略。 */
  const g0 = blur3(gray, w, h);

  const bins = new Float64Array(nb);
  let total = 0;
  let n = 0;
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      const tl = g0[i - w - 1], tc = g0[i - w], tr = g0[i - w + 1];
      const ml = g0[i - 1], mr = g0[i + 1];
      const bl = g0[i + w - 1], bc = g0[i + w], br = g0[i + w + 1];
      /* Scharr 而不是 Sobel：Sobel 的 3×3 核旋转对称性差，斜边缘上梯度方向会偏。
         这组夹具上两者都 ≤0.4°（见函数头对照表），所以这条**不是**判据，只是选型。 */
      const gx = 3 * (tr + br) + 10 * mr - 3 * (tl + bl) - 10 * ml;
      const gy = 3 * (bl + br) + 10 * bc - 3 * (tl + tr) - 10 * tc;
      const mag = Math.hypot(gx, gy);
      if (mag < minMag) continue;
      /* 梯度 ⊥ 边缘：边缘在 δ 度时梯度在 δ+90。取模 90 折进 (−45, 45) */
      const e = Math.atan2(gy, gx) * DEG + 90;
      const a = ((e + 45) % 90 + 90) % 90 - 45;
      const bi = Math.min(nb - 1, Math.max(0, Math.floor((a + 45) / binDeg)));
      /* 压缩幅度：一条硬边不该压过几十条弱边。sqrt 之后 4 倍梯度只算 2 倍票 */
      const wt = Math.min(Math.sqrt(mag), 40);
      bins[bi] += wt;
      total += wt;
      n++;
    }
  }
  if (n < 400 || total <= 0) return null;

  /* 环形三角核平滑两遍：抗 JPEG 块噪声，又不至于把 0.5° 的差别抹平 */
  let s = bins;
  const k = [1, 4, 6, 4, 1];
  for (let pass = 0; pass < 2; pass++) {
    const t = new Float64Array(nb);
    for (let i = 0; i < nb; i++) {
      let v = 0;
      for (let d = -2; d <= 2; d++) v += k[d + 2] * s[(i + d + nb) % nb];
      t[i] = v / 16;
    }
    s = t;
  }

  let peak = 0;
  for (let i = 1; i < nb; i++) if (s[i] > s[peak]) peak = i;
  const mean = total / nb;
  const prominent = mean > 0 ? s[peak] / mean : 0;
  const share = total > 0 ? s[peak] / total : 0;

  /* 峰值附近 ±1.5° 取加权重心：bin 宽 0.25°，重心能给出亚 bin 的精度 */
  const span = Math.max(1, Math.round(1.5 / binDeg));
  let sw = 0;
  let sa = 0;
  for (let d = -span; d <= span; d++) {
    const i = (peak + d + nb) % nb;
    const ww = s[i];
    sw += ww;
    sa += ww * (-45 + (i + 0.5) * binDeg);
  }
  const center = sw > 0 ? sa / sw : -45 + (peak + 0.5) * binDeg;
  /* 边缘在 center，扶正就要 −center */
  const raw = -center;
  return {
    angle: deadZero(quantDeg(raw)),
    raw,
    share,
    prominent,
    n
  };
}

/** 自动检测的结果够不够「数」（UI 用它决定是采纳还是提示手动拖线） */
export function detectUsable(r: DetectResult | null, minProminent = 4): boolean {
  return !!r && r.n >= 400 && r.prominent >= minProminent && Math.abs(r.raw) <= AUTO_MAX;
}
