/* 裁剪形状 —— 一份路径，两处用
 *
 * 为什么只造 SVG path 字符串、不各自造几何：
 *   预览用 `new Path2D(d)` 画，导出用同一个 `d` 拼一段 SVG 交给 librsvg 打蒙版。
 *   两处各自算顶点必然有一天错开半像素 —— 那就是「预览是圆的、导出是缺角的」。
 *
 * 坐标：所有形状都在**裁剪框的内接矩形**里，0..1 归一化，y 向下（和 canvas 一致）。
 * 「圆」是**填满裁剪框的椭圆**：方框里就是正圆，拉宽了就是椭圆 —— 2026-12-05 用户口径
 * （「圆形保留名字，渲染用椭圆规则，可自由拉伸」）。以前圆是内切圆并强制 1:1，
 * 于是「圆 → 菱形」之后那个 1:1 还赖着，看起来像「点了形状没反应」。
 */

export type CropShape = 'rect' | 'circle' | 'ellipse' | 'triangle' | 'pentagon' | 'diamond';

export interface ShapeDef {
  id: CropShape;
  label: string;
  hint: string;
}

/* 只留三种（2026-12-05 R2 裁剪 5）：自定义（矩形框）/ 圆形 / 菱形。
   三角、五角撤掉；「椭圆」并入「圆形」（圆不再锁 1:1，圆与椭圆本来就是同一个东西）。
   菱形按用户要求复原 —— 商品图角标、证件照底色常用。 */
export const CROP_SHAPES: ShapeDef[] = [
  { id: 'rect', label: '自定义', hint: '常规裁剪：整块方形都留下（框可以随意拖，双击框边加顶点）' },
  { id: 'circle', label: '圆形', hint: '填满裁剪框的椭圆：方框里是正圆，拉宽就是椭圆；形状之外透明' },
  { id: 'diamond', label: '菱形', hint: '填满裁剪框的菱形（四个顶点落在四条边中点上）；形状之外透明' }
];

/** 归一化顶点（0..1）；圆/椭圆是曲线，返回 null */
export function shapePoints(shape: CropShape): Array<[number, number]> | null {
  switch (shape) {
    case 'triangle':
      return [[0.5, 0], [1, 1], [0, 1]];
    case 'pentagon': {
      const out: Array<[number, number]> = [];
      for (let i = 0; i < 5; i++) {
        /* 从正上方起、顺时针：-90° 是第一颗顶点，五等分一圈 */
        const a = -Math.PI / 2 + (i * Math.PI * 2) / 5;
        out.push([0.5 + Math.cos(a) * 0.5, 0.5 + Math.sin(a) * 0.5]);
      }
      return out;
    }
    case 'diamond':
      return [[0.5, 0], [1, 0.5], [0.5, 1], [0, 0.5]];
    default:
      return null;
  }
}

/** 保留 3 位小数：路径字符串要塞进 SVG，也不该带 17 位浮点尾巴 */
const n = (v: number): string => {
  const r = Math.round(v * 1000) / 1000;
  return Number.isInteger(r) ? String(r) : r.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
};

/**
 * 形状在 w×h 里的 SVG path。`rect` 也给一条（整块），调用方不必特判。
 *
 * 圆的弧用相对命令 `a r,r 0 1,0 2r,0`：两段半圆拼整圆，
 * 比四条贝塞尔短，也不会因为控制点算错而在四个象限上出现小鼓包。
 */
export function shapeSvgPath(shape: CropShape, w: number, h: number): string {
  const W = Math.max(1, w);
  const H = Math.max(1, h);
  if (shape === 'circle' || shape === 'ellipse') {
    /* 两个 id 画同一个东西：填满 w×h 的椭圆（旧 ellipse 的规则）。
       圆不再取 min(w,h) —— 那会让「圆形」在长方形框里变成两侧留白的内切圆，
       与用户点「圆形」的预期（铺满取景框）不符。 */
    const rx = W / 2;
    const ry = H / 2;
    const cx = W / 2;
    const cy = H / 2;
    return `M ${n(cx - rx)} ${n(cy)}`
      + ` a ${n(rx)} ${n(ry)} 0 1 0 ${n(rx * 2)} 0`
      + ` a ${n(rx)} ${n(ry)} 0 1 0 ${n(-rx * 2)} 0 Z`;
  }
  if (shape === 'rect') return `M 0 0 H ${n(W)} V ${n(H)} H 0 Z`;
  const pts = shapePoints(shape);
  if (!pts) return `M 0 0 H ${n(W)} V ${n(H)} H 0 Z`;
  return pts.map(([x, y], i) => `${i ? 'L' : 'M'} ${n(x * W)} ${n(y * H)}`).join(' ') + ' Z';
}

/** 渲染层用：Path2D（命中/绘制都拿它）。环境没有 Path2D 时返回 null，调用方退回矩形 */
export function shapePath(shape: CropShape, w: number, h: number): Path2D | null {
  try {
    return new Path2D(shapeSvgPath(shape, w, h));
  } catch {
    return null;
  }
}
