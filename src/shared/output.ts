/**
 * 输出设置（F10 · 转换/导出）
 *
 * 「输出」区是全程序唯一决定「多大、多清晰、多大体积」的地方（方案 §F10 0.2 改判）：
 * 主面板、保存对话框、批量三处共用这一份逻辑，谁都不许自己再算一遍。
 *
 * 为什么是纯函数：
 *   尺寸算错、底色没铺、命名撞车这三类错，在 UI 里只能靠用户存完打开看。
 *   放到这里，`tools/f10-spec.js` 用算式一条条钉住 —— 尤其是
 *   「2K 是长边 2560 还是短边」「小图选 4K 要不要放大」「同名不同扩展名算不算撞」
 *   这三个口径，答案必须只有一份。
 *
 * 口径（与使用说明、面板文案一致）：
 *   - 2K/4K/8K 指的是**长边**像素（2560 / 3840 / 7680），这是看图软件与手机的通行说法；
 *   - 默认**不放大**：源图长边小于目标时保持原样。放大不会多出信息，只会多出插值，
 *     而用户选「4K」通常意思是「别超过 4K」，不是「把它撑到 4K」；
 *   - 「保持原样」= 不改变像素，只换编码。
 */

/* 物理尺寸与毫米换算只在 geo.ts 有一份（P1-50 定的单一来源）。这里 import 而不是
   再抄一遍 25.4 与 210×297：两处各写一套，就是 P1-53 记的那个「裁剪面板说 A4 是
   210×297mm、批量面板说 A4 是 2480×3508」的裂缝。 */
import { MM_PER_IN, presetPx, PRESETS as CROP_PRESETS } from './geo';

/** 长边预设。名字是给人看的，数值才是判据用的 */
export const SIZE_PRESETS: Record<string, number> = { '2k': 2560, '4k': 3840, '8k': 7680 };

/**
 * 印刷规格（P1-53）= 物理尺寸 + 目标 dpi。像素是**推导值**，不是规格本身。
 *
 * 只从 geo.PRESETS 里挑出带 mm 的那几条，不另写一份：A4 的 210×297 只能有一个出处。
 * 批量面板的尺寸行与预设摘要都用这张表，用户点「A4」看到的是 mm，不是 2480×3508。
 */
export const PRINT_PRESETS: Array<{ id: string; name: string; mm: { w: number; h: number }; dpi: number }> =
    CROP_PRESETS.filter((p) => !!p.mm).map((p) => ({
        id: p.id, name: p.name, mm: { w: p.mm!.w, h: p.mm!.h }, dpi: p.dpi && p.dpi > 0 ? p.dpi : 300
    }));

export type SizeMode =
    | 'keep' | '2k' | '4k' | '8k'
    | { longEdge: number }
    | { w: number; h: number }
    /** 印刷规格：`{ mm: { w: 210, h: 297 }, dpi: 300 }`。口径见 printFit */
    | { mm: { w: number; h: number }; dpi: number };

/**
 * 由源尺寸与模式算出输出尺寸。
 *
 * 等比缩放的取整用 **round**，不是 floor：1920×1280 缩到长边 1000，
 * 短边是 666.67 —— 用 floor 得 666，比例变成 1.502 而不是 1.5，
 * 攒到 8K 这样的尺寸上是几个像素的形变。round 得 667，误差最小。
 *
 * 结果为 0 或负数一律夹到 1：宽高比极端（10000×1）时短边会算出 0，
 * 而 0 像素的图在编码器里是「坏输入」，不是「很小的图」。
 */
function resolvePx(srcW: number, srcH: number, mode: SizeMode, up: boolean): { w: number; h: number } {
    if (!mode || mode === 'keep') return { w: srcW, h: srcH };

    /* 自定义宽高：只给一边时按比例算另一边（「宽 1920，高自动」是常见诉求） */
    if (typeof mode === 'object' && mode !== null) {
        const anyMode = mode as { w?: number; h?: number; longEdge?: number };
        if (anyMode.w || anyMode.h) {
            let dw = anyMode.w && anyMode.w > 0 ? Math.round(anyMode.w) : 0;
            let dh = anyMode.h && anyMode.h > 0 ? Math.round(anyMode.h) : 0;
            if (!dw && !dh) return { w: srcW, h: srcH };
            if (!dw) {
                dw = Math.max(1, Math.round((dh * srcW) / srcH));
                return clampNoUpscale(dw, dh, srcW, srcH, up);
            }
            if (!dh) {
                dh = Math.max(1, Math.round((dw * srcH) / srcW));
                return clampNoUpscale(dw, dh, srcW, srcH, up);
            }
            /* 两边都给：**不**替用户保比例（他可能真要 4:3），只夹到合法 */
            return clampNoUpscale(Math.max(1, dw), Math.max(1, dh), srcW, srcH, up);
        }
        const le = Math.max(0, Math.round(anyMode.longEdge || 0));
        if (!le) return { w: srcW, h: srcH };
        return byLongEdge(srcW, srcH, le, up);
    }

    const preset = SIZE_PRESETS[String(mode)];
    if (!preset) return { w: srcW, h: srcH };
    return byLongEdge(srcW, srcH, preset, up);
}

/* ------------------------------------------------------------------ *
 * 印刷规格（P1-53）：mm + dpi → 像素框 → 内接输出 + 有效 dpi
 * ------------------------------------------------------------------ */

const r1 = (v: number): number => Math.round(v * 10) / 10;

/** 常见比例的名字。认不出就给小数 —— 不硬凑成 70:99 那种没人读得懂的样子 */
const RATIO_NAMES: Array<[number, string]> = [
    [1, '1:1'], [4 / 3, '4:3'], [3 / 2, '3:2'], [16 / 9, '16:9'], [Math.SQRT2, '√2'],
    [3 / 4, '3:4'], [2 / 3, '2:3'], [9 / 16, '9:16'], [1 / Math.SQRT2, '1:√2']
];

function ratioLabel(w: number, h: number): string {
    const r = w / h;
    for (const [v, name] of RATIO_NAMES) if (Math.abs(r - v) < 0.01) return name;
    return `${r.toFixed(2)}:1`;
}

/** 是不是印刷规格（结构判定，不看是不是本程序造的）。面板与预设洗数据都走它 */
export function isPrint(mode: unknown): mode is { mm: { w: number; h: number }; dpi: number } {
    if (!mode || typeof mode !== 'object') return false;
    const m = mode as { mm?: { w?: unknown; h?: unknown } };
    return !!m.mm && typeof m.mm === 'object' && Number(m.mm.w) > 0 && Number(m.mm.h) > 0;
}

/**
 * 输出像素 / 物理尺寸 → 两轴 dpi（批量逐张报 dpi 用）。
 *
 * min 是**满页等效**：两轴里较差的那一轴。报较大值等于替「比例不同」圆谎。
 */
export function mmDpi(out: { w: number; h: number }, mm: { w: number; h: number }): { x: number; y: number; min: number } {
    const x = mm.w > 0 ? (out.w / mm.w) * MM_PER_IN : 0;
    const y = mm.h > 0 ? (out.h / mm.h) * MM_PER_IN : 0;
    return { x, y, min: Math.max(1, Math.round(Math.min(x, y))) };
}

/** 印刷规格的显示名：命中内置纸张给 A4/A5，否则给 210×297mm */
export function printLabel(size: SizeMode): string {
    if (!isPrint(size)) return '';
    const want = size.dpi > 0 ? Math.round(size.dpi) : 300;
    const hit = PRINT_PRESETS.find((p) => p.mm.w === size.mm.w && p.mm.h === size.mm.h && p.dpi === want);
    return hit ? hit.name : size.mm.w + '×' + size.mm.h + 'mm';
}

export interface SizeFit {
    w: number;
    h: number;
    /** 印刷规格的目标像素框（A4@300dpi = 2480×3508）；像素模式为 null */
    box: { w: number; h: number } | null;
    wantDpi: number | null;
    /** 有效 dpi：两轴的**较小**者（= 想满页打印时最差的那一轴） */
    dpi: number | null;
    dpiXY: { x: number; y: number } | null;
    /** 按目标 dpi 打印时实际占的物理尺寸（mm，1 位小数） */
    mmOut: { w: number; h: number } | null;
    /** 原图有一轴比框还小（= 要降 dpi 的那种不足） */
    short: boolean;
    /** 源比例与规格比例不一致（框装不满，另一轴留空） */
    offRatio: boolean;
    note: string;
}

/**
 * 印刷规格落在某张源图上会长成什么样（P1-53；2026-12-01 用户裁决「内接不裁不补」）。
 *
 * ---- 口径 ----
 * 框 = mm 在目标 dpi 下的像素（A4@300dpi = 2480×3508）。批量导出**没有裁剪这一步**，所以：
 *   输出 = 保持源比例、内接于框的矩形（k = min(框/源)，默认 k ≤ 1）
 * 「都输出 A4」在批量里的准确含义是「都受 A4@300dpi 这个框约束」：
 *   - 比例正好是 1:√2 的大图 → 正好 2480×3508；
 *   - 4:3 的图 → 2480×1860（210×157mm），文件**不是** A4 尺寸，但内容一个像素没动。
 * 另两条路被否掉，理由记在 docs/p1-53-batch-mm-2026-12-01.md：
 *   补底色成 A4 —— 要新增 contain+底色的像素路径，且 PNG 会被补成不透明；
 *   裁到 A4 比例 —— 批量 100 张时悄悄裁掉约 15% 画面，这是最危险的一种「静默改动」。
 *
 * ---- 为什么 dpi 取两轴较小值 ----
 * 4:3 的图按 210mm 宽打是 300dpi，想铺满 A4 的 297mm 高就只剩 159dpi。
 * 报 300 是在替「比例不同」圆谎 —— 用户拿去满页打印，看到的就是 159dpi 的糊。
 * 所以 dpi 报 min(两轴)、mmOut 报「按目标 dpi 只占多大」，两个数一起才说得清。
 */
function printFit(srcW: number, srcH: number, mode: { mm: { w: number; h: number }; dpi: number }, allowUp: boolean): SizeFit {
    const mm = mode.mm;
    const wantDpi = mode.dpi > 0 ? Math.round(mode.dpi) : 300;
    const box = presetPx(mm, wantDpi);
    /* 内接：k 取「框/源」两个方向的较小者 —— 绝不越出框、绝不改比例 */
    const kFit = Math.min(box.w / srcW, box.h / srcH);
    const k = allowUp ? kFit : Math.min(1, kFit);
    const w = Math.max(1, Math.round(srcW * k));
    const h = Math.max(1, Math.round(srcH * k));
    const dpiXY = { x: (w / mm.w) * MM_PER_IN, y: (h / mm.h) * MM_PER_IN };
    const dpi = Math.max(1, Math.round(Math.min(dpiXY.x, dpiXY.y)));
    /* 不足 = 源在某一轴上比框还小。容差 1 吸收 2480.3 → 2480 这种取整 */
    const short = srcW < box.w - 1 || srcH < box.h - 1;
    const offRatio = Math.abs(srcW / srcH - mm.w / mm.h) > 0.005;
    const mmOut = { w: r1((w / wantDpi) * MM_PER_IN), h: r1((h / wantDpi) * MM_PER_IN) };

    /* 三个事实要分开说，否则文案会说反：
         interp  这次真插值了（源在这张纸上不够 dpi，是用户开开关要的）
         short   源在某一轴比框还小（事实，与开关无关）
         offRatio 源比例 ≠ 规格比例（框装不满，另一轴留空） */
    const interp = allowUp && kFit > 1 + 1e-9;
    const srcDpi = Math.max(1, Math.round(Math.min(
        ((srcW / mm.w) * MM_PER_IN), ((srcH / mm.h) * MM_PER_IN)
    )));
    const rr = ratioLabel(srcW, srcH);
    const mr = ratioLabel(mm.w, mm.h);

    let note = '';
    if (interp) {
        note = '已插值放大到 ' + w + '×' + h + '（标称 ' + wantDpi + 'dpi），信息量只有约 ' + srcDpi
            + 'dpi —— 插值不产生细节';
    } else if (offRatio && short) {
        note = '比例 ' + rr + ' ≠ ' + mr + ' 且原图不足 ' + box.w + '×' + box.h + '：按 '
            + mmOut.w + '×' + mmOut.h + 'mm 输出（满页 ' + dpi + 'dpi）；不放大';
    } else if (offRatio) {
        note = '比例 ' + rr + ' ≠ ' + mr + '：按 ' + wantDpi + 'dpi 只占 ' + mmOut.w + '×' + mmOut.h
            + 'mm（满页 ' + dpi + 'dpi）；不裁不补';
    } else if (short) {
        note = '要 ' + wantDpi + 'dpi 的 ' + box.w + '×' + box.h + '，原图只够 ' + w + '×' + h + ' → '
            + dpi + 'dpi；不放大' + (dpi < 150 ? '，打印会明显模糊' : '');
    }
    return { w, h, box, wantDpi, dpi, dpiXY, mmOut, short, offRatio, note };
}

/**
 * 算输出尺寸，并把「为什么是这个数」一起带出来。
 *
 * 面板读数、批量里逐张报 dpi、{w}{h} 命名、门禁断言都读**这一份** —— 不许各自再算。
 */
export function resolveSizeInfo(w: number, h: number, mode: SizeMode, opts?: { allowUpscale?: boolean }): SizeFit {
    const srcW = Math.max(1, Math.round(w) || 1);
    const srcH = Math.max(1, Math.round(h) || 1);
    const up = !!(opts && opts.allowUpscale);
    if (isPrint(mode)) return printFit(srcW, srcH, mode, up);
    const o = resolvePx(srcW, srcH, mode, up);
    return {
        w: o.w, h: o.h, box: null, wantDpi: null, dpi: null, dpiXY: null, mmOut: null,
        short: false, offRatio: false, note: ''
    };
}

/** 只要尺寸的那条老入口。行为与 P1-53 之前完全一致（多算的两个数没人读） */
export function resolveSize(w: number, h: number, mode: SizeMode, opts?: { allowUpscale?: boolean }): { w: number; h: number } {
    const f = resolveSizeInfo(w, h, mode, opts);
    return { w: f.w, h: f.h };
}

function byLongEdge(srcW: number, srcH: number, longEdge: number, allowUp: boolean): { w: number; h: number } {
    const srcLong = Math.max(srcW, srcH);
    if (!allowUp && srcLong <= longEdge) return { w: srcW, h: srcH };
    if (srcW >= srcH) {
        return { w: longEdge, h: Math.max(1, Math.round((srcH * longEdge) / srcW)) };
    }
    return { w: Math.max(1, Math.round((srcW * longEdge) / srcH)), h: longEdge };
}

/** 不放大时：目标比源大就退回源尺寸（两个方向都要判，用户可能只填了一边） */
function clampNoUpscale(dw: number, dh: number, srcW: number, srcH: number, allowUp: boolean): { w: number; h: number } {
    if (allowUp) return { w: dw, h: dh };
    if (dw <= srcW && dh <= srcH) return { w: dw, h: dh };
    /* 只放大了一边：按源的比例退回去，不要出现「宽变小、高变大」的变形 */
    const k = Math.min(srcW / dw, srcH / dh);
    return { w: Math.max(1, Math.round(dw * k)), h: Math.max(1, Math.round(dh * k)) };
}

/** 尺寸是否真的会改变像素（不变就不必跑 resize，省一次全图拷贝） */
export function sizeChanges(src: { w: number; h: number }, out: { w: number; h: number }): boolean {
    return src.w !== out.w || src.h !== out.h;
}

/* ------------------------------------------------------------------ *
 * 格式能力
 * ------------------------------------------------------------------ */

export type Fmt = 'png' | 'jpeg' | 'webp' | 'bmp' | 'ico' | 'pdf';

export type FmtInfo = {
    /** 能不能存真透明。false 的必须先铺底色（修旧壳 B3「透明 PNG→JPG 变黑」） */
    alpha: boolean;
    /** 有损：质量滑杆才有意义 */
    lossy: boolean;
    /** 必须是正方形的容器（ICO） */
    square?: boolean;
    /** 多档容器：一次要编好几张 */
    multi?: boolean;
    label: string;
};

export const FMT_INFO: Record<Fmt, FmtInfo> = {
    png: { alpha: true, lossy: false, label: 'PNG' },
    jpeg: { alpha: false, lossy: true, label: 'JPG' },
    webp: { alpha: true, lossy: true, label: 'WebP' },
    bmp: { alpha: false, lossy: false, label: 'BMP' },
    ico: { alpha: true, lossy: false, square: true, multi: true, label: 'ICO' },
    pdf: { alpha: false, lossy: true, label: 'PDF' }
};

/** 扩展名 → 格式。不认识返回 null（调用方给用户看能选什么） */
export function extToFmt(ext: string): Fmt | null {
    const e = String(ext || '').toLowerCase().replace(/^\./, '');
    if (e === 'png') return 'png';
    if (e === 'jpg' || e === 'jpeg') return 'jpeg';
    if (e === 'webp') return 'webp';
    if (e === 'bmp') return 'bmp';
    if (e === 'ico') return 'ico';
    if (e === 'pdf') return 'pdf';
    return null;
}

export function fmtToExt(fmt: Fmt): string {
    return fmt === 'jpeg' ? 'jpg' : fmt;
}

/** 这个格式必须先铺底色吗（JPG / BMP / PDF 没有 alpha） */
export function needsBackdrop(fmt: Fmt): boolean {
    const i = FMT_INFO[fmt];
    return !!i && !i.alpha;
}

/* ------------------------------------------------------------------ *
 * 体积
 * ------------------------------------------------------------------ */

/** KB 是 1024 还是 1000？上传限制多数按 1024（Windows 资源管理器、论坛都按 KB=1024），
 *  所以这里用 1024，并在面板文案里写「≤N KB」。 */
export function kbToBytes(kb: number): number {
    const n = Number(kb);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.round(n) * 1024;
}

/**
 * 目标体积的容差判定。
 *
 * 方案验收写「目标体积 ±5%」，但**小于目标**不该算错 —— 用户要的是「不超过 N KB」，
 * 抓到 3.8% 比 5% 更好，没有理由罚它。所以判据是「不超过上限，且不低于下限」：
 *   - 上限：target * (1 + tol)
 *   - 下限：target * (1 - tol*2)
 * 为什么要下限：二分一旦崩，最常见的结果是质量掉到 1、体积只剩上限的 20%，
 * 图上全是块。没有下限就「过」了，而用户看到的是一张烂图。
 */
export function withinTarget(bytes: number, target: number, tol = 0.05): { ok: boolean; why: string; ratio: number } {
    if (!target) return { ok: true, why: '未设上限', ratio: 1 };
    const ratio = bytes / target;
    const hi = 1 + tol;
    const lo = 1 - tol * 2;
    if (ratio > hi) return { ok: false, why: `超上限 ${(ratio * 100).toFixed(1)}%（≤${(hi * 100).toFixed(0)}%）`, ratio };
    if (ratio < lo) return { ok: false, why: `只有目标的 ${(ratio * 100).toFixed(1)}%（质量掉太多，<${(lo * 100).toFixed(0)}%）`, ratio };
    return { ok: true, why: `${(ratio * 100).toFixed(1)}%`, ratio };
}

/**
 * 从一张小样本的编码字节外推整张的体积。
 *
 * 用法：把图缩到 1/4 边长（1/16 像素）编一次，再按像素数放大。
 * 为什么不是线性：JPEG 的字节里有一部分是固定开销（头、量化表、霍夫曼表 ≈ 0.5–1KB）
 * 和「低频结构」的成本，缩小时这部分不跟着缩小，所以直接乘 16 会**高估**。
 * 实测（photo24, q=92, 1/4 边长样本）：线性外推 9.8MB，实际 9.2MB（+6.5%）；
 * 用幂 0.92 外推 9.3MB（+1%）。
 *
 * 但幂次不是物理常数，它是经验值：图越「平」（大片天空、纯色底），
 * 缩小后细节损失越多，外推越容易低估。所以：
 *   - 返回值只用来**显示「约」**，和做二分的**起点**；
 *   - 真正的判定永远看编码后的实际字节（编完再判，超了就降质量重来）。
 * 这条边界不写清楚，下一个人一定会拿估算值当结果去判验收。
 */
export function estimateFromSample(sampleBytes: number, samplePx: number, fullPx: number, lossy: boolean): number {
    if (!(samplePx > 0) || !(fullPx > 0) || !(sampleBytes > 0)) return 0;
    if (fullPx <= samplePx) return Math.round(sampleBytes);
    /* BMP/PNG 的体积由像素数与内容共同决定；BMP 有精确公式（见 bmp.ts），
       PNG 的压缩率与内容强相关，外推没有意义 —— 这里只对幂次给 1（线性），
       调用方对无损失的格式应该直接用公式或干脆不显示估算。 */
    const pow = lossy ? 0.92 : 1;
    return Math.round(sampleBytes * Math.pow(fullPx / samplePx, pow));
}

/* ------------------------------------------------------------------ *
 * 命名：批量导出的输出路径
 * ------------------------------------------------------------------ */

/** 归一化成一个可比较的键：Windows 大小写不敏感，斜杠两种都认 */
export function pathKey(p: string): string {
    return String(p || '').replace(/[\\/]+/g, '\\').toLowerCase();
}

/**
 * 找一个没被用的名字：`a.png` → `a (2).png` → `a (3).png`…
 *
 * 回调收到的是**候选文件名**（原始大小写），不是小写 key —— 因为调用方要去
 * stat 这个路径，某些网络盘 / 同步目录是区分大小写的，用小写 key 去查会查不到，
 * 于是「看着空、写进去发现有人」。
 *
 * 与 names.ts 的 suggestion 是同一套规则（`name (N).ext`），但**不共用代码**：
 * names.ts 那套是「改名」，冲突要报给用户确认；这里是「导出」，冲突要自动让开 ——
 * 语义不同（自动 vs 询问），共用会把两边的失败路径缠在一起。
 * 上限 999：再往上说明目录里已经乱了，报错比继续找更有用。
 */
export function freeName(stem: string, ext: string, isFree: (name: string) => boolean): { name: string; n: number } {
    const base = String(stem || 'image');
    const e = ext.startsWith('.') ? ext : '.' + ext;
    if (isFree(base + e)) return { name: base + e, n: 1 };
    for (let n = 2; n <= 999; n++) {
        const nm = `${base} (${n})${e}`;
        if (isFree(nm)) return { name: nm, n };
    }
    throw new Error(`目录里已有 ${base} 的 999 个同名文件，换个名字或换个目录`);
}

export type ExportPlan = {
    src: string;
    path: string;
    name: string;
    /** 因为撞车改过名（界面要提示「已改名为 a (2).png」） */
    renamed: boolean;
    /** 会让源文件被覆盖 —— 只有显式勾选才允许，默认一律 false */
    overwritesSource: boolean;
};

export type PlanCtx = {
    dir: string;
    ext: string;
    exists: (full: string) => boolean;
    /** 允许覆盖源文件（用户在面板上勾了「覆盖原文件」并确认过备份） */
    allowOverwriteSource?: boolean;
};

/**
 * 给一批源文件安排输出路径。
 *
 * 三条硬规则：
 *   ① **默认绝不覆盖源文件**。同一个目录、同一个格式另存（「另存为 PNG」却选了 PNG），
 *      stem 与 ext 都和源相同 —— 那就必须改名成 `a (2).png`，无论用户有没有勾覆盖。
 *      勾了覆盖是「替换原图」，那是另一条路（先备份到回收站），不走这个函数。
 *   ② **同批内互不撞车**。批量导出 20 张到同一目录，如果都叫 `output.png`，
 *      第 2 张开始就全撞上了；taken 集合要在循环里累积。
 *   ③ 大小写不敏感。`A.PNG` 与 `a.png` 在 Windows 上是同一个文件，
 *      用 === 比较会漏掉这种，然后在写入时才炸（而且是「另一个文件被覆盖」）。
 */
export function planExports(sources: Array<{ path: string; stem: string }>, ctx: PlanCtx): ExportPlan[] {
    const dir = (ctx.dir || '').replace(/[\\/]+$/, '');
    const ext = ctx.ext.startsWith('.') ? ctx.ext : '.' + ctx.ext;
    const used = new Set<string>();
    const allow = !!ctx.allowOverwriteSource;
    const out: ExportPlan[] = [];
    for (const s of sources) {
        const srcKey = pathKey(s.path);
        const join = (name: string) => (dir ? dir + '\\' + name : name);
        const isFree = (name: string) => {
            const full = join(name);
            const key = pathKey(full);
            if (used.has(key)) return false;
            /* 与源同一路径：允许覆盖时放行（那条路会先备份到回收站，
               由主进程处理，不走这里的命名让位）；否则必须让开 */
            if (key === srcKey) return allow;
            /* 其余一律查实际文件。pathKey 已小写，所以 `A.PNG` 与 `a.png`
               在这里都是同一个 key，不会漏 */
            return !(ctx.exists && ctx.exists(full));
        };
        const pick = freeName(s.stem, ext, isFree);
        const full = join(pick.name);
        used.add(pathKey(full));
        out.push({
            src: s.path,
            path: full,
            name: pick.name,
            renamed: pick.n > 1,
            overwritesSource: pathKey(full) === srcKey
        });
    }
    return out;
}

/**
 * 源文件保护的最后一道闸：渲染层算好路径、主进程真的要写之前再比一次。
 *
 * 为什么要两道：路径是渲染层拼的（它知道用户选了哪个目录），主进程只收到一个字符串。
 * 「绝不覆盖源文件」这种承诺不能只靠渲染层自觉 —— 一个手滑的拼字符串就破了。
 * 主进程拿到 src 与 dest，用同一个 pathKey 再判一次，代价是两次字符串操作。
 */
export function isSourcePath(src: string, dest: string): boolean {
    return !!src && !!dest && pathKey(src) === pathKey(dest);
}

/**
 * 导出耗时的实测中位（秒），用于「约 N 秒」的静态预期（P1-73 / P1-63）。
 *
 * 数据来源：`tools/probe-export-timing.cjs` 在**本机**上按「格式 × 像素档」各跑 3 次取中位，
 * 结果是 `docs/export-timing-2026-12-02.json`（24MP: jpg 0.27 / png 0.99 / webp 1.05；
 * 48MP: jpg 0.48 / png 2.17 / webp 2.42）。
 *
 * 为什么是常量表而不是「量一次存起来」：
 *   估算要在**导出开始前**给出（否则用户已经等完了才看到「约 2 秒」）。
 *   运行中量到的只能是上一次的耗时，而上次的图与这次未必同尺寸。
 *
 * 为什么只覆盖三种：BMP/ICO/PDF 走的是不同容器（PDF 还要套页），
 * 没有实测数据就不给估算 —— 缺数据时**不显示**，不拿相近格式糊一个数。
 */
const EXPORT_SEC_24MP = { jpeg: 0.27, png: 0.99, webp: 1.05 } as const;
const EXPORT_SEC_48MP = { jpeg: 0.48, png: 2.17, webp: 2.42 } as const;

/**
 * 估算一次导出的墙钟秒数（已含 1.2 的安全系数）。
 *
 * 插值方式：24MP 以下按 24MP 的实测值等比缩放（编码耗时与像素数近似线性）；
 * 24–48MP 在两点之间线性插值；超过 48MP 沿 48MP 的斜率外推。
 * 返回 0 表示**没有这把尺**（格式不在表里 / 尺寸不合法），调用方据此不显示提示。
 */
export function exportEstimateSec(w: number, h: number, fmt: Fmt): number {
    const mp = (Number(w) || 0) * (Number(h) || 0) / 1e6;
    if (!(mp > 0)) return 0;
    if (fmt !== 'jpeg' && fmt !== 'png' && fmt !== 'webp') return 0;
    const a = EXPORT_SEC_24MP[fmt];
    const b = EXPORT_SEC_48MP[fmt];
    const base = mp <= 24 ? a * (mp / 24) : a + (b - a) * ((mp - 24) / 24);
    return base * 1.2;
}
