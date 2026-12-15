/* 文字水印：参数、几何与 SVG 生成
 *
 * 为什么单独一份纯函数：预览在渲染层用 canvas 画，导出在主进程用 librsvg 画。
 * 两边只要各写一套边距/旋转/平铺，就会出现「预览在左下、导出偏出去半行」。
 * 这里只算**图像像素坐标**，调用方自己乘缩放比。
 *
 * 文字宽度不在这里量：Node 侧没有 canvas，字体度量也不该在纯函数里做。
 * 渲染层用 canvas 量出「宽度 / 字号」的比值（textRatio），主进程用同一个比值
 * 生成 SVG 的 textLength。两边字形宽度因此一致。
 *
 * 起位置有两种模式：
 *   自定义（pos 为九宫格之一）—— 边距 = 短边百分比；
 *   平铺（pos = 'tile'）—— 间距/行距 = 短边百分比，整幅按网格重复。
 */
'use strict';

export type WatermarkPos = 'tile' | 'nw' | 'n' | 'ne' | 'w' | 'c' | 'e' | 'sw' | 's' | 'se';
export type WatermarkCustomPos = Exclude<WatermarkPos, 'tile'>;

export interface Watermark {
    on: boolean;
    text: string;
    /** 字号 = 画面短边的百分比（1..30） */
    size: number;
    /** 0..100 */
    opacity: number;
    color: string;
    /** -90..90 度，顺时针为正 */
    angle: number;
    /** 'tile' = 平铺；其余为自定义九宫格 */
    pos: WatermarkPos;
    /** 边距 = 画面短边的百分比（0..20），只在自定义模式使用 */
    margin: number;
    /** 平铺横向间距 = 画面短边的百分比（0..40） */
    gapX: number;
    /** 平铺纵向间距（行距）= 画面短边的百分比（0..40） */
    gapY: number;
}

export const WM_FONT = '"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif';

/** 自定义模式的九宫格。平铺不进这个表（UI 用单独的模式选择）。 */
export const WM_POS: Array<{ id: WatermarkCustomPos; name: string }> = [
    { id: 'nw', name: '左上' }, { id: 'n', name: '上中' }, { id: 'ne', name: '右上' },
    { id: 'w', name: '左中' }, { id: 'c', name: '居中' }, { id: 'e', name: '右中' },
    { id: 'sw', name: '左下' }, { id: 's', name: '下中' }, { id: 'se', name: '右下' }
];

export const DEFAULT_WM: Watermark = {
    on: false,
    text: '水印',
    size: 6,
    opacity: 55,
    color: '#ffffff',
    angle: 0,
    pos: 'se',
    margin: 4,
    gapX: 14,
    gapY: 14
};

const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n));

export function sanitizeWatermark(v: unknown): Watermark {
    const o = (v && typeof v === 'object') ? v as Record<string, unknown> : {};
    const text = String(o.text == null ? DEFAULT_WM.text : o.text)
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .slice(0, 120);
    const pos = String(o.pos || DEFAULT_WM.pos) as WatermarkPos;
    return {
        on: !!o.on,
        text,
        size: clamp(Number(o.size) || DEFAULT_WM.size, 1, 30),
        opacity: clamp(Number(o.opacity) || DEFAULT_WM.opacity, 0, 100),
        color: /^#[0-9a-f]{6}$/i.test(String(o.color || '')) ? String(o.color) : DEFAULT_WM.color,
        angle: clamp(Number(o.angle) || 0, -90, 90),
        pos: pos === 'tile' || WM_POS.some((p) => p.id === pos) ? pos : DEFAULT_WM.pos,
        margin: clamp(Number(o.margin) || 0, 0, 20),
        gapX: clamp(Number(o.gapX) || 0, 0, 40),
        gapY: clamp(Number(o.gapY) || 0, 0, 40)
    };
}

export interface WmLayout {
    /** 图像像素 */
    fontPx: number;
    textW: number;
    textH: number;
    /** 文字中心（图像像素）；平铺时是第一格的中心 */
    cx: number;
    cy: number;
    angle: number;
    /** 旋转后的外接框半宽/半高 */
    hw: number;
    hh: number;
}

/** 文字在画面里的一次落点。平铺会有多个。 */
export interface WmPlacement {
    cx: number;
    cy: number;
}

export interface WmPlan {
    fontPx: number;
    textW: number;
    textH: number;
    angle: number;
    hw: number;
    hh: number;
    /** 按绘制顺序排好的落点；自定义模式只有一个 */
    points: WmPlacement[];
}

const MIN_TILE_CELL_FONT = 6;

function metricsOf(wm: Watermark, outW: number, outH: number, textRatio: number):
{ W: number; H: number; fontPx: number; textW: number; textH: number; hw: number; hh: number } {
    const W = Math.max(1, Math.round(outW));
    const H = Math.max(1, Math.round(outH));
    const short = Math.min(W, H);
    const fontPx = Math.max(1, Math.round(short * wm.size / 100));
    const ratio = Number(textRatio) > 0 ? Number(textRatio) : 0.6;
    const textW = Math.max(1, fontPx * ratio);
    const textH = fontPx;
    const rad = wm.angle * Math.PI / 180;
    const c = Math.abs(Math.cos(rad));
    const s = Math.abs(Math.sin(rad));
    /* 外接框之外再留一点字面余量：rotate + text-anchor=middle 时，字形的上下伸部
       和抗锯齿边会探出几何框；贴着 W/H 夹取会让右下角看起来被裁掉。 */
    const pad = Math.max(2, fontPx * 0.12);
    const hw = (textW * c + textH * s) / 2 + pad;
    const hh = (textW * s + textH * c) / 2 + pad;
    return { W, H, fontPx, textW, textH, hw, hh };
}

/**
 * 自定义模式的位置：在 outW×outH 画面里按九宫格 + 边距定位。
 *
 * textRatio = 文字宽度 / 字号（渲染层用 canvas 量）。给了 0 时按 0.6 估，
 * 只用于「没量到」的兜底，正常导出一定带真实值。
 *
 * 旋转后按**外接框**夹在画面内：只夹文字中心不够 —— 45° 时半行字会伸出画外。
 */
export function watermarkLayout(wmIn: unknown, outW: number, outH: number, textRatio: number): WmLayout {
    const wm = sanitizeWatermark(wmIn);
    const m = metricsOf(wm, outW, outH, textRatio);
    const margin = Math.min(m.W, m.H) * wm.margin / 100;
    const left = wm.pos === 'nw' || wm.pos === 'w' || wm.pos === 'sw';
    const right = wm.pos === 'ne' || wm.pos === 'e' || wm.pos === 'se';
    const top = wm.pos === 'nw' || wm.pos === 'n' || wm.pos === 'ne';
    const bottom = wm.pos === 'sw' || wm.pos === 's' || wm.pos === 'se';
    let cx = left ? margin + m.textW / 2 : right ? m.W - margin - m.textW / 2 : m.W / 2;
    let cy = top ? margin + m.textH / 2 : bottom ? m.H - margin - m.textH / 2 : m.H / 2;
    /* 画面比水印外接框还小时，只能居中；否则夹到 [hw, W-hw] */
    cx = m.W >= m.hw * 2 ? Math.max(m.hw, Math.min(m.W - m.hw, cx)) : m.W / 2;
    cy = m.H >= m.hh * 2 ? Math.max(m.hh, Math.min(m.H - m.hh, cy)) : m.H / 2;
    return { fontPx: m.fontPx, textW: m.textW, textH: m.textH, cx, cy, angle: wm.angle, hw: m.hw, hh: m.hh };
}

/**
 * 平铺：按「文字外接框 + 间距」切成网格，整幅铺满，且整体在画面里居中。
 *
 * 为什么用外接框而不是文字框：带角度时按文字框铺，斜着的字会在行列之间互相压住。
 * 网格比画面多铺一圈，保证四边角落也有字，不会出现「边上空一条」。
 */
function tilePlan(wm: Watermark, outW: number, outH: number, textRatio: number): WmPlan {
    /* 平铺字号要按网格能放下多少字来收：字号太大 + 间距太小会重叠成一团墨。
       这里把字号上限压到「短边 1/6」，再保证单元格至少能容下外接框。 */
    const m = metricsOf(wm, outW, outH, textRatio);
    const short = Math.min(m.W, m.H);
    const fontPx = Math.max(MIN_TILE_CELL_FONT, Math.min(m.fontPx, Math.round(short / 8)));
    const ratio = Number(textRatio) > 0 ? Number(textRatio) : 0.6;
    const textW = Math.max(1, fontPx * ratio);
    const textH = fontPx;
    const rad = wm.angle * Math.PI / 180;
    const c = Math.abs(Math.cos(rad));
    const s = Math.abs(Math.sin(rad));
    const pad = Math.max(2, fontPx * 0.12);
    const hw = (textW * c + textH * s) / 2 + pad;
    const hh = (textW * s + textH * c) / 2 + pad;
    const gapX = short * wm.gapX / 100;
    const gapY = short * wm.gapY / 100;
    /* 单元格至少比外接框大 1px；否则字会叠在一起，导出看起来像污点 */
    const cellW = Math.max(hw * 2 + 1, hw * 2 + gapX);
    const cellH = Math.max(hh * 2 + 1, hh * 2 + gapY);
    const cols = Math.max(1, Math.ceil(m.W / cellW) + 2);
    const rows = Math.max(1, Math.ceil(m.H / cellH) + 2);
    const x0 = m.W / 2 - (cols - 1) * cellW / 2;
    const y0 = m.H / 2 - (rows - 1) * cellH / 2;
    const points: WmPlacement[] = [];
    for (let r = 0; r < rows; r += 1) {
        for (let col = 0; col < cols; col += 1) {
            points.push({ cx: x0 + col * cellW, cy: y0 + r * cellH });
        }
    }
    return { fontPx, textW, textH, angle: wm.angle, hw, hh, points };
}

/** 统一的绘制计划：自定义返回一个点，平铺返回整幅网格。 */
export function watermarkPlan(wmIn: unknown, outW: number, outH: number, textRatio: number): WmPlan {
    const wm = sanitizeWatermark(wmIn);
    if (wm.pos === 'tile') return tilePlan(wm, outW, outH, textRatio);
    const L = watermarkLayout(wm, outW, outH, textRatio);
    return {
        fontPx: L.fontPx,
        textW: L.textW,
        textH: L.textH,
        angle: L.angle,
        hw: L.hw,
        hh: L.hh,
        points: [{ cx: L.cx, cy: L.cy }]
    };
}
