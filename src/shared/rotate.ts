/* 旋转几何：纯函数，渲染层与门禁共用
 *
 * 与 geo.ts 的分工：geo 管「框」，这里管「整张图怎么转、转完多大」。
 * 两件事都要算「输出尺寸」，但答案不同：裁剪由框决定，旋转由角度决定。
 * 混在一起写过一次（旧壳 131 行，尺寸与像素两处各算一遍），结果是
 * 「预览说 3000×4000、应用完变成 3001×4001」——面板与应用各错半像素。
 *
 * 坐标约定（三句话，写死在这里，别再各处理解一遍）：
 *   1. 角度以**顺时针为正**（屏幕上看到的顺时针），单位度，步进 0.1；
 *      范围 −180~180，−180 与 180 等价，统一归一成 180。
 *   2. 旋转围绕**文档中心**。输出尺寸是外接矩形（arbitrary 角要 ceil）。
 *   3. 镜像在**旋转之后**、于输出空间做（h = 左右翻，v = 上下翻）。
 *      这样「先转 90 再左右翻」和按钮点击顺序无关，只由状态决定。
 *
 * 为什么 outSize 对直角要特判，不能统一用 cos/sin：
 *   90° 时 Math.cos(Math.PI/2) = 6.1e-17，乘上 8000 得 4.9e-13，ceil 一下就多 1 像素。
 *   而「90° 旋转宽高必须精确互换」是这条功能的底线（用户拿它排版）。
 */

export interface Size { w: number; h: number }
export interface Point { x: number; y: number }
export interface Rect { x: number; y: number; w: number; h: number }

/** 镜像：none / h（左右翻）/ v（上下翻）/ hv（都翻，等价 180 旋转） */
export type Mirror = 'none' | 'h' | 'v' | 'hv';

/**
 * 输出档位（2026-11-30 加，F5 收尾的「自动裁边 + 输出三档」）。
 *
 *   out    外接矩形 —— 内容全留，四个角是透明区（默认，改动前的唯一行为）
 *   inset  内接矩形 —— 把透明角裁掉，面积最大，比例由角度决定
 *   ratio  指定比例 —— 在内接的基础上按给定宽高比裁（1:1、4:3、原比例…）
 *
 * 为什么是三个而不是两个：「裁掉角」和「裁成方图」是两件事，用户会同时要。
 * 旧壳只有一个「自动裁掉透明角」勾选框，选完方图还得去裁剪里再来一次 —— 两次重采样。
 */
export type CropMode = 'out' | 'inset' | 'ratio';

export interface Transform { angle: number; mirror: Mirror }

/** 角度步进。滑杆、数字框、方向键、吸附全部用它，不许各处写 0.1 */
export const STEP = 0.1;
export const MIN_ANGLE = -180;
export const MAX_ANGLE = 180;

const EPS = 1e-9;

/** 归一化：量化到 0.1、绕回 (−180, 180]、−180 记作 180、−0 记作 0。非有限数 → 0
 *
 * 「绕回」而不是「夹住」：面板上的「转 180°」是在当前角度上 +180，
 * 90 + 180 = 270 应该等于 −90；夹成 180 会让用户点了半天原地不动。
 * 用户手输超范围是另一条路（parseAngle 明确拒绝），两者不共用同一个动作。
 */
export function normAngle(a: number): number {
  if (typeof a !== 'number' || !isFinite(a)) return 0;
  /* 用「十分之一度」的整数做归一化，不要用 q % 360 那套：
      -12.3 % 360 + 360 - 360 会得到 -12.300000000000011，
     数字框里就会显示这个尾巴，用户以为程序算错了。
      整数域里 -123 → +3477 → -123，除了最后一次 ÷10 没有别的舍入。 */
  const t = Math.round(a * 10);
  let u = ((t % 3600) + 3600) % 3600;   // 0..3599
  if (u > 1800) u -= 3600;              // -1799..1800（−180 与 180 都落在 1800）
  return u === 0 ? 0 : u / 10;
}

/** 是否直角（0/±90/180），带 1e-6 容差（浮点输入不要求逐位相等） */
export function isRight(angle: number): boolean {
  const q = normAngle(angle);
  const m = Math.abs(q) % 90;
  return m < 1e-6 || m > 90 - 1e-6;
}

/** 顺时针 90° 的圈数 0..3。只在 isRight 时有意义；非直角返回 null，不猜 */
export function turnsOf(angle: number): 0 | 1 | 2 | 3 | null {
  if (!isRight(angle)) return null;
  const q = normAngle(angle);
  const t = ((Math.round(q / 90) % 4) + 4) % 4;
  return t as 0 | 1 | 2 | 3;
}

/**
 * 解析用户输入的角度。
 *
 * 旧壳 B8：负角度输不进去 —— 输入框是 type=number 且 min=0。这里不吃那套：
 * 全角负号、度号、空格都收，但**超范围要明确拒绝**（返回 null），
 * 不许像旧壳那样悄悄夹成 0（用户以为转了，其实没转）。
 */
export function parseAngle(text: string): number | null {
  const s = String(text == null ? '' : text)
    .replace(/[\u2212\u2013\u2014]/g, '-')   // − – — → -
    .replace(/[°度\s]/g, '')
    .replace(/[，,]/g, '.');
  if (!s) return null;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)) return null;
  const n = Number(s);
  if (!isFinite(n)) return null;
  if (n < MIN_ANGLE - EPS || n > MAX_ANGLE + EPS) return null;
  return normAngle(n);
}

/** 角度读数文案：保留 1 位小数，整数不显示 .0；负号用 ASCII（表格里对齐好看） */
export function fmtAngle(a: number): string {
  const q = normAngle(a);
  return (Number.isInteger(q) ? String(q) : q.toFixed(1)) + '°';
}

/**
 * 旋转后的文档尺寸（外接矩形）。
 * 直角：精确互换；任意角：ceil(w·|cos| + h·|sin|)。
 */
export function outSize(doc: Size, angle: number): Size {
  const q = normAngle(angle);
  const t = turnsOf(q);
  if (t !== null) return t % 2 === 1 ? { w: doc.h, h: doc.w } : { w: doc.w, h: doc.h };
  const r = (q * Math.PI) / 180;
  const c = Math.abs(Math.cos(r));
  const s = Math.abs(Math.sin(r));
  /* 四舍五入（不是 ceil），2026-12-04：导出走 sharp/libvips，它的 rotate 输出尺寸
     用的是 round —— 256×192 转 4° 实测 269×209，而 ceil 会给 269×210。
     两边差 1px 的后果不只是「报告尺寸对不上」：裁剪 op 的 rect 若贴满高度，
     extract 就会因为超出 1 行而整条导出失败（extract_area: bad extract area）。
     减 1e-6 再 round：30° 时 3999.9999999 落在 4000，不是 3999。 */
  return {
    w: Math.max(1, Math.round(doc.w * c + doc.h * s - 1e-6)),
    h: Math.max(1, Math.round(doc.w * s + doc.h * c - 1e-6))
  };
}

/**
 * 文档内一点 → 输出坐标。
 * 直角走整数路径（turnsOf），保证 8000×6000 转 90° 之后四角落在整数像素上；
 * 任意角走标准旋转矩阵（y 向下，正角 = 屏幕顺时针）。
 */
export function transformPoint(p: Point, doc: Size, angle: number): Point {
  const q = normAngle(angle);
  const out = outSize(doc, q);
  const t = turnsOf(q);
  const dx = p.x - doc.w / 2;
  const dy = p.y - doc.h / 2;
  let X: number;
  let Y: number;
  if (t === 0) { X = dx; Y = dy; }
  else if (t === 1) { X = -dy; Y = dx; }
  else if (t === 2) { X = -dx; Y = -dy; }
  else if (t === 3) { X = dy; Y = -dx; }
  else {
    const r = (q * Math.PI) / 180;
    const c = Math.cos(r);
    const s = Math.sin(r);
    X = dx * c - dy * s;
    Y = dx * s + dy * c;
  }
  return { x: X + out.w / 2, y: Y + out.h / 2 };
}

/**
 * 四角在输出空间的坐标，顺序 TL → TR → BR → BL。
 * 预览用它画外接轮廓、显示「四角透明区」；门禁用它验证 90° 后角点确实换位。
 */
export function quad(doc: Size, angle: number): Point[] {
  return [
    transformPoint({ x: 0, y: 0 }, doc, angle),
    transformPoint({ x: doc.w, y: 0 }, doc, angle),
    transformPoint({ x: doc.w, y: doc.h }, doc, angle),
    transformPoint({ x: 0, y: doc.h }, doc, angle)
  ];
}

/** 一个矩形随图旋转后的外接矩形（裁剪框/标注坐标跟着走时用）。结果夹在输出尺寸内 */
export function mapRect(r: Rect, doc: Size, angle: number): Rect {
  const out = outSize(doc, angle);
  const pts = [
    transformPoint({ x: r.x, y: r.y }, doc, angle),
    transformPoint({ x: r.x + r.w, y: r.y }, doc, angle),
    transformPoint({ x: r.x + r.w, y: r.y + r.h }, doc, angle),
    transformPoint({ x: r.x, y: r.y + r.h }, doc, angle)
  ];
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const x0 = Math.max(0, Math.min(...xs));
  const y0 = Math.max(0, Math.min(...ys));
  const x1 = Math.min(out.w, Math.max(...xs));
  const y1 = Math.min(out.h, Math.max(...ys));
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

/**
 * 最大内接矩形（同中心、轴对齐）——「自动裁掉透明角」用的就是它。
 *
 * 为什么不是「保持原图比例」：90° 时外接矩形是 h×w，和原图比例相反，
 * 硬套原比例会得到 0 宽。用户要的是「把没内容的角裁掉」，不是「保持构图」。
 *
 * 解法：中心矩形半宽 X、半高 Y 在图像坐标系里是 (X·c+Y·s, X·s+Y·c)，
 * 约束 ≤ (w/2, h/2)。两条线性约束下最大化 X·Y —— 最优在交点或某条边的驻点。
 * 直角直接返回整幅（没有透明角）。
 */
export function inscribed(doc: Size, angle: number): Rect {
  const q = normAngle(angle);
  const out = outSize(doc, q);
  const t = turnsOf(q);
  if (t !== null) return { x: 0, y: 0, w: out.w, h: out.h };

  /* 对称性：180−a 与 a 的透明角一样大，先折到 0..90 */
  let a = ((q % 180) + 180) % 180;
  if (a > 90) a = 180 - a;
  const c = Math.cos((a * Math.PI) / 180);
  const s = Math.sin((a * Math.PI) / 180);
  const W0 = doc.w / 2;
  const H0 = doc.h / 2;

  let best = { x: 0, y: 0, area: -1 };
  const push = (X: number, Y: number): void => {
    if (!(X > 0 && Y > 0) || !isFinite(X) || !isFinite(Y)) return;
    if (c * X + s * Y > W0 + 1e-6) return;
    if (s * X + c * Y > H0 + 1e-6) return;
    const area = X * Y;
    if (area > best.area) best = { x: X, y: Y, area };
  };

  const den = c * c - s * s;
  if (Math.abs(den) > 1e-6) {
    push((W0 * c - H0 * s) / den, (H0 * c - W0 * s) / den);
  } else {
    /* 45°（正方形）与 90° 邻域：两条约束平行，最优在 X=Y，取更紧的那条 */
    const k = Math.min(W0, H0) / (c + s);
    push(k, k);
  }
  /* 两条约束边上的驻点：max X·Y 分别落在半宽一半的位置 */
  if (c > 1e-9) {
    push(W0 / (2 * c), W0 / (2 * s || 1e-9));
    push(H0 / (2 * s || 1e-9), H0 / (2 * c));
  }

  if (best.area <= 0) return { x: 0, y: 0, w: 1, h: 1 };
  const w = Math.max(1, Math.floor(2 * best.x));
  const h = Math.max(1, Math.floor(2 * best.y));
  return { x: Math.round((out.w - w) / 2), y: Math.round((out.h - h) / 2), w, h };
}

/**
 * 最大内接「指定比例」矩形（同中心、轴对齐）。
 *
 * 与 inscribed 的关系：inscribed 是「比例自由、面积最大」，这条是「比例锁死、面积最大」。
 * 两者都不是「先内接再裁成比例」—— 那样会白丢一圈能用的像素：
 * 半宽 X = ρ·Y 代进同一个约束组（旋转回图像坐标系后要落在 w×h 内），
 * 两条约束各自给 Y 一个上界，取更紧的那个就完了。
 *
 * 直角为什么单独走：90° 时输出是 h×w，整幅都是内容，
 * 用图像的 w/h 去套约束会得到「比整幅还小」的框（约束是给任意角准备的）。
 * 那条路上输出本身就是可裁的整幅，直接在输出上按比例取居中框即可。
 *
 * 与 inscribed 一样：结果用 floor 收敛、再居中 —— 宁可少 1px 也不越界，
 * 越界 1px 会被主进程的 extract 判成非法（clampRect 之后尺寸又对不上面板读数）。
 */
export function inscribedRatio(doc: Size, angle: number, ratio: number): Rect {
  const q = normAngle(angle);
  const out = outSize(doc, q);
  const rho = ratio > 0 && isFinite(ratio) ? ratio : doc.w / Math.max(1, doc.h);
  const t = turnsOf(q);
  if (t !== null) {
    const w = Math.max(1, Math.floor(Math.min(out.w, out.h * rho)));
    const h = Math.max(1, Math.floor(w / rho));
    return { x: Math.round((out.w - w) / 2), y: Math.round((out.h - h) / 2), w, h };
  }

  let a = ((q % 180) + 180) % 180;
  if (a > 90) a = 180 - a;
  const c = Math.cos((a * Math.PI) / 180);
  const s = Math.sin((a * Math.PI) / 180);
  const W0 = doc.w / 2;
  const H0 = doc.h / 2;
  const Y = Math.min(W0 / (c * rho + s), H0 / (s * rho + c));
  if (!(Y > 0) || !isFinite(Y)) return { x: 0, y: 0, w: 1, h: 1 };

  const w = Math.max(1, Math.floor(2 * rho * Y));
  const h = Math.max(1, Math.floor(2 * Y));
  return { x: Math.round((out.w - w) / 2), y: Math.round((out.h - h) / 2), w, h };
}

/**
 * 输出档位 → 裁剪矩形。`null` 表示不裁（外接）。
 *
 * 唯一的出口：预览（renderToCanvas）与导出（op.rect）都从这里取，
 * 免得「预览按 4:3 裁了、存出来是内接」这种两处各算一遍的老毛病。
 */
export function outRect(doc: Size, angle: number, mode: CropMode, ratio: number | null): Rect | null {
  if (mode === 'out') return null;
  /* ratio 档下 null **不是**「没选比例」，而是「原比例」这个选项本身：
     文档自己的宽高比同样是锁死的比例，只是值由文档给。
     写成「null 就退回比例自由的内接」会把用户选的「原比例」悄悄变成「随便裁」。 */
  if (mode === 'ratio') return inscribedRatio(doc, angle, ratio !== null && ratio > 0 ? ratio : 0);
  return inscribed(doc, angle);
}

/** 镜像一点（在输出空间做）。h = 左右翻，v = 上下翻 */
export function mirrorPoint(p: Point, out: Size, m: Mirror): Point {
  const hx = m === 'h' || m === 'hv';
  const vy = m === 'v' || m === 'hv';
  return { x: hx ? out.w - p.x : p.x, y: vy ? out.h - p.y : p.y };
}

/** 镜像一个矩形（宽度不变，只换位置） */
export function mirrorRect(r: Rect, out: Size, m: Mirror): Rect {
  const hx = m === 'h' || m === 'hv';
  const vy = m === 'v' || m === 'hv';
  return {
    x: hx ? out.w - r.x - r.w : r.x,
    y: vy ? out.h - r.y - r.h : r.y,
    w: r.w,
    h: r.h
  };
}

/** 无操作？角度 0 且无镜像 —— 「应用」按钮要据此禁用，不许产生空历史 */
export function isIdentity(angle: number, mirror: Mirror): boolean {
  return normAngle(angle) === 0 && mirror === 'none';
}

/** 把输出尺寸按比例装进视口（等比、居中、留 pad）。返回 null = 视口太小 */
export function fitView(out: Size, box: Size, pad = 16): { scale: number; tx: number; ty: number } | null {
  const aw = box.w - pad * 2;
  const ah = box.h - pad * 2;
  if (!(aw > 0 && ah > 0) || !(out.w > 0 && out.h > 0)) return null;
  const scale = Math.min(aw / out.w, ah / out.h);
  return { scale, tx: (box.w - out.w * scale) / 2, ty: (box.h - out.h * scale) / 2 };
}
