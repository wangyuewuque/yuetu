/* F3 裁剪面板 —— 只做三件事：状态、命中、画
 *
 * 几何一律走 shared/geo.ts（41 条 spec 钉着），这个文件里**不许再出现一份矩形算术**。
 * 像素也不在这里改：点「应用」只把 rect 与 out 交给 main.ts，由它决定文档怎么变。
 * 这两条边界是有来历的 —— 旧壳 613 行里，框、输入框、导出各算一遍，于是出现
 * 「框显示 800×600、导出 798×600」；F3 的验收就是在钉这个一致性。
 *
 * 坐标：模型里全是 **1× 文档坐标**（EXIF 已生效），设备像素只在绘制/命中的边界上换算。
 * 面板拿 map() 给的 k 换算，所以缩放窗口、滚轮放大都不会让框漂 —— 旧壳 B4 的
 * 「框跨图残留」一半就是屏幕坐标和文档坐标混用造成的。
 */
import {
  MIN,
  MM_PER_IN,
  RATIOS,
  PRESETS,
  clamp,
  docOf,
  fitRatio,
  isFullFrame,
  keyOfDoc,
  normalize,
  nudge,
  outputSize,
  parseSize,
  presetRect,
  ratioValue,
  resetRect,
  resize,
  snapMove,
  snapResize
} from '../shared/geo';
import type { Doc, Handle, ImageMeta, Preset, Rect, Size } from '../shared/geo';
import { CROP_SHAPES, shapePath } from '../shared/shape';
import type { CropShape } from '../shared/shape';
import {
  boxOf, fromBox, hitPoly, insertAt, mergeNear, moveVertex, normalized as normPts,
  ringCenter, scaleAbout, slideEdge
} from '../shared/poly';
import type { Pt } from '../shared/poly';
import { cur } from './cursors';

export interface CropHost {
  ctx(): CanvasRenderingContext2D | null;
  /** 文档坐标 → 设备像素：d = t + p × k。返回 null = 现在没有可画的图 */
  map(): { k: number; tx: number; ty: number } | null;
  redraw(fast?: boolean): void;
  toast(text: string, ms?: number): void;
  /** 画布尺寸（设备像素）。预设框要落在「此刻屏幕中央」而不是「文档中央」，
   *  放大之后文档中心常在屏幕外，套一个预设就看不见框了（用户报的那条）。 */
  box(): { w: number; h: number };
  /** 点「应用」：文档替换在 main 里做（只有它持有位图与 srcW/srcH）。
   *  opts.sharpen = 放大后是否轻锐化（P1-50；只在 interpolate 为真时有意义）
   *  opts.shape  = 裁剪形状；非 rect 时输出尺寸不变，形状之外透明
   *  opts.poly   = 任意形状：0..1 归一化顶点（相对 rect）；有它就忽略 shape */
  onApply(rect: Rect, out: Size | null,
    opts?: { sharpen?: boolean; shape?: CropShape; poly?: Array<[number, number]> }): void;
  /** 状态变了（面板高亮、状态栏输出尺寸），让外层刷一次 */
  changed(): void;
  /** 面板要不要露出来。2026-12-05 起裁剪与旋转共用一个 aside，
   *  「收裁剪」不等于「收面板」—— 旋转段可能还开着，判断权在 main。 */
  panel(on: boolean): void;
}

export interface CropState {
  active: boolean;
  key: string;
  doc: Doc;
  rect: Rect;
  ratio: number;
  ratioValue: number;
  presetId: string;
  out: Size | null;
  lockSize: boolean;
  /** 「应用后会得到的文档尺寸」——预设/手输是固定像素，否则按框取整 */
  outSize: Size;
  /** 裁剪形状：矩形 / 圆 / 椭圆 / 三角 / 五角 / 菱形 */
  shape: CropShape;
  /** 任意形状：相对 rect 的 0..1 顶点（null = 没在任意形状模式） */
  poly: Array<[number, number]> | null;
  polyCount: number;
  full: boolean;
  /** 用户是否已经画过裁剪框（false = 进面板后还没框，画面不画任何框） */
  rectSet: boolean;
  note: string;
  dragging: string;
  /** 印刷规格的目标 dpi / 按框内真实像素算的有效 dpi（P1-50，纯像素预设为 null） */
  wantDpi: number | null;
  dpi: number | null;
  /** 这次是否真的会插值（= 预设超出原图 && 开关打开） */
  interpolate: boolean;
  allowUp: boolean;
  sharpen: boolean;
}

type Mods = { alt?: boolean; shift?: boolean };
type Hit = Handle | 'move' | 'out';

interface Drag {
  kind: 'move' | 'resize' | 'new' | 'pv' | 'pe' | 'pr' | 'pm';
  handle: Handle | null;
  start: { x: number; y: number };
  base: Rect;
  /** 任意形状拖动：起始多边形、命中的顶点/边编号、抓取点到中心的距离（缩放用） */
  basePoly?: Pt[];
  pi?: number;
  grab?: number;
  center?: Pt;
  anchor?: { x: number; y: number };
  /** #9：新框必须真的拖动出来；没超过阈值的一次点击不建框 */
  moved?: boolean;
  /** 按下前本来就有框；单击（没拖动）时用来判断「点框外 = 取消框」 */
  hadRect?: boolean;
  mods: Mods;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

/** 手柄命中半径（设备像素）。比手柄本身大一点：8px 的方块要求像素级瞄准太苛刻 */
const GRAB = 11;

/** 顶点外侧「半包裹」缩放手柄的半径（设备像素）。绘制与命中都用它 */
const RING = 18;

/** 面板自己的状态。与对外的 CropState 分开：对外那份是「读数」，这份是「真值」 */
interface Inner {
  key: string;
  doc: Doc;
  rect: Rect;
  ratio: number;
  preset: Preset | null;
  out: Size | null;
  lockSize: boolean;
  /** 允许插值放大（P1-50 默认关） */
  allowUp: boolean;
  /** 放大后轻锐化（默认关） */
  sharpen: boolean;
  /** 裁剪形状（2026-12-04）。只影响输出蒙版，不改矩形交互 */
  shape: CropShape;
  /** 比例是「形状强制」的（圆形 → 1:1）。切到椭圆/自定义时要释放，
   *  否则「先点圆形再点椭圆」永远是一个方形框里的圆（2026-12-05 用户报的那条）。 */
  ratioByShape: boolean;
  /** 任意形状顶点（文档坐标）。非 null 时覆盖 shape：外接框由它算 */
  poly: Pt[] | null;
  /** 还没有用户画的框时，rect 只是「文档全幅」的占位值，不参与绘制与导出 */
  rectSet: boolean;
}

export function createCrop(host: CropHost) {
  let st: Inner | null = null;
  let drag: Drag | null = null;
  let hover: Hit | null = null;

  /* ---------------- 状态 ---------------- */

  function ratioNow(): number {
    return st ? ratioValue(st.ratio, st.doc) : 0;
  }

  /**
   * 手动改了几何 = 之前选的那个预设（尺寸 + 输出像素）不再成立。
   *
   * 不清就会「框显示 900×383、导出来还是 900×383」，而框其实已经被拖成别的形状 ——
   * 正是 F3 那张验收单要消灭的不一致（旧壳「框 800×600、导出 798×600」）。
   * ratio 不在这里清：它是用户点的硬约束，改几何时要继续守。
   */
  function dropPreset(): void {
    if (!st) return;
    st.preset = null;
    st.out = null;
    st.lockSize = false;
  }

  /** 当前裁剪的**有效 dpi**：按框里的真实像素算，不按输出标称值算。
   *  放大时框只有 136 像素高、输出 3508 —— 这份图的信息量永远只有 16dpi，
   *  面板必须说 16，不能因为文件头写了 300 就报 300。 */
  function effDpi(): number | null {
    if (!st || !st.preset || !st.preset.mm) return null;
    return Math.max(1, Math.round((Math.round(st.rect.h) / st.preset.mm.h) * MM_PER_IN));
  }

  function note(): string {
    if (!st || !st.preset) return '';
    const p = st.preset;
    const d = effDpi();
    if (!p.mm || d === null) {
      /* 纯像素预设（公众号首图之类）：没有物理尺寸，只能按像素说话 */
      if (!presetRect(p, st.doc).upscale) return '';
      const o = outputSize(st.rect, st.out);
      return st.allowUp
        ? `输出 ${p.w}×${p.h} 大于原图 ${st.doc.w}×${st.doc.h}，将插值放大`
        : `原图只够 ${o.w}×${o.h}，按原像素导出（不放大）`;
    }
    const want = p.dpi && p.dpi > 0 ? p.dpi : 300;
    if (d >= want) return '';
    const blur = d < 150 ? '，打印会明显模糊' : '，低于印刷标准';
    const o = outputSize(st.rect, st.out);
    return st.allowUp
      ? `已插值放大到 ${p.w}×${p.h}（标称 ${want}dpi），但信息量只有约 ${d}dpi —— 插值不产生细节`
      : `${p.name}（${p.mm.w}×${p.mm.h}mm）要 ${want}dpi 的 ${p.w}×${p.h}，当前 ${o.w}×${o.h} → 约 ${d}dpi${blur}；不放大`;
  }

  function snapshot(): CropState | null {
    if (!st) return null;
    const out = outputSize(st.rect, st.out);
    return {
      active: true,
      key: st.key,
      doc: { w: st.doc.w, h: st.doc.h },
      rect: {
        x: Math.round(st.rect.x * 100) / 100,
        y: Math.round(st.rect.y * 100) / 100,
        w: Math.round(st.rect.w * 100) / 100,
        h: Math.round(st.rect.h * 100) / 100
      },
      ratio: st.ratio,
      ratioValue: Math.round(ratioNow() * 10000) / 10000,
      presetId: st.preset ? st.preset.id : '',
      out: st.out ? { w: st.out.w, h: st.out.h } : null,
      lockSize: st.lockSize,
      outSize: out,
      poly: st.poly ? normPts(st.poly, st.rect).map(([x, y]) => [Math.round(x * 1e4) / 1e4, Math.round(y * 1e4) / 1e4]) : null,
      polyCount: st.poly ? st.poly.length : 0,
      full: isFullFrame(st.rect, st.doc),
      rectSet: !!st.rectSet,
      note: note(),
      dragging: drag ? drag.kind : '',
      wantDpi: st.preset && st.preset.mm ? (st.preset.dpi || 300) : null,
      dpi: effDpi(),
      /* 单一来源：interpolate 必须取自 presetRect 的返回值，**不许在这里再算一遍**。
         2026-12-01 做变异验证时撞出来的：变异 geo 的 interpolate 之后，导出真的放大了，
         而这里自己按 `upscale && allowUp` 重算，仍然报 false ——
         面板说「不放大」、文件是 2480×3508，正是最坏的那种不一致。 */
      interpolate: st.preset
        ? presetRect(st.preset, st.doc, { allowUpscale: st.allowUp }).interpolate
        : false,
      allowUp: st.allowUp,
      sharpen: st.sharpen,
      shape: st.shape
    };
  }

  /** 面板与高亮同步。输入框获得焦点时不回写，否则用户正在输的「80」会被改成「800」 */
  function sync(): void {
    const on = !!st;
    /* 收的是「裁剪这一段」，不是整个面板：旋转段可能还开着（合并成一个 aside 之后
       整块面板的显隐由 main 的 host.panel 决定，见 crop.ts 末尾的 open/close）。 */
    const sec = $('secCrop');
    if (sec && sec.hidden === on) sec.hidden = !on;
    host.panel(on);
    /* 「编辑 ▾」按钮的高亮不在这里点：入口变了（八个按钮收成一张菜单），
       开着的工具由 updateStatus 统一读各面板状态再点亮，免得每个面板各点各的。 */
    document.body.classList.toggle('cropping', on);
    if (!st) { host.changed(); return; }

    const s = snapshot()!;
    $('cropDims').textContent = `${st.doc.w} × ${st.doc.h}`;

    for (const b of Array.from(document.querySelectorAll<HTMLElement>('#cropRatios button'))) {
      const v = Number(b.dataset.ratio);
      const hit = !st.out && (v === 0 ? st.ratio === 0 : v === -1 ? st.ratio === -1 : Math.abs(v - st.ratio) < 0.006);
      b.classList.toggle('on', !!hit);
    }

    /* 形状按钮：选中态与 aria 一起同步（只改 class 读屏念不出来） */
    for (const b of Array.from(document.querySelectorAll<HTMLElement>('#cropShapes button'))) {
      const id = (b.dataset.shape || 'rect') as CropShape | 'poly';
      /* 任意形状（双击框边加了顶点）高亮「自定义」：它就是这个按钮的另一半，
         不再是另一个按钮 —— 两条状态互斥，灯也只该亮一盏。 */
      const on = st.poly ? id === 'rect' : st.shape === id;
      if (b.classList.contains('on') !== on) b.classList.toggle('on', on);
      const aria = on ? 'true' : 'false';
      if (b.getAttribute('aria-pressed') !== aria) b.setAttribute('aria-pressed', aria);
    }

    const sel = $<HTMLSelectElement>('cropPreset');
    const pid = st.preset ? st.preset.id : '';
    if (sel.value !== pid && document.activeElement !== sel) sel.value = pid;

    const wEl = $<HTMLInputElement>('cropW');
    const hEl = $<HTMLInputElement>('cropH');
    if (document.activeElement !== wEl) wEl.value = st.rectSet ? String(s.outSize.w) : '';
    if (document.activeElement !== hEl) hEl.value = st.rectSet ? String(s.outSize.h) : '';
    wEl.placeholder = st.rectSet ? '' : '—';
    hEl.placeholder = st.rectSet ? '' : '—';

    /* 任意形状下「尺寸 / 比例」两件事都不成立 —— 形状自己决定取景范围。
       置灰而不是藏起来：用户要看得见它们为什么不管用。 */
    const polyOn = !!st.poly;
    const polyWhy = '任意形状下尺寸与比例由形状本身决定；先切回矩形再设';
    sel.disabled = polyOn;
    wEl.disabled = polyOn;
    hEl.disabled = polyOn;
    if (polyOn) { sel.title = polyWhy; wEl.title = polyWhy; hEl.title = polyWhy; }
    for (const b of Array.from(document.querySelectorAll<HTMLButtonElement>('#cropRatios button'))) {
      b.disabled = polyOn;
      if (polyOn) b.title = polyWhy;
    }
    /* 没有框就没有可应用的区域 */
    const ap = $<HTMLButtonElement>('cropApply');
    if (ap) {
      ap.disabled = !st.rectSet;
      ap.title = st.rectSet ? '' : '先在图片上拖出裁剪框';
    }

    const n = note();
    const noteEl = $('cropNote');
    noteEl.hidden = !n;
    noteEl.textContent = n;
    noteEl.classList.toggle('warn', !!n);

    const upEl = $<HTMLInputElement>('cropUp');
    if (upEl) {
      upEl.checked = !!st.allowUp;
      /* 原图够大时这个开关什么也改变不了 —— 置灰比让它假装有用好 */
      const big = !!st.preset && presetRect(st.preset, st.doc).upscale;
      upEl.disabled = !!st.preset && !big;
      upEl.title = upEl.disabled
        ? '原图像素已够这个预设，放大开关不会改变任何东西'
        : '插值不产生信息，只会产生模糊；默认关闭';
    }
    const shEl = $<HTMLInputElement>('cropSharpen');
    if (shEl) {
      shEl.checked = !!st.sharpen;
      shEl.disabled = !st.allowUp;
      shEl.title = shEl.disabled ? '只在「允许插值放大」打开时可用的轻锐化（治 lanczos 振铃）' : '放大后做一次轻锐化，治 lanczos 在文字边缘的振铃';
    }
    /* 结果行：有 dpi 就一并报出来 —— 用户要的是「这张能不能打」，不是两个数字 */
    $('cropOut').textContent = !st.rectSet ? '先画裁剪框'
      : s.dpi !== null && s.wantDpi !== null
      ? `${s.outSize.w} × ${s.outSize.h}　${s.dpi < s.wantDpi ? '≈' : ''}${s.dpi}dpi`
        + (s.interpolate ? `（插值放大自 ${s.outSize.w === st.rect.w ? '' : ''}${Math.round(st.rect.w)}×${Math.round(st.rect.h)}）` : '')
      : `${s.outSize.w} × ${s.outSize.h}`;
    host.changed();
  }

  /* ---------------- 进入 / 退出 ---------------- */

  function open(meta: ImageMeta): void {
    const doc = docOf(meta);
    st = {
      key: keyOfDoc(meta),
      doc,
      rect: resetRect(doc, 0),
      ratio: 0,
      preset: null,
      out: null,
      lockSize: false,
      allowUp: false,
      sharpen: false,
      shape: 'rect',
      ratioByShape: false,
      poly: null,
      rectSet: false
    };
    drag = null;
    sync();
    host.redraw();
  }

  function close(): void {
    st = null;
    drag = null;
    hover = null;
    const sec = $('secCrop');
    if (sec) sec.hidden = true;
    host.panel(false);
    document.body.classList.remove('cropping');
    host.changed();
    host.redraw();
  }

  /** 换图：指纹不同就重置（D6）。同图重复调用是 no-op，不能把用户正在拖的框清掉 */
  function setDoc(meta: ImageMeta): void {
    if (!st) return;
    const k = keyOfDoc(meta);
    if (k === st.key) return;
    open(meta);
  }

  /* ---------------- 比例 / 预设 / 尺寸 ---------------- */

  /**
   * 把框摆到「此刻屏幕中央」。
   *
   * 预设的几何来自 presetRect()，它按**文档**居中 —— 适应窗口时两者重合，
   * 一旦放大或者平移到别处，文档中心就在屏幕外了，套一个预设等于什么也看不见。
   * 这里按 map() 反算屏幕中心对应的文档坐标，再夹回文档里。
   */
  function centerOnView(r: Rect, doc: Doc): Rect {
    const m = host.map();
    const box = host.box();
    if (!m || !m.k || !box) return r;
    const cx = (box.w / 2 - m.tx) / m.k;
    const cy = (box.h / 2 - m.ty) / m.k;
    return clamp({ x: cx - r.w / 2, y: cy - r.h / 2, w: r.w, h: r.h }, doc) || r;
  }

  /**
   * 设裁剪形状。
   *
   * 2026-12-05（R2 裁剪 4/5）口径变了：**圆不再锁 1:1**。
   * 「圆形」现在渲染成填满裁剪框的椭圆 —— 方框里是正圆，拉宽就是椭圆。
   * 以前选圆会强制 setRatio(1)，切走时再释放，两次状态切换之间只要有一次没走到，
   * 就留下「框是正方形、用户以为形状没生效」的残留（R2 裁剪 4 报的就是它）。
   *
   * 形状只影响**输出蒙版**，矩形框的拖拽/缩放一个都不改：
   * 框仍然是「取景范围」，形状是「这块取景里留下哪一部分」。
   */
  function setShape(id: CropShape | 'poly'): void {
    if (!st) return;
    /* 没有框时选形状 = 先在画面中央给一个能用尺寸的框，用户再自己调 */
    if (!st.rectSet) {
      const w = Math.max(MIN, Math.round(st.doc.w * 0.6));
      const h = Math.max(MIN, Math.round(st.doc.h * 0.6));
      st.rect = centerOnView({ x: (st.doc.w - w) / 2, y: (st.doc.h - h) / 2, w, h }, st.doc)
        || { x: (st.doc.w - w) / 2, y: (st.doc.h - h) / 2, w, h };
      st.rectSet = true;
    }
    if (id === 'poly') {
      enterPoly();
      return;
    }
    /* 选回任一预设形状 = 退出任意形状。两条状态不能并存：
       留着一个 poly 又选了「圆」，导出该按哪个？后点的那个才是用户的意图。 */
    st.poly = null;
    const hit = CROP_SHAPES.some((x) => x.id === id);
    st.shape = hit ? id : 'rect';
    /* 旧会话可能带着 ratioByShape（上一次的圆锁的 1:1）：进来先无条件释放，
       否则换任何形状都还是正方形 —— 这一条是「点形状没反应」的根。
       用户自己选的 1:1 走的是 ratio 字段，不受这里影响。 */
    if (st.ratioByShape) {
      st.ratioByShape = false;
      st.ratio = 0;
      st.preset = null;
      st.out = null;
      st.lockSize = false;
    }
    sync();
    host.redraw();
  }

  /* ---------------- 任意形状 ---------------- */

  /** 顶点变化后：外接框跟着走（导出只认 rect + 归一化顶点，两者必须同源）。
   *  框被夹进文档时顶点不跟着动 —— 那会让用户拖到边界时形状整体缩水；
   *  顶点本身在 move/slide/scale 里已经夹过一次了。 */
  function syncPolyBox(): void {
    if (!st || !st.poly) return;
    const b = boxOf(st.poly);
    if (!b) { st.poly = null; return; }
    st.rect = b;
    st.rectSet = true;
    st.preset = null;
    st.out = null;
    st.lockSize = false;
    st.ratio = 0;
  }

  function setPoly(pts: Pt[], merge = true): void {
    if (!st) return;
    const m = host.map();
    const tol = m && m.k ? 6 / m.k : 2;
    /* 顶点夹回文档：裁剪不可能裁到图外，允许顶点跑出去只会得到
       「黑边 + 归一化被裁到 1.0」的怪形状，而且外接框会变成负数坐标。 */
    const inDoc = pts.map((q) => ({
      x: Math.min(Math.max(0, q.x), st!.doc.w),
      y: Math.min(Math.max(0, q.y), st!.doc.h)
    }));
    st.poly = merge ? mergeNear(inDoc, tol) : inDoc;
    syncPolyBox();
    sync();
    host.redraw(true);
  }

  /** 以 c 为中心等比缩放后，所有顶点仍留在文档内的最大比例 */
  function maxScaleIn(pts: Pt[], c: Pt, doc: { w: number; h: number }): number {
    let f = Infinity;
    for (const q of pts) {
      /* 每个顶点给一条上界：放大时它先撞到哪条边，比例就到头。 */
      if (q.x > c.x + 1e-6) f = Math.min(f, (doc.w - c.x) / (q.x - c.x));
      else if (q.x < c.x - 1e-6) f = Math.min(f, c.x / (c.x - q.x));
      if (q.y > c.y + 1e-6) f = Math.min(f, (doc.h - c.y) / (q.y - c.y));
      else if (q.y < c.y - 1e-6) f = Math.min(f, c.y / (c.y - q.y));
    }
    return Math.max(0.05, Math.min(8, f));
  }

  /** 进入任意形状：起手是当前框的四个角，再双击边线就是加点 */
  function enterPoly(seed?: Pt[]): void {
    if (!st) return;
    const pts = seed && seed.length >= 3 ? seed : fromBox(st.rect);
    st.shape = 'rect';
    st.poly = pts;
    syncPolyBox();
    sync();
    host.redraw();
  }

  /** 圆弧手柄的位置（文档坐标），并**夹进画布**。
   *  为什么必须夹：起手是整幅图的四角，那时每个圆弧都在画布外 ——
   *  用户想按比例缩放，却一个手柄都看不见（真机实测过）。夹进来之后它可能贴着图边，
   *  但始终可点。绘制、命中、判据都走这一个函数，不许各算一遍。 */
  function ringAt(i: number): Pt | null {
    if (!st || !st.poly) return null;
    const m = host.map();
    if (!m || !m.k) return null;
    const c = ringCenter(st.poly, i, RING / m.k);
    const box = host.box();
    /* 边距 30 而不是 12： 起顶点（=整体缩放）也夹进画布，
       两者都夹 12 时在「图整个放大出画布」的情况下会重合到同一个点，
       圆弧永远抢不到命中。错开 18px 让两圈手柄分得开。 */
    const dx = Math.min(Math.max(m.tx + c.x * m.k, 30), Math.max(30, box.w - 30));
    const dy = Math.min(Math.max(m.ty + c.y * m.k, 30), Math.max(30, box.h - 30));
    return { x: (dx - m.tx) / m.k, y: (dy - m.ty) / m.k };
  }

  /** （用户第 2 条）：顶点手柄也要**夹进画布**。
   *  放大之后顶点的设备坐标常落在画布外（实测 3 倍时 y=-13），绘制时被裁掉、
   *  命中时也点不到 —— 用户看到的就是「手柄被图片边缘顶没」。
   *  夹进来的只是**手柄**：拖动仍按真实顶点算位移（ddx 是相对量），
   *  顶点本身照旧被 moveVertex 夹在文档 [0,w]×[0,h]。 */
  function vertexAt(i: number): Pt | null {
    if (!st || !st.poly) return null;
    const m = host.map();
    if (!m || !m.k) return null;
    const p = st.poly[i];
    const box = host.box();
    const dx = Math.min(Math.max(m.tx + p.x * m.k, 12), Math.max(12, box.w - 12));
    const dy = Math.min(Math.max(m.ty + p.y * m.k, 12), Math.max(12, box.h - 12));
    return { x: (dx - m.tx) / m.k, y: (dy - m.ty) / m.k };
  }

  /** 多边形命中：顶点 > 圆弧（夹进画布后的位置）> 边 > 内部。
   *  不能直接用 hitPoly 的 ring 分支 —— 它按「未夹」的位置算，和画出来/能点到的地方不是同一处。 */
  function polyHitAt(pts: Pt[], p: Pt, tol: number): ReturnType<typeof hitPoly> {
    const d = (a: Pt, b: Pt): number => Math.hypot(a.x - b.x, a.y - b.y);
    /* 顶点也按「夹进画布后的手柄位置」判 —— 和画出来的地方保持同一处 */
    for (let i = 0; i < pts.length; i++) {
      const v = vertexAt(i) || pts[i];
      if (d(p, v) <= tol) return { kind: 'vertex', i };
    }
    for (let i = 0; i < pts.length; i++) {
      const c = ringAt(i);
      if (c && d(p, c) <= tol) return { kind: 'ring', i };
    }
    /* ring 传 0：让 hitPoly 的 ring 分支退化成「再判一次顶点」，永远不会命中顶点以外的东西 */
    return hitPoly(pts, p, tol, 0);
  }

  /** 手柄在**设备像素**里的位置（顶点与外侧圆弧各一组）。
   *  只给判据/诊断用：让它们自己拿 state().poly 乘 k，等于在判据里写第二份换算，
   *  而且 ringCenter 的方向算法也要抄一遍 —— 抄错的判据比没有判据更糟。 */
  function handles(): { v: Array<{ x: number; y: number }>; r: Array<{ x: number; y: number }> } | null {
    if (!st || !st.poly) return null;
    const m = host.map();
    if (!m || !m.k) return null;
    const pts = st.poly;
    const dev = (p: Pt) => ({ x: m.tx + p.x * m.k, y: m.ty + p.y * m.k });
    return {
      v: pts.map((_, i) => dev(vertexAt(i) || pts[i])),
      r: pts.map((_, i) => dev(ringAt(i) || pts[i]))
    };
  }

  function polyOn(): boolean {
    return !!(st && st.poly);
  }

  /** 双击：矩形态 → 进入任意形状；已经在任意形状里且打在边上 → 加一个顶点。
   *  返回值给调用方决定要不要吞掉这次双击（吞掉才不会顺手触发「适合窗口」之类的全局行为）。 */
  function dblclick(dx: number, dy: number): boolean {
    if (!st) return false;
    const p = toDoc(dx, dy);
    if (!p) return false;
    const m = host.map();
    if (!m || !m.k) return false;
    const tol = GRAB / m.k;
    if (!st.poly) {
      /* #5（用户 2026-12-08）：双击框的边缘要「加一个手柄」，不能漏给全局变成全屏。
         做法：矩形先转成任意形状（四个角成为顶点），再在双击落点插入一个新顶点。
         双击**角点**只返回 false（老门禁 C4 要求「角手柄不切形状」），
         舞台层已经保证裁剪态的双击不会再落到「全屏」上。 */
      const hit = handleAt(p.x, p.y);
      if (hit === 'out') return true;
      if (hit === 'nw' || hit === 'ne' || hit === 'sw' || hit === 'se') return false;
      enterPoly();
      if (st.poly) {
        const h = polyHitAt(st.poly, p, tol);
        if (h !== 'out' && h.kind === 'edge') setPoly(insertAt(st.poly, h.i, h.t));
      }
      return true;
    }
    const h = polyHitAt(st.poly, p, tol);
    if (h !== 'out' && h.kind === 'edge') {
      setPoly(insertAt(st.poly, h.i, h.t));
      return true;
    }
    if (h === 'out') {
      /* 双击形状外面：什么也不做。悄悄加点会在用户想「退出」时把形状弄乱 */
      return true;
    }
    return true;
  }

  function setRatio(v: number): void {
    if (!st) return;
    st.ratio = v;
    /* 用户自己点了比例 = 不再是「形状强制」的，后面切形状不该把它改回去 */
    st.ratioByShape = false;
    st.preset = null;
    st.out = null;
    st.lockSize = false;
    if (v !== 0) {
      const r = fitRatio(st.rect, ratioNow());
      if (r) {
        st.rect = clamp(r, st.doc) || st.rect;
        /* 点比例 = 明确要一个这个比例的框。以前这里不置 rectSet，进了裁剪还没
           拖过框时点「1:1」→「应用」会弹「先在图片上拖出裁剪框」，用户点了比例却
           什么也裁不出来（crop/preset-double 连裁的第二次就是这么丢的）。 */
        st.rectSet = true;
      }
    }
    sync();
    host.redraw();
  }

  function setPreset(id: string): void {
    if (!st) return;
    if (!id) {
      st.preset = null;
      st.out = null;
      st.lockSize = false;
      st.ratio = 0;
      sync();
      host.redraw();
      return;
    }
    const p = PRESETS.find((x) => x.id === id);
    if (!p) return;
    const fit = presetRect(p, st.doc, { allowUpscale: st.allowUp });
    st.preset = p;
    /* 不放大时 out 留 null：applyCrop 会按框里的真实像素取整，
       这样 op.out 与 op.rect 天生一致（不会差一像素再被放大十几倍） */
    st.out = fit.interpolate ? { w: p.w, h: p.h } : null;
    st.ratio = p.w / p.h;
    st.lockSize = true;
    /* 先夹回文档（像素预设可能比原图大），再摆到屏幕中央。
       顺序不能反：先居中再夹会把框顶回左上角，用户看到的是「预设跑到角上了」。 */
    st.rect = centerOnView(clamp(fit.rect, st.doc) || fit.rect, st.doc);
    st.rectSet = true;
    sync();
    host.redraw();
  }

  /** 「允许插值放大」开关（P1-50）。只改输出口径，不动构图 ——
   *  用户可能已经调过框，切开关时把框重置回内接会毁掉他的取景。 */
  function setUpscale(on: boolean): void {
    if (!st) return;
    st.allowUp = !!on;
    if (st.preset) {
      const fit = presetRect(st.preset, st.doc, { allowUpscale: st.allowUp });
      st.out = fit.interpolate ? { w: st.preset.w, h: st.preset.h } : null;
    }
    sync();
    host.redraw(true);
  }

  /** 「放大后轻锐化」：只对 lanczos 的振铃有用，没放大时不含意义 */
  function setSharpen(on: boolean): void {
    if (!st) return;
    st.sharpen = !!on;
    sync();
  }

  /** 手输尺寸 = 输出尺寸（A12）。框放不下时等比缩到画布内，输出仍是输入的像素 */
  function setSize(text: string): { ok: boolean; code?: string; why?: string } {
    if (!st) return { ok: false, code: 'no-doc', why: '还没打开图片' };
    const r = parseSize(text);
    if (!r.ok) return { ok: false, code: r.code, why: r.why };
    /* C2：锁着比例时只认输入的一个边（优先宽），另一边按比例反算。
       以前两个边各自生效 —— 锁 1:1 输入 1600×600 会得到一个 2.667 的框，
       而面板仍显示「锁定」，用户下一次拖手柄才会发现框早就不是方的了。 */
    const lockR = st.ratio > 0 ? st.ratio : 0;
    const ow = Math.max(1, Math.round(r.w));
    const oh = lockR ? Math.max(1, Math.round(ow / lockR)) : Math.max(1, Math.round(r.h));
    const k = Math.min(1, st.doc.w / ow, st.doc.h / oh);
    const w = Math.max(MIN, ow * k);
    const h = Math.max(MIN, oh * k);
    const wasPreset = st.preset ? st.preset.name : '';
    st.out = { w: ow, h: oh };
    st.lockSize = true;
    st.preset = null;
    /* 自由比例时，用户输入的这两个数就是新的比例约束（沿用原行为）；
       锁着比例时 ratio 不许被输入改写，否则「锁定」只锁到下一次输入。 */
    if (!lockR) st.ratio = ow / oh;
    st.rect = centerOnView(clamp({ x: (st.doc.w - w) / 2, y: (st.doc.h - h) / 2, w, h }, st.doc)
      || { x: (st.doc.w - w) / 2, y: (st.doc.h - h) / 2, w, h }, st.doc);
    st.rectSet = true;
    sync();
    host.redraw();
    /* C3：预设被这一次手输尺寸取代了，必须说一句。不说的话用户只会看到
       左上角那个预设名悄悄变回「自定义」，还以为自己点错了。 */
    if (wasPreset) host.toast(`「${wasPreset}」已改为自定义尺寸 ${ow}×${oh}`, 2200);
    return { ok: true };
  }

  function reset(): void {
    if (!st) return;
    st.ratio = 0;
    st.preset = null;
    st.out = null;
    st.lockSize = false;
    st.poly = null;
    st.ratioByShape = false;
    st.rect = resetRect(st.doc, 0);
    /* 重置也回到「没有框」，让用户重新画 */
    st.rectSet = false;
    sync();
    host.redraw();
  }

  /* ---------------- 保存的形状（2026-12-05） ----------------
   * 用户要求「点保存形状 - 命名，就能保存裁剪的形状，最多 3 个」。
   * 存的是**归一化顶点**（相对当前外接框 0..1），所以换一张不同尺寸的图也能用；
   * 圆形/椭圆存的是形状 id，没有顶点。
   */
  function currentShape(): { shape: CropShape; pts: Array<[number, number]> | null; w: number; h: number } | null {
    if (!st || !st.rectSet) return null;
    /* 连同「当时多大」一起交出去 —— 只记形状，套到别的图上就被拉满当前框，
       大小完全走样。 */
    const w = Math.round(st.rect.w);
    const h = Math.round(st.rect.h);
    if (st.poly) return { shape: 'rect', pts: normPts(st.poly, st.rect), w, h };
    return { shape: st.shape, pts: null, w, h };
  }

  function applySaved(s: { shape?: string; pts?: Array<[number, number]>; w?: number; h?: number }): boolean {
    if (!st || !s) return false;
    const cur = st;
    /* 先按记住的尺寸落位。
       图比它小 → 等比缩到放得下；图比它大 → **保持原尺寸**（用户拍板），摆到画面中央。 */
    if (typeof s.w === 'number' && typeof s.h === 'number' && s.w > 0 && s.h > 0) {
      const fit = Math.min(1, cur.doc.w / s.w, cur.doc.h / s.h);
      const w = Math.max(MIN, Math.round(s.w * fit));
      const h = Math.max(MIN, Math.round(s.h * fit));
      cur.rect = { x: Math.round((cur.doc.w - w) / 2), y: Math.round((cur.doc.h - h) / 2), w, h };
      cur.rectSet = true;
      cur.preset = null;
      cur.out = null;
      cur.lockSize = false;
    }
    if (Array.isArray(s.pts) && s.pts.length >= 3) {
      cur.poly = s.pts.map(([x, y]) => ({ x: cur.rect.x + x * cur.rect.w, y: cur.rect.y + y * cur.rect.h }));
      cur.shape = 'rect';
      cur.rectSet = true;
      syncPolyBox();
      sync();
      host.redraw();
      return true;
    }
    const id = String(s.shape || '') as CropShape;
    if (CROP_SHAPES.some((x) => x.id === id)) { setShape(id); return true; }
    return false;
  }

  /** 方向键：1px / Shift 10px。**不吸附** —— spec §5 把「键盘吸附」留作未定，
   *  现在吸附会让「按一下右键却跳了 6px」，比不吸更难解释 */
  function nudgeBy(keys: string | string[], shift = false): boolean {
    if (!st) return false;
    const r = nudge(st.rect, keys as never, st.doc, shift);
    if (!r) return false;
    st.rect = r;
    sync();
    host.redraw();
    return true;
  }

  /* ---------------- 命中 ---------------- */

  /** 手柄点位（文档坐标）。与 draw() 用的是同一组比例，改一处必须改另一处。
   *
   *  三条命中带（2026-12-05 用户要求「边线的任意位置都能拖」）：
   *    1. 角点：8×8 的方块，两个轴都要在容差内；
   *    2. 边线：整条边都能抓，不只是中点那个小把手 —— 用户的原话是
   *       「鼠标可以在边线的任意位置进行拖动，此时拖动的是这一条边线」；
   *    3. 内部：移动整框。
   *  顺序不能反：边线带会覆盖到角点附近，角点优先才拖得动小框的角。 */
  function handleAt(px: number, py: number): Hit {
    if (!st || !st.rectSet) return 'out';
    const r = st.rect;
    const m = host.map();
    if (!m || !m.k) return 'out';
    const tol = GRAB / m.k;
    const corners: Array<[Handle, number, number]> = [
      ['nw', r.x, r.y], ['ne', r.x + r.w, r.y],
      ['sw', r.x, r.y + r.h], ['se', r.x + r.w, r.y + r.h]
    ];
    for (const [k, x, y] of corners) {
      if (Math.abs(px - x) <= tol && Math.abs(py - y) <= tol) return k;
      /* #7：角上的圆弧手柄画在角点外侧 9.5 设备像素处；用户点在弧上
         也应该抓住这个角，而不是被判成 out。 */
      const sx = x === r.x ? 1 : -1;
      const sy = y === r.y ? 1 : -1;
      const ax = x + sx * (9.5 / m.k);
      const ay = y + sy * (9.5 / m.k);
      if (Math.hypot(px - ax, py - ay) <= 14 / m.k) return k;
    }
    /* 边线：沿边方向放宽到整段（含一点余量，恰好落在角外侧也能抓），
       法线方向 GRAB。中点那个小把手仍然算在带里，两条路径指向同一个 handle。 */
    const inX = px >= r.x - tol && px <= r.x + r.w + tol;
    const inY = py >= r.y - tol && py <= r.y + r.h + tol;
    if (Math.abs(py - r.y) <= tol && inX) return 'n';
    if (Math.abs(py - (r.y + r.h)) <= tol && inX) return 's';
    if (Math.abs(px - r.x) <= tol && inY) return 'w';
    if (Math.abs(px - (r.x + r.w)) <= tol && inY) return 'e';
    const inside = px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;
    return inside ? 'move' : 'out';
  }

  function cursorFor(hit: Hit | null): string {
    if (hit === 'move') return 'move';
    /* 框外是「再画一个新框」，必须和取点用的纯十字区分：自绘十字+剪刀。
       以前返回 crosshair，会盖掉 CSS 里的 --cur-cropnew，用户只看到普通十字。 */
    if (hit === 'out') return cur('cropNew');
    if (!hit) return '';
    const map: Record<string, string> = {
      n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize',
      nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize'
    };
    return map[hit] || '';
  }

  /** 任意形状的光标（用户 2026-12-10 #3/#4）。
   *
   *  改之前的三个问题是：边线给 `move`（四向十字），而矩形态同一条边给 ns/ew，
   *  双击转成任意形状之后光标突然变了；顶点和外侧圆弧都给 `pointer`，用户分不出
   *  按下去是拖点还是按比例缩放。
   *
   *  现在的分工：
   *   - 顶点 → `pointer`（用户明确要求「放到四点上使用目前的方案」）
   *   - 圆弧 → 按径向给对角箭头（用户明确要求「放到圆弧上是对角箭头」）
   *   - 边   → 与矩形态八点**同一套规则**：近水平 ns、近垂直 ew、斜边按走向给对角。
   *            用户的原话是「和没有双击添加手柄时一致」，矩形态的边就是这么给的；
   *            正矩形转过来的 4 点框，四边读数与矩形逐个相同（ns/ew/ns/ew）。
   *   - 内部 → `move`，外部 → 空（交还舞台的 crosshair）
   */
  function polyCursor(pts: Pt[], h: ReturnType<typeof hitPoly>): string {
    if (h === 'out') return '';
    if (h.kind === 'inside') return 'move';
    /* （用户第 3 条）：顶点与圆弧对调后的分工 ——
       顶点 = 整体等比缩放 → 对角箭头（方向沿「形状中心 → 顶点」的径向）；
       圆弧 = 拖动这个顶点 → 手掌。 */
    let cx = 0;
    let cy = 0;
    for (const q of pts) { cx += q.x; cy += q.y; }
    cx /= pts.length;
    cy /= pts.length;
    let dx = 0;
    let dy = 0;
    if (h.kind === 'vertex') {
      const v = pts[h.i];
      dx = v.x - cx;
      dy = v.y - cy;
      return dx * dy >= 0 ? 'nwse-resize' : 'nesw-resize';
    }
    if (h.kind === 'ring') return 'grab';
    const a = pts[h.i];
    const b = pts[(h.i + 1) % pts.length];
    dx = b.x - a.x;
    dy = b.y - a.y;
    const ax = Math.abs(dx);
    const ay = Math.abs(dy);
    /* 2.4 ≈ tan(67.5°)：偏差 22.5° 以内算「近水平/近垂直」，与矩形八点的
       八向划分同一档，再斜就给对角。 */
    if (ax > ay * 2.4) return 'ns-resize';
    if (ay > ax * 2.4) return 'ew-resize';
    return dx * dy >= 0 ? 'nwse-resize' : 'nesw-resize';
  }

  /* ---------------- 指针 ---------------- */

  /** 设备像素 → 文档坐标 */
  function toDoc(dx: number, dy: number): { x: number; y: number } | null {
    const m = host.map();
    if (!m || !m.k) return null;
    return { x: (dx - m.tx) / m.k, y: (dy - m.ty) / m.k };
  }

  /** 裁剪框必须**完整落在图片内**：宽高先夹到文档尺寸，再夹位置。
   *  旧实现直接用 clamp()，它遇到比图还大的框会「居中」——
   *  用户从图外往图里拖时，框会以图为中心向两侧露出去。 */
  function clampInDoc(r: Rect, doc: { w: number; h: number }): Rect | null {
    const n = normalize(r);
    if (!n) return null;
    const w = Math.min(n.w, doc.w);
    const h = Math.min(n.h, doc.h);
    const x = n.w > doc.w ? 0 : Math.max(0, Math.min(n.x, doc.w - w));
    const y = n.h > doc.h ? 0 : Math.max(0, Math.min(n.y, doc.h - h));
    return { x, y, w, h };
  }

  /** 拖手柄时也要「到边停」，但必须保持**对面那条边**不动。
   *  只把最终宽高夹小会把整框推向 x=0，手感变成「拖右边，左边跑了」。 */
  function clampResizeInDoc(r: Rect, base: Rect, handle: Handle, doc: { w: number; h: number }): Rect | null {
    const n = normalize(r);
    if (!n) return null;
    let { x, y, w, h } = n;
    const hs = String(handle || '');
    if (hs.includes('e')) {
      x = base.x;
      w = Math.min(w, Math.max(0, doc.w - x));
    } else if (hs.includes('w')) {
      const right = base.x + base.w;
      x = Math.max(0, Math.min(x, right));
      w = Math.min(w, Math.max(0, right - x));
    }
    if (hs.includes('s')) {
      y = base.y;
      h = Math.min(h, Math.max(0, doc.h - y));
    } else if (hs.includes('n')) {
      const bottom = base.y + base.h;
      y = Math.max(0, Math.min(y, bottom));
      h = Math.min(h, Math.max(0, bottom - y));
    }
    return clampInDoc({ x, y, w, h }, doc);
  }

  function pointerDown(dx: number, dy: number, mods: Mods = {}): boolean {
    if (!st) return false;
    const p = toDoc(dx, dy);
    if (!p) return false;
    /* 起手点在图外就不开始画框（也不接移动/缩放）。 */
    if (p.x < 0 || p.y < 0 || p.x > st.doc.w || p.y > st.doc.h) return false;
    /* 任意形状模式：命中自己的三类手柄，不再走矩形的八点。
       两条交互不能混 —— 多边形里没有「拖角等比缩放」这回事，
       角就是顶点，缩放走顶点外侧那个半环。 */
    if (st.poly) {
      const m = host.map();
      if (!m || !m.k) return false;
      const h = polyHitAt(st.poly, p, GRAB / m.k);
      if (h === 'out') return false;
      /* （用户第 3 条）：顶点与圆弧的功能**对调**。
         顶点 = 对角箭头 + 整体等比缩放；圆弧 = 手掌 + 拖动这一个顶点。 */
      if (h.kind === 'vertex') {
        const c = { x: st.rect.x + st.rect.w / 2, y: st.rect.y + st.rect.h / 2 };
        const grab = Math.max(1, Math.hypot(p.x - c.x, p.y - c.y));
        drag = { kind: 'pr', handle: null, start: p, base: st.rect, basePoly: st.poly.slice(), pi: h.i, center: c, grab, mods };
      } else if (h.kind === 'ring') {
        drag = { kind: 'pv', handle: null, start: p, base: st.rect, basePoly: st.poly.slice(), pi: h.i, mods };
      } else if (h.kind === 'edge') {
        drag = { kind: 'pe', handle: null, start: p, base: st.rect, basePoly: st.poly.slice(), pi: h.i, mods };
      } else {
        drag = { kind: 'pm', handle: null, start: p, base: st.rect, basePoly: st.poly.slice(), mods };
      }
      host.redraw(true);
      return true;
    }
    const hit = handleAt(p.x, p.y);
    /* 整幅框（刚进面板 / 刚重置）里拖动 = 画一个新框（2026-12-05 用户报「进裁剪后
       无法手动画框」）。全幅框没有边可以往外拖，里面拖动只会「移动一个已经贴边的框」，
       什么都不会发生 —— 用户看到的是「画不出来」。此时把内部拖动解释为拉新框，
       比把它解释成一次注定无效的移动有用得多。 */
    const fullFrame = isFullFrame(st.rect, st.doc);
    if (hit === 'out' || (hit === 'move' && fullFrame)) {
      /* #9（用户 2026-12-08）：以前按下就塞一个 8×8 的框，单击也会出现；
         现在只记起点，等指针真的移出阈值才建框。 */
      drag = { kind: 'new', handle: null, start: p, base: st.rect, anchor: p, moved: false, hadRect: !!st.rectSet, mods };
    } else if (hit === 'move') {
      drag = { kind: 'move', handle: null, start: p, base: st.rect, mods };
    } else {
      drag = { kind: 'resize', handle: hit, start: p, base: st.rect, mods };
    }
    sync();
    host.redraw(true);
    return true;
  }

  function pointerMove(dx: number, dy: number, mods: Mods = {}): boolean {
    if (!st) return false;
    const p = toDoc(dx, dy);
    if (!p) return false;
    if (!drag) {
      if (st.poly) {
        const m0 = host.map();
        const el = $('cv');
        if (m0 && m0.k && el) {
          const h = polyHitAt(st.poly, p, GRAB / m0.k);
          el.style.cursor = polyCursor(st.poly, h);
        }
        return true;
      }
      const h = handleAt(p.x, p.y);
      if (h !== hover) {
        hover = h;
        const el = $('cv');
        el.style.cursor = cursorFor(h);
      }
      return h !== 'out';
    }
    const m = { ...drag.mods, ...mods };
    drag.mods = m;
    const ddx = p.x - drag.start.x;
    const ddy = p.y - drag.start.y;

    /* 任意形状：四种拖动各自只改一种自由度。
       顶点 → 只动它；边 → 沿法线整体平移；环 → 以形状中心等比缩放；
       内部 → 整体平移（夹在文档内）。 */
    if (drag.kind === 'pv' || drag.kind === 'pe' || drag.kind === 'pr' || drag.kind === 'pm') {
      const base = drag.basePoly || [];
      const doc0 = st.doc;
      const box = { w: doc0.w, h: doc0.h };
      if (drag.kind === 'pv') {
        setPoly(moveVertex(base, drag.pi!, ddx, ddy, box));
      } else if (drag.kind === 'pe') {
        setPoly(slideEdge(base, drag.pi!, ddx, ddy, box));
      } else if (drag.kind === 'pr') {
        const c = drag.center!;
        const d = Math.hypot(p.x - c.x, p.y - c.y);
        /* （用户第 6 条）：整体放大到图片边缘就停。
           以前直接按指针距离给比例，伸出图外的顶点被 setPoly 逐个夹回边上——
           形状被「挤扁」，用户看到的就是那半个角被削平。
           现在先算出「最先碰到边的那颗顶点」允许的最大比例，到点即停。 */
        const want = d / drag.grab!;
        const f = want > 1 ? Math.min(want, maxScaleIn(base, c, box)) : want;
        setPoly(scaleAbout(base, c, f), false);
      } else {
        /* 2026-12-09（用户第 3 条）：整体平移按「最先碰到边的那颗顶点」停住。
           以前逐顶点 clamp，拖到边缘时落后的顶点被单独钉在边上，外接框塌成 1×1。 */
        const xs = base.map((q) => q.x);
        const ys = base.map((q) => q.y);
        const lo = Math.min(...xs), hi = Math.max(...xs);
        const top = Math.min(...ys), bot = Math.max(...ys);
        const mx = Math.max(-lo, Math.min(ddx, doc0.w - hi));
        const my = Math.max(-top, Math.min(ddy, doc0.h - bot));
        setPoly(base.map((q) => ({ x: q.x + mx, y: q.y + my })), false);
      }
      return true;
    }

    if (drag.kind === 'move') {
      const moved = clamp({ x: drag.base.x + ddx, y: drag.base.y + ddy, w: drag.base.w, h: drag.base.h }, st.doc);
      if (moved) {
        const snap = snapMove(moved, st.doc);
        st.rect = snap ? snap.rect : moved;
      }
    } else if (drag.kind === 'resize') {
      /* #14：手输自定义输出尺寸只有「移动」这一种操作；拖边/拖角不改框，
         也不允许把 out 丢掉（以前拖一下就从「自定义尺寸」退回自由裁剪）。 */
      if (st.out && !st.preset) return true;
      /* 2026-12-09（用户第 2 条）：预设尺寸是**固定**的 —— 拖手柄不改尺寸、也不挪框。
         想换尺寸就换预设或点「自定义」；想挪位置拖框内部。 */
      if (st.preset) return true;
      const shiftRatio = m.shift && !ratioNow() ? drag.base.w / drag.base.h : 0;
      const r = resize(drag.base, drag.handle!, ddx, ddy, {
        ratio: ratioNow() || shiftRatio,
        fromCenter: !!m.alt,
        /* 预设/手输尺寸下的手柄**不是**「只能挪位置」：
           以前把 lockSize 传下去，geo.resize 会直接返回「平移」，
           于是「选了公众号首图，拖角想缩放，框却整体跑掉」——用户报的就是这个。
           预设要守的是**比例**（ratioNow() 已经给了）与输出像素（st.out），
           不是「框的形状不许动」。 */
        /* #14（用户 2026-12-08）：自定义输出尺寸（手输宽高）只允许移动，不允许拖缩；
           预设比例/尺寸（st.preset 非空）仍然可以拖缩，但必须守住比例。 */
        lockSize: !!st.out && !st.preset,
        min: MIN,
        doc: st.doc
      });
      if (r) {
        /* 比例是**硬约束**（R2 裁剪 3：选了比例就不许拖破）。
           吸附只改一条边 —— 改完比例立刻就不对了，两件事不能同时成立。
           用户点「16:9」是明确表态，按比例优先、吸附让位；不点比例时才吸附。 */
        const snap = ratioNow() ? null : snapResize(r, drag.handle!, st.doc);
        /* 拖手柄也只到图片边缘为止，超出的宽高先夹回图内，
           同时保住对面那条边（不能像普通 clamp 那样把框推走）。 */
        st.rect = clampResizeInDoc(snap ? snap.rect : r, drag.base, drag.handle!, st.doc) || st.rect;
        dropPreset();
      }
    } else {
      const a = drag.anchor!;
      if (!drag.moved) {
        /* 统一 4 CSS px（鼠标方案）：按当前缩放折回文档像素，避免高 DPI/缩放后阈值变手感。 */
        const md = host.map();
        const thr = md && md.k ? (4 * (window.devicePixelRatio || 1)) / md.k : 4;
        if (Math.hypot(p.x - a.x, p.y - a.y) < thr) return true;
        drag.moved = true;
        /* 真的拖出来了才算「有框」；此前画面不画框 */
        st.rectSet = true;
      }
      let r = normalize({ x: a.x, y: a.y, w: p.x - a.x, h: p.y - a.y });
      if (!r) return true;
      /* 先把**指针终点**夹到图内，再从锚点量宽高。
         不能只夹最终矩形：从图内往右下拖出图外时，normalize 会得到一个比图还宽的框，
         clampInDoc 只能把框宽压成整幅图并把 x 归零 —— 起手点就丢了，看起来像
         「框从左边整条长出来」而不是「从起手点画到右边缘」。 */
      const end = {
        x: Math.max(0, Math.min(st.doc.w, p.x)),
        y: Math.max(0, Math.min(st.doc.h, p.y))
      };
      r = normalize({ x: a.x, y: a.y, w: end.x - a.x, h: end.y - a.y }) || r;
      if (ratioNow()) r = fitRatio(r, ratioNow()) || r;
      /* 宽高先夹到图内再定位；clamp 对超宽框会居中，
         视觉上就是框从图片左右两侧露出去。 */
      st.rect = clampInDoc(r, st.doc) || st.rect;
      dropPreset();
    }
    sync();
    host.redraw(true);
    return true;
  }

  function pointerUp(): void {
    if (!drag) return;
    const wasPoly = drag.kind === 'pv' || drag.kind === 'pe' || drag.kind === 'pr' || drag.kind === 'pm';
    /* 本来有框、在框外按一下就松开 = 取消这个框；
       真的拖出了新框（moved）则按新框算，不能把用户刚画的那个又清掉。 */
    const cancelRect = drag.kind === 'new' && !drag.moved && !!drag.hadRect;
    drag = null;
    if (cancelRect && st) {
      st.rectSet = false;
      st.poly = null;
      st.preset = null;
      st.out = null;
      st.lockSize = false;
      st.rect = resetRect(st.doc, 0);
    }
    /* 松手时再做一次合并：拖动过程中合并会让「刚拖过去的顶点」在被拖的瞬间消失，
       手感像丢了一次操作。松手合并 = 用户看到「两个手柄合成一个」，符合预期。 */
    if (wasPoly && st && st.poly) setPoly(st.poly);
    sync();
    host.redraw();
  }

  /** 指针离开画布：光标回到默认，别留一个 resize 光标挂在上面 */
  function pointerLeave(): void {
    hover = null;
    /* 只有裁剪自己在用画布光标时才清（2026-12-16 用户第 1 条）。
       这句原来是无条件执行的，而它和抠图共用同一个 `#cv.style.cursor`：
       指针路过右侧面板 → stage 收到 pointerleave → 这里的 '' 把抠图的
       笔刷光标（圈画在 cursor 图里）一起抹掉，回到画布也没有任何路径再贴回去，
       屏幕上只剩兜底的 crosshair —— 用户看到的就是「笔刷圈丢了」。 */
    if (!st) return;
    const el = $('cv');
    if (el) el.style.cursor = '';
  }

  function isDragging(): boolean {
    return !!drag;
  }

  /** 框在**设备像素**里的位置。只给门禁验「暗化/框真的画了」用：
   *  让门禁自己拿 state().rect 乘 k，等于在门禁里写第二份换算，迟早和产品走偏 */
  function deviceRect(): { x: number; y: number; w: number; h: number; k: number } | null {
    const m = host.map();
    if (!st || !m) return null;
    return {
      x: m.tx + st.rect.x * m.k,
      y: m.ty + st.rect.y * m.k,
      w: st.rect.w * m.k,
      h: st.rect.h * m.k,
      k: m.k
    };
  }

  /* ---------------- 画 ---------------- */

  function draw(): void {
    if (!st || !st.rectSet) return;
    const ctx = host.ctx();
    const m = host.map();
    if (!ctx || !m) return;
    const { k, tx, ty } = m;
    const X = (v: number) => tx + v * k;
    const Y = (v: number) => ty + v * k;
    const r = st.rect;
    const rx = X(r.x);
    const ry = Y(r.y);
    const rw = r.w * k;
    const rh = r.h * k;

    ctx.save();
    /* 形状路径（非矩形时才有）。它和「框外暗化」用的是同一条路径 ——
       分开算就会出现「压暗按矩形、轮廓按形状」，用户看到框里有一半是暗的。
       任意形状优先级最高：它和预设形状是互斥的两条状态（setShape 里清的）。 */
    const polyLoc = st.poly ? (() => {
      const q = new Path2D();
      st.poly!.forEach((p, i) => {
        const x = X(p.x) - rx;
        const y = Y(p.y) - ry;
        if (i) q.lineTo(x, y); else q.moveTo(x, y);
      });
      q.closePath();
      return q;
    })() : null;
    const shp = !polyLoc && st.shape !== 'rect' ? shapePath(st.shape, rw, rh) : null;
    /* 框外暗化：只在**图像矩形内**暗（even-odd），画布别的地方本来是底色，
       暗了会变成「一条压在工具栏下面的黑带」。
       形状裁剪时「会被去掉的部分」是形状之外，所以挖的是形状而不是矩形。 */
    const mask = new Path2D();
    mask.rect(X(0), Y(0), st.doc.w * k, st.doc.h * k);
    if (polyLoc) mask.addPath(polyLoc, new DOMMatrix().translate(rx, ry));
    else if (shp) mask.addPath(shp, new DOMMatrix().translate(rx, ry));
    else mask.rect(rx, ry, rw, rh);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
    ctx.fill(mask, 'evenodd');

    /* 三分线：只在框内，1px 半透明白。中心线单独一条虚线 —— 用户靠它对齐主体，
       和三分线混成一样会被当成「多画了三条」 */
    ctx.beginPath();
    for (const f of [1 / 3, 2 / 3]) {
      const x = Math.round(rx + rw * f) + 0.5;
      const y = Math.round(ry + rh * f) + 0.5;
      ctx.moveTo(x, ry);
      ctx.lineTo(x, ry + rh);
      ctx.moveTo(rx, y);
      ctx.lineTo(rx + rw, y);
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.32)';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.beginPath();
    ctx.setLineDash([4, 4]);
    ctx.moveTo(Math.round(rx + rw / 2) + 0.5, ry);
    ctx.lineTo(Math.round(rx + rw / 2) + 0.5, ry + rh);
    ctx.moveTo(rx, Math.round(ry + rh / 2) + 0.5);
    ctx.lineTo(rx + rw, Math.round(ry + rh / 2) + 0.5);
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.stroke();
    ctx.setLineDash([]);

    /* 边框与外框的「双线」：外圈深色保证浅色照片上也看得见。
       形状裁剪时矩形改成细虚线（它只是取景范围），实线画形状本身 ——
       否则用户会以为「留下的还是那个方框」。 */
    ctx.save();
    ctx.translate(rx, ry);
    if (polyLoc || shp) {
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = 'rgba(255,255,255,0.45)';
      ctx.lineWidth = 1;
      ctx.strokeRect(0.5, 0.5, rw, rh);
      ctx.setLineDash([]);
      const path = polyLoc || shp!;
      ctx.strokeStyle = 'rgba(0,0,0,0.55)';
      ctx.lineWidth = 3;
      ctx.stroke(path);
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.stroke(path);
    } else {
      ctx.strokeStyle = 'rgba(0,0,0,0.55)';
      ctx.lineWidth = 3;
      ctx.strokeRect(0.5, 0.5, rw, rh);
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(0.5, 0.5, rw, rh);
    }
    ctx.restore();

    /* 八个手柄：白底深边，8px。小框（<24px）时缩到 6px，否则手柄会糊成一个白块 */
    const hs = Math.min(9, Math.max(5, Math.min(rw, rh) / 3));
    if (st.poly) {
      /* 任意形状：每个顶点一个方块 + 外侧一个半环（按比例缩放）。
         半环画成 220° 的圆弧而不是整圆 —— 用户原话是「圆弧状、半包裹着顶点」，
         整圆看起来像第二个顶点，反而分不清哪个是「拖位置」、哪个是「缩放」。 */
      /* （第 2 条）：方块画在「夹进画布后」的位置 —— 放大时真实顶点常在画布外，
         画在原位等于手柄消失。拖动仍按真实顶点算（见 pointerDown 的 pv 分支）。 */
      for (let i = 0; i < st.poly.length; i++) {
        const p = vertexAt(i) || st.poly[i];
        const x = X(p.x);
        const y = Y(p.y);
        ctx.beginPath();
        ctx.rect(Math.round(x - hs / 2) + 0.5, Math.round(y - hs / 2) + 0.5, hs, hs);
        ctx.fillStyle = '#fff';
        ctx.strokeStyle = 'rgba(0,0,0,0.65)';
        ctx.lineWidth = 1;
        ctx.fill();
        ctx.stroke();
      }
      ctx.lineWidth = 3.2;
      ctx.strokeStyle = 'rgba(0,0,0,0.55)';
      for (let i = 0; i < st.poly.length; i++) {
        const p = st.poly[i];
        const c = ringAt(i) || ringCenter(st.poly, i, RING / k);
        const cx = X(c.x);
        const cy = Y(c.y);
        /* 弧的朝向 = 顶点 → 手柄中心的方向；±110° 让它在顶点一侧开口 */
        const a = Math.atan2(c.y - p.y, c.x - p.x);
        ctx.beginPath();
        ctx.arc(cx, cy, 9.5, a - 1.92, a + 1.92);
        ctx.stroke();
        ctx.lineWidth = 1.8;
        ctx.strokeStyle = 'rgba(255,255,255,0.95)';
        ctx.stroke();
        ctx.lineWidth = 3.2;
        ctx.strokeStyle = 'rgba(0,0,0,0.55)';
      }
      ctx.restore();
      return;
    }
    /* 三种手柄画得不一样（2026-12-05 用户要求「拖动点手柄/圆弧手柄/边线时的形状要有区别」）：
         角点 = 实心方块（拖这个点）；
         边线 = 细长条（拖的是整条边，不是那个点）；
         悬停的边 = 整条边高亮 —— 用户不用猜「我抓的是哪条」。
       鼠标光标也各不相同（nwse/ns/ew），三处说的是同一件事。 */
    const cornerPts: Array<[number, number]> = [
      [rx, ry], [rx + rw, ry], [rx, ry + rh], [rx + rw, ry + rh]
    ];
    for (const [x, y] of cornerPts) {
      /* #7（用户 2026-12-08）：矩形裁剪框的角手柄改成和任意形状一致的
         220° 圆弧 —— 圆心在角点外侧 9.5px，开口朝角点，看起来半包裹着角。
         以前是方块，用户说“画的框不带圆弧手柄”。 */
      const sx = x === rx ? 1 : -1;
      const sy = y === ry ? 1 : -1;
      const cx = x + sx * 9.5;
      const cy = y + sy * 9.5;
      const a = Math.atan2(y - cy, x - cx);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(cx, cy, 9.5, a - 1.92, a + 1.92);
      ctx.strokeStyle = 'rgba(0,0,0,0.62)';
      ctx.lineWidth = 3.4;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy, 9.5, a - 1.92, a + 1.92);
      ctx.strokeStyle = 'rgba(255,255,255,0.96)';
      ctx.lineWidth = 1.9;
      ctx.stroke();
      ctx.lineCap = 'butt';
      /* 角点本身留一个小白点：弧上任意位置也能抓（handleAt 已加弧心命中），
         但用户习惯还是往角上按。 */
      ctx.beginPath();
      ctx.arc(x, y, 2.2, 0, Math.PI * 2);
      ctx.fillStyle = '#fff';
      ctx.fill();
    }
    const edgeBars: Array<[number, number, number, number]> = [
      [rx + rw / 2, ry, 16, 4],
      [rx + rw / 2, ry + rh, 16, 4],
      [rx, ry + rh / 2, 4, 16],
      [rx + rw, ry + rh / 2, 4, 16]
    ];
    for (const [x, y, bw, bh] of edgeBars) {
      ctx.fillStyle = 'rgba(255,255,255,0.92)';
      ctx.strokeStyle = 'rgba(0,0,0,0.6)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.rect(Math.round(x - bw / 2) + 0.5, Math.round(y - bh / 2) + 0.5, bw, bh);
      ctx.fill();
      ctx.stroke();
    }
    if (hover && hover.length === 1) {
      const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#3a7afe';
      ctx.strokeStyle = accent;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      if (hover === 'n') { ctx.moveTo(rx, ry); ctx.lineTo(rx + rw, ry); }
      else if (hover === 's') { ctx.moveTo(rx, ry + rh); ctx.lineTo(rx + rw, ry + rh); }
      else if (hover === 'w') { ctx.moveTo(rx, ry); ctx.lineTo(rx, ry + rh); }
      else { ctx.moveTo(rx + rw, ry); ctx.lineTo(rx + rw, ry + rh); }
      ctx.stroke();
    }
    ctx.restore();
  }

  /* ---------------- 应用 ---------------- */

  function apply(): boolean {
    if (!st) return false;
    /* 没有框 = 没有裁剪区域。以前这里拿全幅占位框会「裁了个寂寞」 */
    if (!st.rectSet) {
      host.toast('先在图片上拖出裁剪框，再点应用', 2200);
      return false;
    }
    const r = st.rect;
    /* 全幅且没设输出尺寸 = 什么都没做。旧壳这里会走一遍重编码，用户等了 800ms
       得到一张一模一样的图（还掉一代画质） */
    /* 形状不是矩形时，「全幅 + 没设输出尺寸」也是一次真裁剪：
       圆/三角的角是要去掉的，按矩形判空操作会直接吞掉这一下。 */
    if (isFullFrame(r, st.doc) && !st.out && st.shape === 'rect' && !st.poly) {
      /* 选了个印刷预设却「什么都没变」时，光说「与原图相同」会让用户以为预设没生效。
         真实原因是原图太小、又不许放大 —— 把 dpi 报出来才是答案。 */
      const d = effDpi();
      const pm = st.preset && st.preset.mm ? st.preset : null;
      if (pm && d !== null) {
        host.toast(`原图只有 ${st.doc.w}×${st.doc.h}，${pm.name} @${pm.dpi || 300}dpi 需要 ${pm.w}×${pm.h}；`
          + `不放大时输出就等于全幅（约 ${d}dpi）。要放大请勾选「允许插值放大」`, 4600);
      } else {
        host.toast('裁剪区域与原图相同', 2000);
      }
      return false;
    }
    const x = Math.max(0, Math.round(r.x));
    const y = Math.max(0, Math.round(r.y));
    const w = Math.max(1, Math.min(Math.round(r.w), st.doc.w - x));
    const h = Math.max(1, Math.min(Math.round(r.h), st.doc.h - y));
    const out = st.out ? { w: st.out.w, h: st.out.h } : null;
    /* 任意形状：归一化用**即将写进 op 的那组整数**（x/y/w/h）当分母。
       用浮点框算会让预览蒙版与导出蒙版相差不到 1px，但形状边缘会因此糊一圈。 */
    const polyN = st.poly
      ? st.poly.map((p) => [
        Math.min(1, Math.max(0, (p.x - x) / w)),
        Math.min(1, Math.max(0, (p.y - y) / h))
      ] as [number, number])
      : undefined;
    host.onApply({ x, y, w, h }, out, {
      sharpen: !!st.sharpen && !!out,
      shape: st.poly ? undefined : (st.shape === 'rect' ? undefined : st.shape),
      poly: polyN
    });
    return true;
  }

  /* ---------------- 面板绑定 ---------------- */

  function buildPanel(): void {
    const seg = $('cropRatios');
    if (seg && !seg.childElementCount) {
      for (const r of RATIOS) {
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.ratio = String(r.v);
        b.textContent = r.label;
        b.title = r.v === 0 ? '自由裁剪：拖角/边改变大小'
          : r.v === -1 ? '按原图比例（已应用 EXIF 方向）'
            : `锁定 ${r.label} 比例`;
        b.addEventListener('click', () => setRatio(r.v));
        seg.appendChild(b);
      }
    }

    /* 形状按钮：固定顺序（自定义在最前 = 默认态）。用 dataset 而不是闭包数组，
       sync() 靠它回写选中态 —— 面板只建一次，按钮列表就是唯一的状态来源。
       2026-12-05（R2 裁剪 1）：原来这里还有「第七个按钮」，也叫「自定义」但走的是
       任意多边形。两个同名字的按钮做两种事，用户根本分不清点哪个。现在只有三个：
       双击画面里的框边就是「加顶点」，顶点功能常驻，不需要第二个入口。 */
    const shpSeg = $('cropShapes');
    if (shpSeg && !shpSeg.childElementCount) {
      for (const s of CROP_SHAPES) {
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.shape = s.id;
        b.textContent = s.label;
        b.title = s.hint;
        b.setAttribute('aria-pressed', 'false');
        b.addEventListener('click', () => setShape(s.id));
        shpSeg.appendChild(b);
      }
    }

    const sel = $<HTMLSelectElement>('cropPreset');
    if (sel && !sel.childElementCount) {
      const none = document.createElement('option');
      none.value = '';
      none.textContent = '自定义尺寸';
      sel.appendChild(none);
      const groups = new Map<string, HTMLOptGroupElement>();
      for (const p of PRESETS) {
        let g = groups.get(p.group);
        if (!g) {
          g = document.createElement('optgroup');
          g.label = p.group;
          groups.set(p.group, g);
          sel.appendChild(g);
        }
        const o = document.createElement('option');
        o.value = p.id;
        o.textContent = p.mm
          ? `${p.name} ${p.mm.w}×${p.mm.h}mm（${p.dpi || 300}dpi）`
          : `${p.name} ${p.w}×${p.h}`;
        g.appendChild(o);
      }
      sel.addEventListener('change', () => setPreset(sel.value));
    }
    /* 两个开关（P1-50）。用 change 而不是 click：键盘空格也要能勾 */
    const upEl = $<HTMLInputElement>('cropUp');
    if (upEl) upEl.addEventListener('change', () => setUpscale(upEl.checked));
    const shEl = $<HTMLInputElement>('cropSharpen');
    if (shEl) shEl.addEventListener('change', () => setSharpen(shEl.checked));

    const applySize = () => {
      const w = $<HTMLInputElement>('cropW').value.trim();
      const h = $<HTMLInputElement>('cropH').value.trim();
      const r = setSize(`${w}×${h}`);
      if (!r.ok) {
        const noteEl = $('cropNote');
        noteEl.hidden = false;
        noteEl.textContent = r.why || '尺寸不对';
        noteEl.classList.add('warn');
        return;
      }
      /* 输入框失焦后立刻回读一次：用户输 800×600 时，框可能被等比缩到 640×480，
         面板必须显示**输出** 800×600，而不是把框尺寸写回去 */
      ($<HTMLInputElement>('cropW')).value = String(snapshot()!.outSize.w);
      ($<HTMLInputElement>('cropH')).value = String(snapshot()!.outSize.h);
    };
    for (const id of ['cropW', 'cropH']) {
      const el = $<HTMLInputElement>(id);
      el.addEventListener('change', applySize);
      el.addEventListener('keydown', (e) => {
        const k = (e as KeyboardEvent).key;
        if (k === 'Enter') { e.preventDefault(); applySize(); el.blur(); }
        if (k === 'Escape') { e.preventDefault(); el.blur(); sync(); }
      });
    }
  }

  return {
    open,
    close,
    setDoc,
    state: snapshot,
    setRatio,
    setPreset,
    setUpscale,
    setSharpen,
    setSize,
    reset,
    nudge: nudgeBy,
    pointerDown,
    pointerMove,
    pointerUp,
    pointerLeave,
    isDragging,
    deviceRect,
    draw,
    apply,
    buildPanel,
    setShape,
    currentShape,
    applySaved,
    dblclick,
    polyOn,
    handles,
    sync
  };
}

export type { Preset, Rect, Size };
