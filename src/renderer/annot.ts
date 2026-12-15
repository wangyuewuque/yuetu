/**
 * 标注工具（F6：矢量场景图 + 8 个图元）
 *
 * 三层分工，和裁剪/旋转一致：
 *   shared/annot.ts  纯几何（命中、手柄、缩放、旋转、SVG、文字排版）—— 判据直接跑它
 *   annot.ts（本文件） 状态 / 指针 / 画 / 面板 —— 只在「设备像素 ↔ 文档像素」的边界换算
 *   main.ts          文档生命周期、op 链、撤销的归属、文字编辑框
 *
 * 不烘焙：图元是场景图里的对象，画面每帧重画一遍，导出时才由主进程合成。
 * 老壳最后 bakeAnnotations 烘进像素，烘完就回不了头（改个颜色要重来一次）。
 *
 * 坐标系：**文档坐标**（全分辨率像素）。所有 items 里的数都是文档像素，
 * 与预览缩放无关；draw() 里才乘 k。这样 1:1 看和缩到 10% 看，导出的位置一模一样。
 */
import {
  MIN_SIZE, MAX_W, MIN_W, MIN_CELL, MAX_CELL, MIN_PX, MAX_PX, LINE_H, HANDLES,
  arrowHead, arrowShaft, arrowBackEdge, segTailPoint, bboxOf, boxOf, frameBoxOf, syncTextFrame, boxFromHandle, centerOf, clamp, handlesOf, hitTest, hitHandle,
  isSeg, isPen, isText, isMosaic, isBoxed, isRotatable, layoutText, editDisplayPx,
  moveBy, resizeTo, resizePen, rotateBy, setEndpoint,
  normSegs, rotOf
} from '../shared/annot';
import type {
  AnnoItem, AnnoKind, AnnoStyle, Box, MosaicItem, TextItem,
  HandleId, Pt, SegItem, TextMetrics, TextSeg, TextLayout
} from '../shared/annot';
import type { Size, BitmapSrc } from '../shared/types';
/* 光标形状统一到 cursors.ts：标注原来自带一套 24px 的画法，和裁剪/抠图摆在一起是两种风格 */
import { annotCursor, cur } from './cursors';

/** 面板与状态的颜色板。第一个是默认色，和老壳的红保持一致（用户已经认这个颜色） */
export const SWATCHES = ['#ff3b30', '#ffcc00', '#34c759', '#0a84ff', '#af52de', '#ffffff', '#000000'];

export interface AnnotState {
  active: boolean;
  tool: AnnoKind;
  count: number;
  sel: number;
  /** 选中对象的种类（没选中为 null），面板据此显示哪些设置项 */
  selKind: AnnoKind | null;
  /** 实际选中的图元个数（含整组）。1 = 单选，>1 = 多选/整组 */
  selCount: number;
  /** 选中下标签名（升序、逗号分隔）。面板用它判断「换了一批选择」，
   *  而不是只看数量：同为 3 个但换成另外 3 个时，当前编辑类型要重新跟随主选中。 */
  selKey: string;
  /** 选中图元按类型计数（含整组展开）。多选时面板用它显示「箭头 4、文字 2…」 */
  selKinds: Array<{ kind: AnnoKind; count: number }>;
  /** 多选聚合时哪些字段的值不一致。true = 面板显示「多值」，改一下即统一。 */
  mixed: AnnotMixed;
  /** 选中对象所在的组 id，'' = 不在组里 */
  gid: string;
  canUndo: boolean;
  canRedo: boolean;
  /** 历史深度。面板只用 canUndo/canRedo 显示，但判据要能分辨
   *  「改默认样式没进历史」和「进了历史但 canUndo 本来就是 true」—— 只有深度能分开。 */
  undoDepth: number;
  redoDepth: number;
  style: AnnoStyle;
  /* ---- 文字面板用（有选中文字时是对象的值，否则是下一次新建的默认值） ---- */
  fontPx: number;
  textAlign: 'left' | 'center' | 'right';
  textStroke: string;
  textStrokeW: number;
  textBg: string;
  textMaxW: number;
  /** 字体族（'' = 默认） */
  textFont: string;
  /** 行高倍数（实际值，缺省 1.18） */
  textLhMul: number;
  /** 字距（文档像素，缺省 0） */
  textLs: number;
}

/** 多选聚合的「值不一致」标记。键名与面板字段同一套，缺省 = 一致。 */
export interface AnnotMixed {
  color?: boolean;
  width?: boolean;
  alpha?: boolean;
  fill?: boolean;
  fontPx?: boolean;
  textAlign?: boolean;
  textStroke?: boolean;
  textStrokeW?: boolean;
  textBg?: boolean;
  textMaxW?: boolean;
  textFont?: boolean;
  textLhMul?: boolean;
  textLs?: boolean;
}

export interface AnnotDeps {
  ctx(): CanvasRenderingContext2D | null;
  /** 文档坐标 → **设备像素**（含 dpr）。拿不到（没打开图）返回 null */
  view(): { k: number; tx: number; ty: number } | null;
  dpr(): number;
  /** 当前文档尺寸（全分辨率）。标注不允许画到文档外面还不让用户知道，尺寸用于夹取与显示 */
  doc(): Size | null;
  /**
   * 预览用的底图 + 它的「像素/文档」比例。
   *
   * 为什么马赛克需要它：马赛克不是画一个色块，而是**对底图的像素做块平均**，
   * 所以必须能读到画面本身。`cur` 可能已经降采样（大图预览），
   * 所以取源像素时要乘 `bmp.width / docW` —— 拿文档坐标直接当像素坐标取，
   * 大图上会取到放大后的模糊像素，块平均的结果就不对了。
   */
  base(): { bmp: BitmapSrc; docW: number; docH: number } | null;
  redraw(fast?: boolean): void;
  toast(text: string, ms?: number): void;
  /** 场景变了：main 负责同步状态栏、op 链、脏标记 */
  changed(): void;
  /** 有一次编辑落进历史：main 用它记「最后一次编辑是标注」，撤销才知道该退谁 */
  /**
   * 用户单击了一个文字对象（B13：单击直接进编辑）。
   *
   * 为什么放在 main：编辑框是 DOM（textarea），要跟着视口缩放定位、要处理
   * 中文输入法的 composition 事件。annot 这层只认文档坐标，不该碰这些。
   * 传 null 表示「本次编辑结束，按当前值重排」。
   */
  /** at = 双击的位置（文档坐标）。给了就按这个点换算光标位置，而不是全选 */
  editText(it: TextItem | null, at?: { x: number; y: number }): void;
  /**
   * 编辑态的实时内容（2026-12-09 透明输入代理）。
   *
   * 编辑时那条文字不再用场景里的快照渲染，而是每帧读 textarea 的当前值 ——
   * 这样画布上的字、断行、描边、底色、富文本与用户正在敲的内容完全同步。
   * 返回 null 表示当前不在编辑。
   */
  liveText?(): TextItem | null;
  /**
   * 编辑态的光标位置（selectionStart/End），2026-12-09 五轮。
   *
   * 为什么要自绘：原生 caret 的粗细和垂直位置都改不了 —— 它永远 1px 宽、永远在
   * textarea 行框里居中。行距一调它就跟着跑，字号一小它就看不清（用户三条反馈同一个根）。
   * 位置来自排版结果本身，就不存在「跟行距跑」。
   */
  liveSel?(): { s: number; e: number } | null;
}

/** 手柄的屏幕尺寸（逻辑像素，乘 dpr 得设备像素）：8px 的方块，和 F2 网格手柄同一手感 */
const HANDLE_PX = 8;
/** 旋转把手的半径占位（逻辑像素）：框上方 26px，避开花里胡哨的边中手柄 */
const ROT_GRIP_PX = 26;
/** 拖动超过这么多设备像素才算「移动过」，否则只是一次点击（不产生历史） */
const MOVE_EPS = 1.5;

/** 字体栈。第一项是主进程 librsvg 也认的（实测 Microsoft YaHei 中文 1.0em 精确） */
export const FONT_STACK = '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif';

/**
 * 文字度量：**这一层是排版度量的唯一来源**。
 *
 * 为什么预览侧量、导出侧不量：librsvg **忽略 `textLength`**（实测 800 与自然宽度
 * 一模一样），主进程也没有 canvas 量不了字宽。两边各自按自己的度量断行，
 * 中文完全一致但拉丁字母差 <1.5%，边界那一行就会「预览三行、导出四行」。
 * 所以断行结果必须由这里算定、存进场景图，导出照画。
 */
let mctx: CanvasRenderingContext2D | null = null;
/**
 * 对外暴露的度量（2026-12-09 五轮 1）：编辑框的宽度要和画布上的字**用同一把尺**，
 * 否则框宽永远只能靠「字数 × 字号 × 1.05」估，小字号放大显示时差出两三倍。
 */
export function measureAnnoText(s: string, px: number, bold?: boolean, opt?: { font?: string; ls?: number; i?: boolean }): TextMetrics {
  return measure(s, px, bold, opt);
}

function measure(s: string, px: number, bold?: boolean, opt?: { font?: string; ls?: number; i?: boolean }): TextMetrics {
  if (!mctx) {
    const cv = document.createElement('canvas');
    cv.width = 4;
    cv.height = 4;
    mctx = cv.getContext('2d');
  }
  // 拿不到上下文（极端情况）：按 0.6em 估宽。宁可宽一点也不能返回 0 —— 那会让折行失效
  if (!mctx) return { w: Math.max(px * 0.5, s.length * px * 0.6), asc: px * 0.86, desc: px * 0.12 };
  /* 粗体在 canvas 里是**另一套字形宽度**，所以量宽必须跟着字重走（见 Measure 的注释） */
  mctx.font = `${opt?.i ? 'italic ' : ''}${bold ? '700 ' : ''}${px}px ${opt?.font || FONT_STACK}`;
  /* 字距（2026-12-09）：度量与绘制必须用同一个 letterSpacing，否则折行点会漂 */
  (mctx as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing = `${opt?.ls || 0}px`;
  mctx.textBaseline = 'alphabetic';
  const m = mctx.measureText(s || ' ');
  return {
    w: m.width,
    // 全空行/全空格时 actualBoundingBox 是 0，退回 em 比例（老壳同一兜底）
    asc: m.actualBoundingBoxAscent || px * 0.86,
    desc: m.actualBoundingBoxDescent || px * 0.12
  };
}

/** 马赛克用的临时 canvas（复用一张，尺寸变了会自动清空） */
let tmpCv: HTMLCanvasElement | null = null;
function tmpCanvas(w: number, h: number): HTMLCanvasElement {
  if (!tmpCv) tmpCv = document.createElement('canvas');
  if (tmpCv.width !== w || tmpCv.height !== h) {
    tmpCv.width = w;
    tmpCv.height = h;
  }
  return tmpCv;
}

type Drag =
  | { mode: 'new'; start: Pt; moved?: boolean }
  /** 文字是**点出来的**，不是拖出来的：按下时只记位置，松手才开编辑框 */
  | { mode: 'newtext'; at: Pt }
  | { mode: 'move'; at: Pt; snap: string; moved: boolean }
  | { mode: 'resize'; handle: HandleId; at: Pt; snap: string; moved: boolean }
  /** 文字的缩放＝改字号（等比）。maxW 同比例跟着走，折行点才不会在缩放时乱跳 */
  | { mode: 'resizetext'; handle: HandleId; at: Pt; snap: string; box0: { x: number; y: number; w: number; h: number }; moved: boolean }
  | { mode: 'endpoint'; which: 'a' | 'b'; snap: string; moved: boolean;
      /** 短箭头的尾手柄当前贴在三角背边：第一次移动必须先把隐藏的实际 a 落到背边，
          再跟着指针走，否则会从三角背后起跳。 */
      tailBase?: Pt;
      /** 按下那一刻的头长；第一次拖尾巴时锁定，三角不再跟着整条长度膨胀。 */
      tailHead0?: number }
  | { mode: 'rotate'; at0: number; rot0: number; center: Pt; snap: string; moved: boolean }
  /** Shift+空白拖动 = 框选加选（R2-D3）。base 是按下那一刻已有的选择 */
  | { mode: 'marquee'; at: Pt; box: Box; base: number[] };

export function createAnnot(deps: AnnotDeps) {
  let active = false;
  let tool: AnnoKind = 'arrow';
  let items: AnnoItem[] = [];
  let sel = -1;
  /** 这次按下命中的是不是「按下前就已经选中」的那条（2026-12-09，P2）。
   *  用来区分「第一次单击=选中」和「再单击=进编辑」：`sel` 在 down 里就被改写了，
   *  所以必须提前记下来，不能到 up 时再看 sel。 */
  let pressOnSel = false;
  /** 多选的附加成员（Shift+单击）。`sel` 仍是「主选中」：面板的样式/尺寸读它，
   *  而所有**动作**（移动/删除/层级/复制）走 selIdx()。 */
  let extra: number[] = [];
  /**
   * 拖动时的**对齐辅助线**（R2-D7 取代吸附）。
   *
   * 为什么不再吸附：吸住的瞬间图元会「跳一格」，拖到差 3px 想再挪 2px 时反而挪不动；
   * 而用户抱怨「对不齐」的真实需求是「我看不出来有没有对齐」。所以现在位置完全
   * 跟手，只在**边/中线进入 6 屏幕像素**时把那条线画出来 —— 对齐结果由眼睛定。
   * 三条线（左/中/右 或 上/中/下）任一命中即画，命中哪条画哪条。
   */
  let guideX: number[] = [];
  let guideY: number[] = [];
  /** 上一次拖动的对齐诊断（门禁读它，不从像素反推） */
  let alignLast: { tol: number; x: number[]; y: number[] } | null = null;
  let draft: AnnoItem | null = null;
  let drag: Drag | null = null;
  let seq = 0;

  /** 默认样式（新建图元用；改颜色时如果没选中就只改这里，不进历史 —— 修 B11） */
  let style: AnnoStyle = { color: SWATCHES[0], width: 8, alpha: 40, fill: false };
  /** 文字字号（文档像素）。**和 style.width 分开**：线宽 8 和字号 8 不是一回事，
   *  共用一个滑杆会让「把线调粗」顺手把字撑大 */
  let fontPx = 36;
  /* 文字的其他默认值。选中某条文字时改面板会作用到它身上，同时更新这里 ——
     这样「调好一段字的样式，接着写下一段」不用重调一遍。 */
  let textAlign: TextItem['align'] = 'left';
  let textStroke = '';
  let textStrokeW = 0;
  let textBg = '';
  let textMaxW = 0;
  /* 2026-12-09：字体 / 行距 / 字距。
     全用「缺省 = 不写字段」表示，这样老场景、工程文件、崩溃恢复都不用迁移 ——
     没这三个字段的 TextItem 走原来的 FONT_STACK + 1.18 + 0。 */
  let textFont = '';
  let textLhMul = 0;
  let textLs = 0;
  /* 用户是否动过线宽/字号：动过就不再按图片尺寸自动改默认值（2026-12-12 用户第 6 条）。 */
  let styleTouched = false;
  /** 滑杆一次拖动 / 取色盘一次打开期间的快照。非 null 时 setStyle/setTextStyle
   *  只改对象不入历史，松手时 endStyleTx 统一入一条 —— 否则拖一次线宽会塞几十步撤销。 */
  let styleTxBefore: string | null = null;

  /* 历史：对象粒度的快照栈。存 JSON 而不是反向操作 ——
     图元的字段少（几个数），快照比「反向操作」好写、好测，也不会因为
     一条反向操作写错而把场景改成第三种状态。上限 20 步（方案 G4 的口径）。 */
  const PAST_MAX = 20;
  let past: string[] = [];
  let future: string[] = [];
  const snap = (): string => JSON.stringify(items);
  function restore(s: string): void {
    items = JSON.parse(s) as AnnoItem[];
    if (sel >= items.length) sel = items.length - 1;
    /* 撤销可能让 extra 指向已不存在的下标：留着会在下一次 selIdx() 里被过滤，
       但面板显示「选了 3 个」而实际只有 1 个 —— 宁可清掉。 */
    extra = extra.filter((i) => i >= 0 && i < items.length);
  }
  /**
   * 当前**实际被选中**的下标集合（升序）。三件事在这里一次说清：
   *   1. 主选中带了 gid → 整组都算选中（隐式组）；
   *   2. extra 里带的成员如果自己也有 gid，整个组一起进来（Shift 加选一个成员 = 加选整组）；
   *   3. 去重、过滤越界。
   * 用 Set 而不是 includes：5 千个图元的场景里，拖动每帧都调它 ——
   * O(n²) 的 includes 会让拖动卡成幻灯片（而对象少的时候完全看不出来）。
   */
  function selIdx(): number[] {
    const out: number[] = [];
    const seen = new Set<number>();
    const add = (i: number): void => {
      if (i < 0 || i >= items.length || seen.has(i)) return;
      const g = items[i].gid;
      if (g) {
        for (let j = 0; j < items.length; j++) {
          if (items[j].gid === g && !seen.has(j)) { seen.add(j); out.push(j); }
        }
      } else { seen.add(i); out.push(i); }
    };
    if (sel >= 0) add(sel);
    for (const i of extra) add(i);
    out.sort((x, y) => x - y);
    return out;
  }

  function pushPast(s: string): void {
    past.push(s);
    if (past.length > PAST_MAX) past.shift();
    future = [];
  }
  /** 一次编辑的收尾：只有真的动过才入历史（点一下没拖动不算一步） */
  function commit(s: string, moved: boolean): void {
    if (!moved) return;
    pushPast(s);
    deps.changed();
  }

  /** 两个对角点 → 本地框（拖动创建时的口径，和第一轮一致） */
  function boxFrom(a: Pt, b: Pt) {
    return {
      x: Math.min(a.x, b.x),
      y: Math.min(a.y, b.y),
      w: Math.max(MIN_SIZE, Math.abs(b.x - a.x)),
      h: Math.max(MIN_SIZE, Math.abs(b.y - a.y))
    };
  }

  /** 马赛克格子大小由线宽推：用户调「粗细」滑杆时，两种图元都跟着变才有手感 */
  function cellOf(st: AnnoStyle): number {
    return Math.round(clamp(st.width * 1.5, MIN_CELL, MAX_CELL));
  }
  function radiusOf(st: AnnoStyle): number {
    return Math.round(clamp(st.width / 2, 0, 24));
  }

  /**
   * 造一条文字。**排版在这里一次算定**（layoutText 是派生字段的唯一来源）。
   * 任何改 text / px / maxW 的地方都必须重新走这个函数，否则场景里两套真相。
   */
  function makeText(id: string, at: Pt, text: string, st: AnnoStyle, seg?: TextSeg[]): TextItem {
    const px = Math.round(clamp(fontPx, MIN_PX, MAX_PX));
    const L = layoutText(text, px, textMaxW, measure, seg, {
      lhMul: textLhMul,
      ls: textLs,
      font: textFont
    });
    return {
      id, kind: 'text', style: st,
      x: at.x, y: at.y, text, px, align: textAlign, maxW: textMaxW,
      stroke: textStroke, strokeW: textStrokeW, bg: textBg, rot: 0,
      /* 缺省不写字段：老场景与工程文件不用迁移，渲染层按缺省值走 */
      font: textFont || undefined,
      lhMul: textLhMul || undefined,
      ls: textLs || undefined,
      ...L,
      seg: seg && seg.length ? seg : undefined
    };
  }

  /** 重排一条已有文字（改字/改字号/改折行宽之后调）。就地改，调用方负责历史 */
  /** 通用的重排：**永远把字体/行高/字距带上**（2026-12-09 四轮 1）。
   *  以前 draw() 里的两处 live 排版漏了 opt，画布按默认 1.18 行高排、面板调到 2.4 也看不出变化，
   *  一提交（走 relayout，带 opt）才「一下变宽」—— 用户看到的就是「调的时候没反应」。 */
  function layoutOf(t: TextItem): TextLayout {
    return layoutText(t.text, t.px, t.maxW, measure, t.seg, {
      lhMul: t.lhMul,
      ls: t.ls,
      font: t.font
    });
  }

  /**
   * 文字允许的最大折行宽度（文档像素）。
   *
   * 用户原话「文字在输入时可以通过空格输到图片以外」。根因是默认 maxW=0（不折行），
   * 一行可以无限长；画布虽然把超出的部分裁掉，用户打出来的字却已经跑到图外了。
   * 这里按**图片边界**给一个可用宽度：左对齐到右缘、右对齐到左缘、居中取较窄的一侧。
   * 只有真的超出时才写回 it.maxW（见 clampTextToImage）—— 短文字仍是自由不折行。
   */
  function docTextWidth(it: TextItem): number {
    const doc = deps.doc();
    if (!doc) return 0;
    const w = it.align === 'center'
      ? 2 * Math.min(Math.max(0, it.x), Math.max(1, doc.w - it.x))
      : it.align === 'right' ? it.x : doc.w - it.x;
    return Math.max(1, Math.floor(w));
  }

  /** 实时排版：不折行的文字长到图片边缘时，临时按边界折行（不改场景里的 it） */
  function layoutLiveText(t: TextItem, docPx: number): TextLayout {
    const base = layoutOf(t);
    if (t.maxW > 0) return base;
    const fitDoc = docTextWidth(t);
    if (!fitDoc) return base;
    const fitDisp = fitDoc * (t.px / Math.max(1, docPx));
    if (base.lw <= fitDisp) return base;
    t.maxW = Math.max(1, Math.floor(fitDisp));
    return layoutOf(t);
  }

  /** 入库前把「已经长到图片外」的文字定死一个折行宽度，保证下次打开/导出同样在图内 */
  function clampTextToImage(it: TextItem): void {
    if (it.maxW > 0) return;
    const fit = docTextWidth(it);
    if (!fit) return;
    if (layoutOf(it).lw > fit + 0.5) it.maxW = fit;
  }

  function relayout(it: TextItem): void {
    const L = layoutOf(it);
    it.lines = L.lines;
    it.lineW = L.lineW;
    it.lw = L.lw;
    it.lh = L.lh;
    it.base = L.base;
    it.th = L.th;
    it.spans = L.spans;
    /* 分段被规范过（合并相邻/丢空段）；排版说「拼不回去」时不硬留 —— 场景里
       留一份对不上的 seg，导出会按它着错色，比退回纯文本糟得多 */
    it.seg = it.seg ? normSegs(it.seg, it.text) || undefined : undefined;
  }

  function newItem(kind: AnnoKind, a: Pt, b: Pt): AnnoItem {
    const id = 'a' + ++seq;
    const st: AnnoStyle = { ...style };
    if (kind === 'line' || kind === 'arrow') return { id, kind, style: st, a, b };
    // 画笔：从第一个点开始，move() 里往后追加
    if (kind === 'pen') return { id, kind, style: st, pts: [a] };
    if (kind === 'text') return makeText(id, a, '', st);
    const bx = boxFrom(a, b);
    if (kind === 'mosaic') return { id, kind, style: st, box: bx, cell: cellOf(st) };
    if (kind === 'highlight') return { id, kind, style: st, box: bx, rot: 0, radius: radiusOf(st) };
    return { id, kind, style: st, box: bx, rot: 0 };
  }

  /* ---------------- 绘制 ---------------- */

  function toDev(p: Pt, v: { k: number; tx: number; ty: number }): Pt {
    return { x: p.x * v.k + v.tx, y: p.y * v.k + v.ty };
  }

  /** 设备像素 → 文档坐标（指针进、几何出）。
   *
   *  2026-12-09 二轮：**一律夹进文档范围**。用户要求「图片以外不可添加任何内容」——
   *  只靠松手时夹 bbox 是不够的：拖动过程中草稿已经画在图外了，看上去就是「能画出去」。
   *  在这里夹住，起笔/拖动/缩放拿到的点都在图内，草稿自然出不去。
   *  副作用：点图外会把落点吸到最近的边上（在边缘起笔），这比「画到图外」符合预期。 */
  function toDoc(sx: number, sy: number): Pt | null {
    const v = deps.view();
    if (!v || !v.k) return null;
    const p = { x: (sx - v.tx) / v.k, y: (sy - v.ty) / v.k };
    const d = deps.doc();
    if (d) {
      p.x = Math.max(0, Math.min(d.w, p.x));
      p.y = Math.max(0, Math.min(d.h, p.y));
    }
    return p;
  }

  /** hex → rgba。底色/高亮要带 alpha，颜色本身只存 #rrggbb（SVG 那边同理） */
  function rgba(hex6: string, a: number): string {
    const r = parseInt(hex6.slice(1, 3), 16);
    const g = parseInt(hex6.slice(3, 5), 16);
    const b = parseInt(hex6.slice(5, 7), 16);
    return `rgba(${r},${g},${b},${a})`;
  }

  function roundRectPath(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
    const rr = Math.max(0, Math.min(r, w / 2, h / 2));
    c.beginPath();
    if (rr <= 0.01) {
      c.rect(x, y, w, h);
      return;
    }
    c.moveTo(x + rr, y);
    c.lineTo(x + w - rr, y);
    c.arcTo(x + w, y, x + w, y + rr, rr);
    c.lineTo(x + w, y + h - rr);
    c.arcTo(x + w, y + h, x + w - rr, y + h, rr);
    c.lineTo(x + rr, y + h);
    c.arcTo(x, y + h, x, y + h - rr, rr);
    c.lineTo(x, y + rr);
    c.arcTo(x, y, x + rr, y, rr);
    c.closePath();
  }

  /**
   * 马赛克：**从底图取像素**做块平均，而不是盖一个灰块。
   *
   * 预览与导出取的是同一块像素的同一个代表值——但两边的**缩小算法**不同
   * （这里用 canvas 的 drawImage 缩小，导出用 sharp/libvips 的 nearest 缩小），
   * 所以判据只能比「块状结构」（相邻像素相同、块边界存在），不能比精确颜色。
   * 这个限制写在 docs/f6b-annot-2-*.md 里，不是偷懒。
   */
  function paintMosaic(c: CanvasRenderingContext2D, it: MosaicItem, v: { k: number; tx: number; ty: number }): void {
    const b = it.box;
    const dx = Math.round(b.x * v.k + v.tx);
    const dy = Math.round(b.y * v.k + v.ty);
    const dw = Math.round(b.w * v.k);
    const dh = Math.round(b.h * v.k);
    const src = deps.base();
    if (!src || dw < 1 || dh < 1) return;
    // 预览图可能已经降采样：源坐标要按 bmp/doc 的比例换算，不能直接拿文档坐标
    const ratio = src.bmp.width / src.docW;
    const sw = Math.max(1, Math.round(b.w / it.cell));
    const sh = Math.max(1, Math.round(b.h / it.cell));
    const tmp = tmpCanvas(sw, sh);
    const tc = tmp.getContext('2d');
    if (!tc) return;
    tc.imageSmoothingEnabled = true;
    tc.clearRect(0, 0, sw, sh);
    tc.drawImage(src.bmp, b.x * ratio, b.y * ratio, b.w * ratio, b.h * ratio, 0, 0, sw, sh);
    const sm = c.imageSmoothingEnabled;
    c.imageSmoothingEnabled = false; // 放大必须无插值，否则又糊回去
    c.drawImage(tmp, 0, 0, sw, sh, dx, dy, dw, dh);
    c.imageSmoothingEnabled = sm;
  }

  /** 文字：变换之后用**文档坐标**直接画（x/y/lw/th 都是文档像素） */
  function paintText(c: CanvasRenderingContext2D, it: TextItem, v: { k: number; tx: number; ty: number }): void {
    c.translate(v.tx, v.ty);
    c.scale(v.k, v.k);
    if (it.rot) {
      const cen = centerOf(it);
      c.translate(cen.x, cen.y);
      c.rotate(it.rot);
      c.translate(-cen.x, -cen.y);
    }
    const padX = it.px * 0.1;
    const padY = it.px * 0.06;
    if (it.bg) {
      c.fillStyle = rgba(it.bg, 0.86);
      c.fillRect(it.x - padX, it.y - padY, it.lw + padX * 2, it.th + padY * 2);
    }
    const fam = it.font || FONT_STACK;
    c.font = `${it.px}px ${fam}`;
    /* 字距（2026-12-09）：与 measure 同一个值，否则折行点与绘制位置会对不上 */
    (c as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing = `${it.ls || 0}px`;
    c.textBaseline = 'alphabetic';
    c.textAlign = it.align === 'center' ? 'center' : it.align === 'right' ? 'right' : 'left';
    const tx = it.align === 'center' ? it.x + it.lw / 2 : it.align === 'right' ? it.x + it.lw : it.x;
    c.lineJoin = 'round';
    for (let i = 0; i < it.lines.length; i++) {
      const line = it.lines[i];
      if (!line) continue;
      const by = it.y + it.base + i * it.lh;
      const row = it.spans && it.spans[i] ? it.spans[i] : null;
      const rich = row && row.length > 0 && (row.length > 1 || row[0].b || row[0].c || row[0].i);
      if (rich) {
        /* 富文本行：逐段画，x 由排版算定（与导出的 <text x> 同一份数）。
           对齐三档在这里是**行首 x**，段内位置相对它偏移 —— 与 textSvg 的算法一致。 */
        const lx = it.align === 'center'
          ? it.x + (it.lw - it.lineW[i]) / 2
          : it.align === 'right' ? it.x + it.lw - it.lineW[i] : it.x;
        c.textAlign = 'left';
        if (it.stroke && it.strokeW > 0) {
          c.strokeStyle = it.stroke;
          c.lineWidth = it.strokeW;
          for (const sp of row) {
            if (!sp.t) continue;
            c.font = `${sp.i ? 'italic ' : ''}${sp.b ? '700 ' : ''}${it.px}px ${fam}`;
            c.strokeText(sp.t, lx + sp.x, by);
          }
        }
        for (const sp of row) {
          if (!sp.t) continue;
          c.font = `${sp.i ? 'italic ' : ''}${sp.b ? '700 ' : ''}${it.px}px ${fam}`;
          c.fillStyle = sp.c || it.style.color;
          c.fillText(sp.t, lx + sp.x, by);
        }
        c.font = `${it.px}px ${fam}`;
        continue;
      }
      /* 描边先画、填充后画 —— 和老壳的 strokeText→fillText 同序，
         也和导出 SVG 里「两条 <text>」的顺序一致。反过来的话描边会盖住字心半边。 */
      if (it.stroke && it.strokeW > 0) {
        c.strokeStyle = it.stroke;
        c.lineWidth = it.strokeW;
        c.strokeText(line, tx, by);
      }
      c.fillStyle = it.style.color;
      c.fillText(line, tx, by);
    }
  }

  function paintItem(c: CanvasRenderingContext2D, it: AnnoItem, v: { k: number; tx: number; ty: number }): void {
    const st = it.style;
    c.save();
    if (isMosaic(it)) {
      paintMosaic(c, it, v);
      c.restore();
      return;
    }
    if (isText(it)) {
      paintText(c, it, v);
      c.restore();
      return;
    }
    c.lineJoin = 'round';
    c.lineCap = 'round';
    c.strokeStyle = st.color;
    c.fillStyle = st.color;
    // 线宽按文档像素走：图上 8px 的线，缩到 25% 看就是 2 设备像素 —— 预览与导出同一条线
    c.lineWidth = Math.max(0.6, st.width * v.k);

    if (isSeg(it)) {
      const A = toDev(it.a, v);
      const B = toDev(it.b, v);
      if (it.kind === 'line') {
        c.beginPath();
        c.moveTo(A.x, A.y);
        c.lineTo(B.x, B.y);
        c.stroke();
      } else {
        /* 箭头复用 shared 里的头部几何：杆画到 base、三角由三个点给出。
           这里**不重算**角度与张角，否则导出（SVG）与预览迟早会分叉。 */
        const h = arrowHead(it);
        const base = toDev(h.base, v);
        if (arrowShaft(it)) {
          c.beginPath();
          c.moveTo(A.x, A.y);
          c.lineTo(base.x, base.y);
          c.stroke();
        }
        const t = toDev(h.tip, v);
        const l = toDev(h.left, v);
        const r = toDev(h.right, v);
        c.beginPath();
        c.moveTo(t.x, t.y);
        c.lineTo(l.x, l.y);
        c.lineTo(r.x, r.y);
        c.closePath();
        c.fill();
      }
      c.restore();
      return;
    }

    if (isPen(it)) {
      if (!it.pts.length) {
        c.restore();
        return;
      }
      // 单点：落一个圆点（点一下也应当留下痕迹，否则用户以为没画上）
      if (it.pts.length === 1) {
        const p = toDev(it.pts[0], v);
        c.beginPath();
        c.arc(p.x, p.y, Math.max(0.5, (st.width * v.k) / 2), 0, Math.PI * 2);
        c.fill();
        c.restore();
        return;
      }
      c.beginPath();
      const p0 = toDev(it.pts[0], v);
      c.moveTo(p0.x, p0.y);
      for (let i = 1; i < it.pts.length; i++) {
        const p = toDev(it.pts[i], v);
        c.lineTo(p.x, p.y);
      }
      c.stroke();
      c.restore();
      return;
    }

    /* 高亮 / 矩形 / 椭圆：都在「本地坐标 + 绕中心旋转」里画 */
    c.translate(v.tx, v.ty);
    c.scale(v.k, v.k);
    /* 进了 scale 之后的坐标系是**文档像素**，lineWidth 必须按文档给。
       以前沿用上面那行设备像素的 `st.width*v.k`，线宽被 k 又乘了一遍 ——
       753% 时 8px 的矩形线变成约 450 设备像素，空心框糊成实心块、和旁边的线粘在一起。
       写法等价于设备线宽 max(0.6, st.width*v.k)：文档线宽 = 那个值 / k。 */
    c.lineWidth = Math.max(0.6 / v.k, st.width);
    const cen = centerOf(it);
    c.translate(cen.x, cen.y);
    const rot = isRotatable(it) ? it.rot : 0;
    if (rot) c.rotate(rot);
    const b = boxOf(it);
    const w = b.w;
    const h2 = b.h;

    if (it.kind === 'highlight') {
      /* 荧光笔：multiply 混合。canvas 的 'multiply' 直接作用在已经画好的底图与
         已有标注上，和导出的 mix-blend-mode 同义。普通 alpha 会把字洗白。 */
      c.globalCompositeOperation = 'multiply';
      c.globalAlpha = Math.max(0.08, st.alpha / 100);
      c.fillStyle = st.color;
      roundRectPath(c, -w / 2, -h2 / 2, w, h2, it.radius);
      c.fill();
      c.restore();
      return;
    }

    if (it.kind === 'rect') {
      if (st.fill && st.alpha > 0) {
        c.globalAlpha = st.alpha / 100;
        c.fillRect(-w / 2, -h2 / 2, w, h2);
        c.globalAlpha = 1;
      }
      c.strokeRect(-w / 2, -h2 / 2, w, h2);
    } else {
      c.beginPath();
      c.ellipse(0, 0, Math.max(w / 2, 0.5), Math.max(h2 / 2, 0.5), 0, 0, Math.PI * 2);
      if (st.fill && st.alpha > 0) {
        c.globalAlpha = st.alpha / 100;
        c.fill();
        c.globalAlpha = 1;
      }
      c.stroke();
    }
    c.restore();
  }

  /** 旋转把手的设备坐标：框顶边中点沿本地 -y 方向外推 */
  function rotGripDev(it: AnnoItem, v: { k: number; tx: number; ty: number }, dpr: number): Pt {
    if (isSeg(it)) {
      // 线类：把手放在中点正上方，免得和两端点抢位置
      const c = toDev(centerOf(it), v);
      return { x: c.x, y: c.y - ROT_GRIP_PX * dpr };
    }
    const fb = frameBoxOf(it);
    /* 文字框的旋转引线长度跟着**框在屏幕上的高度**走。
       固定 26 CSS px 时：小字框只有十几像素高，引线看起来比框还长；
       大字框两百多像素高，引线又缩成一小截。这里按屏幕高度取 45%，
       夹在 12–44px，引线随之变长变短。 */
    const gripPx = isText(it)
      ? Math.max(12, Math.min(44, (fb.h * v.k) / dpr * 0.45))
      : ROT_GRIP_PX;
    // 本地 (0, -h/2) → 世界 → 设备，再沿同一方向外推
    /* 必须用 rotOf 而不是 isRotatable：文字**也能转**（rotOf 对文字返回 it.rot），
       但 isRotatable 只认框类 —— 用错了旋转圈就永远钉在正上方，框一转它就压在字上（四轮 6）。 */
    const rot = rotOf(it);
    /* 文字可见框比墨迹高：顶边与中心都取 frameBox。
       用 boxOf 时大字号的外推点会落进框内，引线也接不到框顶。 */
    const fc = { x: fb.x + fb.w / 2, y: fb.y + fb.h / 2 };
    const ly = -fb.h / 2;
    const wx = fc.x - ly * Math.sin(rot);
    const wy = fc.y + ly * Math.cos(rot);
    const d = toDev({ x: wx, y: wy }, v);
    const dx = Math.sin(rot);
    const dy = -Math.cos(rot);
    return { x: d.x + dx * gripPx * dpr, y: d.y + dy * gripPx * dpr };
  }

  /** 这个图元能不能转（马赛克不能：像素化要求轴对齐。见 shared 里 MosaicItem 的注释） */
  function canRotate(it: AnnoItem): boolean {
    return !isMosaic(it) && !isSeg(it);
  }

  function paintSelection(c: CanvasRenderingContext2D, it: AnnoItem, v: { k: number; tx: number; ty: number }, frameOnly = false): void {
    const dpr = deps.dpr();
    const P = dpr;
    c.save();
    c.strokeStyle = '#4da3ff';
    c.lineWidth = 1.2 * P;
    c.setLineDash([5 * P, 4 * P]);
    if (isSeg(it)) {
      /* 短箭头没有杆时，虚线从三角底边开始。以 it.a 画会拖一条穿出三角的
         蓝线，和外面那颗尾手柄一起把「箭头到底有多大」看错。 */
      const A = toDev(segTailPoint(it), v);
      const B = toDev(it.b, v);
      c.beginPath();
      c.moveTo(A.x, A.y);
      c.lineTo(B.x, B.y);
      c.stroke();
    } else {
      const b = isText(it) ? frameBoxOf(it) : boxOf(it);
      /* 文字用**和编辑态同一尺寸**的框（2026-12-12 用户第 2 条）：
         editW/H 是 textarea 的实宽高；没有（老场景/未编辑过）才退回紧贴墨迹的 bbox。
         不再向外加 4 设备像素：虚线框与 handlesOf 必须共用同一个 frameBox，
         否则四个方块会缩在虚线里面。 */
      const fw = b.w;
      const fh = b.h;
      const cen = toDev({ x: b.x + fw / 2, y: b.y + fh / 2 }, v);
      /* 框在这里绕中心转了坐标系（translate + rotate）。**必须就地收回来**：
         下面手柄用的是绝对设备坐标，多带一次 cen 就会整片甩到右下角去 ——
         用户看到的是「手柄飘在别处、点它没反应」，报上来就是「命中判定偏上」
         （2026-12-05 R2 反馈 2/6，两类图元同一个根因）。 */
      c.save();
      c.translate(cen.x, cen.y);
      const rot = rotOf(it);   // 文字也要跟着转（四轮 6），不能用 isRotatable
      if (rot) c.rotate(rot);
      const w = fw * v.k;
      const h2 = fh * v.k;
      c.strokeRect(-w / 2, -h2 / 2, w, h2);
      c.restore();
    }
    c.setLineDash([]);
    /* 正在输入的那条：只留一个细框当「编辑框」，不画手柄和旋转圈。
       打字时手柄没有意义（拖它反而会退出输入），而且会和 textarea 的原生光标抢注意力（P3）。 */
    if (frameOnly) {
      c.restore();
      return;
    }
    // 手柄：圆点给线（两个端点），方块给框（8 个）—— 形状不同，一眼能分清拖的是哪种
    for (const h of handlesOf(it)) {
      const d = toDev({ x: h.x, y: h.y }, v);
      const r = (HANDLE_PX / 2) * P;
      c.beginPath();
      if (isSeg(it)) c.arc(d.x, d.y, r, 0, Math.PI * 2);
      else c.rect(d.x - r, d.y - r, r * 2, r * 2);
      c.fillStyle = '#fff';
      c.fill();
      c.lineWidth = 1.4 * P;
      c.strokeStyle = '#2f7fd6';
      c.stroke();
    }
    /* 旋转把手：一条引线 + 一个空心圈（和缩放手柄区分开）。
       马赛克不画 —— 它转不了（像素化只能在轴对齐矩形里做），
       画一个点了没反应的把手比不画更让人困惑。 */
    if (canRotate(it)) {
      const g = rotGripDev(it, v, dpr);
      const rot = rotOf(it);   // 引线要跟着框一起转（四轮 6）
      /* 引线起点必须是**可见框**的顶边中点，不能是墨迹框顶边：文字上下有 pad，
         从墨迹顶边起画时，放大后整条线会落在框内、看起来和框脱开。 */
      const fb = frameBoxOf(it);
      const fc = { x: fb.x + fb.w / 2, y: fb.y + fb.h / 2 };
      const ly = -fb.h / 2;
      const top = toDev({ x: fc.x - ly * Math.sin(rot), y: fc.y + ly * Math.cos(rot) }, v);
      c.beginPath();
      c.moveTo(top.x, top.y);
      c.lineTo(g.x, g.y);
      c.strokeStyle = '#4da3ff';
      c.lineWidth = 1.2 * P;
      c.stroke();
      c.beginPath();
      c.arc(g.x, g.y, 5 * P, 0, Math.PI * 2);
      c.fillStyle = '#fff';
      c.fill();
      c.strokeStyle = '#2f7fd6';
      c.lineWidth = 1.4 * P;
      c.stroke();
    }
    c.restore();
  }

  /** 编辑框（2026-12-09 二轮）：**用实时重排后的 bbox 画**，不用场景里的旧尺寸。
   *  上一轮把 textarea 的 outline 去掉后改由画布画框，但空文本 `lw=0` → 框是一条竖线，
   *  用户看到的是「没有输入框」；而且 `it.lw` 在编辑中不更新 → 框不随输入变长。
   *  这里以 live 的 lw/th 为准，并给空文本兜一个「一个字宽」，保证刚点下去就看得见。 */
  function paintEditFrame(c: CanvasRenderingContext2D, it: TextItem, v: { k: number; tx: number; ty: number }): void {
    const dpr = deps.dpr();
    const b = frameBoxOf(it);
    /* 用透明 textarea 的**真实宽高**画框（2026-12-12 用户第 1/2 条）：
       空文本 textarea 宽 0.4em、textIndent 0.2em，光标正好在中间；
       以前框按 boxOf().w（≈0）画，右框离光标远，左框贴着字。
       editW/H 由 main 的 syncEditorBox 每次输入/缩放后写入，所以框和编辑区永远同尺寸。 */
    const wDoc = b.w;
    const hDoc = b.h;
    const p = toDev({ x: b.x, y: b.y }, v);
    /* 只留 2 设备像素的外衬，避免虚线压住文字；左右对称，光标在空文本里居中。 */
    const pad = 2 * dpr;
    c.save();
    c.strokeStyle = '#4da3ff';
    c.lineWidth = 1.2 * dpr;
    c.setLineDash([5 * dpr, 4 * dpr]);
    c.strokeRect(p.x - pad, p.y - pad, wDoc * v.k + pad * 2, hDoc * v.k + pad * 2);
    c.setLineDash([]);
    c.restore();
  }

  /** 只画标注层。main 在「图画完之后」调它一次，不单独开第二块 canvas（否则框会晚一帧） */
  /* 自绘光标的闪动相位。用户要「3 个像素、而且要闪」。
     以前是每帧画一条常亮红条，宽度还按 px*0.055*k 算 —— 放大后能到 6 CSS。
     现在宽度固定 3 CSS px，按 530ms 亮/灭（与系统光标同节奏）。 */
  let caretTimer: number | null = null;
  let caretOn = true;
  let caretKey = '';
  /** 选区或文字一变就重置成「亮」，避免刚敲完字光标正好处在灭的那半拍 */
  function caretBlink(key: string): boolean {
    if (caretKey !== key) {
      caretKey = key;
      caretOn = true;
      if (caretTimer !== null) { window.clearInterval(caretTimer); caretTimer = null; }
    }
    if (caretTimer === null) {
      caretTimer = window.setInterval(() => {
        caretOn = !caretOn;
        deps.redraw();
      }, 530);
    }
    return caretOn;
  }
  function caretStop(): void {
    if (caretTimer !== null) { window.clearInterval(caretTimer); caretTimer = null; }
    caretKey = '';
    caretOn = true;
  }

  /** 编辑态选区：按**同一份排版**逐行、逐段画，不再用原生 textarea 的
   *  行框选区 —— 后者高度是 line-height，行距一调就从墨迹框下面多出一截。
   *  这里每行只取字形高，蓝底落在字身上，与虚线编辑框同心。 */
  function paintLiveSelection(
    c: CanvasRenderingContext2D,
    it: TextItem,
    v: { k: number; tx: number; ty: number },
    ranges: Array<[number, number]>,
    sel: { s: number; e: number }
  ): void {
    const s = Math.max(0, Math.min(it.text.length, Math.min(sel.s, sel.e)));
    const e = Math.max(0, Math.min(it.text.length, Math.max(sel.s, sel.e)));
    if (e <= s) return;
    const glyphH = Math.max(1, it.th - (it.lines.length - 1) * it.lh);
    c.save();
    c.fillStyle = 'rgba(77,163,255,.28)';
    for (let li = 0; li < ranges.length; li++) {
      const [a, b] = ranges[li];
      if (b < s || a >= e) continue;
      const lo = Math.max(a, s);
      const hi = Math.min(b, e);
      if (hi <= lo) continue;
      const lineX = it.align === 'center'
        ? it.x + (it.lw - (it.lineW[li] || 0)) / 2
        : it.align === 'right' ? it.x + it.lw - (it.lineW[li] || 0) : it.x;
      const row = it.spans && it.spans[li] ? it.spans[li] : [];
      let at = a;
      for (const sp of row) {
        const s0 = at;
        const s1 = at + sp.t.length;
        at = s1;
        const o0 = Math.max(lo, s0);
        const o1 = Math.min(hi, s1);
        if (o1 <= o0) continue;
        const pre = sp.t.slice(0, o0 - s0);
        const piece = sp.t.slice(o0 - s0, o1 - s0);
        if (!piece) continue;
        const preW = pre ? measure(pre, it.px, sp.b, { font: it.font, ls: it.ls, i: sp.i }).w : 0;
        const w = measure(piece, it.px, sp.b, { font: it.font, ls: it.ls, i: sp.i }).w;
        const x = (lineX + sp.x + preW) * v.k + v.tx;
        const y = (it.y + li * it.lh) * v.k + v.ty;
        c.fillRect(x, y, w * v.k, glyphH * v.k);
      }
    }
    c.restore();
  }

  function draw(): void {
    const c = deps.ctx();
    const v = deps.view();
    if (!c || !v) return;
    const marquee = drag && drag.mode === 'marquee' ? drag : null;
    const live = deps.liveText ? deps.liveText() : null;
    if (!live) caretStop();
    /* live 要参与「空场景直接返回」的判断：新建文字时 items 还是空的，
       但用户已经在打字了，这时返回等于屏幕上看不见自己打的字。 */
    if (!items.length && !draft && !marquee && !guideX.length && !guideY.length && !live) return;
    c.save();
    /* 画布内容一律裁在图片范围内（2026-12-09 三轮 6）：被拖到边上、或缩放后超出去的部分，
       不能在周围的黑色背景上露出来 —— 用户要的就是「超出图片的部分裁剪掉」。
       文档矩形换到屏幕（设备像素）：左上 (tx,ty)，尺寸 w*k × h*k。 */
    const clipDoc = deps.doc();
    if (clipDoc) {
      c.beginPath();
      c.rect(v.tx, v.ty, clipDoc.w * v.k, clipDoc.h * v.k);
      c.clip();
    }
    let livePainted = false;
    let liveTmp: TextItem | null = null;
    let liveRanges: Array<[number, number]> | null = null;
    /* 编辑中的这一条按「最小屏幕字号」渲染（五轮 1）：正文的 px 是文档像素，
       8px 在 24% 缩放下只有 1.9 个设备像素，字母必然糊成一团。 */
    const disp = (t: TextItem): number => editDisplayPx(t.px, v.k);
    for (const it of items) {
      /* 编辑中的那条：用 textarea 的实时内容重排后渲染，而不是场景里的旧文本 */
      if (live && it.id === live.id && isText(it)) {
        const tmp: TextItem = {
          ...it,
          px: disp(it),
          text: live.text,
          seg: live.seg && live.seg.length ? live.seg.map((s) => ({ ...s })) : undefined
        };
        /* 清空已有文字后，别让旧的折行宽度继续撑大空框和虚线框。 */
        if (!tmp.text) tmp.maxW = 0;
        const L = layoutLiveText(tmp, it.px);
        tmp.lines = L.lines;
        tmp.lineW = L.lineW;
        tmp.lw = L.lw;
        tmp.lh = L.lh;
        tmp.base = L.base;
        tmp.th = L.th;
        tmp.spans = L.spans;
        paintItem(c, tmp, v);
        liveTmp = tmp;
        liveRanges = L.ranges;
        livePainted = true;
        continue;
      }
      paintItem(c, it, v);
    }
    /* 新建中的空文字还没进场景（items 里没有它）：画一份实时快照，
       否则 textarea 的字是透明的，画布上什么都没有。 */
    if (live && !livePainted && isText(live)) {
      const tmp: TextItem = { ...live, px: disp(live) };
      if (!tmp.text) tmp.maxW = 0;
      const L = layoutLiveText(tmp, live.px);
      tmp.lines = L.lines;
      tmp.lineW = L.lineW;
      tmp.lw = L.lw;
      tmp.lh = L.lh;
      tmp.base = L.base;
      tmp.th = L.th;
      tmp.spans = L.spans;
      paintItem(c, tmp, v);
      liveTmp = tmp;
      liveRanges = L.ranges;
    }
    if (draft) paintItem(c, draft, v);
    /* 选区必须对「新建中的文字」和「双击重开的已有文字」都画。
       以前只有新建分支画；已有文字重开后只画字不画蓝底，拖选时看不见选中范围。 */
    if (liveTmp && liveRanges) {
      const selNow = deps.liveSel ? deps.liveSel() : null;
      if (selNow && selNow.e > selNow.s) paintLiveSelection(c, liveTmp, v, liveRanges, selNow);
    }
    /* 编辑中的那条**不画选中框**：它已经有 paintEditFrame 那一层了。
       两层叠在一起就是用户截图里的「内层贴字、外层更大」的两层框（二轮 3）。 */
    for (const i of selIdx()) {
      if (live && items[i].id === live.id) continue;
      paintSelection(c, items[i], v);
    }
    /* 编辑框画在最后：它的尺寸来自上面那份**实时重排**的临时副本，
       所以框与画布上的字、与用户已经打出来的范围始终一致（二轮 2/3）。 */
    if (liveTmp) paintEditFrame(c, liveTmp, v);
    /* 自绘输入光标（2026-12-09 五轮 2/3/4）：
       原生 caret 的宽度和垂直位置都改不了 —— 1px 宽、永远在 textarea 行框里居中，
       行距一调就跟着跑、字号一小就看不见。这里按**同一份排版结果**画一条：
         · 位置 = 该行起始 x + 前缀宽度 → 永远与字对齐；
         · 垂直 = 这一行的行框（y + 行号×行高），行距怎么调都贴着字；
         · 宽度按屏幕像素给，至少 2 个设备像素，比原生那条清楚。 */
    if (liveTmp && liveRanges) {
      const sel = deps.liveSel ? deps.liveSel() : null;
      if (sel) {
        const s = Math.max(0, Math.min(liveTmp.text.length, sel.s));
        const se = Math.max(0, Math.min(liveTmp.text.length, sel.e));
        let li = 0;
        for (let i = 0; i < liveRanges.length; i++) if (liveRanges[i][0] <= s) li = i;
        const a = liveRanges[li] ? liveRanges[li][0] : 0;
        const line = liveTmp.lines[li] || '';
        const col = Math.max(0, Math.min(line.length, s - a));
        const prefix = line.slice(0, col);
        const preW = prefix
          ? measure(prefix, liveTmp.px, false, { font: liveTmp.font, ls: liveTmp.ls }).w
          : 0;
        const lineX = liveTmp.align === 'center'
          ? liveTmp.x + (liveTmp.lw - (liveTmp.lineW[li] || 0)) / 2
          : liveTmp.align === 'right' ? liveTmp.x + liveTmp.lw - (liveTmp.lineW[li] || 0) : liveTmp.x;
        /* 光标高度 = **这一行的字形高**，不是行高（五轮 3）：
           行距调到 2.4 时行框比字高一倍，光标跟着行框走就会上下各伸出半个字，
           看起来「光标没和文字对齐」。单行字形高 = th - (行数-1)*行高。 */
        const glyphDoc = Math.max(1, liveTmp.th - (liveTmp.lines.length - 1) * liveTmp.lh);
        /* 空输入框没有墨迹可贴：光标必须落在**可见框的垂直中心**。
           以前直接从 it.y 起画，框高是 textarea 的行高（1.18em）、光标高只有字形高（≈0.98em），
           上方贴着框顶、下方空一截，用户看到的就是「光标太靠上」。
           有字时仍贴第一行墨迹顶（frameBoxOf 已按 pad 等距留白）。 */
        const emptyCaret = liveTmp.text.length === 0;
        /* 空框的横向也走**可见框**中心。原先用 it.x（插入点）——正常位置时
           syncEditorBox 的 leftDoc = it.x - wDoc/2 让插入点正好居中；但点得靠图片右边时，
           框会被夹回画布/图片边界，框整体左移或右侧被裁掉，插入点仍停在原处，
           光标就跑到框的右侧（用户截图 2）。这里取 frameBoxOf 与图片矩形的交集中心：
           框没被裁时就是框心；右侧被图片裁掉时也不会跑到裁掉的那半边上。
           有字时仍贴这一行前缀。 */
        const fb = emptyCaret ? frameBoxOf(liveTmp) : null;
        let cx = (lineX + preW) * v.k + v.tx;
        let y0 = (liveTmp.y + li * liveTmp.lh) * v.k + v.ty;
        if (fb) {
          const lx = clipDoc ? Math.max(fb.x, 0) : fb.x;
          const rx = clipDoc ? Math.min(fb.x + fb.w, clipDoc.w) : fb.x + fb.w;
          const ty = clipDoc ? Math.max(fb.y, 0) : fb.y;
          const by = clipDoc ? Math.min(fb.y + fb.h, clipDoc.h) : fb.y + fb.h;
          cx = ((lx + rx) / 2) * v.k + v.tx;
          y0 = ((ty + by) / 2 - glyphDoc / 2) * v.k + v.ty;
        }
        const glyphDev = Math.max(4 * deps.dpr(), glyphDoc * v.k);
        /* 宽度固定 3 CSS px：以前按 px*0.055*k 给，753% 下能到 6 CSS、像一根红条。
           高度仍是这一行的字形高（见上）。 */
        const wDev = 3 * deps.dpr();
        /* 有选区时浏览器自己在画选区高亮，光标不画（与原生一致）；只在插入点闪 */
        if (s === se) {
          const on = caretBlink(`${s}:${liveTmp.text.length}:${liveTmp.px}`);
          if (on) {
            c.save();
            c.fillStyle = '#ff3b30';
            c.fillRect(cx - wDev / 2, y0, wDev, glyphDev);
            c.restore();
          }
        } else {
          /* 有选区 = 没有插入点：把闪动定时器停掉，别在后台空转重画 */
          caretStop();
        }
      }
    }
    /* 框选与辅助线都画在最上面：它们是「正在发生的手势」，被图元盖住就等于没有 */
    if (marquee) paintMarquee(c, marquee.box, v);
    paintGuides(c, v);
    c.restore();
  }

  /* ---------------- 指针 ---------------- */

  function tolDoc(): number {
    const v = deps.view();
    const dpr = deps.dpr();
    // 屏幕 11 逻辑像素的容差换到文档像素：缩得越小，容差越大（否则手柄根本点不着）
    return v && v.k ? (11 * dpr) / v.k : 11;
  }

  /** 旋转把手的设备半径（判断是否点到它） */
  function hitRotGrip(sx: number, sy: number): boolean {
    const it = sel >= 0 ? items[sel] : null;
    const v = deps.view();
    if (!it || !v) return false;
    const g = rotGripDev(it, v, deps.dpr());
    return Math.hypot(sx - g.x, sy - g.y) <= 9 * deps.dpr();
  }

  /**
   * 对齐辅助线（R2-D7，**不再吸附**）。
   *
   * 对位方式与 PS/Figma 的「智能参考线」一致：把「我方三条线」（左/中/右 或 上/中/下）
   * 与「目标线」逐一比，落在阈值内就把那条目标线记下来，拖动时画一条贯穿画布的虚线。
   * 阈值是**屏幕**像素（6 CSS px）再折回文档 —— 写死文档像素的后果是「缩到 10% 时
   * 怎么拖都看不到线，放大到 400% 时线满天飞」。
   *
   * 目标线：画布两条边 + 两条中线，以及**其它图元**的边与中线。不含被拖的这几个自己
   * （否则它们会互相对齐，线一直在自己身上闪）。
   *
   * 位置**一个像素都不改**：用户要的是「看得出对齐」，不是「替他决定位置」。
   */
  function alignGuides(ids: number[], dx: number, dy: number): void {
    guideX = [];
    guideY = [];
    alignLast = null;
    const v = deps.view();
    if (!v || !v.k || !ids.length) return;
    const doc = deps.doc();
    const dpr = deps.dpr();
    const tol = (6 * dpr) / v.k;
    const mine = ids.map((i) => bboxOf(items[i])).filter(Boolean) as Box[];
    if (!mine.length) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const b of mine) {
      if (b.x < x0) x0 = b.x;
      if (b.y < y0) y0 = b.y;
      if (b.x + b.w > x1) x1 = b.x + b.w;
      if (b.y + b.h > y1) y1 = b.y + b.h;
    }
    const xs: number[] = [];
    const ys: number[] = [];
    if (doc) { xs.push(0, doc.w / 2, doc.w); ys.push(0, doc.h / 2, doc.h); }
    const inSet = new Set(ids);
    for (let i = 0; i < items.length; i++) {
      if (inSet.has(i)) continue;
      const b = bboxOf(items[i]);
      if (!b) continue;
      xs.push(b.x, b.x + b.w / 2, b.x + b.w);
      ys.push(b.y, b.y + b.h / 2, b.y + b.h);
    }
    /* 我方按「拖过去之后」的位置算，否则线比图元早一格出现 */
    const pick = (base: number, size: number, lines: number[], out: number[]): void => {
      for (const o of [base, base + size / 2, base + size]) {
        for (const t of lines) {
          if (Math.abs(t - o) <= tol && !out.includes(t)) out.push(t);
        }
      }
    };
    pick(x0 + dx, x1 - x0, xs, guideX);
    pick(y0 + dy, y1 - y0, ys, guideY);
    alignLast = { tol, x: guideX.slice(), y: guideY.slice() };
  }

  /** 画辅助线：贯穿画布的 1px 虚线（设备像素，不随缩放变粗） */
  function paintGuides(c: CanvasRenderingContext2D, v: { k: number; tx: number; ty: number }): void {
    if (!guideX.length && !guideY.length) return;
    const P = deps.dpr();
    c.save();
    c.strokeStyle = '#4da3ff';
    c.lineWidth = 1 * P;
    c.setLineDash([4 * P, 4 * P]);
    for (const x of guideX) {
      const dx = Math.round(x * v.k + v.tx) + 0.5;
      c.beginPath();
      c.moveTo(dx, 0);
      c.lineTo(dx, c.canvas.height);
      c.stroke();
    }
    for (const y of guideY) {
      const dy = Math.round(y * v.k + v.ty) + 0.5;
      c.beginPath();
      c.moveTo(0, dy);
      c.lineTo(c.canvas.width, dy);
      c.stroke();
    }
    c.setLineDash([]);
    c.restore();
  }

  /** 框选的虚线框（屏幕空间：它是「正在框」的提示，不是图上的内容） */
  function paintMarquee(c: CanvasRenderingContext2D, b: Box, v: { k: number; tx: number; ty: number }): void {
    const P = deps.dpr();
    const x = b.x * v.k + v.tx;
    const y = b.y * v.k + v.ty;
    const w = b.w * v.k;
    const h = b.h * v.k;
    c.save();
    c.fillStyle = 'rgba(77,163,255,0.12)';
    c.fillRect(x, y, w, h);
    c.strokeStyle = '#4da3ff';
    c.lineWidth = 1 * P;
    c.setLineDash([4 * P, 3 * P]);
    c.strokeRect(x + 0.5, y + 0.5, w, h);
    c.setLineDash([]);
    c.restore();
  }

  /** 设备像素 → 文档坐标，**不夹**，并告诉调用方是否落在图片外（2026-12-09 三轮 5/6）。
      用户要求「图片外部不能对图片编辑」：`down` 用它判断，起手点在图外就整笔作废，
      而不是把落点吸到边上、于是在边缘还能点出文字框。`move`/`up` 仍用夹过的 toDoc，
      保证拖到外面也只是停住，不会把草稿画出去。 */
  function toDocRaw(sx: number, sy: number): { x: number; y: number; out: boolean } | null {
    const v = deps.view();
    if (!v || !v.k) return null;
    const x = (sx - v.tx) / v.k;
    const y = (sy - v.ty) / v.k;
    const d = deps.doc();
    const out = !!d && (x < 0 || y < 0 || x > d.w || y > d.h);
    return { x, y, out };
  }

  function down(sx: number, sy: number, add = false, noCreate = false): boolean {
    if (!active) return false;
    const raw = toDocRaw(sx, sy);
    if (!raw) return false;
    /* 图片外一律不响应（2026-12-09 三轮 5/6）：起手点在图外，整笔不开始。
       之前 toDoc 会把点吸到最近的边上，于是「图外按下」变成「在边缘起笔」，
       用户看到的就是「点图片外面也能在图上写字」。 */
    if (raw.out) return false;
    const p = toDoc(sx, sy);
    if (!p) return false;

    // 1) 旋转把手优先（它在框外，不会和缩放手柄抢）
    if (hitRotGrip(sx, sy) && sel >= 0 && items[sel] && canRotate(items[sel])) {
      const it = items[sel];
      const c = centerOf(it);
      drag = {
        mode: 'rotate', at0: Math.atan2(p.y - c.y, p.x - c.x),
        rot0: rotOf(it), center: c, snap: snap(), moved: false
      };
      return true;
    }

    // 2) 缩放手柄（选中之后才能拖）
    if (sel >= 0 && items[sel]) {
      const it = items[sel];
      const h = hitHandle(it, p, tolDoc());
      if (h) {
        if (isSeg(it)) {
          const tailBase = it.kind === 'arrow' && h === 'a' && !arrowShaft(it)
            ? arrowBackEdge(it)
            : undefined;
          const tailHead0 = it.kind === 'arrow' && h === 'a' ? arrowHead(it).size : undefined;
          drag = {
            mode: 'endpoint', which: h as 'a' | 'b', snap: snap(), moved: false,
            ...(tailBase ? { tailBase } : {}),
            ...(tailHead0 !== undefined ? { tailHead0 } : {})
          };
        } else if (isText(it)) {
          drag = { mode: 'resizetext', handle: h as HandleId, at: p, snap: snap(), box0: frameBoxOf(it), moved: false };
        } else {
          drag = { mode: 'resize', handle: h as HandleId, at: p, snap: snap(), moved: false };
        }
        return true;
      }
    }

    // 3) 命中图元 → 选中并准备移动
    const hit = hitTest(items, p, tolDoc());
    if (hit >= 0) {
      if (add) {
        /* Shift+单击 = 加选/减选。不移不拖：按下的语义是「改选择」，不是「开始拖」。
           减选时如果点的是主选中，把主选中让给 extra 里第一个 —— 否则「减掉了但框还在」。 */
        const cur = selIdx();
        if (cur.includes(hit)) {
          if (hit === sel) {
            sel = cur.find((i) => i !== hit) ?? -1;
            extra = cur.filter((i) => i !== hit && i !== sel);
          } else {
            extra = cur.filter((i) => i !== hit);
          }
        } else {
          extra = [...cur, hit];
        }
        deps.changed();
        deps.redraw(true);
        return true;
      }
      pressOnSel = sel === hit && extra.length === 0;
      sel = hit;
      extra = [];
      drag = { mode: 'move', at: p, snap: snap(), moved: false };
      deps.changed();
      deps.redraw(true);
      return true;
    }

    /* 4) 空白处：清空选择，然后起一笔新图元。
       Shift 按在空白处是**框选**（R2-D3），不是画新图元 —— 这时用户按着修饰键，
       意图明确是「改选择」，而且**不清空**已有选择（Shift 的语义是「在已有的之外再加」）。 */
    if (add) {
      drag = { mode: 'marquee', at: p, box: { x: p.x, y: p.y, w: 0, h: 0 }, base: selIdx() };
      deps.redraw(true);
      return true;
    }
    sel = -1;
    extra = [];
    deps.changed();
    /* 刚关掉输入框的这一下点空白 = 取消，不在这里再开一个新的（2026-12-09 三轮 4）。
       用户原话：「有操作时直接操作，没有操作时，点击一次空白是取消，不是直接换位置」。 */
    if (noCreate) {
      deps.redraw(true);
      return true;
    }
    if (tool === 'text') {
      drag = { mode: 'newtext', at: p };
      deps.redraw(true);
      return true;
    }
    drag = { mode: 'new', start: p };
    /* 草稿等指针真的移过 4 CSS px 再建。
       以前这里立刻 newItem：矩形/马赛克有 MIN_SIZE 地板，单击也会先闪出一个 4×4；
       画笔还会在按下时先落一个圆点。现在按下画布不出现任何形状。 */
    draft = null;
    deps.redraw(true);
    return true;
  }

  /** 文字缩放后把**没被拖的那条边/角**钉回 b1。
   *  字号必须取整、折行宽度也会取整，syncTextFrame() 得到的实际框不会刚好等于 b1；
   *  以前只把左上角设成 b1.x/b1.y，于是拖 NW/NE/SW 时对角会被尺寸误差推走。
   *  这里按手柄方向把锚边/锚角对齐，拖 SE 时锚左上、拖 NW 时锚右下，依此类推。 */
  function anchorTextFrame(it: TextItem, b1: Box, handle: HandleId): void {
    const h = HANDLES.find((x) => x.id === handle);
    if (!h) return;
    const f = frameBoxOf(it);
    let dx = 0;
    let dy = 0;
    if (h.hx === -1) dx = (b1.x + b1.w) - (f.x + f.w);
    else if (h.hx === 1) dx = b1.x - f.x;
    if (h.hy === -1) dy = (b1.y + b1.h) - (f.y + f.h);
    else if (h.hy === 1) dy = b1.y - f.y;
    it.x += dx;
    it.y += dy;
  }

  function move(sx: number, sy: number): void {
    const p = toDoc(sx, sy);
    if (!p) return;
    if (!drag) {
      // 没在拖：只更新光标（悬停反馈），不改场景
      hoverCursor(sx, sy);
      return;
    }
    if (drag.mode === 'new') {
      /* 真正的位移过线之后才建草稿。单击不建任何图元；
         矩形/椭圆/马赛克/高亮也不会先闪一个 MIN_SIZE 的小块。 */
      if (!drag.moved) {
        const dv0 = deps.view();
        const thrDev = 4 * deps.dpr();
        if (!dv0 || Math.hypot(p.x - drag.start.x, p.y - drag.start.y) * dv0.k < thrDev) return;
        drag.moved = true;
        draft = newItem(tool, drag.start, p);
      }
      if (!draft) return;
      if (isSeg(draft)) {
        draft.b = p;
      } else if (isPen(draft)) {
        /* 画笔：逐点追加。**只在离上一个点足够远时追加** ——
           鼠标每 8ms 报一次事件，全存下来一条线能有上万点，
           SVG 体积与 librsvg 的解析都跟着涨，而形状上根本看不出差别。 */
        const last = draft.pts[draft.pts.length - 1];
        const minGap = 1.2; // 文档像素
        if (!last || Math.hypot(p.x - last.x, p.y - last.y) >= minGap) {
          if (draft.pts.length < 20000) draft.pts.push(p);
        }
      } else if (isBoxed(draft)) {
        draft.box = {
          x: Math.min(drag.start.x, p.x), y: Math.min(drag.start.y, p.y),
          w: Math.abs(p.x - drag.start.x), h: Math.abs(p.y - drag.start.y)
        };
      }
      deps.redraw(true);
      return;
    }
    if (drag.mode === 'marquee') {
      const a = drag.at;
      drag.box = {
        x: Math.min(a.x, p.x), y: Math.min(a.y, p.y),
        w: Math.abs(p.x - a.x), h: Math.abs(p.y - a.y)
      };
      /* 框到就算选中：用**包围盒相交**而不是「整个装进去」——
         斜着拖一个框时，只要压住一半就该被选上，否则用户要拖得比图元还大 */
      const b = drag.box;
      const hit: number[] = [];
      for (let i = 0; i < items.length; i++) {
        const bb = bboxOf(items[i]);
        if (!bb) continue;
        if (bb.x <= b.x + b.w && bb.x + bb.w >= b.x && bb.y <= b.y + b.h && bb.y + bb.h >= b.y) hit.push(i);
      }
      const all: number[] = [];
      const seen = new Set<number>();
      for (const i of [...drag.base, ...hit]) if (!seen.has(i)) { seen.add(i); all.push(i); }
      all.sort((x, y) => x - y);
      sel = all.length ? all[0] : -1;
      extra = all.slice(1);
      deps.redraw(true);
      return;
    }
    if (drag.mode === 'move' && sel >= 0 && items[sel]) {
      const dv = deps.view();
      if (!dv) return;
      let rawX = p.x - drag.at.x;
      let rawY = p.y - drag.at.y;
      // 够不上「一个设备像素」的抖动不算移动：否则手抖一下也落一步历史
      if ((Math.abs(rawX) + Math.abs(rawY)) * dv.k < MOVE_EPS) return;
      /* 整组一起走：只动主选中的话，用户会看到「组里的框动了、别的没动」，
         然后松手才发现组已经被拆散了。增量式（相对上一次位置）而不是从快照重算：
         整组从快照重算要缓一份 N 个图元的 JSON，拖动每帧都解析一次太重。 */
      const ids = selIdx();
      /* 不许拖出图片（2026-12-09 用户要求：文字和其它标注都受图片约束）。
         按**整组**的包围盒夹一次，拖到边上就停住，而不是「先出去再拉回来」。 */
      const doc = deps.doc();
      if (doc && ids.length) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const i of ids) {
          const b = bboxOf(items[i]);
          if (!b) continue;
          x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
          x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
        }
        if (isFinite(x0)) {
          if (x1 - x0 <= doc.w) rawX = Math.max(-x0, Math.min(doc.w - x1, rawX));
          if (y1 - y0 <= doc.h) rawY = Math.max(-y0, Math.min(doc.h - y1, rawY));
        }
      }
      if (!rawX && !rawY) return;
      alignGuides(ids, rawX, rawY);
      for (const i of ids) moveBy(items[i], rawX, rawY);
      drag.at = p;
      drag.moved = true;
      deps.redraw(true);
      return;
    }
    if (drag.mode === 'resize' && sel >= 0 && items[sel]) {
      const it = items[sel];
      if (isBoxed(it)) {
        resizeTo(it, drag.handle, p);
      } else if (isPen(it)) {
        resizePen(it, drag.handle, p);
      } else {
        return;
      }
      drag.moved = true;
      deps.redraw(true);
      return;
    }
    if (drag.mode === 'resizetext' && sel >= 0 && items[sel] && isText(items[sel])) {
      const it = items[sel] as TextItem;
      const d = drag;
      /* 从**快照**取原始字号再乘比例，而不是在 it.px 上反复乘 ——
         后者每帧乘一次 1.02，拖两秒就是 1.02^120 ≈ 11 倍。 */
      const baseList = JSON.parse(d.snap) as AnnoItem[];
      const base = baseList.find((x) => x.id === it.id);
      if (!base || !isText(base)) return;
      const b1 = boxFromHandle(d.box0, it.rot, d.handle, p);
      /* 2026-12-09：**左右手柄改折行宽度，其余改字号**。
         以前拖任何手柄都改字号 —— 想调「这段字在哪里折行」只能去面板找那个
         0–1600 的滑杆，而滑杆数字和用户看到的框宽没有对应关系。成熟标注工具
         （微信截图 / Figma / ShareX）都是直接拖框边定宽度。 */
      const hd = HANDLES.find((x) => x.id === d.handle);
      if (hd && hd.hy === 0 && hd.hx !== 0) {
        /* b1 是**可见框**，maxW 是墨迹折行宽：先扣掉左右 pad，否则拖一次框就变宽。 */
        const pad0 = it.editPadX || 0;
        const w1 = Math.max(0, Math.round(b1.w - pad0 * 2));
        if (w1 !== it.maxW) {
          it.maxW = w1;
          relayout(it);
          syncTextFrame(it);
          it.x = b1.x + (it.editPadX || 0);
          /* 左柄锚右边、右柄锚左边；只改宽度时也必须钉住对面。 */
          anchorTextFrame(it, b1, d.handle);
          drag.moved = true;
        }
        return;
      }
      const sx = d.box0.w > 0 ? b1.w / d.box0.w : 1;
      const sy = d.box0.h > 0 ? b1.h / d.box0.h : 1;
      // 拖上下边看高比、角上是宽高都变（取宽比）
      const k = hd && hd.hx !== 0 ? sx : sy;
      const px1 = clamp(Math.round(base.px * k), MIN_PX, MAX_PX);
      if (px1 !== it.px) {
        it.px = px1;
        // 折行宽同比例跟着走：否则放大字号后原来折三行的变成五行
        if (base.maxW > 0) it.maxW = Math.max(0, base.maxW * (px1 / base.px));
        /* b1 是框的坐标，不是墨迹坐标。文字框四周有 pad，墨迹左上必须再加回 pad；
           以前直接把 it.y 设成 b1.y，框顶比墨迹高一个 pad，拖角第一下整框向上跳
。pad 会随字号变，所以 syncTextFrame 之后再取一次。 */
        it.x = b1.x;
        it.y = b1.y;
        relayout(it);
        syncTextFrame(it);
        it.x = b1.x + (it.editPadX || 0);
        it.y = b1.y + (it.editPadX || 0);
        /* 字号和框尺寸都有取整误差：按手柄方向把对角/对边钉回 b1。 */
        anchorTextFrame(it, b1, d.handle);
        drag.moved = true;
        deps.redraw(true);
      }
      return;
    }
    if (drag.mode === 'endpoint' && sel >= 0 && items[sel] && isSeg(items[sel])) {
      const it = items[sel] as SegItem;
      if (drag.which === 'a' && it.kind === 'arrow') {
        /* 短箭头的尾手柄贴在三角底边时，实际 a 还在三角背后。先把 a 落到底边，
           再跟指针走：用户一拉起手柄，杆就从底边长出来，不会瞬移。 */
        if (!drag.moved && drag.tailBase) it.a = { x: drag.tailBase.x, y: drag.tailBase.y };
        if (drag.tailHead0 !== undefined) {
          /* 先锁头长，再让 a 跟指针走：否则 setEndpoint 改变长度时，
             三角会同时长大，背边永远追着 a 跑，用户拖不回来。 */
          it.tail = true;
          it.tailHead = drag.tailHead0;
        }
        setEndpoint(it, 'a', p);
        const edge = arrowBackEdge(it);
        const dTail = Math.hypot(it.a.x - edge.x, it.a.y - edge.y);
        /* 拖回三角背边 = 明确收回尾巴；离开背边 = 显式尾巴，长度再短也保留。
           0.5 文档像素是给指针抖动留的余量。 */
        if (dTail <= 0.5) {
          it.a = { x: edge.x, y: edge.y };
          it.tail = false;
          delete it.tailHead;
        } else {
          it.tail = true;
        }
      } else {
        setEndpoint(it, drag.which, p);
      }
      drag.moved = true;
      deps.redraw(true);
      return;
    }
    if (drag.mode === 'rotate' && sel >= 0 && items[sel]) {
      const a = Math.atan2(p.y - drag.center.y, p.x - drag.center.x);
      const d = a - drag.at0;
      /* 按「从快照重算」而不是「增量累加」：拖动过程中反复转同一个对象时，
         增量累加会把浮点误差攒起来（转 100 次差 0.3°），从快照算则每次都精确。 */
      const base = JSON.parse(drag.snap) as AnnoItem[];
      const cur = items[sel];
      const src = base.find((x) => x.id === cur.id);
      if (src) items[sel] = src;
      rotateBy(items[sel], d);
      drag.moved = true;
      deps.redraw(true);
    }
  }

  function up(): boolean {
    if (!drag) return false;
    const d = drag;
    drag = null;
    /* 辅助线只在「正在拖」的时候有意义：松手还留着一条贯穿画布的虚线，
       用户会以为那是一条真的参考线（而它已经不随图元走了）。 */
    guideX = [];
    guideY = [];
    if (d.mode === 'marquee') {
      /* 框选只改选择，不改场景 —— 不进历史，也不需要 commit */
      deps.changed();
      deps.redraw();
      return true;
    }
    if (d.mode === 'newtext') {
      /* 文字工具 + 单击空白 = 在这里写一行字。不先拖一个框出来：
         写字的人不知道要多宽的框，先给框反而多一步。 */
      const it = makeText('a' + ++seq, d.at, '', { ...style });
      /* 光标左上角 = 点击点（2026-12-09 四轮 5）：用户明确要「光标放在鼠标下面」，
         从点击点往下长，点哪儿就从哪儿开始打。上一轮的「光标中心在点击点」要往上提半行，
         手感反而更别扭。 */
      it.x = Math.round(d.at.x);
      it.y = Math.round(d.at.y);
      /* 再夹一次，保证整行还在图片内（靠右边点就把字往左挪，靠底部点就往上挪） */
      const dsz = deps.doc();
      if (dsz) {
        it.x = Math.round(Math.max(0, Math.min(dsz.w - Math.max(it.px, 1), it.x)));
        it.y = Math.round(Math.max(0, Math.min(dsz.h - Math.max(it.th, 1), it.y)));
      }
      deps.editText(it);
      deps.redraw();
      return true;
    }
    if (d.mode === 'new') {
      /* 草稿在拖动过程中只在 draft 里（还没进 items），松手时才入场景。
         先取出来再置空：顺序反了就会「入的是上一张草稿」。 */
      const made = draft;
      draft = null;
      let keep = false;
      if (made) {
        if (isPen(made)) {
          // 画笔：至少两个点。单个点多半是误点，留下来会变成一颗看不见的灰
          keep = made.pts.length >= 2;
        } else {
          const b = bboxOf(made);
          /* 框类必须真的拖过（move 里过了 4 CSS px 才置 moved）。
             以前只看 bbox —— MIN_SIZE 地板让一次纯单击也满足 `>=4`。 */
          keep = d.moved === true && Math.max(b.w, b.h) >= 4;
        }
      }
      if (made && keep) {
        const s = snap();
        /* 拖出来的框/线/画笔也不许超出图片（2026-12-09，P6）：按包围盒整体平移回来。
           旋转过的框用 bbox 判，可能比实际视觉略保守，但不会漏。 */
        const dsz = deps.doc();
        if (dsz) {
          const b = bboxOf(made);
          if (b) {
            const dx = b.x < 0 ? -b.x : b.x + b.w > dsz.w ? dsz.w - (b.x + b.w) : 0;
            const dy = b.y < 0 ? -b.y : b.y + b.h > dsz.h ? dsz.h - (b.y + b.h) : 0;
            if (dx || dy) moveBy(made, dx, dy);
          }
        }
        items.push(made);
        sel = items.length - 1;
        pushPast(s);
        deps.changed();
      }
      deps.redraw();
      return true;
    }
    /* 单击一条已有文字**不再直接进编辑**（R2-D10）：单击的语义是「选中」，
       双击才是「改字」。旧行为（单击即编辑）让「选一条文字挪个位置」变成
       点一下就掉进输入框，想拖反而先得按 Esc。
       2026-12-09 补一条（用户要的 WPS 语义）：**已选中**的那条再单击一次 = 进编辑。
       第一次单击选中、第二次单击输入 —— 与 WPS/PPT 一致，也不会妨碍拖动：
       按下后只要移动过（d.moved）就走「移动」，不会掉进输入框。 */
    const noMove = !d.moved && pressOnSel && sel >= 0 && items[sel] && isText(items[sel]) && d.mode === 'move';
    commit(d.snap, d.moved);
    if (noMove) deps.editText(items[sel] as TextItem, d.at);
    deps.redraw();
    return true;
  }

  /**
   * 双击（R2-D10）：命中一条文字 → 选中并进编辑。
   *
   * 返回 true 表示这次双击被吃掉了。main 那边**必须先问这里**再决定「双击切缩放」——
   * 标注态双击一个字却被判成「整图 1:1」，用户眼前会跳一下，编辑框也跟着错位。
   */
  function dblclick(sx: number, sy: number): boolean {
    if (!active) return false;
    const p = toDoc(sx, sy);
    if (!p) return false;
    const hit = hitTest(items, p, tolDoc());
    if (hit < 0) return false;
    const it = items[hit];
    if (!isText(it)) return false;
    sel = hit;
    extra = [];
    deps.changed();
    deps.redraw();
    deps.editText(it, p);
    return true;
  }

  /**
   * 标注光标（P1-12，2026-12-07 复核）。
   *
   * 为什么不用系统 `crosshair`：它是一条没有中心的十字，用户对准一条 1px 细线时
   * 分不清「交点是落点」还是「左上角是落点」—— 视觉上总像偏了半个身位。
   * 这里自己画一条**留了中心空隙的十字 + 一个实心中心点**，热点正好是 12,12，
   * 看到的那个点就是落点；右下角再挂一个当前工具的小标记，八个工具不用同一个光标。
   *
   * 走 canvas 生成 dataURL（和抠图那套 cursorCss 同一个思路）：CSP 的
   * `style-src 'self'` 不许行内样式，但 `el.style.cursor = url(data:...)` 属于 CSSOM，放行。
   * 24 CSS px、2 倍超采样，热点 = 画布正中心。
   */
  const anCurCache = new Map<string, string>();
  function anCursor(kind: AnnoKind): string {
    /* 形状统一到 cursors.ts（28px、2x 超采样、细描边 + 右下角工具记号）。
       原来这里自带一套 24px 的画法，和裁剪/抠图摆在一起是两种风格。 */
    const hit = anCurCache.get(kind);
    if (hit) return hit;
    const css = annotCursor(kind);
    anCurCache.set(kind, css);
    return css;
  }
  /** 悬停光标：手柄处给缩放箭头，图元上给 move，空白给本工具的十字 */  let lastCursor = '';
  function hoverCursor(sx: number, sy: number): void {
    const p = toDoc(sx, sy);
    if (!p) return;
    /* 空白处用「本工具的十字」，不是系统 crosshair —— 见 anCursor 的注释 */
    const base = anCursor(tool);
    let c = base;
    if (sel >= 0 && items[sel]) {
      if (hitRotGrip(sx, sy)) c = cur('cropRot');
      else {
        const h = hitHandle(items[sel], p, tolDoc());
        if (h) {
          const map: Record<string, string> = {
            nw: cur('nwse'), se: cur('nwse'), ne: cur('nesw'), sw: cur('nesw'),
            n: cur('ns'), s: cur('ns'), e: cur('ew'), w: cur('ew'),
            a: base, b: base
          };
          c = map[h] || 'default';
        }
      }
    }
    if (c === base && hitTest(items, p, tolDoc()) >= 0) c = 'move';
    if (c !== lastCursor) {
      lastCursor = c;
      const cv = deps.ctx()?.canvas;
      if (cv) cv.style.cursor = c;
    }
  }

  /* ---------------- 命令 ---------------- */

  function select(i: number): void {
    sel = i >= 0 && i < items.length ? i : -1;
    /* 单选入口必须回到「只有这一张」—— 全选之后右键/程序选一张，
       extra 还留着整批的话，下一次按类型批量会误改整批。 */
    extra = [];
    deps.changed();
    deps.redraw();
  }

  /** 全选标注（Ctrl+A / 右键「全选」）。主选中取第一个，其余进 extra；
   *  selIdx() 会把整组展开，所以组里的成员不会重复计数。 */
  function selectAll(): boolean {
    if (!items.length) return false;
    sel = 0;
    extra = items.map((_it, i) => i).filter((i) => i !== 0);
    deps.changed();
    deps.redraw();
    return true;
  }

  function add(it: AnnoItem): void {
    const s = snap();
    items.push(it);
    sel = items.length - 1;
    pushPast(s);
    deps.changed();
    deps.redraw();
  }

  function addRaw(kind: AnnoKind, a: Pt, b: Pt): number {
    add(newItem(kind, a, b));
    return sel;
  }

  /* ---------------- 层级与复制（P1-22 第一轮） ----------------
   *
   * 这两件事都只动 `items` 的顺序/数量，不动任何图元的几何 —— 所以它们不需要新的
   * 数据结构，也不会让「预览与导出」出现两套真相（导出按数组顺序画，预览也按同一个顺序）。
   */

  /**
   * 层级：front 置顶 / back 置底 / up 上移一层 / down 下移一层。
   *
   * 用户问的是「怎么把字压到框上面」，所以语义按**画出来的先后**说：
   * 「上移」= 盖住原来盖住它的那个。数组末尾画在最上面。
   * 到顶/到底时返回 false 并且什么都不做 —— 不入历史、不闪一下，
   * 因为「已经到顶了」不是一个编辑动作。
   */
  /**
   * 层级调整。整组走（组里的相对顺序必须保持：一块底板 + 上面一行字，
   * 「置顶」之后字还在底板上，否则组一置顶就把字压到背后了）。
   *
   * 实现是「整组摘出来、整段插回去」，不是逐个移动：逐个移动会让组内顺序
   * 随迭代次序变化，而那正是上面要保的东西。
   */
  function zOp(op: 'front' | 'back' | 'up' | 'down'): boolean {
    const ids = selIdx();
    if (!ids.length) return false;
    const n = items.length;
    if (n < 2) return false;
    const group = ids.map((i) => items[i]);
    const rest = items.filter((_, i) => !ids.includes(i));
    if (!rest.length) return false;                 // 全是选中的，层级无从谈起
    let at: number;
    /* 贴顶/贴底时**不是编辑动作**：返回 false、不入历史、不闪一下。
       A2 把层级改成「整组摘出来、整段插回去」之后，这条判断漏了两种情况 ——
       `front` 一律算"有变化"，于是「已经在最上层再点置顶」也会进历史，
       撤销一次什么都没变。判据 annt3/z-noop 钉的就是它（2026-12-03 全量抓到的回归）。
       ids 是升序的（selIdx 结尾 sort），组内相对顺序天然保持，所以"已经在顶上"
       等价于「ids 正好是末尾那一段」。 */
    if (op === 'front') {
      const k = ids.length;
      if (ids.every((v, j) => v === n - k + j)) return false;
      at = rest.length;
    } else if (op === 'back') {
      if (ids.every((v, j) => v === j)) return false;
      at = 0;
    } else {
      /* 上移/下移：整组跨过一个「不在组内」的邻居。组已经贴边（相邻位置没有外人）
         就什么也不做 —— 返回 false，不进历史（判据 annt3/z-noop 钉的是这条）。 */
      const topIdx = ids[ids.length - 1];
      const botIdx = ids[0];
      if (op === 'up') {
        let k = -1;
        for (let i = topIdx + 1; i < n; i++) if (!ids.includes(i)) { k = i; break; }
        if (k < 0) return false;
        at = rest.findIndex((it) => it === items[k]);
      } else {
        let k = -1;
        for (let i = botIdx - 1; i >= 0; i--) if (!ids.includes(i)) { k = i; break; }
        if (k < 0) return false;
        at = rest.findIndex((it) => it === items[k]);
      }
    }
    const s0 = snap();
    rest.splice(at, 0, ...group);
    items = rest;
    /* 主选中按 id 重新定位：整段搬家之后下标全变了，还用旧下标就会指向别人 */
    const head = group[0].id;
    const ni = items.findIndex((it) => it.id === head);
    sel = ni;
    extra = group.slice(1).map((it) => items.findIndex((x) => x.id === it.id)).filter((i) => i >= 0);
    pushPast(s0);
    deps.changed();
    deps.redraw();
    return true;
  }

  /** 复制出来的这一份往右下错开，否则它正好盖住原件，用户会以为「没粘上」 */
  const PASTE_OFFSET = 16;

  /** 剪贴板只存 JSON：存对象引用的话，粘贴之后再改原件，粘贴出来的那份会跟着变 */
  let clipAnno: string | null = null;

  function copySel(): boolean {
    const ids = selIdx();
    if (!ids.length) return false;
    /* 存**一组**而不是一个：复制一个组员再粘贴，粘出来的是散件 ——
       用户的预期显然是「复制这一组」。组的相对位置靠原坐标保下来，
       粘贴时整组一起错开。 */
    clipAnno = JSON.stringify(ids.map((i) => items[i]));
    return true;
  }

  /** 剪切：先复制选中的一组，再删掉原图元。只要复制失败就不删。 */
  function cutSel(): boolean {
    if (!copySel()) return false;
    removeSel();
    return true;
  }

  function paste(at?: Pt): boolean {
    if (!clipAnno) return false;
    let list: AnnoItem[];
    try {
      const raw = JSON.parse(clipAnno) as unknown;
      list = Array.isArray(raw) ? (raw as AnnoItem[]) : [raw as AnnoItem];
    } catch { return false; }
    list = list.filter((x) => x && typeof x === 'object');
    if (!list.length) return false;
    /* 新 id：老壳踩过「两个图元同 id」—— 选中、删除、命中全按 id 认，重复 id 会让
       删一个删掉两个。seq 是模块级的，粘贴也走它。 */
    /* 组 id 也必须重发：沿用原来的 gid 会让粘出来的成员**并进原组**，
       于是「拖动刚粘的那一份」会把原件一起拖走。 */
    const gmap = new Map<string, string>();
    let gseq = 0;
    for (const it of list) {
      it.id = 'a' + ++seq;
      if (it.gid) {
        const g = gmap.get(it.gid) || ('gp' + ++gseq + seq);
        gmap.set(it.gid, g);
        it.gid = g;
      }
    }
    /* 错开：有粘贴点就整组贴到那儿（以整组外框的左上为基准，不是每个图元各自居中 ——
       后者会把一组东西挤到同一点），否则往右下错 16px。 */
    let offX = PASTE_OFFSET, offY = PASTE_OFFSET;
    if (at && list.length) {
      let bx = Infinity, by = Infinity;
      for (const it of list) { const b = bboxOf(it); if (b.x < bx) bx = b.x; if (b.y < by) by = b.y; }
      offX = at.x - bx;
      offY = at.y - by;
    }
    for (const it of list) moveBy(it, offX, offY);
    const s0 = snap();
    for (const it of list) items.push(it);
    sel = items.length - list.length;
    extra = list.slice(1).map((_, i) => sel + 1 + i);
    pushPast(s0);
    deps.changed();
    deps.redraw();
    return true;
  }

  /** 再制 = 复制当前这一份 + 立刻粘一份（不动剪贴板：用户的剪贴板不该被快捷键偷走） */
  function duplicate(): boolean {
    if (sel < 0 || !items[sel]) return false;
    const keep = clipAnno;
    const okCopy = copySel();
    const okPaste = okCopy ? paste() : false;
    clipAnno = keep;
    return okPaste;
  }

  function removeSel(): boolean {
    const ids = selIdx();
    if (!ids.length) return false;
    const s = snap();
    /* 从大往小删：先删小下标会让后面所有下标左移一格，第二个删的就不是原来那个了 */
    for (let k = ids.length - 1; k >= 0; k--) items.splice(ids[k], 1);
    sel = -1;
    extra = [];
    pushPast(s);
    deps.changed();
    deps.redraw();
    return true;
  }

  function clear(): boolean {
    if (!items.length) return false;
    const s = snap();
    items = [];
    sel = -1;
    pushPast(s);
    deps.changed();
    deps.redraw();
    return true;
  }

  function undo(): boolean {
    if (!past.length) return false;
    const cur = snap();
    const s = past.pop()!;
    future.push(cur);
    restore(s);
    deps.changed();
    deps.redraw();
    return true;
  }

  function redo(): boolean {
    if (!future.length) return false;
    const cur = snap();
    const s = future.pop()!;
    past.push(cur);
    restore(s);
    deps.changed();
    deps.redraw();
    return true;
  }

  function nudge(dx: number, dy: number): boolean {
    const ids = selIdx();
    if (!ids.length) return false;
    const s = snap();
    /* 方向键不吸附：一次 1px 的微调正是用来「离开吸附位」的，
       在这里再吸回去就等于方向键没反应。 */
    for (const i of ids) moveBy(items[i], dx, dy);
    pushPast(s);
    deps.changed();
    deps.redraw();
    return true;
  }

  function rotateSel(deg: number): boolean {
    if (sel < 0 || !items[sel]) return false;
    const s = snap();
    rotateBy(items[sel], (deg * Math.PI) / 180);
    pushPast(s);
    deps.changed();
    deps.redraw();
    return true;
  }

  function state(kind?: AnnoKind): AnnotState {
    const ids = selIdx();
    const it = sel >= 0 ? items[sel] : null;
    const tx = it && isText(it) ? it : null;
    const selKey = ids.join(',');
    const kindCounts = new Map<AnnoKind, number>();
    for (const i of ids) {
      const k = items[i].kind;
      kindCounts.set(k, (kindCounts.get(k) || 0) + 1);
    }
    const selKinds = Array.from(kindCounts, ([k, count]) => ({ kind: k, count }));
    const mixed: AnnotMixed = {};

    /* 多选聚合：main 传入当前编辑类型（工具按钮切的那一种），
       面板显示「这一类选中项」的值；同字段不一致时标 mixed，UI 显示「多值」。 */
    let styleOut: AnnoStyle = it ? { ...it.style } : { ...style };
    let outFontPx = tx ? tx.px : fontPx;
    let outAlign: 'left' | 'center' | 'right' = tx ? tx.align : textAlign;
    let outStroke = tx ? tx.stroke : textStroke;
    let outStrokeW = tx ? tx.strokeW : textStrokeW;
    let outBg = tx ? tx.bg : textBg;
    let outMaxW = tx ? tx.maxW : textMaxW;
    let outFont = tx ? tx.font || '' : textFont;
    let outLh = tx ? (tx.lhMul && tx.lhMul > 0 ? tx.lhMul : LINE_H) : (textLhMul || LINE_H);
    let outLs = tx ? tx.ls || 0 : textLs;
    let outGid = it ? (it.gid || '') : '';
    let outSelKind: AnnoKind | null = it ? it.kind : null;

    if (kind && ids.length) {
      const subset = ids.map((i) => items[i]).filter((x) => x.kind === kind);
      if (subset.length) {
        const first = subset[0];
        styleOut = { ...first.style };
        outSelKind = kind;
        outGid = first.gid || '';
        if (subset.length > 1) {
          const same = (pick: (x: AnnoItem) => unknown): boolean => subset.every((x) => pick(x) === pick(first));
          if (!same((x) => x.style.color)) mixed.color = true;
          if (!same((x) => x.style.width)) mixed.width = true;
          if (!same((x) => x.style.alpha)) mixed.alpha = true;
          if (!same((x) => x.style.fill)) mixed.fill = true;
        }
        if (kind === 'text') {
          const texts = subset.filter(isText);
          const t0 = texts[0];
          if (t0) {
            outFontPx = t0.px;
            outAlign = t0.align;
            outStroke = t0.stroke;
            outStrokeW = t0.strokeW;
            outBg = t0.bg;
            outMaxW = t0.maxW;
            outFont = t0.font || '';
            outLh = t0.lhMul && t0.lhMul > 0 ? t0.lhMul : LINE_H;
            outLs = t0.ls || 0;
            if (texts.length > 1) {
              const sameText = (pick: (x: TextItem) => unknown): boolean => texts.every((x) => pick(x) === pick(t0));
              if (!sameText((x) => x.px)) mixed.fontPx = true;
              if (!sameText((x) => x.align)) mixed.textAlign = true;
              if (!sameText((x) => x.stroke)) mixed.textStroke = true;
              if (!sameText((x) => x.strokeW)) mixed.textStrokeW = true;
              if (!sameText((x) => x.bg)) mixed.textBg = true;
              if (!sameText((x) => x.maxW)) mixed.textMaxW = true;
              if (!sameText((x) => x.font || '')) mixed.textFont = true;
              if (!sameText((x) => x.lhMul && x.lhMul > 0 ? x.lhMul : LINE_H)) mixed.textLhMul = true;
              if (!sameText((x) => x.ls || 0)) mixed.textLs = true;
            }
          }
        }
      }
    }

    return {
      active, tool, count: items.length, sel,
      selKind: outSelKind,
      selCount: ids.length,
      selKey,
      selKinds,
      mixed,
      gid: outGid,
      canUndo: past.length > 0, canRedo: future.length > 0,
      undoDepth: past.length, redoDepth: future.length,
      /* 选中对象时面板显示**它**的样式（改一下就知道当前值），
         没选中时显示「下一次新建」的默认值。多选聚合见上面的 kind 分支。 */
      style: styleOut,
      fontPx: outFontPx,
      textAlign: outAlign,
      textStroke: outStroke,
      textStrokeW: outStrokeW,
      textBg: outBg,
      textMaxW: outMaxW,
      textFont: outFont,
      textLhMul: outLh,
      textLs: outLs
    };
  }

  /** 场景里的图元（深拷贝）。导出 op 与门禁都从这里取 */
  function scene(): AnnoItem[] {
    return JSON.parse(snap()) as AnnoItem[];
  }

  /**
   * 用外部快照**整场替换**（几何撤销用）。
   *
   * 为什么把历史一起清掉：几何变换会把所有坐标换到一个新的空间里，
   * 之前那些快照记的是旧空间的位置 —— 留着它们，「撤销裁剪 → 再 Ctrl+Z」会把
   * 标注退回到裁剪前的坐标，而画面上已经是裁过的图，图元瞬间跑出画外。
   * 宁可让用户重做一次标注操作，也不给一个必然错位的撤销。
   */
  function restoreScene(list: AnnoItem[]): void {
    items = JSON.parse(JSON.stringify(list)) as AnnoItem[];
    sel = -1;
    past = [];
    future = [];
    styleTxBefore = null;
    seq = items.reduce((m, it) => Math.max(m, Number(String(it.id).replace(/^a/, '')) || 0), seq);
    deps.changed();
    deps.redraw();
  }

  /** 开始一次「连续改样式」手势（滑杆/取色盘）。必须先 begin 再 setStyle，
   *  松手/change 时 end；中间几十次 input 只落一条历史。 */
  function beginStyleTx(): void {
    if (styleTxBefore == null) styleTxBefore = snap();
  }

  /** 结束连续改样式：真的变了才入历史；没动过（只点了一下）不入。 */
  function endStyleTx(): void {
    if (styleTxBefore == null) return;
    const before = styleTxBefore;
    styleTxBefore = null;
    if (snap() !== before) {
      pushPast(before);
    }
  }

  function setStyle(patch: Partial<AnnoStyle>, kind?: AnnoKind): void {
    /* 先把补丁按控件范围收一遍，再同时用于默认值与对象：
       以前对象吃的是原 patch、默认值吃的是 clamp 后的值，拖到边界时两边会差 1。 */
    const clean: Partial<AnnoStyle> = {};
    if (patch.color !== undefined) clean.color = patch.color;
    if (patch.width !== undefined) clean.width = clamp(Math.round(patch.width), MIN_W, MAX_W);
    if (patch.alpha !== undefined) clean.alpha = clamp(Math.round(patch.alpha), 0, 100);
    if (patch.fill !== undefined) clean.fill = !!patch.fill;
    if (clean.color !== undefined) style.color = clean.color;
    if (clean.width !== undefined) { style.width = clean.width; styleTouched = true; }
    if (clean.alpha !== undefined) style.alpha = clean.alpha;
    if (clean.fill !== undefined) style.fill = clean.fill;

    /* 改样式时：选中了对象 → 改对象（进历史）；没选中 → 只改默认值（**不进历史**）。
       这就是 B11「改默认颜色产生空撤销」的修法：没对象的样式改动没让像素变，不该有一步撤销。
       多选（传了 kind）时只改**当前编辑类型**的选中项，其他类型的选中项原样不动。 */
    const ids = kind
      ? selIdx().filter((i) => items[i].kind === kind)
      : (sel >= 0 && items[sel] ? [sel] : []);
    if (ids.length) {
      const before = styleTxBefore || snap();
      for (const i of ids) {
        const it = items[i];
        /* 合并的是**补丁**，不是整个默认 style。第一轮这里写的是 `...style`，
           于是「把一个蓝框的 alpha 调一下」会顺手把它的颜色和线宽改回默认值 ——
           只在「对象的样式与当前默认值不同」时才暴露，正是最难被发现的那类。 */
        it.style = { ...it.style, ...clean };
        /* 马赛克的格子大小、高亮的圆角都是**从线宽推的**，改粗细时它们要跟着走 */
        if (isMosaic(it)) it.cell = clamp(cellOf(it.style), MIN_CELL, MAX_CELL);
        else if (it.kind === 'highlight') it.radius = radiusOf(it.style);
      }
      if (!styleTxBefore) pushPast(before);
    }
    deps.changed();
    deps.redraw();
    /* 拖「线宽」后浏览器可能把自绘 cursor 退回 crosshair，
       这里把当前工具的十字+右下角记号重新贴一次。 */
    if (active) syncCursorBase();
  }

  /**
   * 提交一次文字编辑（编辑框失焦 / Ctrl+Enter 时由 main 调）。
   *
   * 三种情况：items 里没有这个 id → 新增；有 → 改文字并重排；文字全空 → 删除
   * （新建的直接丢弃，已有对象清空即删除 —— 留一条看不见的空文字在场景里
   * 只会让「撤销为什么退了两步」变得说不清）。
   */
  function commitText(it: TextItem, text: string, seg?: TextSeg[]): boolean {
    const idx = items.findIndex((x) => x.id === it.id);
    if (!text.trim()) {
      if (idx < 0) {
        deps.redraw();
        return false;
      }
      const s = snap();
      items.splice(idx, 1);
      if (sel >= items.length) sel = items.length - 1;
      pushPast(s);
      deps.changed();
      deps.redraw();
      return true;
    }
    const s = snap();
    /* 分段先挂上去再重排：relayout 会按 seg 生成 spans，顺序反了就先按纯文本排一遍 */
    const useSeg = seg && seg.length ? normSegs(seg, text) || undefined : undefined;
    if (idx >= 0) {
      const cur = items[idx];
      if (!isText(cur)) return false;
      cur.text = text;
      cur.seg = useSeg;
      /* 提交时把「超出图片」的文字钉一个折行宽，和编辑态看到的一致 */
      clampTextToImage(cur);
      relayout(cur);
    } else {
      it.text = text;
      it.seg = useSeg;
      clampTextToImage(it);
      relayout(it);
      items.push(it);
      sel = items.length - 1;
    }
    pushPast(s);
    deps.changed();
    deps.redraw();
    return true;
  }

  /** 面板改文字属性：选中文字 → 作用到对象并重排；没选中 → 只改「下一次新建」的默认值。
   *  多选时传 kind='text'：作用到所有选中的文字；文字批量只做对象级属性，
   *  不做「选中段」富文本（段落级操作仍只在单条文字编辑时可用）。 */
  function setTextStyle(
    patch: Partial<Pick<TextItem, 'px' | 'align' | 'stroke' | 'strokeW' | 'bg' | 'maxW' | 'font' | 'lhMul' | 'ls'>>,
    kind?: AnnoKind
  ): void {
    if (patch.px !== undefined) { fontPx = clamp(Math.round(patch.px), MIN_PX, MAX_PX); styleTouched = true; }
    if (patch.align !== undefined) textAlign = patch.align;
    if (patch.stroke !== undefined) textStroke = patch.stroke;
    if (patch.strokeW !== undefined) textStrokeW = clamp(patch.strokeW, 0, MAX_W);
    if (patch.bg !== undefined) textBg = patch.bg;
    if (patch.maxW !== undefined) textMaxW = Math.max(0, Math.round(patch.maxW));
    if (patch.font !== undefined) textFont = patch.font;
    if (patch.lhMul !== undefined) textLhMul = Math.max(0.5, Math.min(3, patch.lhMul));
    if (patch.ls !== undefined) textLs = Math.max(-Math.floor(fontPx * 0.3), Math.min(Math.floor(fontPx * 2), Math.round(patch.ls)));

    const ids = kind
      ? selIdx().filter((i) => items[i].kind === 'text')
      : (sel >= 0 && items[sel] && isText(items[sel]) ? [sel] : []);
    if (ids.length) {
      const before = styleTxBefore || snap();
      for (const i of ids) {
        const it = items[i];
        if (!isText(it)) continue;
        if (patch.px !== undefined) {
          it.px = clamp(Math.round(patch.px), MIN_PX, MAX_PX);
          /* 字号一变，字距的允许范围也跟着变（四轮 2）：原来是先在 200px 上调了 -20 的紧字距，
             再把字号拖到 8px，-20 会超过一个字宽、整行字母叠在一起。 */
          if (it.ls) {
            it.ls = Math.max(-Math.floor(it.px * 0.3), Math.min(Math.floor(it.px * 2), it.ls)) || undefined;
          }
        }
        if (patch.align !== undefined) it.align = patch.align;
        if (patch.stroke !== undefined) it.stroke = patch.stroke;
        if (patch.strokeW !== undefined) it.strokeW = clamp(patch.strokeW, 0, MAX_W);
        if (patch.bg !== undefined) it.bg = patch.bg;
        if (patch.maxW !== undefined) it.maxW = Math.max(0, Math.round(patch.maxW));
        if (patch.font !== undefined) it.font = patch.font || undefined;
        if (patch.lhMul !== undefined) it.lhMul = Math.max(0.5, Math.min(3, patch.lhMul));
        /* 字距按**这一条自己的字号**夹（2026-12-09 四轮 2）：面板范围固定 -20..60，
           字号 8px 时 -20 会把每个字压成负宽、全部叠在一起。上下限都跟 px 走。 */
        if (patch.ls !== undefined) {
          const lo = -Math.floor(it.px * 0.3);
          const hi = Math.floor(it.px * 2);
          it.ls = Math.max(lo, Math.min(hi, Math.round(patch.ls))) || undefined;
        }
        /* 批量拉大字号后，每一条都可能越过图片边界；逐条按当前文档重新夹一次，
           再按新宽度/字号重排。单条路径以前只在 commitText 里夹，这里补上不会改变旧结果
           （已经在界内的文字不会被 clampTextToImage 挪动）。 */
        clampTextToImage(it);
        relayout(it);
        /* 批量改字号/行高后必须把输入框的实测矩形一起重算。
           relayout 只更新排版（lines/lw/lh/th），不碰 editPadX/editW/editH；
           frameBoxOf 读的正是后三者，漏这一步就会出现「虚线框还是旧尺寸、
           字已经按新字号顶出框外」（用户截图 1）。单条编辑走 commitText，
           那里本来就会 syncTextFrame；批量路径补上同一步。 */
        syncTextFrame(it);
      }
      if (!styleTxBefore) pushPast(before);
    }
    deps.changed();
    deps.redraw();
  }

  /** 切工具/开面板时把画布光标换成当前工具那一把（P1-12）。
   *  只在这里写 cv.style.cursor 的「默认值」，hoverCursor 负责临时改。
   *  lastCursor 一起记，免得 pointermove 第一下又设一遍。 */
  function syncCursorBase(): void {
    const cv = deps.ctx()?.canvas;
    if (!cv) return;
    const css = anCursor(tool);
    /* 同值也重贴：调整线宽后浏览器可能已经退回 crosshair，只比较字符串会跳过。 */
    cv.style.cursor = css;
    lastCursor = css;
  }

  function setTool(t: AnnoKind): void {
    /* 切工具**不再清空选择**。多选批量时，工具按钮承担「当前编辑类型」；
       清空选择会让用户刚框选的十几个图元一下全丢。要取消选择仍是 Esc / 点空白。 */
    tool = t;
    syncCursorBase();
    deps.changed();
    deps.redraw();
  }

  function open(): void {
    active = true;
    /* 自适应默认线宽/字号（2026-12-12 用户第 6 条）：
       512 小图用 16px 字/3px 线，6000×4000 用约 88px 字/12px 线 —— 直接画就“不粗不细”。
       用户一旦手动调过（styleTouched），后续图片沿用他的选择，不抢方向盘。 */
    if (!styleTouched) {
      const d = deps.doc();
      if (d) {
        const m = Math.min(d.w, d.h);
        const fp = clamp(Math.round(m * 0.022), 16, 160);
        fontPx = fp;
        style.width = clamp(Math.round(fp * 0.14), 3, 24);
      }
    }
    syncCursorBase();
    deps.changed();
    deps.redraw();
  }

  function close(): void {
    active = false;
    drag = null;
    draft = null;
    guideX = [];
    guideY = [];
    alignLast = null;
    styleTxBefore = null;
    sel = -1;
    const cv = deps.ctx()?.canvas;
    if (cv) cv.style.cursor = '';
    lastCursor = '';
    deps.changed();
    deps.redraw();
  }

  /**
   * 成组（P1-22 第二轮）：给选中的全部图元发一个 gid。少于 2 个没有「组」可谈，
   * 返回 false（不进历史 —— 按了没反应比「进了一步空历史」好解释）。
   *
   * 已经在组里的成员**重新成组**：换一个新 gid，等于「与别的组并成一组」。
   * 不做嵌套（见 Base.gid 的注释）。
   */
  function group(): boolean {
    const ids = selIdx();
    if (ids.length < 2) return false;
    const s0 = snap();
    /* 新 gid 用 `g` + 场景内递增序号：不能用时间戳（同一毫秒内两次成组会撞），
       也不能用 seq（那是图元 id 的号，复用它看不出是组还是图元）。 */
    let n = 1;
    const used = new Set(items.map((it) => it.gid || ''));
    while (used.has('g' + n)) n++;
    const gid = 'g' + n;
    for (const i of ids) items[i].gid = gid;
    pushPast(s0);
    deps.changed();
    deps.redraw();
    return true;
  }

  /** 解组：删掉选中成员身上的 gid。无组可解返回 false（同样不进历史） */
  function ungroup(): boolean {
    const ids = selIdx();
    if (!ids.length) return false;
    let any = false;
    for (const i of ids) if (items[i].gid) any = true;
    if (!any) return false;
    const s0 = snap();
    for (const i of ids) delete items[i].gid;
    pushPast(s0);
    deps.changed();
    deps.redraw();
    return true;
  }

  /** 上一次拖动的对齐诊断（门禁读这个，不去像素上反推「有没有对齐」）
   *  返回 null = 还没拖过；x/y 是这次拖动中亮起的那几条线的**文档坐标** */
  function guides(): { tol: number; x: number[]; y: number[] } | null {
    return alignLast ? { tol: alignLast.tol, x: alignLast.x.slice(), y: alignLast.y.slice() } : null;
  }

  /** 外部改完一个图元之后补一步历史（门禁/程序化编辑用；指针拖动走自己的 commit）。
   *  收「改之前」的场景快照（AnnoItem[]），入栈时再序列化 —— 调用方不用关心格式。 */
  function commitSnapshot(before: AnnoItem[]): void {
    pushPast(JSON.stringify(before));
    deps.changed();
    deps.redraw();
  }

  /** Esc 两段式：第一次取消选中，第二次由调用方退出工具 */
  function escape(): boolean {
    if (drag) { drag = null; draft = null; guideX = []; guideY = []; deps.redraw(); return true; }
    if (sel >= 0 || extra.length) { sel = -1; extra = []; deps.changed(); deps.redraw(); return true; }
    return false;
  }

  return {
    draw, down, move, up, dblclick, open, close, active: () => active,
    state, scene, setStyle, setTool, select, selectAll, add, addRaw, removeSel, clear,
    beginStyleTx, endStyleTx,
    undo, redo, nudge, rotateSel, escape, restoreScene, commitSnapshot,
    zOp, copySel, cut: cutSel, paste, duplicate, group, ungroup, guides,
    selIdx,
    hasClip: () => !!clipAnno,
    commitText, setTextStyle,
    /* 门禁/探针要能用「真实度量」造一条文字，不能自己另写一份布局，
       否则判据比的就不是产品走的那条路 */
    /* seg：富文本分段（P1-22 第三轮）。不给 = 纯文本，与历史行为一致 */
    makeText: (text: string, at: Pt, seg?: TextSeg[]) => makeText('a' + ++seq, at, text, { ...style }, seg),
    relayout,
    items: () => items,
    hit: (x: number, y: number) => hitTest(items, { x, y }, tolDoc()),
    bboxOf, handlesOf
  };
}
