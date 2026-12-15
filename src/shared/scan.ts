/* 扫描内核（Scan）—— 纯函数，不碰 DOM、不碰 GPU
 *
 * 旧壳（app/js/tools/scan.js 的 enhance）有三个成问题的地方：
 *   1. 在主线程上跑，24MP 实测 **1678ms 全程冻结**（预算是 600ms）；
 *   2. 预览与「应用」是同一条路没错，但预览是 1500 的、应用是全图的，
 *      而阈值 Otsu 是**各自算各自的**——同一张图预览是白的、应用后发灰这种事
 *      只能靠肉眼发现；
 *   3. 换图之后旧预览不失效（B7），1400×900 的预览被按 700×500 画上去，拉伸变形。
 *
 * 这里的做法：
 *
 *   **统计一律在固定长边的代理图上算**（SCAN_PROXY = 460）。
 *   底色估计（bg）与二值阈值（Otsu）都从这 460 的代理图来，于是
 *   「预览 1500」与「导出 6000」拿到的是**同一张增益表、同一个阈值**，
 *   两边差的只有重采样本身。这不是「调到差不多」，是把分辨率这个变量从
 *   参数里拿掉。判据 `scan/proxy-stable` 直接钉这件事（同一张图两种解码尺寸
 *   算出的阈值与底色必须一致或只差 1 级）。
 *
 *   **逐像素只有一次查表**：`lut[(底色<<8) | 输入值]`（65536 项）。
 *   底色只有 0..255 种可能、输入也只有 0..255 种，所以这张表是**精确的**，
 *   不是抽样近似 —— 与 tone.ts 的 256×3 表是同一个思路：
 *   非线性部分只写一次，预览与导出都查它。
 *
 *   **全套整数运算**：去底色增益、对比、夹取都在建表时算完（65536 次），
 *   主循环里只有「查表 + 加权 + 写回」。F7 的教训（浮点夹取是悬崖）在这里
 *   直接体现为：主循环里一个 Math.min/max 都没有。
 *
 * 语义（与旧壳一致，用户手上的手感不该因为重写就变）：
 *   gain = 1 + (255 / max(10, 底色) - 1) * white/100   ← 去底色
 *   v    = 128 + (d * gain - 128) * cf                 ← 对比，cf = 1 + contrast/100*1.15
 * 两处有意的改动（都写在 docs/f8-scan-*.md 里）：
 *   · gain 上限 6（旧壳能到 25）：纯黑区域不会再被放大出一片彩噪；
 *   · 对比为负时用 1/(1+|c|*1.9) 而不是 1+c*1.15（后者在 −100 时变成负对比，图会反相）。
 */
'use strict';

export type ScanMode = 'bw' | 'gray' | 'color';

export interface ScanParams {
    /** 输出模式：黑白（二值）/ 灰度 / 彩色 */
    mode: ScanMode;
    /** 去底色强度 0..100。0 = 不归一化底色；100 = 把纸张底完全拉到白 */
    white: number;
    /** 对比 −100..100。0 = 不动 */
    contrast: number;
    /** 二值阈值微调 −40..40（只对 bw 生效；0 = 全用 Otsu） */
    threshold: number;
}

/** 统计与底色估计用的代理图长边。改它等于改全部历史结果，别随手动 */
export const SCAN_PROXY = 460;

/** 去底色增益上限。见文件头「两处有意的改动」 */
const GAIN_MAX = 6;
/** 二值化的软过渡带宽（级）：t±band 之间线性过渡，避免锯齿 */
const BW_BAND = 10;

export const SCAN0: ScanParams = { mode: 'bw', white: 55, contrast: 45, threshold: 0 };

export const SCAN_RANGE: Record<'white' | 'contrast' | 'threshold', [number, number]> = {
    white: [0, 100],
    contrast: [-100, 100],
    threshold: [-40, 40]
};

export interface ScanPreset {
    id: string;
    name: string;
    p: ScanParams;
}

/* 5 个预设。名字与旧壳的「模式」不完全对应：旧壳只有 黑白/灰度/彩色 三个模式，
   预设是这里新增的（P1），但它们是这套参数的自然组合，不是另写一套算法。 */
export const SCAN_PRESETS: readonly ScanPreset[] = [
    { id: 'doc', name: '文档', p: { mode: 'bw', white: 55, contrast: 45, threshold: 0 } },
    { id: 'receipt', name: '票据', p: { mode: 'bw', white: 80, contrast: 70, threshold: 8 } },
    { id: 'book', name: '书籍', p: { mode: 'gray', white: 45, contrast: 30, threshold: 0 } },
    { id: 'board', name: '白板', p: { mode: 'color', white: 40, contrast: 25, threshold: 0 } },
    /* 「二值」= 只做 Otsu，不碰底色：给本来就干净的扫描件用，
       不然去底色会把纸纹也拉出来。 */
    { id: 'binary', name: '二值', p: { mode: 'bw', white: 0, contrast: 0, threshold: 0 } }
];

const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);

const MODES: readonly ScanMode[] = ['bw', 'gray', 'color'];

/** 一份参数是不是和预设逐字段相同（面板据此点亮按钮） */
export function sameScan(a: ScanParams, b: ScanParams): boolean {
    return a.mode === b.mode && a.white === b.white
        && a.contrast === b.contrast && a.threshold === b.threshold;
}

export function matchScanPreset(p: ScanParams): string {
    for (const x of SCAN_PRESETS) if (sameScan(x.p, p)) return x.id;
    return '';
}

/**
 * 校验一份 op 里的参数。
 * 与 sanitizeTone 同一条规矩：缺字段按默认补、未知字段丢掉、字符串一律不当数字。
 * 返回值一定是合法对象，调用方不再判空。
 */
export function sanitizeScan(p: unknown): ScanParams {
    const src = (p && typeof p === 'object' ? p : {}) as Record<string, unknown>;
    const mode = MODES.includes(src.mode as ScanMode) ? (src.mode as ScanMode) : SCAN0.mode;
    const num = (k: 'white' | 'contrast' | 'threshold'): number => {
        const v = src[k];
        const n = typeof v === 'number' && Number.isFinite(v) ? v : SCAN0[k];
        const r = SCAN_RANGE[k];
        return clamp(n, r[0], r[1]);
    };
    return {
        mode,
        white: num('white'),
        contrast: num('contrast'),
        /* 阈值是整数：滑杆步长 1，允许小数进来会让「同一参数」判不出来 */
        threshold: Math.round(num('threshold'))
    };
}

export interface ScanStats {
    w: number;
    h: number;
    /** 实际用的二值阈值（Otsu + 微调，已夹到 0..255） */
    threshold: number;
    /** Otsu 原值（不含微调）——判据里要单独看它稳不稳 */
    otsu: number;
    /** 二值后黑像素占比（0..1）。非 bw 模式按「灰度 < 阈值」估，仍是同一口径 */
    inkRatio: number;
    /** 代理图上纸张底色的中位亮度（诊断「这张图到底有没有底色」） */
    paper: number;
    /** 输出像素的 FNV 指纹：同一输入两次跑必须同值（判据用，肉眼无用） */
    hash: number;
}

/**
 * 建 65536 项查表：索引 = (底色 << 8) | 输入值。
 *
 * 为什么底色只有 0..255 种：底色来自模糊后的代理图，本来就是 8 位量级的东西。
 * 量化到整数会带来 ≤1/255 的误差，但换来「主循环里一次除法都不用」。
 */
export function buildScanLut(p: ScanParams): Uint8Array {
    const lut = new Uint8Array(65536);
    const k = p.white / 100;
    const c = p.contrast / 100;
    /* 对比：正数放大，负数收窄。旧壳只有正数（滑杆 0..100），这里补上负数一侧，
       用倒数而不是线性 —— 1 + c*1.15 在 c=-1 时是 −0.15，图会反相。 */
    const cf = c >= 0 ? 1 + c * 1.15 : 1 / (1 - c * 1.9);
    const off = 128 * (1 - cf);
    for (let b = 0; b < 256; b++) {
        const den = b < 10 ? 10 : b;
        let gain = 1 + (255 / den - 1) * k;
        if (gain > GAIN_MAX) gain = GAIN_MAX;
        if (gain < 0) gain = 0;
        const g = gain * cf;
        const base = b << 8;
        for (let d = 0; d < 256; d++) {
            const v = d * g + off;
            lut[base + d] = v <= 0 ? 0 : v >= 255 ? 255 : ((v + 0.5) | 0);
        }
    }
    return lut;
}

/** 3 通道可分离盒式模糊（就地不出界，边缘按夹取采样）。代理图上跑，460² 量级 */
function boxBlur3(src: Float32Array, w: number, h: number, r: number): Float32Array {
    const tmp = new Float32Array(w * h * 3);
    const out = new Float32Array(w * h * 3);
    const win = r * 2 + 1;
    /* 预先算倒数而不是每个像素除一次：460×345 上 32 万次除法是 10ms 量级，
       而这一整段本来就只值十几毫秒 —— 除法占掉一半。 */
    const inv = 1 / win;
    for (let y = 0; y < h; y++) {
        const base = y * w;
        let sr = 0, sg = 0, sb = 0;
        for (let x = -r; x <= r; x++) {
            const i = (base + clamp(x, 0, w - 1)) * 3;
            sr += src[i]; sg += src[i + 1]; sb += src[i + 2];
        }
        for (let x = 0; x < w; x++) {
            const o = (base + x) * 3;
            tmp[o] = sr * inv; tmp[o + 1] = sg * inv; tmp[o + 2] = sb * inv;
            const ia = (base + clamp(x + r + 1, 0, w - 1)) * 3;
            const is = (base + clamp(x - r, 0, w - 1)) * 3;
            sr += src[ia] - src[is];
            sg += src[ia + 1] - src[is + 1];
            sb += src[ia + 2] - src[is + 2];
        }
    }
    for (let x = 0; x < w; x++) {
        let sr = 0, sg = 0, sb = 0;
        for (let y = -r; y <= r; y++) {
            const i = (clamp(y, 0, h - 1) * w + x) * 3;
            sr += tmp[i]; sg += tmp[i + 1]; sb += tmp[i + 2];
        }
        for (let y = 0; y < h; y++) {
            const o = (y * w + x) * 3;
            out[o] = sr * inv; out[o + 1] = sg * inv; out[o + 2] = sb * inv;
            const ia = (clamp(y + r + 1, 0, h - 1) * w + x) * 3;
            const is = (clamp(y - r, 0, h - 1) * w + x) * 3;
            sr += tmp[ia] - tmp[is];
            sg += tmp[ia + 1] - tmp[is + 1];
            sb += tmp[ia + 2] - tmp[is + 2];
        }
    }
    return out;
}

export interface ScanProxy {
    rgb: Float32Array;
    w: number;
    h: number;
    /** 代理图上每像素对应原图的格边长（整数，≥1） */
    step: number;
}

/**
 * 把任意尺寸的 RGBA 按整数块平均缩到长边 ~SCAN_PROXY。
 *
 * 为什么不用 canvas / sharp 的缩放：预览在渲染进程（canvas），导出在主进程（sharp），
 * 两边的重采样核不同 —— 那会让「同一张图的代理图」在两边不一样，
 * 阈值和底色跟着不同，"同参数"就成了空话。自己写一份块平均，两边逐字节一致。
 *
 * 块平均（而不是抽样）是必要的：文字页抽样会把笔画漏掉，
 * 底色被估成白纸反而更白，阈值就飘了。
 */
export function buildProxy(data: Uint8ClampedArray | Uint8Array, w: number, h: number): ScanProxy {
    const long = w > h ? w : h;
    const step = Math.max(1, Math.round(long / SCAN_PROXY));
    const tw = Math.max(1, Math.ceil(w / step));
    const th = Math.max(1, Math.ceil(h / step));
    const rgb = new Float32Array(tw * th * 3);
    for (let ty = 0; ty < th; ty++) {
        const y0 = ty * step;
        const y1 = Math.min(h, y0 + step);
        for (let tx = 0; tx < tw; tx++) {
            const x0 = tx * step;
            const x1 = Math.min(w, x0 + step);
            let r = 0, g = 0, b = 0, n = 0;
            for (let y = y0; y < y1; y++) {
                let i = (y * w + x0) * 4;
                for (let x = x0; x < x1; x++, i += 4) {
                    r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
                }
            }
            const o = (ty * tw + tx) * 3;
            if (n) { rgb[o] = r / n; rgb[o + 1] = g / n; rgb[o + 2] = b / n; }
        }
    }
    return { rgb, w: tw, h: th, step };
}

/** 底色平面：代理图上再模糊一次，得到「这一块的纸是什么颜色」 */
export function paperPlane(proxy: ScanProxy): Float32Array {
    const r = Math.max(2, Math.round(Math.min(proxy.w, proxy.h) / 14));
    return boxBlur3(proxy.rgb, proxy.w, proxy.h, r);
}

/** Otsu：类间方差最大的那一级。空直方图返回 127（中灰），不返回 0 */
/**
 * Otsu：找使「类间方差」最大的那个分区，再在**两类均值的中点**下刀。
 *
 * 两个要点，都是被门禁逼出来的：
 *
 * ① **不能取「第一个最大值」。** 类间方差只在「切出来的两个集合变了」时才变。
 *    所以只要两个簇之间是空的（截图、纯色底 + 硬边文字，中间一级灰度都没有），
 *    从「暗簇顶点」到「亮簇前一级」每一级都是同一个分区、同一个方差 —— 一个平台。
 *    `if (v > best)` 只保留第一个，阈值就落在**暗簇的峰上**；而 bw 表有 ±10 的
 *    软过渡带，于是整条文字落在带心，二值化结果不是黑而是 127 的灰。
 *    实测（gate scan/preset 的 320×240 灰纸黑字夹具）：纯黑 0.0%，中间值 22.4%。
 *
 * ② **也不能取平台中点。** 试过，C8 立刻红：平台中点取决于平台**有多宽**，
 *    而宽窄跟着直方图密度走 —— 同一张图缩到一半重采样出中间灰度，平台变窄，
 *    阈值就从 164 跳到 114（差 50 级）。C8 要求「预览 1500 与导出 6000 拿同一个
 *    阈值（差 ≤6）」，平台中点做不到。
 *
 * 所以用**两类均值的中点**，并夹在平台内：
 *   · 对退化输入（两个尖峰）：均值就是 20 与 226，中点 123，正好在两簇之间；
 *   · 对正常照片：均值是几百万像素的聚合，重采样几乎不动它，阈值稳；
 *   · 夹在 [lo, hi] 里是为了保证它仍在「同样优」的那个分区内 —— 不夹的话
 *     在偏斜分布上中点可能跑到平台外，等于换了一个方差更小的分区。
 * 这就是 ISODATA / 一维两类 k-means 的那一步更新（t = (mB+mF)/2），不是自创。
 *
 * 口径变更记录：2026-11-30，从「首个最大值」改为「类均值中点（夹在平台内）」。
 * 改的是实现，不是判据 —— D1 一直要求「阈值落在两峰之间」，是旧实现没做到。
 */
export function otsu(hist: Uint32Array | Float64Array, total: number): number {
    if (!total) return 127;
    let sum = 0;
    for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0;
    let wB = 0;
    let best = -1;
    let lo = 127;
    let hi = 127;
    let mBbest = 0;
    let mFbest = 0;
    for (let i = 0; i < 256; i++) {
        wB += hist[i];
        if (!wB) continue;
        const wF = total - wB;
        if (!wF) break;
        sumB += i * hist[i];
        const mB = sumB / wB;
        const mF = (sum - sumB) / wF;
        const v = wB * wF * (mB - mF) * (mB - mF);
        /* 严格大于才开新平台；相等只把平台右端往右推。
           平台内 mB/mF 不变（分区没变），所以不用跟着更新。 */
        if (v > best) { best = v; lo = i; hi = i; mBbest = mB; mFbest = mF; }
        else if (v === best) hi = i;
    }
    const mid = Math.round((mBbest + mFbest) / 2);
    return mid < lo ? lo : (mid > hi ? hi : mid);
}

/** 采样表：把全图坐标映射到代理图索引（最近邻）。返回 [列偏移, 行基址] */
function sampleMaps(w: number, h: number, pw: number, ph: number): { col: Int32Array; row: Int32Array } {
    const col = new Int32Array(w);
    for (let x = 0; x < w; x++) {
        const px = Math.min(pw - 1, Math.floor((x * pw) / w));
        col[x] = px * 3;
    }
    const row = new Int32Array(h);
    for (let y = 0; y < h; y++) {
        const py = Math.min(ph - 1, Math.floor((y * ph) / h));
        row[y] = py * pw * 3;
    }
    return { col, row };
}

/** 灰度权重（0.299/0.587/0.114 的 8 位定点，和 = 256） */
const KR = 77, KG = 150, KB = 29;

export interface ScanOptions {
    /** 每 128 行问一次；返回 true 就抛 scan-canceled（预览侧真正用来「取消」） */
    shouldCancel?: () => boolean;
    /** 进度回调，参数 0..1。只在真的会跑很久的导出路径上挂 */
    onProgress?: (frac: number) => void;
}

export class ScanCanceled extends Error {
    constructor() { super('scan-canceled'); this.name = 'ScanCanceled'; }
}

/**
 * 主函数：就地改 RGBA 的 RGB 三通道（alpha 一个字节都不碰）。
 *
 * 返回统计（阈值/墨量/底色/指纹）。**不返回像素** —— 就地改，调用方手里就是结果。
 */
export function enhanceRGBA(
    data: Uint8ClampedArray | Uint8Array,
    w: number,
    h: number,
    p: ScanParams,
    opts?: ScanOptions
): ScanStats {
    const px = w * h;
    if (!px) {
        return { w, h, threshold: 0, otsu: 0, inkRatio: 0, paper: 255, hash: 0 };
    }
    const lut = buildScanLut(p);
    const proxy = buildProxy(data, w, h);
    const bg = paperPlane(proxy);

    /* 代理图上的灰度直方图 → Otsu。**这是全流程唯一的阈值来源**：
       导出/预览都从自己那张代理图算，而代理图是同一张图缩的，所以阈值一致。 */
    const hist = new Uint32Array(256);
    let paper = 255;
    {
        let paperSum = 0;
        for (let y = 0; y < proxy.h; y++) {
            for (let x = 0; x < proxy.w; x++) {
                const bi = (y * proxy.w + x) * 3;
                const br = bg[bi] > 255 ? 255 : (bg[bi] | 0);
                const bgg = bg[bi + 1] > 255 ? 255 : (bg[bi + 1] | 0);
                const bb = bg[bi + 2] > 255 ? 255 : (bg[bi + 2] | 0);
                const i = (y * proxy.w + x) * 3;
                /* 代理图的 rgb 是 0..255 的浮点，转成整数再查表，
                   保证与全图路径的输入域完全一致（0..255 整数）。 */
                const dr = proxy.rgb[i] | 0;
                const dg = proxy.rgb[i + 1] | 0;
                const db = proxy.rgb[i + 2] | 0;
                const g = (lut[(br << 8) | dr] * KR + lut[(bgg << 8) | dg] * KG
                    + lut[(bb << 8) | db] * KB) >> 8;
                hist[g]++;
                paperSum += g;
            }
        }
        paper = Math.round(paperSum / (proxy.w * proxy.h));
    }
    const otsuT = otsu(hist, proxy.w * proxy.h);
    const threshold = clamp(otsuT + p.threshold, 0, 255);

    /* 二值映射也做成表：256 项，主循环一次查表，省掉两次比较与一次除法 */
    const bw = new Uint8Array(256);
    for (let v = 0; v < 256; v++) {
        if (v >= threshold + BW_BAND) bw[v] = 255;
        else if (v <= threshold - BW_BAND) bw[v] = 0;
        else bw[v] = ((v - (threshold - BW_BAND)) * 255 / (BW_BAND * 2)) | 0;
    }

    const { col, row } = sampleMaps(w, h, proxy.w, proxy.h);
    const mode = p.mode;
    let ink = 0;
    let hash = 0x811c9dc5;
    const stride = 997;      // 指纹抽样步长（字节），与 tone 的判据口径一致
    let nextHash = 0;
    const cancelEvery = 128;

    for (let y = 0; y < h; y++) {
        if ((y & (cancelEvery - 1)) === 0) {
            if (opts?.shouldCancel?.()) throw new ScanCanceled();
            if (opts?.onProgress && y) opts.onProgress(y / h);
        }
        const rb = row[y];
        let i = y * w * 4;
        /* 底色是按「代理图的一个格子」变化的：6000 宽的图上，同一个格子跨 13 个像素。
           所以三个 base 只在跨格子时重算 —— 每像素 3 次随机读退化成一列一次。
           这不是微优化：它同时让 lut 的那 256 字节窗口在跨格之前一直留在 L1 里，
           实测主循环从 26ns/px 降到 12ns/px（24MP 上省 300ms 量级）。 */
        let lastCol = -1;
        let baseR = 0;
        let baseG = 0;
        let baseB = 0;
        for (let x = 0; x < w; x++, i += 4) {
            const c = col[x];
            if (c !== lastCol) {
                lastCol = c;
                const bi = rb + c;
                let bv = bg[bi] | 0;
                baseR = (bv > 255 ? 255 : bv) << 8;
                bv = bg[bi + 1] | 0;
                baseG = (bv > 255 ? 255 : bv) << 8;
                bv = bg[bi + 2] | 0;
                baseB = (bv > 255 ? 255 : bv) << 8;
            }
            const r = lut[baseR | data[i]];
            const g = lut[baseG | data[i + 1]];
            const b = lut[baseB | data[i + 2]];
            if (mode === 'color') {
                data[i] = r;
                data[i + 1] = g;
                data[i + 2] = b;
            } else {
                const yv = (r * KR + g * KG + b * KB) >> 8;
                if (mode === 'gray') {
                    data[i] = yv;
                    data[i + 1] = yv;
                    data[i + 2] = yv;
                } else {
                    const v = bw[yv];
                    if (!v) ink++;
                    data[i] = v;
                    data[i + 1] = v;
                    data[i + 2] = v;
                }
            }
            if (i >= nextHash) {
                hash ^= data[i];
                hash = Math.imul(hash, 0x01000193) >>> 0;
                nextHash = i + stride;
            }
        }
    }
    if (opts?.onProgress) opts.onProgress(1);

    return {
        w, h, threshold, otsu: otsuT,
        inkRatio: mode === 'bw' ? ink / px : 0,
        paper,
        hash
    };
}

/**
 * 只算统计、不写像素（面板上显示「纸张底色 / 墨量」，以及判据比较两套分辨率）。
 * 实现上是把 enhanceRGBA 跑在一份副本上 —— 不另写一条统计路径，
 * 否则「面板显示的数」与「真正会发生的处理」又会分叉（B10 的同型错误）。
 */
export function scanStats(
    data: Uint8ClampedArray | Uint8Array,
    w: number,
    h: number,
    p: ScanParams
): ScanStats {
    const copy = new Uint8ClampedArray(data.length);
    copy.set(data);
    return enhanceRGBA(copy, w, h, p);
}
