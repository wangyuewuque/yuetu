/**
 * 标注：场景模型与几何（唯一实现）
 *
 * 这一层只做纯函数，不碰 canvas、不碰 DOM、不碰 sharp —— 三条理由：
 *   1. tools/f6-spec.js 能直接 require build/shared/annot.cjs 跑几百条，
 *      不用起 Electron（F5 的教训：判据一慢就没人跑）；
 *   2. 预览（渲染层 canvas）与导出（主进程 librsvg）必须从同一份数学取形状，
 *      否则「预览 3px 的箭头、导出 4px」这种错永远查不出来；
 *   3. 主进程拿到的是渲染层传来的 JSON，必须有一处能**校验**它（sanitizeAnno），
 *      不能让 NaN / 1e9 坐标在下游炸成「导出尺寸不一致」。
 *
 * 坐标系只有一个：**文档坐标**（全分辨率像素，左上原点）。
 * 不存屏幕坐标、不存归一化坐标 —— 预览按 view.scale 变换，导出按 1:1，
 * 两边拿的是同一组数。老壳存视图坐标、再按缩放重采样画笔点集，缩放两次就糊。
 */

export type Pt = { x: number; y: number };
export type Size2 = { w: number; h: number };
export type Box = { x: number; y: number; w: number; h: number };

/**
 * 图元种类。8 种（方案 G4 的口径）：
 *   第一轮：line / arrow / rect / ellipse
 *   第二轮：pen / text / mosaic / highlight
 */
export type AnnoKind = 'line' | 'arrow' | 'rect' | 'ellipse' | 'pen' | 'text' | 'mosaic' | 'highlight';

/** 样式。颜色只用 #rrggbb（不认 rgb()/颜色名：主进程拼 SVG 时不做解析，越简单越不会错） */
export interface AnnoStyle {
  color: string;
  /** 线宽，**文档像素**。所以 4000px 宽的图上 8px 的线看着像 1px —— 这是对的：
   *  标注跟着图走，不跟着屏幕走。要「固定屏幕」的语义是 P1（随图缩放/固定屏幕两种）。 */
  width: number;
  /** 填充不透明度 0..100，只对 rect/ellipse 有意义 */
  alpha: number;
  fill: boolean;
}

interface Base {
  id: string;
  style: AnnoStyle;
  /** 组 id（P1-22 第二轮）。有值 = 与同 gid 的图元成组：点任意一个选中整组，
   *  移动/删除/层级/复制都按组走。解组就是删掉这个字段（不留「空组」这种状态）。
   *  为什么用隐式组而不是嵌套树：场景图是**扁平数组**，导出（SVG）与主进程的
   *  合成都按数组顺序画，嵌套只为了 UI 服务却要让两边都学会走树。 */
  gid?: string;
}

/**
 * 线类：端点就是几何本身。
 *
 * 为什么线**没有**独立 rot：线只有两个端点，旋转就是转端点。
 * 若再存一个 rot，就有两个真相 —— 拖端点后 rot 没跟着改，导出按 rot 画，
 * 预览按端点画，两边立刻不一样。
 */
export interface SegItem extends Base {
  kind: 'line' | 'arrow';
  a: Pt;
  b: Pt;
  /**
   * 箭头是否已经有「显式的尾巴」。
   *
   * 缺省（undefined）按几何关系判定：a 是否已经离开三角背边。普通短箭头的背边
   * 压在 a 上，距离为 0，没有尾巴；拖长后背边先停住，a 继续后退，尾巴连续出现。
   * `false` 表示用户把尾巴收回了背边；`true` 表示用户拖出过尾巴，即使整条箭头
   * 仍很短，也要把杆画出来。
   */
  tail?: boolean;
  /**
   * 用户第一次拖尾巴时锁定的头长。
   *
   * 显式尾巴的杆从 a 拉到三角内部；如果头还跟着整条长度的 0.9 倍继续长，
   * 三角背边会一路追着 a 跑，用户永远拖不回边线，也看不到杆的稳定增长。
   * 拖尾开始时把当时的头长记下来，三角形不再缩放，尾巴长度才等于指针位移。
   */
  tailHead?: number;
}

/**
 * 框类：`box` 是**未旋转**的本地框，`rot` 是绕 box 中心的弧度。
 *
 * 为什么不存「四个旋转后的角」：8 个手柄、缩放、AABB 命中全要反着算，
 * 而「本地框 + 角度」让缩放永远在未旋转坐标系里做 —— 拖右边是改宽度，
 * 不会因为图元转着 30° 就把框拖斜。canvas 的 ctx.rotate 与 SVG 的
 * transform="rotate()" 都能直接吃这个表达。
 */
export interface BoxItem extends Base {
  kind: 'rect' | 'ellipse';
  box: Box;
  rot: number;
}

/**
 * 高亮：半透明的**圆角矩形**，导出用 `mix-blend-mode: multiply`。
 *
 * 为什么是矩形而不是画笔路径：老壳就是矩形（拖一个框盖住一行字），
 * 用户已经这么用。multiply 让黄笔压在深色字上仍然看得见字，
 * 普通 alpha 会把字洗白 —— 这是荧光笔与「半透明色块」的区别。
 * 已实测 librsvg 支持该属性，且语义精确（黄 50% 叠蓝 = 51,102,127）。
 */
export interface HiItem extends Base {
  kind: 'highlight';
  box: Box;
  rot: number;
  /** 圆角半径（文档像素）。老壳取 min(6, 线宽/2)，这里由 style.width 推 */
  radius: number;
}

/**
 * 马赛克：轴对齐矩形 + 格子大小。
 *
 * **为什么没有 rot**：像素化必须在轴对齐的矩形里做（把一块像素缩成 w/cell × h/cell
 * 再放大回来），转了角就只能对旋转后的边界采样，sharp 与 canvas 都没有这么原生的操作。
 * 妥协方案是「文档任意角旋转时退化成 AABB」—— 方向是**宁可多遮**：
 * 遮住隐私比漏遮安全，多遮一圈像素没人会抱怨。
 *
 * 也不进 SVG：librsvg 没有像素化原语，导出时由主进程回原始像素做块平均，
 * 并且**排在标注层之前** —— 马赛克遮的是照片，不是箭头。
 */
export interface MosaicItem extends Base {
  kind: 'mosaic';
  box: Box;
  /** 格子边长（文档像素），3..200。越大越糊 */
  cell: number;
}

/**
 * 文字。
 *
 * `x, y` 是**第一行墨迹的左上**（不是 em 方框顶）—— 老壳定的口径，好处是
 * 选中框与字天然贴合，编辑框提交时不会往下跳一截。
 *
 * `lines / lineW / lw / lh / base / th` 是**派生数据**，由 `layoutText()` 唯一生成。
 * 为什么必须存：librsvg **忽略 `textLength`**（实测 800 与自然宽度一模一样），
 * 而主进程没有 canvas 量不了字宽 —— 若两边各自按自己的度量断行，
 * 中文完全一致（1.0em 精确）但拉丁字母差 <1.5%，边界那一行就会「预览三行、导出四行」。
 * 断行结果跨进程传过去，是唯一能保证行数一致的办法。
 *
 * 不变量：改 text / px / maxW / align 中的任何一个，都必须重新 `layoutText`。
 * sanitizeAnno 会**重算** lw/th/lh 的合理性（但不重排：主进程没有度量）。
 */
export interface TextItem extends Base {
  kind: 'text';
  x: number;
  y: number;
  text: string;
  /** 字号（文档像素），8..1000 */
  px: number;
  align: 'left' | 'center' | 'right';
  /** 自动折行宽度（文档像素）。0 = 不折行，框宽随内容走 */
  maxW: number;
  /** 描边颜色 '' = 无描边；描边画在填充之下（先 stroke 后 fill，和老壳一致） */
  stroke: string;
  strokeW: number;
  /** 底色 '' = 无底色 */
  bg: string;
  /**
   * 绕文字块中心的旋转。方案写的是「文字只缩放不旋转」，那是**老壳的限制**
   * （它的选中框是按未旋转的墨迹算的），这里场景图本来就是「本地框 + 角度」，
   * 支持旋转不多一行代码，而竖构图照片上的竖排标注是真需求。
   */
  rot: number;
  /* ---- 派生（layoutText 生成） ---- */
  lines: string[];
  lineW: number[];
  /** 最宽行宽 */
  lw: number;
  /** 行高 = px × 1.18（老壳口径，改它两边都会跟着变） */
  lh: number;
  /** 第一行的墨迹 ascent：第 i 行基线 = y + base + i × lh */
  base: number;
  /** 墨迹总高 */
  th: number;
  /**
   * 分段属性（富文本）。`undefined` = 纯文本（整条一个颜色、统一字重）——
   * 老场景、以及「一次都没加粗/变色」的新文字都是这个状态，导出走原来的
   * 单条 `<text>`，一个字都不会变。
   */
  seg?: TextSeg[];
  /** 每行的分段与行内 x（派生，由 layoutText 生成）。纯文本时每行一段 */
  spans?: TextSpan[][];
  /**
   * 字体族（2026-12-09）。缺省 = 内置 FONT_STACK。
   * 只存族名，导出 SVG 的 `font-family` 与画布 `ctx.font` 读同一个值 ——
   * 存完整 fallback 串会让两边的回退顺序不一致。
   */
  font?: string;
  /** 行高倍数（缺省 1.18）。改了它 `lh` 跟着变，折行与手柄都按新行高走 */
  lhMul?: number;
  /** 字距（文档像素，缺省 0）。绘制、度量、导出三处读同一个数 */
  ls?: number;
  /** 编辑/选中框的文档尺寸（2026-12-12）。只活在内存里：
   *  透明 textarea 的实宽由“最长行 + 0.6em”决定，空文本只有 0.4em；
   *  选中框必须与编辑框同宽，否则刚点下去右边框离光标很远。 */
  editW?: number;
  editH?: number;
  /** 编辑框在文字左侧的等宽留白（文档像素）。框 = x - editPadX .. x + 文字宽 + editPadX */
  editPadX?: number;
}

/**
 * 画笔：一串点（文档坐标）。
 *
 * **不存视图坐标、不按缩放重采样** —— 那是老壳的做法（方案 1386 行写的），
 * 缩两次就糊。点就是文档像素，预览时乘 k、导出时 1:1，两边同一组数。
 *
 * 也没有 rot：点是几何本身，旋转就是转每个点（和线的理由一样）。
 */
export interface PenItem extends Base {
  kind: 'pen';
  pts: Pt[];
}

export type AnnoItem = SegItem | BoxItem | HiItem | MosaicItem | TextItem | PenItem;

/* ---------------- 富文本（P1-22 第三轮） ---------------- */

/**
 * 文字里的一段。`t` 拼起来**必须等于** `TextItem.text` —— `text` 仍是权威
 * （截断、空文字判断、老场景兼容全都读它），seg 只是它的属性视图。
 *
 * `c` 为空串 = 用 `style.color`（跟随文字默认色）；否则是 #rrggbb。
 * 为什么不用 `style.color` 之外的稀疏结构：导出侧（librsvg）只有 fill，
 * 而预览侧要按段 setFillStyle，两边都直接读这个字段最不容易走样。
 */
export interface TextSeg {
  t: string;
  b: boolean;
  c: string;
  /** 斜体。缺省/undefined = 正体，老场景不用迁移 */
  i?: boolean;
}

/** 排版产物：一行里的若干段。`x` 是相对**行首**的起点（文档像素） */
export interface TextSpan {
  t: string;
  x: number;
  b: boolean;
  c: string;
  i?: boolean;
}

/** 一条文字最多几段。超了整份退回纯文本（不半用） */
export const MAX_SEGS = 200;


/** 文档像素下的最小边长。再小就选不中也点不着，而且手柄会挤成一坨 */
export const MIN_SIZE = 4;
/** 线宽的合法范围（文档像素）。上限 100 是老壳的口径，保持不变 */
export const MIN_W = 1;
export const MAX_W = 100;
/** 一次导出的图元上限。防「渲染层被改坏后传 10 万个矩形」把主进程拖死 */
export const MAX_ITEMS = 5000;
/** 字号范围（方案 P0：8–1000） */
export const MIN_PX = 8;
export const MAX_PX = 1000;
/** 马赛克格子边长范围（文档像素） */
export const MIN_CELL = 3;
export const MAX_CELL = 200;
/** 行高倍数。改它预览与导出会一起变，但**场景里的 lh 是存下来的**，旧对象不受影响 */
export const LINE_H = 1.18;
/** 单个画笔最多多少点。10 万点的折线 SVG 会拖慢 librsvg，而人手腕一次画不出这么多 */
export const MAX_POINTS = 20000;
/** 单条文字的字符上限（防「粘贴一整本书」把 layoutText 变成 O(n²)） */
export const MAX_TEXT = 4000;

const HEX6 = /^#[0-9a-f]{6}$/i;
/** 空串表示「没有」（无描边/无底色），和非法值区分开 */
function hexOrEmpty(v: unknown): string {
  return typeof v === 'string' && HEX6.test(v) ? v.toLowerCase() : '';
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function isSeg(it: AnnoItem): it is SegItem {
  return it.kind === 'line' || it.kind === 'arrow';
}

export function isPen(it: AnnoItem): it is PenItem {
  return it.kind === 'pen';
}

export function isText(it: AnnoItem): it is TextItem {
  return it.kind === 'text';
}

export function isMosaic(it: AnnoItem): it is MosaicItem {
  return it.kind === 'mosaic';
}

/** 有 `box` 的（矩形/椭圆/高亮/马赛克）。它们的命中、缩放、包围盒同一条路 */
export function isBoxed(it: AnnoItem): it is BoxItem | HiItem | MosaicItem {
  return it.kind === 'rect' || it.kind === 'ellipse' || it.kind === 'highlight' || it.kind === 'mosaic';
}

/** 有独立 `rot` 的。马赛克刻意不在里面（像素化只能在轴对齐矩形里做） */
export function isRotatable(it: AnnoItem): it is BoxItem | HiItem {
  return it.kind === 'rect' || it.kind === 'ellipse' || it.kind === 'highlight';
}

/**
 * 图元的**未旋转本地框**（文档坐标）。
 *
 * 六种图元统一走这一个函数，后面所有几何（中心、包围盒、手柄、缩放）
 * 都从它出发 —— 少一条分支就少一处「某类图元的框和别的类不一样」。
 * 文字返回 `{x, y, lw, th}`：`x,y` 是墨迹左上，所以它就是块的真实边界。
 */
export function boxOf(it: AnnoItem): Box {
  if (isBoxed(it)) return it.box;
  if (isText(it)) return { x: it.x, y: it.y, w: it.lw, h: it.th };
  if (isPen(it)) {
    const b = penBox(it.pts);
    return b || { x: 0, y: 0, w: MIN_SIZE, h: MIN_SIZE };
  }
  // 线段
  return {
    x: Math.min(it.a.x, it.b.x),
    y: Math.min(it.a.y, it.b.y),
    w: Math.abs(it.b.x - it.a.x),
    h: Math.abs(it.b.y - it.a.y)
  };
}

/** 图元绕自身中心的旋转角。马赛克与线类恒为 0（前者像素化要求轴对齐，后者转的是端点） */
export function frameBoxOf(it: AnnoItem): Box {
  if (isText(it) && it.editW && it.editW > 0) {
    const pad = it.editPadX || 0;
    /* 有字时按墨迹四周**等距**留白：文字离上/下/左/右四边的距离都等于 pad
       （2026-12-12 第2条）。以前高度直接用 textarea 的行高、顶边又贴着 it.y，
       于是上方只剩半行 leading、下方多出一截，看起来字被顶在框的上半部。
       空文字仍用 textarea 的真实高度：此时没有墨迹可量，光标要留在框心。 */
    if (it.text.length > 0) {
      return { x: it.x - pad, y: it.y - pad, w: it.editW, h: it.th + pad * 2 };
    }
    return { x: it.x - pad, y: it.y, w: it.editW, h: it.editH || it.th };
  }
  return boxOf(it);
}

/** 文字排版变了以后，把选中/编辑共用的框重新贴回墨迹（等宽留白） */
export function syncTextFrame(it: TextItem): void {
  const b = boxOf(it);
  /* 2026-12-12 六条复测：输入框的左右留白与编辑期 textarea 用同一把尺（0.18em），
     不能沿用旧字号的 pad，否则调大字号后框还是按小字号的边距长。 */
  const pad = Math.max(2, it.px * 0.18);
  it.editPadX = pad;
  it.editW = b.w + pad * 2;
  /* 高度跟着 textarea 的「行高 × 行数」；只取字形 th 会把选中框做成贴字的一条，
     拖角时与真实输入框不一致（用户第 3 条）。 */
  const lines = Math.max(1, it.lines && it.lines.length ? it.lines.length : 1);
  it.editH = Math.max(b.h, it.px * (it.lhMul && it.lhMul > 0 ? it.lhMul : 1.18) * lines);
}

export function rotOf(it: AnnoItem): number {
  if (isRotatable(it)) return it.rot;
  if (isText(it)) return it.rot;
  return 0;
}

/** 中心点：线段用两点中点，其余用框中心 */
export function centerOf(it: AnnoItem): Pt {
  if (isSeg(it)) return { x: (it.a.x + it.b.x) / 2, y: (it.a.y + it.b.y) / 2 };
  const b = boxOf(it);
  return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
}

/** 画笔点的 AABB。空点集返回 null（调用方自己决定退化值） */
export function penBox(pts: readonly Pt[]): Box | null {
  if (!pts.length) return null;
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const p of pts) {
    if (p.x < x1) x1 = p.x;
    if (p.x > x2) x2 = p.x;
    if (p.y < y1) y1 = p.y;
    if (p.y > y2) y2 = p.y;
  }
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/**
 * 轴对齐包围盒（含旋转变换）。
 * 有 rot 的要把四个角转一遍再取极值 —— 直接用本地框会在旋转后偏小，
 * 于是命中区、选中框、导出的裁切范围全都偏。
 */
export function bboxOf(it: AnnoItem): Box {
  const b = boxOf(it);
  const rot = rotOf(it);
  if (!rot) return b;
  const c = centerOf(it);
  const co = Math.abs(Math.cos(rot));
  const si = Math.abs(Math.sin(rot));
  const hw = (b.w / 2) * co + (b.h / 2) * si;
  const hh = (b.w / 2) * si + (b.h / 2) * co;
  return { x: c.x - hw, y: c.y - hh, w: hw * 2, h: hh * 2 };
}

/* ---------------- 本地坐标 ↔ 文档坐标 ---------------- */

/** 文档点 → 图元本地坐标（原点在图元中心，未旋转）。框类的缩放与命中都在这一层做 */
export function toLocal(it: AnnoItem, p: Pt): Pt {
  const c = centerOf(it);
  const rot = rotOf(it);
  const dx = p.x - c.x;
  const dy = p.y - c.y;
  const cs = Math.cos(-rot);
  const sn = Math.sin(-rot);
  return { x: dx * cs - dy * sn, y: dx * sn + dy * cs };
}

/* ---------------- 手柄 ---------------- */

export type HandleId = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

/** 手柄的方向向量（-1/0/1）。缩放时它就是「往哪个方向推」 */
export const HANDLES: Array<{ id: HandleId; hx: number; hy: number }> = [
  { id: 'nw', hx: -1, hy: -1 }, { id: 'n', hx: 0, hy: -1 }, { id: 'ne', hx: 1, hy: -1 },
  { id: 'e', hx: 1, hy: 0 }, { id: 'se', hx: 1, hy: 1 }, { id: 's', hx: 0, hy: 1 },
  { id: 'sw', hx: -1, hy: 1 }, { id: 'w', hx: -1, hy: 0 }
];

export interface Handle {
  id: HandleId | 'a' | 'b';
  x: number;
  y: number;
}

/**
 * 手柄位置（文档坐标）。
 * 线类给两个端点（拖哪个只动哪个，可 360° 改方向与长度）；
 * 其余给 8 个，位置在**旋转后**的框上 —— 手柄必须贴着用户看到的那个框。
 */
export function handlesOf(it: AnnoItem): Handle[] {
  if (isSeg(it)) {
    /* 短箭头没有杆时，实际端点 a 藏在三角背后；手柄必须贴三角底边中点，
       否则多选时会出现一颗和实体脱开的圆圈，分不清它属于哪个箭头。 */
    const t = segTailPoint(it);
    return [{ id: 'a', x: t.x, y: t.y }, { id: 'b', x: it.b.x, y: it.b.y }];
  }
  const b = frameBoxOf(it);
  const hw = b.w / 2;
  const hh = b.h / 2;
  /* 文字只给四个顶点（2026-12-09 用户要求）。边中手柄对文字是重复的：
     上下边已经在改字号、左右边改折行宽度，而 8 个点挤在一行小字上，
     单击反而更容易点成「缩放」。线的两端点不变。 */
  const list = isText(it) ? HANDLES.filter((h) => h.hx !== 0 && h.hy !== 0) : HANDLES;
  /* 文字的手柄要贴**编辑框**（frameBoxOf），不是墨迹框（boxOf）。
     以前这里借 toWorld()，而 toWorld() 的旋转中心来自 centerOf()，后者算的是墨迹框中心；
     编辑框比墨迹高时，四个点就会整体上下错位（2026-12-12 第1条）。
     这里直接用 frameBoxOf 的中心做旋转，手柄才真正落在用户看到的框角上。 */
  const c = { x: b.x + hw, y: b.y + hh };
  const rot = rotOf(it);
  const cs = Math.cos(rot);
  const sn = Math.sin(rot);
  return list.map((h) => {
    const qx = h.hx * hw;
    const qy = h.hy * hh;
    return { id: h.id, x: c.x + qx * cs - qy * sn, y: c.y + qx * sn + qy * cs };
  });
}

/** 命中哪个手柄。tol 是文档像素的容差（调用方按屏幕 11px / scale 换算） */
export function hitHandle(it: AnnoItem, p: Pt, tol: number): HandleId | 'a' | 'b' | null {
  const hs = handlesOf(it);
  /* 容差要按图元自身尺寸夹一道，否则小图元的「内部」会被手柄吃光。
   *
   * 实际踩到的：一行 24px 的文字，框只有 96×25，而指针容差是屏幕 11 逻辑像素
   * （dpr 1.25、1:1 缩放下等于 13.75 文档像素）。框中心到上/下手柄只有 12.5px，
   * 于是「单击这条文字」被判成「拖 n 手柄缩放」—— B13（单击进编辑）永远进不去，
   * 用户看到的是文字框突然被拉长。
   *
   * 夹到 min(w,h)/3 之后：96×25 → 8.3，中心 12.5 安全落在内部；
   * 而正常大小的框（100 以上）min(w,h)/3 远大于 13.75，容差不变，手感不动。
   * 这也顺手救了「很小的框完全选不中」——那和第一轮 MIN_SIZE 那条是同一个毛病。
   *
   * 两处例外：
   *   · 线段（isSeg）不夹 —— 它的两个端点就是手柄，容差就是容差。水平线的高度是 0，
   *     一夹就变成 0 容差，端点彻底点不中，那是最糟的结果；
   *   · 下限 3（手柄半径量级）—— 夹到 1px 等于点不中。扁图元的中心本来就贴着手柄，
   *     这是几何事实，不是容差能解决的；留 3px 至少让「拖一下」比「点不着」好。 */
  let lim = Infinity;
  if (!isSeg(it)) {
    const hs0 = hs;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const h of hs0) {
      if (h.x < x0) x0 = h.x;
      if (h.y < y0) y0 = h.y;
      if (h.x > x1) x1 = h.x;
      if (h.y > y1) y1 = h.y;
    }
    lim = Math.min(x1 - x0, y1 - y0) / 3;
  }
  const t = Number.isFinite(lim) ? Math.max(3, Math.min(tol, lim)) : tol;
  for (const h of hs) {
    if (Math.abs(p.x - h.x) <= t && Math.abs(p.y - h.y) <= t) return h.id;
  }
  return null;
}

/* ---------------- 命中 ---------------- */

function distToSeg(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const L = dx * dx + dy * dy;
  let t = L > 0 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / L : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
}

/** 点到折线的最近距离（画笔命中用） */
function distToPolyline(p: Pt, pts: readonly Pt[]): number {
  if (!pts.length) return Infinity;
  if (pts.length === 1) return Math.hypot(p.x - pts[0].x, p.y - pts[0].y);
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const d = distToSeg(p, pts[i - 1], pts[i]);
    if (d < best) best = d;
  }
  return best;
}

/**
 * 点中哪个图元。返回**最后画的那个**（数组顺序即层序，后画的在上面）。
 *
 * 文字/马赛克/高亮的内部仍算命中，方便整块拖动；
 * **矩形和椭圆只命中边线与顶点**：用户要在框内再画一条线/一个箭头，
 * 如果内部也算命中，按下去先选中矩形并开始拖动，新图元根本起不来。
 * 边线判定带宽 = 描边半宽 + tol，保证粗描边和细描边都点得中。
 */
function hitBoxBorder(it: AnnoItem, q: Pt, b: Box, tol: number): boolean {
  const band = Math.max(it.style.width / 2, 1.5) + tol;
  const a = b.w / 2;
  const hh = b.h / 2;
  if (a <= 0 || hh <= 0) return false;
  const ax = Math.abs(q.x);
  const ay = Math.abs(q.y);
  if (ax > a + band || ay > hh + band) return false;
  if (it.kind === 'rect') {
    // 外框以内、且贴着任意一条边：就是边线带（四角自然包含在内）
    return ax >= a - band || ay >= hh - band;
  }
  /* 椭圆：用 48 段折线逼近边界，比「按半径比例缩放」稳 ——
     扁椭圆两端的曲率大，比例法在那里会把离边界很远的点判成命中。 */
  const pts: Pt[] = [];
  for (let i = 0; i <= 48; i++) {
    const t = (i / 48) * Math.PI * 2;
    pts.push({ x: a * Math.cos(t), y: hh * Math.sin(t) });
  }
  return distToPolyline(q, pts) <= band;
}

export function hitTest(items: readonly AnnoItem[], p: Pt, tol: number): number {
  /* 线段/画笔：多条都在容差内时，取**离指针最近**的那条，不是最后画的。
     （2026-12-09 用户报「两条平行线，想选上面那条，点在它上面却选不中，得往上移」：
      原实现从后往前遍历，后画的下线先命中就返回，压住了上线。距离优先才符合直觉。） */
  let best = -1;
  let bestD = Infinity;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (isSeg(it)) {
      const d = distToSeg(p, it.a, it.b);
      if (d <= it.style.width / 2 + tol && d < bestD) { best = i; bestD = d; }
      continue;
    }
    if (isPen(it)) {
      const d = distToPolyline(p, it.pts);
      if (d <= it.style.width / 2 + tol && d < bestD) { best = i; bestD = d; }
      continue;
    }
    if (isText(it)) {
      /* 文字命中的是**可见输入框**，不是墨迹框（2026-12-12 第4条）。
         墨迹四周的 pad 也属于编辑区：点在那里应当是「选中这条文字」，
         不能落空后又新建一个输入框。框中心单独算，空文字的 frame 顶边
         与墨迹顶边并不对称，不能直接复用 centerOf。 */
      const fb = frameBoxOf(it);
      const fc = { x: fb.x + fb.w / 2, y: fb.y + fb.h / 2 };
      const rot = rotOf(it);
      const dx = p.x - fc.x;
      const dy = p.y - fc.y;
      const cs = Math.cos(-rot);
      const sn = Math.sin(-rot);
      const q = { x: dx * cs - dy * sn, y: dx * sn + dy * cs };
      if (Math.abs(q.x) <= fb.w / 2 && Math.abs(q.y) <= fb.h / 2) return i;
      continue;
    }
    const q = toLocal(it, p);
    const b = boxOf(it);
    if (it.kind === 'rect' || it.kind === 'ellipse') {
      if (hitBoxBorder(it, q, b, tol)) return i;
      continue;
    }
    const hw = b.w / 2 + tol;
    const hh = b.h / 2 + tol;
    if (hw <= 0 || hh <= 0) continue;
    if (Math.abs(q.x) <= hw && Math.abs(q.y) <= hh) return i;
  }
  return best;
}

/* ---------------- 编辑 ---------------- */

export function moveBy(it: AnnoItem, dx: number, dy: number): void {
  if (isSeg(it)) {
    it.a = { x: it.a.x + dx, y: it.a.y + dy };
    it.b = { x: it.b.x + dx, y: it.b.y + dy };
    return;
  }
  if (isPen(it)) {
    it.pts = it.pts.map((q) => ({ x: q.x + dx, y: q.y + dy }));
    return;
  }
  if (isText(it)) {
    it.x += dx;
    it.y += dy;
    return;
  }
  it.box = { ...it.box, x: it.box.x + dx, y: it.box.y + dy };
}

export function setEndpoint(it: SegItem, which: 'a' | 'b', p: Pt): void {
  if (which === 'a') it.a = { x: p.x, y: p.y };
  else it.b = { x: p.x, y: p.y };
}

/**
 * 拖手柄得到的新本地框。
 *
 * 口径：**对面不动**。拖右边 → 左边那条边钉住；拖右上角 → 左下角钉住。
 * 做法是在图元的本地坐标系里算（rot 不变，所以世界→本地是一个纯旋转）：
 *   1. 锚点 = 对面角/边在**世界**里的位置（缩放过程中它一动不动）；
 *   2. 把指针相对锚点的位移投影到图元的两条本地轴上，得到新宽高；
 *   3. 新中心 = 锚点 + 本地轴 × 新半宽高。
 *
 * 不翻转：拖过对面就夹在 MIN_SIZE。翻转要同时改 rot（180° 镜像），
 * 而撤销只有一步 —— 用户看到的是「框突然翻了个个儿」，说不清发生了什么。
 */
export function boxFromHandle(b: Box, rot: number, handle: HandleId, p: Pt): Box {
  const h = HANDLES.find((x) => x.id === handle);
  if (!h) return b;
  const c0 = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  const cs = Math.cos(rot);
  const sn = Math.sin(rot);
  // 本地轴（世界方向）
  const ux = { x: cs, y: sn };
  const uy = { x: -sn, y: cs };
  // 锚点（对面），世界坐标
  const ax = c0.x + ux.x * (-h.hx * b.w / 2) + uy.x * (-h.hy * b.h / 2);
  const ay = c0.y + ux.y * (-h.hx * b.w / 2) + uy.y * (-h.hy * b.h / 2);
  // 指针相对锚点，投影到两条本地轴
  const rx = p.x - ax;
  const ry = p.y - ay;
  const su = rx * ux.x + ry * ux.y;
  const sv = rx * uy.x + ry * uy.y;
  let w = b.w;
  let h2 = b.h;
  if (h.hx !== 0) w = Math.max(MIN_SIZE, h.hx * su);
  if (h.hy !== 0) h2 = Math.max(MIN_SIZE, h.hy * sv);
  // 新中心：从锚点沿本地轴走半个宽高
  const cx = ax + ux.x * (h.hx * w / 2) + uy.x * (h.hy * h2 / 2);
  const cy = ay + ux.y * (h.hx * w / 2) + uy.y * (h.hy * h2 / 2);
  return { x: cx - w / 2, y: cy - h2 / 2, w, h: h2 };
}

/** 拖手柄缩放（矩形/椭圆/高亮/马赛克）。文字与画笔各有自己的规则，见下 */
export function resizeTo(it: BoxItem | HiItem | MosaicItem, handle: HandleId, p: Pt): void {
  it.box = boxFromHandle(it.box, rotOf(it), handle, p);
}

/**
 * 拖手柄缩放画笔：按 AABB 的比例把每个点映射过去。
 *
 * 为什么不是「改一个框、点不动」：画笔没有独立的框，框是由点算出来的（penBox）。
 * 所以缩放必须真的动点，否则松手后 penBox 又会把框算回去 —— 手柄跳回原处。
 */
export function resizePen(it: PenItem, handle: HandleId, p: Pt): void {
  const b0 = penBox(it.pts);
  if (!b0) return;
  const b1 = boxFromHandle(b0, 0, handle, p);
  const sx = b0.w > 0 ? b1.w / b0.w : 1;
  const sy = b0.h > 0 ? b1.h / b0.h : 1;
  it.pts = it.pts.map((q) => ({
    x: b1.x + (q.x - b0.x) * sx,
    y: b1.y + (q.y - b0.y) * sy
  }));
}

/** 绕中心旋转（弧度增量）。框类改 rot；线类/画笔把点转过去（它们没有独立 rot） */
export function rotateBy(it: AnnoItem, d: number): void {
  if (!d) return;
  if (isSeg(it)) {
    const c = centerOf(it);
    const r = rotator(c, d);
    it.a = r(it.a);
    it.b = r(it.b);
    return;
  }
  if (isPen(it)) {
    const c = centerOf(it);
    const r = rotator(c, d);
    it.pts = it.pts.map(r);
    return;
  }
  /* 马赛克**不转**：像素化只能在轴对齐矩形里做（见 MosaicItem 的注释）。
     拖旋转把手对它无效，比「转了但导出按 AABB 画」诚实。 */
  if (isMosaic(it)) return;
  it.rot = normRot(it.rot + d);
}

/** 生成一个「绕 pivot 转 d 弧度」的映射函数（几个地方共用，避免各写一遍） */
function rotator(pivot: Pt, d: number): (q: Pt) => Pt {
  const cs = Math.cos(d);
  const sn = Math.sin(d);
  return (q) => ({
    x: pivot.x + (q.x - pivot.x) * cs - (q.y - pivot.y) * sn,
    y: pivot.y + (q.x - pivot.x) * sn + (q.y - pivot.y) * cs
  });
}

/** 把图元的中心移到 c（保持宽高与 rot）。线段/画笔不走这条 */
function moveCenterTo(it: AnnoItem, c: Pt): void {
  const b = boxOf(it);
  if (isText(it)) {
    it.x = c.x - b.w / 2;
    it.y = c.y - b.h / 2;
    return;
  }
  if (isBoxed(it)) {
    it.box = { x: c.x - it.box.w / 2, y: c.y - it.box.h / 2, w: it.box.w, h: it.box.h };
  }
}

/** 归一化到 (-π, π]，别让连转十几次把 rot 攒成 300 弧度（浮点会慢慢抖） */
export function normRot(a: number): number {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r <= -Math.PI) r += Math.PI * 2;
  return r;
}

/**
 * 绕**任意点**旋转（不是绕图元自己的中心）。
 *
 * 为什么需要它：用户在照片上标完了，再点「旋转 90°」。标注必须跟着画面一起转，
 * 而转的是**文档**（绕文档中心），不是每个图元绕自己转。两者差一个平移，
 * 「箭头留在原地、框转了个个儿」就是这么来的。
 *
 * 线类：两端点绕 pivot 转；框类：中心绕 pivot 转 + rot 累加。
 */
export function rotateAbout(it: AnnoItem, pivot: Pt, d: number): void {
  if (!d) return;
  const r = rotator(pivot, d);
  if (isSeg(it)) {
    it.a = r(it.a);
    it.b = r(it.b);
    return;
  }
  if (isPen(it)) {
    it.pts = it.pts.map(r);
    return;
  }
  moveCenterTo(it, r(centerOf(it)));
  /* 马赛克的中心跟着转，但没有 rot —— 之后它的矩形还是轴对齐的（不是原来的四边形）。
     这是有意的退化：宁可让区域变成外接矩形多遮一点。 */
  if (isRotatable(it) || isText(it)) it.rot = normRot(it.rot + d);
}

/** 整场景平移（裁剪后减掉框的左上角就是它）。就地改，不返回新数组 */
export function translateAll(items: AnnoItem[], dx: number, dy: number): void {
  if (!dx && !dy) return;
  for (const it of items) moveBy(it, dx, dy);
}

/**
 * 整场景缩放 + 平移：`p' = (p − origin) × k`（P1-21 的「预设重采样裁剪」用它）。
 *
 * 为什么不能只 translateAll：预设比原图大时（128px 上选 A4），裁剪把文档从
 * 136×192 换成 2480×3508，画面是**被放大**的。标注若只平移，图元会停在左上角，
 * 线宽还是 6 个旧文档像素 —— 缩完等于看不见。旧壳在裁剪前把标注烘进画布，
 * 语义正是「标注跟着图一起放大」，这里用矢量做同一件事。
 *
 * 两个轴分开取 k：rect 是取整的整数矩形，kx 与 ky 会差千分之几。点的 x 用 kx、
 * y 用 ky（取到的像素才对得上），而线宽 / 字号 / 圆角这类**标量**用 sqrt(kx·ky) —
 * 拿单轴的 k 会把圆角与描边拉成椭圆。
 */
export function scaleAll(items: AnnoItem[], kx: number, ky: number, ox = 0, oy = 0): void {
  if (!(kx > 0) || !(ky > 0) || !isFinite(kx) || !isFinite(ky)) return;
  if (kx === 1 && ky === 1 && !ox && !oy) return;
  const ks = Math.sqrt(kx * ky);
  const mp = (p: Pt): Pt => ({ x: (p.x - ox) * kx, y: (p.y - oy) * ky });
  for (const it of items) {
    it.style.width = clamp(it.style.width * ks, MIN_W, MAX_W);
    if (isSeg(it)) {
      it.a = mp(it.a);
      it.b = mp(it.b);
      continue;
    }
    if (isPen(it)) {
      it.pts = it.pts.map(mp);
      continue;
    }
    if (isText(it)) {
      it.x = (it.x - ox) * kx;
      it.y = (it.y - oy) * ky;
      it.px = clamp(it.px * ks, MIN_PX, MAX_PX);
      it.maxW *= kx;
      it.strokeW *= ks;
      /* 派生数据一起缩：导出不重排（librsvg 没有度量），lw/th/base 是唯一的排版真相 */
      it.lw *= kx;
      it.lh *= ks;
      it.base *= ks;
      it.th *= ks;
      it.lineW = it.lineW.map((w) => w * kx);
      continue;
    }
    it.box = {
      x: (it.box.x - ox) * kx,
      y: (it.box.y - oy) * ky,
      w: it.box.w * kx,
      h: it.box.h * ky
    };
    if (isMosaic(it)) {
      it.cell = clamp(it.cell * ks, MIN_CELL, MAX_CELL);
    } else if (it.kind === 'highlight') {
      it.radius *= ks;
    }
  }
}

export interface DocXform {
  /** 旋转角度（度），与旋转工具同一个口径 */
  angle: number;
  mirror: 'none' | 'h' | 'v' | 'hv';
  /** 变换前的文档尺寸 */
  from: Size2;
  /** 变换后的**外接**尺寸（还没裁） */
  to: Size2;
  /** 之后要裁掉的矩形（文档坐标）；没有裁为 null */
  crop?: Box | null;
}

/**
 * 把一个几何变换作用到整个场景上（「先标注、后裁剪/旋转」时用）。
 *
 * 为什么按这个顺序：paintInto 的真实顺序是 translate(中心) → scale(镜像) → rotate(角度)，
 * 所以点的映射必须是「先绕中心镜像，再绕中心旋转，最后平移回输出中心」。
 * 自己另推一遍「先转后镜像」会在 mirror+angle 同时出现时错位 —— 而那是旋转面板
 * 最容易出现的组合（水平翻 + 任意角）。
 *
 * 框类的旋转量：单轴镜像把旋转方向翻过来（θ → −θ），旋转则累加；
 * 双轴镜像（hv）等于转 180°，方向不变。线类不需要这个 —— 端点映射完，方向自然对。
 */
export function applyDocXform(items: AnnoItem[], x: DocXform): void {
  const a = (x.angle * Math.PI) / 180;
  const hx = x.mirror === 'h' || x.mirror === 'hv';
  const vy = x.mirror === 'v' || x.mirror === 'hv';
  const c0 = { x: x.from.w / 2, y: x.from.h / 2 };
  const c1 = { x: x.to.w / 2, y: x.to.h / 2 };
  const cs = Math.cos(a);
  const sn = Math.sin(a);
  const map = (p: Pt): Pt => {
    let vx = p.x - c0.x;
    let vy0 = p.y - c0.y;
    if (hx) vx = -vx;
    if (vy) vy0 = -vy0;
    let qx = vx * cs - vy0 * sn + c1.x;
    let qy = vx * sn + vy0 * cs + c1.y;
    if (x.crop) {
      qx -= x.crop.x;
      qy -= x.crop.y;
    }
    return { x: qx, y: qy };
  };
  for (const it of items) {
    if (isSeg(it)) {
      it.a = map(it.a);
      it.b = map(it.b);
      continue;
    }
    if (isPen(it)) {
      it.pts = it.pts.map(map);
      continue;
    }
    if (isMosaic(it)) {
      /* 马赛克没有 rot，旋转只能落在矩形上：把四个角映射一遍取外接矩形。
         90° 时这正是精确结果（宽高交换），任意角时退化为「多遮一圈」——
         方向仍然是宁可多遮。 */
      const b0 = it.box;
      const cs2: Pt[] = [
        map({ x: b0.x, y: b0.y }),
        map({ x: b0.x + b0.w, y: b0.y }),
        map({ x: b0.x, y: b0.y + b0.h }),
        map({ x: b0.x + b0.w, y: b0.y + b0.h })
      ];
      const xs = cs2.map((q) => q.x);
      const ys = cs2.map((q) => q.y);
      const x1 = Math.min(...xs);
      const y1 = Math.min(...ys);
      it.box = { x: x1, y: y1, w: Math.max(...xs) - x1, h: Math.max(...ys) - y1 };
      continue;
    }
    moveCenterTo(it, map(centerOf(it)));
    if (isRotatable(it) || isText(it)) {
      it.rot = normRot((hx !== vy ? -it.rot : it.rot) + a);
    }
  }
}

/* ---------------- 文字排版 ---------------- */

/** 一次测量的结果。`asc/desc` 是**墨迹**的上下界（不是 em 方框） */
export interface TextMetrics {
  w: number;
  asc: number;
  desc: number;
}

/**
 * 度量函数，由调用方注入。
 *
 * 为什么注入而不是内置：这一层要在两个世界里跑 —— 预览在渲染层有 canvas
 * （`measureText` 真度量），主进程没有。**导出不重排**，它只信任场景里
 * 已经存下的 lines（见 TextItem 的注释）。所以这一层根本不需要度量，
 * 只有「谁在排版」需要 —— 就是渲染层。
 *
 * `bold`（富文本，2026-12-03）：粗体字**宽度不同**，所以度量必须知道字重 ——
 * 用常规字重量粗体段会让后面的段整体左移（每段都有绝对 x，误差不累积，但每段都偏）。
 */
export type Measure = (
  s: string,
  px: number,
  bold?: boolean,
  /** 可选的字体族与字距（2026-12-09）。缺省 = 老行为，判据里的假度量不受影响。
      `i` 是斜体：斜体字形宽度不同，度量必须知道，否则折行点与选区偏。 */
  opt?: { font?: string; ls?: number; i?: boolean }
) => TextMetrics;

/**
 * 切词：拉丁字母/数字连着算一个词（不拆单词），其余每个字符一个词。
 *
 * 为什么按词而不是逐字符：逐字符折行会把 "example" 拆成 "examp" + "le"，
 * 那是排版的最后手段，不是默认行为。中文每字一个 token，本来就能任意断。
 */
function tokensOf(s: string): string[] {
  return s.match(/[A-Za-z0-9\u00c0-\u024f]+|\s+|[^\s]/g) || [''];
}

/** 同上，但带每个 token 在源串里的起点 —— 折行要产出**区间**（富文本按字符查属性） */
function tokensAt(s: string): Array<{ t: string; at: number }> {
  const out: Array<{ t: string; at: number }> = [];
  const re = /[A-Za-z0-9\u00c0-\u024f]+|\s+|[^\s]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    out.push({ t: m[0], at: m.index });
    /* 空匹配会让 exec 原地打转（正则不可能空匹配，但这条守卫花不了什么） */
    if (m[0] === '') re.lastIndex++;
  }
  return out.length ? out : [{ t: '', at: 0 }];
}

/**
 * 折行，产出**字符区间**而不是字符串。
 *
 * 为什么要有它：富文本要知道「这一行覆盖源串的哪一段」才能按字符查出加粗/颜色。
 * 但它必须与 `wrapTo` **逐字符一致**，否则场景里就有两套真相（`lines` 按 wrapTo、
 * `spans` 按 wrapRanges）。所以 `lines` 也改成由区间切片得到，只剩这一份逻辑；
 * 等价性由 `tools/annot-rich-spec.js` 用 300 组随机串对照（wrapTo 仍保留作对照实现）。
 */
function wrapRanges(s: string, px: number, maxW: number, measure: Measure): Array<[number, number]> {
  if (!s) return [[0, 0]];
  if (!(maxW > 0)) return [[0, s.length]];
  const out: Array<[number, number]> = [];
  const trimEnd = (a: number, b: number): number => {
    while (b > a && /\s/.test(s[b - 1])) b--;
    return b;
  };
  let cStart = -1;
  let cEnd = -1;
  let cW = 0;
  for (const { t, at } of tokensAt(s)) {
    const tw = measure(t, px).w;
    if (cStart >= 0 && cW + tw > maxW) {
      out.push([cStart, trimEnd(cStart, cEnd)]);
      if (/^\s+$/.test(t)) {
        cStart = -1;
        cEnd = -1;
        cW = 0;
      } else {
        cStart = at;
        cEnd = at + t.length;
        cW = tw;
      }
      continue;
    }
    /* 一个词本身就超宽：只能逐字符硬拆（与 wrapTo 同一分支） */
    if (cStart < 0 && tw > maxW) {
      let pStart = at;
      let pEnd = at;
      let pW = 0;
      for (const ch of t) {
        const cw = measure(ch, px).w;
        if (pStart < pEnd && pW + cw > maxW) {
          out.push([pStart, pEnd]);
          pStart = pEnd;
          pEnd = pStart + ch.length;
          pW = cw;
        } else {
          pEnd += ch.length;
          pW += cw;
        }
      }
      cStart = pStart;
      cEnd = pEnd;
      cW = pW;
      continue;
    }
    if (cStart < 0) {
      cStart = at;
      cEnd = at + t.length;
      cW = tw;
    } else {
      cEnd = at + t.length;
      cW += tw;
    }
  }
  if (cStart >= 0 && cEnd > cStart) out.push([cStart, trimEnd(cStart, cEnd)]);
  return out.length ? out : [[0, 0]];
}

/** 把一个逻辑段折成若干行。maxW <= 0 表示不折。**保留作 wrapRanges 的对照实现**
 * （导出给 `tools/annot-rich-spec.js`，它拿 300 组随机串逐个对照；不参与产品路径） */
export function wrapTo(s: string, px: number, maxW: number, measure: Measure): string[] {
  if (!s) return [''];
  if (!(maxW > 0)) return [s];
  const out: string[] = [];
  let cur = '';
  let curW = 0;
  for (const tok of tokensOf(s)) {
    const tw = measure(tok, px).w;
    if (cur && curW + tw > maxW) {
      out.push(cur.replace(/\s+$/, ''));
      cur = /^\s+$/.test(tok) ? '' : tok;
      curW = cur ? tw : 0;
      continue;
    }
    /* 一个词本身就超宽（超长英文单词 / 一长串数字）：只能逐字符硬拆。
       这是最后手段 —— 不拆的话它会溢出框外，而且永远不折。 */
    if (!cur && tw > maxW) {
      let piece = '';
      let pieceW = 0;
      for (const ch of tok) {
        const cw = measure(ch, px).w;
        if (piece && pieceW + cw > maxW) {
          out.push(piece);
          piece = ch;
          pieceW = cw;
        } else {
          piece += ch;
          pieceW += cw;
        }
      }
      cur = piece;
      curW = pieceW;
      continue;
    }
    cur += tok;
    curW += tw;
  }
  if (cur) out.push(cur.replace(/\s+$/, ''));
  return out.length ? out : [''];
}

export interface TextLayout {
  lines: string[];
  lineW: number[];
  lw: number;
  lh: number;
  base: number;
  th: number;
  spans: TextSpan[][];
  /** 每一行在原文里的字符区间 [a, b)（2026-12-09 五轮）：画自绘光标要靠它把
   *  textarea 的 selectionStart 映射成「第几行第几列」，折行也算得准。 */
  ranges: Array<[number, number]>;
}

/**
 * 编辑态的**最小屏幕字号**（设备像素，2026-12-09 五轮 1）。
 *
 * 为什么需要：字号是**文档像素**，8px 的字在 24% 缩放下只有 1.9 个设备像素 ——
 * 十几条笔画挤在两个像素里，用户看到的就是「字母全叠在一起」。
 * 正在输入的这一条按「不小于这个设备像素」渲染，字才看得见；
 * 提交后仍按它自己的 px 存（导出、缩放行为都不变）。
 */
export const MIN_EDIT_DEV_PX = 11;

/** 编辑态实际用于排版/绘制的 px：不小于 MIN_EDIT_DEV_PX 个设备像素换算回文档的值。 */
export function editDisplayPx(px: number, k: number): number {
  if (!(k > 0.0001)) return px;
  return Math.max(px, MIN_EDIT_DEV_PX / k);
}

/* ---------------- 分段的纯函数工具（renderer 与判据共用） ---------------- */

/** 分段拼回文本 */
export function segText(segs: TextSeg[]): string {
  return segs.map((s) => s.t).join('');
}

/**
 * 规范化：合并相邻同属性、丢掉空段、把不合法字段夹到合法值。
 * `want` 给了就要求拼出来等于它 —— 不等则返回 `null`（整份退回纯文本，
 * 不许「用一半」：半用的结果是一段文字的颜色和它旁边的字对不上，比没有更糟）。
 */
export function normSegs(raw: unknown, want?: string): TextSeg[] | null {
  if (!Array.isArray(raw)) return null;
  const out: TextSeg[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') return null;
    const o = r as Record<string, unknown>;
    const t = typeof o.t === 'string' ? o.t : '';
    if (!t) continue;
    const b = o.b === true || o.b === 1;
    const c = typeof o.c === 'string' && HEX6.test(o.c) ? o.c.toLowerCase() : '';
    const it = o.i === true || o.i === 1;
    const last = out[out.length - 1];
    if (last && last.b === b && last.c === c && !!last.i === it) last.t += t;
    else out.push({ t, b, c, i: it });
    if (out.length > MAX_SEGS) return null;
  }
  if (!out.length) return null;
  if (want !== undefined && segText(out) !== want) return null;
  return out;
}

/** 第 i 个字符的属性（越界时取最近的一段；空场景返回默认） */
export function segAt(segs: TextSeg[], i: number): { b: boolean; c: string; i: boolean } {
  let at = 0;
  for (const s of segs) {
    if (i < at + s.t.length) return { b: s.b, c: s.c, i: !!s.i };
    at += s.t.length;
  }
  return { b: false, c: '', i: false };
}

/** 取 [a,b) 的后半段并重排属性（保留每段自己的 b/c） */
export function sliceSegs(segs: TextSeg[], a: number, b: number): TextSeg[] {
  const out: TextSeg[] = [];
  let at = 0;
  for (const s of segs) {
    const s0 = at;
    const s1 = at + s.t.length;
    at = s1;
    const lo = Math.max(a, s0);
    const hi = Math.min(b, s1);
    if (hi <= lo) continue;
    const piece = s.t.slice(lo - s0, hi - s0);
    if (piece) out.push({ t: piece, b: s.b, c: s.c, i: s.i });
  }
  return out;
}

/** 给 [a,b) 打属性（b/c 传 undefined 表示不改这一项）。返回新的分段数组 */
export function setSegAttr(segs: TextSeg[], a: number, b: number, attr: { b?: boolean; c?: string; i?: boolean }): TextSeg[] {
  const lo = Math.max(0, Math.min(a, b));
  const hi = Math.max(a, b);
  /* 空区间 = 没改任何东西：直接原样返回，连 i:false 这类归一化字段都不要补。
     调用方（以及判据）拿它比「对象一模一样」时，补字段也算改动。 */
  if (hi <= lo) return segs;
  const head = sliceSegs(segs, 0, lo);
  const mid = sliceSegs(segs, lo, hi).map((s) => ({
    t: s.t,
    b: attr.b === undefined ? s.b : attr.b,
    c: attr.c === undefined ? s.c : attr.c,
    i: attr.i === undefined ? s.i : attr.i
  }));
  const tail = sliceSegs(segs, hi, segText(segs).length);
  return normSegs([...head, ...mid, ...tail]) || segs;
}

/**
 * 编辑框把纯文本改成了 `next`，把分段跟着改过去。
 *
 * 做法是「公共前缀/后缀」：`textarea` 只给得出「改完的整串」，没有编辑器式
 * 的插入/删除事件（除非自己实现一遍撤销栈，不值）。所以：
 *   相同前缀之外、相同后缀之外的那一段 = 被替换掉的内容，按**编辑点**的属性算。
 * 这与主流编辑器的「输入沿用左邻字符的样式」一致，且对粘贴整段也成立。
 */
export function reconcileSegs(segs: TextSeg[], next: string): TextSeg[] {
  const prev = segText(segs);
  if (prev === next) return segs;
  let p = 0;
  const minLen = Math.min(prev.length, next.length);
  while (p < minLen && prev[p] === next[p]) p++;
  let s = 0;
  while (s < minLen - p && prev[prev.length - 1 - s] === next[next.length - 1 - s]) s++;
  const inserted = next.slice(p, next.length - s);
  const attr = prev ? segAt(segs, Math.min(p, prev.length - 1)) : { b: false, c: '', i: false };
  const out = normSegs([
    ...sliceSegs(segs, 0, p),
    ...(inserted ? [{ t: inserted, b: attr.b, c: attr.c, i: attr.i }] : []),
    ...sliceSegs(segs, prev.length - s, prev.length)
  ]);
  /* 后缀匹配把整串吃空这类退化（比如全选替换成同样的字）：退回纯文本，不硬编 */
  return out && segText(out) === next ? out : [{ t: next, b: false, c: '', i: false }];
}

/**
 * 排版：文本 → 行 + 每行宽 + 行高 + 基线 + 墨迹高 + 每行分段。
 *
 * `y` 是**第一行墨迹的顶**（老壳口径）。所以第 i 行的字母基线 = `y + base + i × lh`，
 * 其中 base 取第一行的墨迹 ascent —— 换行的行不会因为字高不同而基线乱跳。
 *
 * 这个函数是 TextItem 里那些派生字段的**唯一来源**。改文字、改字号、改折行宽
 * 都必须重新调它，否则场景里就是两套真相（导出按旧 lines 画，预览按新 text 画）。
 */
export function layoutText(
  text: string,
  px: number,
  maxW: number,
  measure: Measure,
  seg?: TextSeg[],
  /** 2026-12-09：字体/行高倍数/字距。全缺省时与老版本逐字段一致 */
  opt?: { lhMul?: number; ls?: number; font?: string }
): TextLayout {
  const raw = String(text == null ? '' : text).slice(0, MAX_TEXT);
  const segs = seg ? normSegs(seg, raw) : null;
  /* 行 = 区间的切片。区间由 wrapRanges 给（与老的 wrapTo 语义一致，见那边的注释），
     这样「行的边界」与「行内每段的起点」用的是同一份数据，不会各算一套。 */
  const ranges: Array<[number, number]> = [];
  let off = 0;
  for (const p of raw.split('\n')) {
    for (const r of wrapRanges(p, px, maxW, measure)) ranges.push([r[0] + off, r[1] + off]);
    off += p.length + 1;
  }
  const lines = ranges.map(([a, b]) => raw.slice(a, b));
  if (!lines.length) lines.push('');

  const lineW = lines.map((l) => (l ? measure(l, px, false, opt).w : 0));
  let lw = 0;
  for (const w of lineW) if (w > lw) lw = w;
  const lh = px * (opt && opt.lhMul && opt.lhMul > 0 ? opt.lhMul : LINE_H);

  /* 基线：取第一行**非空**行的墨迹 ascent。全空时用 0.86em（老壳的兜底值） */
  let base = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]) continue;
    base = measure(lines[i], px, false, opt).asc;
    break;
  }
  if (!(base > 0)) base = px * 0.86;

  /* 墨迹总高：**每一行都占一个行高**，包括空行 —— 这是老壳的漏，
     它用「非空行的墨迹上下界」算高，于是以空行结尾的文字框比实际矮一截，
     点不到最后那行的位置。改成按行数线性算，空行也占位。 */
  let descLast = px * 0.12;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]) continue;
    descLast = measure(lines[i], px, false, opt).desc || px * 0.12;
    break;
  }
  const th = Math.max(4, (lines.length - 1) * lh + base + descLast);

  /* 每行的分段：按字符查属性，相邻同属性并成一段；x 用**前面各段在自己的字重下
     量出来的宽度之和**（不是对整行前缀再量一次 —— 混排时前缀的"字重"没定义，
     而每段按自己的字重量、再累加，与绘制时逐段摆放的定义完全一致）。 */
  const spans: TextSpan[][] = lines.map((ln, i) => {
    if (!ln) return [];
    const [a, b] = ranges[i];
    if (!segs) return [{ t: ln, x: 0, b: false, c: '' }];
    const out: TextSpan[] = [];
    let k = a;
    let acc = 0;
    while (k < b) {
      const attr = segAt(segs, k);
      let e = k + 1;
      while (e < b && segAt(segs, e).b === attr.b && segAt(segs, e).c === attr.c && segAt(segs, e).i === attr.i) e++;
      const t = raw.slice(k, e);
      out.push({ t, x: acc, b: attr.b, c: attr.c, i: attr.i });
      acc += measure(t, px, attr.b, { ...opt, i: attr.i }).w;
      k = e;
    }
    return out;
  });

  return {
    lines,
    lineW,
    lw: Math.max(lw, px * 0.4),
    lh,
    base,
    th,
    spans,
    ranges
  };
}

/* ---------------- 箭头头部 ---------------- */

/**
 * 箭头的几何：杆的终点、三角的三个顶点。
 *
 * 单独抽出来是因为它**有两个消费者**（canvas 预览、SVG 导出），
 * 而且它是最容易两边画得不一样的东西（老壳 canvas 用 0.42 弧度的张角，
 * 谁也没记录为什么；这里把常数钉在这，两边都读它）。
 */
export function arrowHead(it: SegItem): {
  base: Pt; tip: Pt; left: Pt; right: Pt; size: number;
} {
  const ang = Math.atan2(it.b.y - it.a.y, it.b.x - it.a.x);
  const len = Math.hypot(it.b.x - it.a.x, it.b.y - it.a.y);
  // 头的大小跟线宽走，但给小线宽一个地板：3px 的线配 10px 的头才看得见。
  // 普通短箭头（没有显式尾巴）不再用 len×0.9 的封顶：那会让背边停在 a 前方，
  // 留下 0.178×len 的小尾巴，并让手柄看起来嵌在三角里面。 改成让背边
  // 正好压在实际端点 a 上（size = len / cos(spread)）；三角不会包住 a，
  // 拖长后头长到 baseSize 停住，a 继续后退，尾巴从 0 连续长出来。
  // 显式尾巴优先用用户拖尾时锁定的 tailHead，避免三角跟着整条长度膨胀。
  const baseSize = Math.max(it.style.width * 3.4, 10);
  const locked = it.tail === true && typeof it.tailHead === 'number' && isFinite(it.tailHead) && it.tailHead > 0
    ? it.tailHead
    : null;
  const size = Math.max(6, Math.min(baseSize,
    locked !== null ? locked : (it.tail === true ? len * 0.9 : len / Math.cos(0.42))));
  const tip = it.b;
  const spread = 0.42;
  const back = (k: number, sign: number): Pt => ({
    x: tip.x - Math.cos(ang + sign * k) * size,
    y: tip.y - Math.sin(ang + sign * k) * size
  });
  return {
    base: { x: tip.x - Math.cos(ang) * size * 0.75, y: tip.y - Math.sin(ang) * size * 0.75 },
    tip,
    left: back(spread, 1),
    right: back(spread, -1),
    size
  };
}

/**
 * 三角背边的中点（left/right 连线的中点）。
 *
 * 注意它和 `arrowHead.base` 不是同一个点：base 是杆的终点（0.75size，
 * 在三角内部），背边中点在 0.913size。 把尾手柄放到 base，用户看到
 * 手柄仍嵌在三角里面； 改用这个真正的边点。
 */
export function arrowBackEdge(it: SegItem): Pt {
  const h = arrowHead(it);
  return { x: (h.left.x + h.right.x) / 2, y: (h.left.y + h.right.y) / 2 };
}

/**
 * 短箭头是否还要画杆。
 *
 * 不再用「整条线长度」作开关，而是看实际端点 a 是否已经离开三角背边：
 * 普通短箭头的背边被压到 a 上，距离为 0，不画杆；拖长后背边停住、a 继续后退，
 * 两者的距离从 0 连续增长，杆也跟着连续出现，不会在某一个长度突然跳出来。
 * `tail=false` 是用户明确收回的尾巴，仍不画；`tail=true` 同样按「离开背边」
 * 判定，避免只拖出 0.3px 就画一根无效的杆。
 */
export function arrowShaft(it: SegItem): boolean {
  if (it.tail === false) return false;
  const edge = arrowBackEdge(it);
  return Math.hypot(it.a.x - edge.x, it.a.y - edge.y) > 0.5;
}

/**
 * 线类在选中态露出的尾点。
 *
 * 普通线就是 a；箭头没有杆时返回三角背边中点 —— 虚线框与尾手柄共用这个点，
 * 不能再把用户引到三角背后那个看不见的实际端点。
 */
export function segTailPoint(it: SegItem): Pt {
  if (it.kind === 'arrow' && !arrowShaft(it)) return arrowBackEdge(it);
  return it.a;
}

/* ---------------- 校验（主进程唯一的信任边界） ---------------- */

function num(v: unknown, lo: number, hi: number, dflt: number): number {
  const n = Number(v);
  if (!isFinite(n)) return dflt;
  return n < lo ? lo : n > hi ? hi : n;
}

function hex(v: unknown, dflt: string): string {
  return typeof v === 'string' && HEX6.test(v) ? v.toLowerCase() : dflt;
}

/**
 * 把渲染层传来的 JSON 变成**能安全画**的图元。
 *
 * 为什么主进程要自己校验：导出是「写文件」的路径，渲染层出 bug（或将来被注入）
 * 传了 NaN 坐标 / 1e12 的框，下游 sharp 的 composite 会以「内存不足」这种
 * 完全指错方向的方式失败。这里逐字段夹一遍，坏字段退回默认值，整体不合法就丢掉。
 * 丢掉的条数由调用方决定要不要报警（现在只记在 applied 里）。
 */
const KINDS: ReadonlySet<string> = new Set([
  'line', 'arrow', 'rect', 'ellipse', 'pen', 'text', 'mosaic', 'highlight'
]);

/** 图元里带的分段（校验：拼回 text 才算数，否则整份丢掉 → 纯文本） */
function segOf(r: Record<string, unknown>): TextSeg[] | null {
  const src = typeof r.text === 'string' ? r.text : '';
  return normSegs(r.seg, src);
}

/**
 * 每行的分段（导出用）。
 *
 * 这里**不重新排版**（主进程没有度量），只校验渲染层给的行内分段能不能安全画：
 *   · 段数对齐 `lines`；
 *   · 每行所有段的文字拼起来 === 这一行（不等就是错位，直接退回「整行一段」）；
 *   · x 单调不减、有限、不超过 1e6。
 * 任何一条不满足就**整行退回一段**（用行首那一段的属性）—— 画出来会是
 * 「这一行统一一个颜色」，比丢掉整条文字、或者段与段叠在一起要好。
 */
function cleanSpans(raw: unknown, lines: string[], seg: TextSeg[] | null): TextSpan[][] | undefined {
  if (!seg) return undefined;
  const rows = Array.isArray(raw) ? raw : null;
  const out: TextSpan[][] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) {
      out.push([]);
      continue;
    }
    const r0 = rows && Array.isArray(rows[i]) ? (rows[i] as unknown[]) : null;
    const row: TextSpan[] = [];
    let ok = !!r0;
    let prevX = -1;
    if (r0) {
      for (const sp of r0) {
        if (!sp || typeof sp !== 'object') {
          ok = false;
          break;
        }
        const o = sp as Record<string, unknown>;
        const t = typeof o.t === 'string' ? o.t : '';
        if (!t) continue;
        const x = num(o.x, 0, 1e6, -1);
        if (!(x >= 0) || x < prevX) {
          /* x 倒退或缺失：位置错了，整行退回一段（段内的字还在这行里，不会丢内容） */
          ok = false;
          break;
        }
        prevX = x;
        row.push({ t, x, b: o.b === true, c: hexOrEmpty(o.c), i: o.i === true });
      }
      if (ok && row.map((s) => s.t).join('') !== line) ok = false;
    }
    if (ok && row.length) {
      out.push(row);
      continue;
    }
    const attr = segAt(seg, segText(seg).indexOf(line));
    out.push([{ t: line, x: 0, b: attr.b, c: attr.c, i: attr.i }]);
  }
  return out;
}

function isKind(v: unknown): v is AnnoKind {
  return typeof v === 'string' && KINDS.has(v);
}

/** 点数组的校验：逐点夹取，超量截断。空数组合法（画笔可能是空的，画的时候会丢掉） */
function cleanPts(v: unknown): Pt[] {
  if (!Array.isArray(v)) return [];
  const out: Pt[] = [];
  for (const raw of v.slice(0, MAX_POINTS)) {
    if (!raw || typeof raw !== 'object') continue;
    const q = raw as Record<string, unknown>;
    out.push({ x: num(q.x, -1e6, 1e6, 0), y: num(q.y, -1e6, 1e6, 0) });
  }
  return out;
}

function cleanBox(v: unknown): Box {
  const b = (v || {}) as Record<string, unknown>;
  return {
    x: num(b.x, -1e6, 1e6, 0),
    y: num(b.y, -1e6, 1e6, 0),
    w: num(b.w, MIN_SIZE, 1e6, MIN_SIZE),
    h: num(b.h, MIN_SIZE, 1e6, MIN_SIZE)
  };
}

export function sanitizeAnno(input: unknown): AnnoItem[] {
  if (!Array.isArray(input)) return [];
  const out: AnnoItem[] = [];
  for (const raw of input.slice(0, MAX_ITEMS)) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const kind = r.kind;
    if (!isKind(kind)) continue;
    const s = (r.style || {}) as Record<string, unknown>;
    const style: AnnoStyle = {
      color: hex(s.color, '#ff3b30'),
      width: num(s.width, MIN_W, MAX_W, 8),
      alpha: num(s.alpha, 0, 100, 100),
      fill: !!s.fill
    };
    const id = typeof r.id === 'string' && r.id ? r.id : 'a' + out.length;
    /* gid 只认 g+1..16 位字母数字：组 id 只在本场景里比相等，不参与任何路径/文件名，
       但**必须是可预测的字符集** —— 主进程会把场景 JSON 原样收下，脏字符串会被
       写进调试日志与工程文件。不合法就当没有组。 */
    const gidRaw = r.gid;
    const gid = typeof gidRaw === 'string' && /^g[0-9a-zA-Z_-]{1,16}$/.test(gidRaw) ? gidRaw : '';
    const put = (it: AnnoItem): void => { if (gid) it.gid = gid; out.push(it); };

    if (kind === 'line' || kind === 'arrow') {
      const a = (r.a || {}) as Record<string, unknown>;
      const b = (r.b || {}) as Record<string, unknown>;
      const seg: SegItem = {
        id, kind, style,
        a: { x: num(a.x, -1e6, 1e6, 0), y: num(a.y, -1e6, 1e6, 0) },
        b: { x: num(b.x, -1e6, 1e6, 0), y: num(b.y, -1e6, 1e6, 0) }
      };
      /* 只认真正的布尔值；老场景没有这个字段，不能把 undefined 写成 false，
         否则老短箭头会从「按长度隐藏」变成「明确无尾巴」。
         显式尾巴的头长锁定值也要过校验；只在 tail===true 时保留，
         没有尾巴时这个字段没有意义。 */
      if (kind === 'arrow' && typeof r.tail === 'boolean') seg.tail = r.tail;
      if (kind === 'arrow' && seg.tail === true) {
        const th = num(r.tailHead, 0, 1e6, 0);
        if (th > 0) seg.tailHead = th;
      }
      put(seg);
      continue;
    }

    if (kind === 'pen') {
      put({ id, kind, style, pts: cleanPts(r.pts) });
      continue;
    }

    if (kind === 'mosaic') {
      put({
        id, kind, style,
        box: cleanBox(r.box),
        cell: num(r.cell, MIN_CELL, MAX_CELL, 12)
      });
      continue;
    }

    if (kind === 'highlight') {
      put({
        id, kind, style,
        box: cleanBox(r.box),
        rot: num(r.rot, -Math.PI * 4, Math.PI * 4, 0),
        radius: num(r.radius, 0, 1e4, 6)
      });
      continue;
    }

    if (kind === 'text') {
      /* 文字：派生字段**不重排**（主进程没有度量），只校验「能不能安全画」。
         行数/宽度/基线不合法时退回一个「单行 + 估算宽度」的退化值 ——
         画出来宽度会不准，但不会崩，也不会让 composite 以后发现尺寸不一致。
         宁可画错一点，也不要因为一行脏数据整个导出失败。 */
      const px = num(r.px, MIN_PX, MAX_PX, 32);
      const lines = Array.isArray(r.lines)
        ? r.lines.slice(0, 500).map((l) => String(l == null ? '' : l).slice(0, MAX_TEXT))
        : [];
      const src = typeof r.text === 'string' ? r.text : '';
      const use = lines.length ? lines : [src || ''];
      const lineW = Array.isArray(r.lineW)
        ? use.map((_, i) => num((r.lineW as unknown[])[i], 0, 1e6, 0))
        : use.map(() => 0);
      const lw = num(r.lw, 0, 1e6, 0);
      /* 富文本：`seg` 必须拼回 `text`（不等就整份丢掉，退回纯文本）；
         `spans` 是排版产物，逐段夹一遍 —— 段里的文字来自渲染层，但**位置是我们
         算过的**，不合法时按「顺序累加」兜底，总比整条丢掉强。 */
      const seg = segOf(r);
      put({
        id, kind, style,
        x: num(r.x, -1e6, 1e6, 0),
        y: num(r.y, -1e6, 1e6, 0),
        text: src.slice(0, MAX_TEXT),
        px,
        align: r.align === 'center' || r.align === 'right' ? r.align : 'left',
        maxW: num(r.maxW, 0, 1e6, 0),
        stroke: hexOrEmpty(r.stroke),
        strokeW: num(r.strokeW, 0, MAX_W, 0),
        bg: hexOrEmpty(r.bg),
        rot: num(r.rot, -Math.PI * 4, Math.PI * 4, 0),
        lines: use,
        lineW,
        lw: lw > 0 ? lw : px * 0.4,
        lh: num(r.lh, MIN_PX, MAX_PX * 2, px * LINE_H),
        base: num(r.base, 0, MAX_PX * 2, px * 0.86),
        th: num(r.th, 1, 1e6, px * 0.88),
        seg: seg || undefined,
        spans: cleanSpans(r.spans, use, seg)
      });
      continue;
    }

    // rect / ellipse
    put({
      id, kind,
      style,
      box: cleanBox(r.box),
      rot: num(r.rot, -Math.PI * 4, Math.PI * 4, 0)
    });
  }
  return out;
}

/* ---------------- SVG（导出的唯一实现） ---------------- */

function fmt(n: number): string {
  // 两位小数够了：48MP 的图上 0.01px 是 1/800 个像素
  return (Math.round(n * 100) / 100).toString();
}

function fillAttrs(it: AnnoItem): string {
  if (isSeg(it)) return 'fill="none"';
  if (!it.style.fill || it.style.alpha <= 0) return 'fill="none"';
  return `fill="${it.style.color}" fill-opacity="${fmt(it.style.alpha / 100)}"`;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 文字转 SVG。描边用两条 <text>（先描边后填充）而不是 paint-order —— 后者 librsvg 未验，
 *  而「画两遍」是任何 SVG 实现都认的写法，且与老壳 canvas 的 strokeText→fillText 同序。 */
function textSvg(it: TextItem): string {
  const c = centerOf(it);
  const deg = (it.rot * 180) / Math.PI;
  const tf = it.rot ? ` transform="rotate(${fmt(deg)} ${fmt(c.x)} ${fmt(c.y)})"` : '';
  const padX = it.px * 0.1;
  const padY = it.px * 0.06;
  const parts: string[] = [];
  if (it.bg) {
    parts.push(`<rect x="${fmt(it.x - padX)}" y="${fmt(it.y - padY)}" width="${fmt(it.lw + padX * 2)}" ` +
      `height="${fmt(it.th + padY * 2)}" fill="${it.bg}" fill-opacity="0.86"/>`);
  }
  const anchor = it.align === 'center' ? 'middle' : it.align === 'right' ? 'end' : 'start';
  const tx = it.align === 'center' ? it.x + it.lw / 2 : it.align === 'right' ? it.x + it.lw : it.x;
  const hasStroke = !!(it.stroke && it.strokeW > 0);
  /* 2026-12-09：字体族与字距跟着图元走。`it.font` 只存首选族名，fallback 由这里补 ——
     与画布 `ctx.font` 的顺序保持一致，否则同一段字在预览和导出里会换字体。 */
  const fam = `font-family="${it.font || 'Microsoft YaHei'}, PingFang SC, Noto Sans SC, sans-serif"` +
    ` font-size="${fmt(it.px)}"` +
    (it.ls ? ` letter-spacing="${fmt(it.ls)}"` : '');
  for (let i = 0; i < it.lines.length; i++) {
    const line = it.lines[i];
    if (!line) continue;
    const by = it.y + it.base + i * it.lh;
    const row = it.spans && it.spans[i] ? it.spans[i] : null;
    /* 富文本行（>1 段，或有一段带粗体/自定色）：逐段一条 <text>，x 由排版算定。
       为什么不用 tspan 靠浏览器排：librsvg 对 tspan 的 dx/dy 支持不全，
       而 x 是我们自己量的 —— 每段都有绝对 x，误差不累积。 */
    const rich = row && row.length > 0 && (row.length > 1 || row[0].b || row[0].c || row[0].i);
    if (rich) {
      /* 行首 x：三档对齐都是「整行宽」与「本行宽」之差 —— 行的自然宽度 lineW[i]
         是我们量的，与逐段累加的宽度同源（否则居中的行会整体偏一点）。 */
      const lx = it.align === 'center'
        ? it.x + (it.lw - it.lineW[i]) / 2
        : it.align === 'right' ? it.x + it.lw - it.lineW[i] : it.x;
      if (hasStroke) {
        for (const sp of row) {
          if (!sp.t) continue;
          parts.push(`<text x="${fmt(lx + sp.x)}" y="${fmt(by)}" ${fam} fill="none" stroke="${it.stroke}" ` +
            `stroke-width="${fmt(it.strokeW)}" stroke-linejoin="round" text-anchor="start"` +
            `${sp.i ? ' font-style="italic"' : ''} xml:space="preserve">${esc(sp.t)}</text>`);
        }
      }
      for (const sp of row) {
        if (!sp.t) continue;
        const w = sp.b ? ' font-weight="700"' : '';
        parts.push(`<text x="${fmt(lx + sp.x)}" y="${fmt(by)}" ${fam}${w}${sp.i ? ' font-style="italic"' : ''} fill="${sp.c || it.style.color}" ` +
          `text-anchor="start" xml:space="preserve">${esc(sp.t)}</text>`);
      }
      continue;
    }
    if (hasStroke) {
      parts.push(`<text x="${fmt(tx)}" y="${fmt(by)}" ${fam} fill="none" stroke="${it.stroke}" ` +
        `stroke-width="${fmt(it.strokeW)}" stroke-linejoin="round" text-anchor="${anchor}" ` +
        `xml:space="preserve">${esc(line)}</text>`);
    }
    parts.push(`<text x="${fmt(tx)}" y="${fmt(by)}" ${fam} fill="${it.style.color}" ` +
      `text-anchor="${anchor}" xml:space="preserve">${esc(line)}</text>`);
  }
  return `<g${tf}>${parts.join('')}</g>`;
}

function oneSvg(it: AnnoItem): string {
  /* 马赛克不进 SVG：librsvg 没有像素化原语，主进程单独一条 op 处理（见 MosaicItem 注释）。
     这里返回空串而不是抛错 —— 场景里「只有马赛克」是合法状态，不该因此导出失败。 */
  if (isMosaic(it)) return '';

  const st = it.style;
  const sw = fmt(st.width);
  const common = `stroke="${st.color}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"`;

  if (isPen(it)) {
    if (!it.pts.length) return '';
    // 单点画笔：落一个圆点（人点一下也应当留下痕迹）
    if (it.pts.length === 1) {
      const p = it.pts[0];
      return `<circle cx="${fmt(p.x)}" cy="${fmt(p.y)}" r="${fmt(Math.max(0.5, st.width / 2))}" fill="${st.color}"/>`;
    }
    const pts = it.pts.map((p) => `${fmt(p.x)},${fmt(p.y)}`).join(' ');
    return `<polyline points="${pts}" fill="none" ${common}/>`;
  }

  if (isText(it)) return textSvg(it);

  if (isSeg(it)) {
    if (it.kind === 'line') {
      return `<line x1="${fmt(it.a.x)}" y1="${fmt(it.a.y)}" x2="${fmt(it.b.x)}" y2="${fmt(it.b.y)}" ${common}/>`;
    }
    const h = arrowHead(it);
    // 杆画到 base 而不是 tip：否则圆头会从三角尖里探出来一小截。
    // 短箭头只留三角（与画布 arrowShaft 同一判据），否则杆会从三角背后露尾。
    const shaft = arrowShaft(it)
      ? `<line x1="${fmt(it.a.x)}" y1="${fmt(it.a.y)}" x2="${fmt(h.base.x)}" y2="${fmt(h.base.y)}" ${common}/>`
      : '';
    return `<g>${shaft}<polygon points="${fmt(h.tip.x)},${fmt(h.tip.y)} ${fmt(h.left.x)},${fmt(h.left.y)} ${fmt(h.right.x)},${fmt(h.right.y)}" fill="${st.color}" stroke="none"/></g>`;
  }

  const c = centerOf(it);
  const deg = (it.rot * 180) / Math.PI;
  const tf = it.rot ? ` transform="rotate(${fmt(deg)} ${fmt(c.x)} ${fmt(c.y)})"` : '';

  if (it.kind === 'highlight') {
    /* 荧光笔：圆角 + multiply。已实测 librsvg 的 mix-blend-mode 语义精确
       （黄 50% 叠蓝 = 51,102,127，正是「先乘后按 alpha 插值」的结果）。
       普通 alpha 会把字洗白 —— 那正是要避免的。 */
    const r = Math.max(0, Math.min(it.radius, it.box.w / 2, it.box.h / 2));
    const a = Math.max(0.08, it.style.alpha / 100);
    return `<rect x="${fmt(it.box.x)}" y="${fmt(it.box.y)}" width="${fmt(it.box.w)}" height="${fmt(it.box.h)}" ` +
      `rx="${fmt(r)}" ry="${fmt(r)}" fill="${st.color}" fill-opacity="${fmt(a)}" ` +
      `style="mix-blend-mode:multiply"${tf}/>`;
  }
  if (it.kind === 'rect') {
    return `<rect x="${fmt(it.box.x)}" y="${fmt(it.box.y)}" width="${fmt(it.box.w)}" height="${fmt(it.box.h)}" ${common} ${fillAttrs(it)}${tf}/>`;
  }
  return `<ellipse cx="${fmt(c.x)}" cy="${fmt(c.y)}" rx="${fmt(it.box.w / 2)}" ry="${fmt(it.box.h / 2)}" ${common} ${fillAttrs(it)}${tf}/>`;
}

/**
 * 整幅标注层转成 SVG 字符串。
 *
 * 主进程没有 canvas，但有 librsvg（sharp 的 cairo 1.18.6 带）：
 * 矢量描述交给它栅格化，比在渲染层「先烘成 48MP 的 RGBA 再传回来」省一个数量级的搬运，
 * 也不会因为整幅 canvas 撞上浏览器的画布面积上限。
 * 代价是两边抗锯齿不同（Chrome 的 canvas vs cairo），所以判据比的是形状（IoU/关键点），
 * 不是字节相同 —— 别写成 `toBe`，那会逼着人去对齐两个光栅器的亚像素规则。
 */
export function toSvg(items: readonly AnnoItem[], size: Size2): string {
  const w = Math.max(1, Math.round(size.w));
  const h = Math.max(1, Math.round(size.h));
  const body = items.map(oneSvg).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>`;
}
