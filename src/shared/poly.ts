/* 任意形状裁剪 —— 多边形几何（纯函数，无 DOM、无状态）
 *
 * 为什么单独一个文件：命中、拖动、缩放、合并这几件事都要被门禁直接测
 * （tools/gate.js 的 crop/poly-* 一组），如果塞进 crop.ts 就只能靠真实鼠标事件验，
 * 一次几十秒，跑两遍就没人跑了。这里的每个函数都是「进 → 出」，没有闭包状态。
 *
 * 坐标：全部是**文档坐标**（1×）。归一化只发生在两处：交给导出层、交给 Path2D ——
 * 两处都用 `normalized()` 的同一份结果，所以「预览是多边形、导出是方框」不可能发生。
 */

export interface Pt { x: number; y: number }

export interface Box { x: number; y: number; w: number; h: number }

/** 外接矩形。空数组返回 null（调用方据此保留旧框） */
export function boxOf(pts: Pt[]): Box | null {
  if (!pts.length) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const p of pts) {
    if (p.x < x0) x0 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.x > x1) x1 = p.x;
    if (p.y > y1) y1 = p.y;
  }
  if (!Number.isFinite(x0) || !Number.isFinite(y0)) return null;
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

/** 顶点 → 相对外接框的 0..1 归一化坐标（导出与蒙版都用这一份） */
export function normalized(pts: Pt[], box: Box): Array<[number, number]> {
  return pts.map((p) => [
    Math.min(1, Math.max(0, (p.x - box.x) / box.w)),
    Math.min(1, Math.max(0, (p.y - box.y) / box.h))
  ]);
}

/** 归一化坐标 → SVG path 字符串（w×h 是输出像素） */
export function svgPathOf(norm: Array<[number, number]>, w: number, h: number): string {
  if (norm.length < 3) return `M 0 0 H ${w} V ${h} H 0 Z`;
  const n = (v: number): string => {
    const r = Math.round(v * 1000) / 1000;
    return Number.isInteger(r) ? String(r) : r.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
  };
  return norm
    .map(([x, y], i) => `${i ? 'L' : 'M'} ${n(x * w)} ${n(y * h)}`)
    .join(' ') + ' Z';
}

/** 归一化坐标 → Path2D（预览用）。环境没有 Path2D 时返回 null，调用方退回矩形 */
export function pathOf(norm: Array<[number, number]>, w: number, h: number): Path2D | null {
  try {
    return new Path2D(svgPathOf(norm, w, h));
  } catch {
    return null;
  }
}

/** 从矩形起手：四个角，顺时针。这是「双击外线」后看到的初始手柄 */
export function fromBox(box: Box): Pt[] {
  return [
    { x: box.x, y: box.y },
    { x: box.x + box.w, y: box.y },
    { x: box.x + box.w, y: box.y + box.h },
    { x: box.x, y: box.y + box.h }
  ];
}

/** 两个顶点之间插入一个（双击边线）。t 是 0..1 的位置 */
export function insertAt(pts: Pt[], i: number, t: number): Pt[] {
  const a = pts[i];
  const b = pts[(i + 1) % pts.length];
  if (!a || !b) return pts;
  const k = Math.min(0.95, Math.max(0.05, t));
  const mid = { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
  const out = pts.slice();
  out.splice(i + 1, 0, mid);
  return out;
}

const len = (x: number, y: number): number => Math.hypot(x, y);

/** 点到线段的距离 + 投影参数 t */
export function distToSeg(p: Pt, a: Pt, b: Pt): { d: number; t: number } {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const L2 = vx * vx + vy * vy;
  if (L2 < 1e-9) return { d: len(p.x - a.x, p.y - a.y), t: 0 };
  let t = ((p.x - a.x) * vx + (p.y - a.y) * vy) / L2;
  t = Math.min(1, Math.max(0, t));
  return { d: len(p.x - (a.x + vx * t), p.y - (a.y + vy * t)), t };
}

/** 顶点外侧那个「半包裹」缩放手柄的中心。
 *  方向取两条邻边的**外**角平分线：p-prev 与 p-next 相加指向多边形内部（凸多边形），
 *  取反再归一化就是外面。凹角也能用 —— 它只是把手柄放到顶点背向内部的一侧。 */
export function ringCenter(pts: Pt[], i: number, dist: number): Pt {
  const n = pts.length;
  const p = pts[i];
  const a = pts[(i - 1 + n) % n];
  const b = pts[(i + 1) % n];
  const la = Math.max(1e-6, len(p.x - a.x, p.y - a.y));
  const lb = Math.max(1e-6, len(p.x - b.x, p.y - b.y));
  const ox = (p.x - a.x) / la;
  const oy = (p.y - a.y) / la;
  const px = (p.x - b.x) / lb;
  const py = (p.y - b.y) / lb;
  let dx = ox + px;
  let dy = oy + py;
  const L = len(dx, dy);
  if (L < 1e-6) {
    /* 180° 的直线顶点：退化成「垂直于边」的方向，不要返回 NaN */
    dx = -oy; dy = ox;
  } else {
    dx /= L; dy /= L;
  }
  /* (p-a) 与 (p-b) 都是「从顶点射向邻点」的反向，加起来正好指向多边形**外侧**：
     矩形左上角 (0,0)、a=(0,h)、b=(w,0) → (0,-1)+(-1,0) = 左上。所以是 p + dir。 */
  return { x: p.x + dx * dist, y: p.y + dy * dist };
}

export type PolyHit =
  | { kind: 'vertex'; i: number }
  | { kind: 'ring'; i: number }
  | { kind: 'edge'; i: number; t: number }
  | { kind: 'inside' }
  | 'out';

/** 命中：顶点 > 缩放手柄 > 边 > 内部。
 *  顺序不能反 —— 缩放手柄在顶点外侧，先判顶点能把「想拖顶点却抓到环」的概率降到最低。 */
export function hitPoly(pts: Pt[], p: Pt, tol: number, ring: number): PolyHit {
  const n = pts.length;
  if (n < 3) return 'out';
  for (let i = 0; i < n; i++) {
    if (len(p.x - pts[i].x, p.y - pts[i].y) <= tol) return { kind: 'vertex', i };
  }
  for (let i = 0; i < n; i++) {
    const c = ringCenter(pts, i, ring);
    if (len(p.x - c.x, p.y - c.y) <= tol) return { kind: 'ring', i };
  }
  let best: { i: number; t: number; d: number } | null = null;
  for (let i = 0; i < n; i++) {
    const r = distToSeg(p, pts[i], pts[(i + 1) % n]);
    if (r.d <= tol && (!best || r.d < best.d)) best = { i, t: r.t, d: r.d };
  }
  if (best) return { kind: 'edge', i: best.i, t: best.t };
  return insidePoly(pts, p) ? { kind: 'inside' } : 'out';
}

/** 射线法。自交多边形会得到「奇偶填充」的答案 —— 和 canvas 的 evenodd 一致，够了 */
export function insidePoly(pts: Pt[], p: Pt): boolean {
  let c = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i];
    const b = pts[j];
    if ((a.y > p.y) !== (b.y > p.y)) {
      const x = a.x + ((p.y - a.y) / (b.y - a.y)) * (b.x - a.x);
      if (p.x < x) c = !c;
    }
  }
  return c;
}

/** 拖顶点：只动一个点，夹在文档内 */
export function moveVertex(pts: Pt[], i: number, dx: number, dy: number, box?: { w: number; h: number }): Pt[] {
  const out = pts.slice();
  const p = out[i];
  if (!p) return pts;
  out[i] = {
    x: Math.min(Math.max(0, p.x + dx), box ? box.w : Infinity),
    y: Math.min(Math.max(0, p.y + dy), box ? box.h : Infinity)
  };
  return out;
}

/** 拖整条边：两个端点沿**边的法线**一起走。
 *  为什么不沿指针自由平移：那样拖一条边会把它拉斜，用户想「把这条边往里推」却得到一个
 *  斜边 —— 旧壳的「拖动线条」就是自由平移，这是用户报「拖不动/拖歪了」的来源。 */
export function slideEdge(pts: Pt[], i: number, dx: number, dy: number, box?: { w: number; h: number }): Pt[] {
  const n = pts.length;
  const a = pts[i];
  const b = pts[(i + 1) % n];
  if (!a || !b) return pts;
  const ex = b.x - a.x;
  const ey = b.y - a.y;
  const L = len(ex, ey);
  if (L < 1e-6) return pts;
  /* 法线 = 边向量转 90°。位移只取它在法线上的投影 */
  const nx = -ey / L;
  const ny = ex / L;
  const d = dx * nx + dy * ny;
  const out = pts.slice();
  const shift = (p: Pt): Pt => ({
    x: Math.min(Math.max(0, p.x + nx * d), box ? box.w : Infinity),
    y: Math.min(Math.max(0, p.y + ny * d), box ? box.h : Infinity)
  });
  out[i] = shift(a);
  out[(i + 1) % n] = shift(b);
  return out;
}

/** 按比例缩放（缩放手柄）。factor 由「指针到中心的距离 / 抓取时到中心的距离」给出 */
export function scaleAbout(pts: Pt[], c: Pt, f: number): Pt[] {
  const k = Math.min(8, Math.max(0.05, f));
  return pts.map((p) => ({ x: c.x + (p.x - c.x) * k, y: c.y + (p.y - c.y) * k }));
}

/** 顶点合并：两个手柄靠得比 tol 还近就并成一个（用户原话「手柄重合时会自动合并」）。
 *  少于 3 个顶点就不合并 —— 三角形是能裁剪的最小形状，退化成两点等于把图裁没了。 */
export function mergeNear(pts: Pt[], tol: number): Pt[] {
  if (pts.length <= 3) return pts;
  const out: Pt[] = [];
  for (const p of pts) {
    if (out.some((q) => len(q.x - p.x, q.y - p.y) <= tol)) continue;
    out.push(p);
  }
  /* 首尾也可能撞在一起（顺时针走一圈回到起点） */
  while (out.length > 3 && len(out[0].x - out[out.length - 1].x, out[0].y - out[out.length - 1].y) <= tol) {
    out.pop();
  }
  return out;
}
