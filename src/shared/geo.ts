/* 裁剪几何：纯函数，主进程与渲染层共用
 *
 * 只算矩形与目标尺寸，**不碰像素**。任何 resize / encode / 体积压缩都属于导出层（F10），
 * 方案 §12 F3 的「明确不做」把这条写成了硬约束（lint 卡 `tools/crop/`）。
 *
 * 为什么单独一层而不是写在面板里：
 *   预览框、数值输入、键盘微调、导出尺寸四个地方都要算同一件事。分散着写，
 *   必然出现「框显示 800×600、导出 798×600」——F3 的 41 条验收就是在钉这个一致性。
 *
 * 契约与逐条判据见 docs/f3-spec-2026-11-29.md；判定脚本 tools/f3-spec.js（ref 全绿、变异 6 处）。
 */

export interface Rect { x: number; y: number; w: number; h: number }
export interface Size { w: number; h: number }
export type Doc = Size;
export type Handle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
export type ArrowKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'left' | 'right' | 'up' | 'down';

export interface Preset {
  id: string;
  group: string;
  name: string;
  w: number;
  h: number;
  /**
   * 物理尺寸（毫米）。有它 = **印刷规格**：这时 w/h 只是 mm 在 dpi 下的推导值，
   * 不是本体的定义。P1-50 之前 A4 被写成「2480×3508」，看起来像个像素预设，
   * 于是「原图不够大」时唯一能做的事就是插值放大 —— 那个 2480 只是 210mm@300dpi 的结果。
   */
  mm?: { w: number; h: number };
  /** 目标 dpi（印刷规格才有，默认 300） */
  dpi?: number;
}

/** 最小裁剪框（像素）。小于它没有可用的操作手柄，也没有意义 */
export const MIN = 8;
/** 吸附阈值（像素，闭区间）：2.0 吸，2.01 不吸 */
export const SNAP = 2;

/** 13 个精确像素预设。id 与旧壳一致（app/js/tools/crop.js:10），迁移不丢用户上次的选择 */
export const PRESETS: Preset[] = [
  { id: 'mp-head', group: '公众号 / 社交', name: '公众号首图', w: 900, h: 383 },
  { id: 'mp-sub', group: '公众号 / 社交', name: '公众号次图', w: 200, h: 200 },
  { id: 'moments', group: '公众号 / 社交', name: '朋友圈封面', w: 1080, h: 1080 },
  { id: 'wallpaper', group: '公众号 / 社交', name: '电脑壁纸', w: 1920, h: 1080 },
  { id: 'a4', group: '印刷纸张', name: 'A4', w: 2480, h: 3508, mm: { w: 210, h: 297 }, dpi: 300 },
  { id: 'a5', group: '印刷纸张', name: 'A5', w: 1748, h: 2480, mm: { w: 148, h: 210 }, dpi: 300 },
  { id: 'logo', group: '电商 / 设计', name: 'Logo 设计', w: 500, h: 500 },
  { id: 'square', group: '电商 / 设计', name: '方形主图', w: 800, h: 800 },
  { id: 'portrait', group: '电商 / 设计', name: '竖版主图', w: 800, h: 1200 },
  { id: 'pdd', group: '电商 / 设计', name: '拼多多店铺首页', w: 750, h: 1000 },
  { id: 'id1', group: '证件照', name: '标准 1 寸 / 1R', w: 295, h: 413 },
  { id: 'id2', group: '证件照', name: '标准 2 寸 / 2R', w: 413, h: 626 },
  { id: 'idcard', group: '证件照', name: '二代身份证照片', w: 358, h: 441 }
];

/** 9 个比例：0 = 自由，-1 = 原图，其余是具体比值 */
export const RATIOS: { v: number; label: string }[] = [
  { v: 0, label: '自由' },
  { v: -1, label: '原图' },
  { v: 1, label: '1:1' },
  { v: 4 / 3, label: '4:3' },
  { v: 3 / 2, label: '3:2' },
  { v: 16 / 9, label: '16:9' },
  { v: 3 / 4, label: '3:4' },
  { v: 2 / 3, label: '2:3' },
  { v: 9 / 16, label: '9:16' }
];

const fin = (...xs: number[]): boolean => xs.every((x) => typeof x === 'number' && isFinite(x));

/** 负宽高翻正；非有限数 / 零面积 → null（拖框过程中会出现瞬时 0 宽，不许抛） */
export function normalize(r: Rect | null | undefined): Rect | null {
  if (!r || !fin(r.x, r.y, r.w, r.h)) return null;
  let { x, y, w, h } = r;
  if (w < 0) { x += w; w = -w; }
  if (h < 0) { y += h; h = -h; }
  if (!(w > 0) || !(h > 0)) return null;
  return { x, y, w, h };
}

/** 塞进画布：只平移不改尺寸；比画布大时居中（尺寸锁 + 缩小画布就是这个形态） */
export function clamp(r: Rect, doc: Doc): Rect | null {
  const n = normalize(r);
  if (!n) return null;
  let { x, y, w, h } = n;
  if (w > doc.w) x = (doc.w - w) / 2;
  else if (x < 0) x = 0;
  else if (x + w > doc.w) x = doc.w - w;
  if (h > doc.h) y = (doc.h - h) / 2;
  else if (y < 0) y = 0;
  else if (y + h > doc.h) y = doc.h - h;
  return { x, y, w, h };
}

/** 内接比例：面积只减不增、中心不动 */
export function fitRatio(r: Rect, ratio: number): Rect | null {
  const n = normalize(r);
  if (!n) return null;
  if (!(ratio > 0)) return n;
  const cx = n.x + n.w / 2;
  const cy = n.y + n.h / 2;
  let w = n.w;
  let h = n.h;
  if (w / h > ratio) w = h * ratio; else h = w / ratio;
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

/** 比例值归一：0 = 自由；-1 = 原图（按方向生效后的文档宽高比换算） */
export function ratioValue(ratio: number, doc: Doc): number {
  if (ratio === -1) return doc.w / doc.h;
  return ratio > 0 ? ratio : 0;
}

export interface PresetFit {
  rect: Rect;
  out: Size;
  /** 预设的像素目标是否超出文档（**事实**，与开关无关） */
  upscale: boolean;
  /** 这次会不会真的插值（= upscale && allowUpscale） */
  interpolate: boolean;
  /** 印刷规格的目标 dpi；纯像素预设为 null */
  wantDpi: number | null;
  /** 按**实际输出像素**算的有效 dpi；纯像素预设为 null */
  dpi: number | null;
  note: string;
}

export const MM_PER_IN = 25.4;

/** 毫米 + dpi → 像素。A4 210×297 @300 = 2480×3508（这就是那两个数的来历） */
export function presetPx(mm: { w: number; h: number }, dpi: number): Size {
  const d = dpi > 0 ? dpi : 300;
  return {
    w: Math.max(1, Math.round((mm.w / MM_PER_IN) * d)),
    h: Math.max(1, Math.round((mm.h / MM_PER_IN) * d))
  };
}

/**
 * 预设落在某个文档上会长成什么样（P1-50 改口径，2026-12-01 用户裁决）。
 *
 * ---- 口径：预设是物理规格，像素是结果 ----
 * A4 不是 2480×3508。A4 是 210×297mm，2480×3508 只是 300dpi 下的推导值。
 * 于是「原图不够大」时不该只有插值放大一条路：
 *   输出像素 = min(原图能提供的, 目标 dpi 推导值)
 * 默认**不放大**：够不上就降 dpi，尺寸如实变小、面板如实报 dpi。
 * 为什么默认不放大：插值不产生信息，只产生模糊。悄悄给用户一个 2480×3508 的
 * 模糊文件，比给他一张 136×192 的清晰小图更糟 —— 前者用户以为能用，打印出来才发现是马赛克。
 * 要放大必须显式开开关（allowUpscale），这时才走 lanczos3。
 *
 * ---- 为什么不是「尺寸 / 比例」二选一 ----
 * 那是个伪二分：比例是**硬约束**（A4 只能是 1:1.414，框永远按它内接），
 * 像素是**软目标**（原图能提供多少就是多少）。两个都留着，优先级不同。
 *
 * 两种 upscale 必须分开，否则文案会说反：
 *   upscale      = 预设的像素目标超出文档（**事实**，与开关无关）
 *   interpolate  = 这次真的会插值（= upscale && allowUpscale）
 */
export function presetRect(preset: Preset, doc: Doc, opts?: { allowUpscale?: boolean }): PresetFit {
  const allowUp = !!(opts && opts.allowUpscale);
  /* 比例是硬约束：框永远按预设比例内接进画布，最多 1:1，绝不越界 */
  const scale = Math.min(1, doc.w / preset.w, doc.h / preset.h);
  const w = preset.w * scale;
  const h = preset.h * scale;
  const upscale = preset.w > doc.w || preset.h > doc.h;
  const interpolate = upscale && allowUp;
  /* 不放大时输出就是框里的真实像素（取整）；放大时才是预设像素 */
  const out: Size = interpolate
    ? { w: preset.w, h: preset.h }
    : { w: Math.max(1, Math.round(w)), h: Math.max(1, Math.round(h)) };

  const wantDpi = preset.mm ? (preset.dpi && preset.dpi > 0 ? preset.dpi : 300) : null;
  /* 有效 dpi 一律按**实际输出像素**算，不按目标算 —— 否则放大后会标称 300dpi，
     那是在替插值圆谎。放大时输出像素够了、信息量没变，dpi 仍报原来那个。 */
  const srcDpi = preset.mm ? Math.max(1, Math.round((Math.round(h) / preset.mm.h) * MM_PER_IN)) : null;
  const dpi = preset.mm ? (interpolate ? srcDpi : (Math.round((out.h / preset.mm.h) * MM_PER_IN) || 1)) : null;

  let note = '';
  if (upscale && !interpolate) {
    note = wantDpi
      ? `${preset.name}（${preset.mm!.w}×${preset.mm!.h}mm）要 ${wantDpi}dpi 的 ${preset.w}×${preset.h}，`
        + `原图只够 ${out.w}×${out.h} → 约 ${dpi}dpi`
        + (dpi !== null && dpi < 150 ? '，打印会明显模糊' : dpi !== null ? '，低于印刷标准' : '')
        + '；不放大'
      : `${preset.name} 需要 ${preset.w}×${preset.h}，原图只够 ${out.w}×${out.h}，按原像素导出（不放大）`;
  } else if (upscale && interpolate) {
    note = wantDpi
      ? `已插值放大到 ${preset.w}×${preset.h}（标称 ${wantDpi}dpi），但信息量只有约 ${dpi}dpi`
        + ' —— 插值不产生细节'
      : `输出 ${preset.w}×${preset.h} 大于原图 ${doc.w}×${doc.h}，将插值放大`;
  }
  return {
    rect: { x: (doc.w - w) / 2, y: (doc.h - h) / 2, w, h },
    out, upscale, interpolate, wantDpi, dpi, note
  };
}

export type SnapKey = 'left' | 'centerX' | 'right' | 'top' | 'centerY' | 'bottom';

/** 整体平移吸附：左/中/右三选一取最近，宽高不变 */
export function snapMove(r: Rect, doc: Doc, tol = SNAP): { rect: Rect; snapped: SnapKey[] } | null {
  const n = normalize(r);
  if (!n) return null;
  const xs = [
    { key: 'left' as SnapKey, at: n.x, to: 0 },
    { key: 'centerX' as SnapKey, at: n.x + n.w / 2, to: doc.w / 2 },
    { key: 'right' as SnapKey, at: n.x + n.w, to: doc.w }
  ];
  const ys = [
    { key: 'top' as SnapKey, at: n.y, to: 0 },
    { key: 'centerY' as SnapKey, at: n.y + n.h / 2, to: doc.h / 2 },
    { key: 'bottom' as SnapKey, at: n.y + n.h, to: doc.h }
  ];
  const nearest = (list: { key: SnapKey; at: number; to: number }[]) => list
    .map((l) => ({ key: l.key, d: l.to - l.at }))
    .filter((l) => Math.abs(l.d) <= tol)
    .sort((a, b) => Math.abs(a.d) - Math.abs(b.d))[0];
  const hx = nearest(xs);
  const hy = nearest(ys);
  const snapped: SnapKey[] = [];
  if (hx) snapped.push(hx.key);
  if (hy) snapped.push(hy.key);
  return {
    rect: { x: n.x + (hx ? hx.d : 0), y: n.y + (hy ? hy.d : 0), w: n.w, h: n.h },
    snapped
  };
}

/** 拖手柄时只吸附被拖的那条边（拖右边时左边界不该动） */
export function snapResize(r: Rect, handle: Handle, doc: Doc, tol = SNAP): { rect: Rect; snapped: SnapKey[] } | null {
  const n = normalize(r);
  if (!n) return null;
  const h = String(handle).toLowerCase();
  let { x, y, w, h: hh } = n;
  const snapped: SnapKey[] = [];
  const pick = (at: number, targets: number[]) => targets
    .map((t) => ({ t, d: t - at }))
    .filter((o) => Math.abs(o.d) <= tol)
    .sort((a, b) => Math.abs(a.d) - Math.abs(b.d))[0];

  if (h.includes('w')) {
    const hit = pick(x, [0, doc.w / 2]);
    if (hit) { x += hit.d; w -= hit.d; snapped.push(hit.t === 0 ? 'left' : 'centerX'); }
  } else if (h.includes('e')) {
    const hit = pick(x + w, [doc.w, doc.w / 2]);
    if (hit) { w += hit.d; snapped.push(hit.t === doc.w ? 'right' : 'centerX'); }
  }
  if (h.includes('n')) {
    const hit = pick(y, [0, doc.h / 2]);
    if (hit) { y += hit.d; hh -= hit.d; snapped.push(hit.t === 0 ? 'top' : 'centerY'); }
  } else if (h.includes('s')) {
    const hit = pick(y + hh, [doc.h, doc.h / 2]);
    if (hit) { hh += hit.d; snapped.push(hit.t === doc.h ? 'bottom' : 'centerY'); }
  }
  return { rect: { x, y, w, h: hh }, snapped };
}

export interface ResizeOpts {
  /** 锁比例（Shift）；0 = 不锁 */
  ratio?: number;
  /** Alt：对边对称走，中心不动 */
  fromCenter?: boolean;
  /** 预设尺寸锁定：任何手柄都只平移 */
  lockSize?: boolean;
  min?: number;
  doc?: Doc;
}

/**
 * 拖手柄改框。顺序：算尺寸 → 锁比例 → 最小尺寸 → 裁进画布。
 * 裁进画布放最后，因为「越界优先于比例」：宁可比例差 0.3%，也不许框跑出画布。
 */
export function resize(r: Rect, handle: Handle, dx: number, dy: number, opts: ResizeOpts = {}): Rect | null {
  const n = normalize(r);
  if (!n) return null;
  const ratio = opts.ratio && opts.ratio > 0 ? opts.ratio : 0;
  const fromCenter = !!opts.fromCenter;
  const min = opts.min == null ? MIN : opts.min;
  const doc = opts.doc || null;
  const h = String(handle).toLowerCase();

  if (opts.lockSize) {
    const moved = { x: n.x + dx, y: n.y + dy, w: n.w, h: n.h };
    return doc ? clamp(moved, doc) : moved;
  }

  const hasW = h.includes('w');
  const hasE = h.includes('e');
  const hasN = h.includes('n');
  const hasS = h.includes('s');
  let { x, y, w, h: hh } = n;

  if (fromCenter) {
    if (hasE) { w = n.w + 2 * dx; x = n.x - dx; }
    else if (hasW) { w = n.w - 2 * dx; x = n.x + dx; }
    if (hasS) { hh = n.h + 2 * dy; y = n.y - dy; }
    else if (hasN) { hh = n.h - 2 * dy; y = n.y + dy; }
  } else {
    if (hasE) w = n.w + dx;
    else if (hasW) { w = n.w - dx; x = n.x + dx; }
    if (hasS) hh = n.h + dy;
    else if (hasN) { hh = n.h - dy; y = n.y + dy; }
  }

  if (ratio) {
    /* 角点：按位移更大的那一轴定尺寸，锚定对角；边中点：垂直方向居中。
       两种形态的手感完全不同，混着写就会出现「拖角时框从另一边弹一下」。 */
    const corner = hasW !== hasE && hasN !== hasS;
    if (corner) {
      if (Math.abs(dx) >= Math.abs(dy)) hh = w / ratio; else w = hh * ratio;
      if (fromCenter) {
        x = n.x + n.w / 2 - w / 2;
        y = n.y + n.h / 2 - hh / 2;
      } else {
        if (hasW) x = n.x + n.w - w;
        if (hasN) y = n.y + n.h - hh;
      }
    } else if (hasE || hasW) {
      const cy = n.y + n.h / 2;
      hh = w / ratio;
      y = fromCenter || !hasN ? cy - hh / 2 : n.y + n.h - hh;
      if (hasW) x = n.x + n.w - w;
    } else {
      const cx = n.x + n.w / 2;
      w = hh * ratio;
      x = cx - w / 2;
      if (hasN) y = n.y + n.h - hh;
    }
  }

  if (w < min) {
    if (!fromCenter && hasW) x -= min - w;
    w = min;
  }
  if (hh < min) {
    if (!fromCenter && hasN) y -= min - hh;
    hh = min;
  }

  if (doc) {
    if (x < 0) { w += x; x = 0; }
    if (y < 0) { hh += y; y = 0; }
    if (x + w > doc.w) w = doc.w - x;
    if (y + hh > doc.h) hh = doc.h - y;
    /* #4（用户 2026-12-08）：夹进画布之后必须再守一次比例。
       以前「越界优先于比例」会把 16:9 拖成 1.9:1，用户看到的是比例按钮
       亮着、框却已经不是那个比例。现在按锚点缩到同时满足比例与画布的最大框。 */
    if (ratio) {
      const corner = hasW !== hasE && hasN !== hasS;
      const maxW = Math.min(doc.w, doc.h * ratio);
      let nw = Math.min(w, hh * ratio, maxW);
      nw = Math.max(min, nw);
      let nh = nw / ratio;
      if (nh > doc.h) { nh = doc.h; nw = nh * ratio; }
      if (nw > doc.w) { nw = doc.w; nh = nw / ratio; }
      if (fromCenter) {
        x = n.x + n.w / 2 - nw / 2;
        y = n.y + n.h / 2 - nh / 2;
      } else if (corner) {
        x = hasW ? n.x + n.w - nw : n.x;
        y = hasN ? n.y + n.h - nh : n.y;
      } else if (hasE || hasW) {
        x = hasW ? n.x + n.w - nw : n.x;
        y = n.y + n.h / 2 - nh / 2;
      } else {
        x = n.x + n.w / 2 - nw / 2;
        y = hasN ? n.y + n.h - nh : n.y;
      }
      x = Math.max(0, Math.min(doc.w - nw, x));
      y = Math.max(0, Math.min(doc.h - nh, y));
      return { x, y, w: nw, h: nh };
    }
  }
  return { x, y, w, h: hh };
}

/** 方向键：1px；Shift 10px。到边停住，不越界也不回弹 */
export function nudge(r: Rect, keys: ArrowKey | ArrowKey[], doc: Doc | null, shift = false): Rect | null {
  const n = normalize(r);
  if (!n) return null;
  const step = shift ? 10 : 1;
  let dx = 0;
  let dy = 0;
  for (const k of ([] as ArrowKey[]).concat(keys)) {
    if (k === 'ArrowLeft' || k === 'left') dx -= step;
    else if (k === 'ArrowRight' || k === 'right') dx += step;
    else if (k === 'ArrowUp' || k === 'up') dy -= step;
    else if (k === 'ArrowDown' || k === 'down') dy += step;
  }
  const moved = { x: n.x + dx, y: n.y + dy, w: n.w, h: n.h };
  return doc ? clamp(moved, doc) : moved;
}

/** 输出尺寸：有预设就是预设像素（与框大小无关），否则按框取整 */
export function outputSize(rect: Rect, preset: { w: number; h: number } | null): Size {
  if (preset) return { w: preset.w, h: preset.h };
  return { w: Math.max(1, Math.round(rect.w)), h: Math.max(1, Math.round(rect.h)) };
}

/** 全幅判定：四边差都在容差内（默认 0.5px，缩放后的亚像素框也算全幅） */
export function isFullFrame(r: Rect, doc: Doc, tol = 0.5): boolean {
  const n = normalize(r);
  if (!n) return false;
  return Math.abs(n.x) <= tol && Math.abs(n.y) <= tol
    && Math.abs(n.w - doc.w) <= tol && Math.abs(n.h - doc.h) <= tol;
}

export interface ImageMeta { path: string; width: number; height: number; orientation?: number }

/** EXIF 方向 → 文档尺寸。5–8 是旋转 90°，宽高互换；镜像（2/4/5/7）不改尺寸 */
export function docOf(meta: ImageMeta): Doc {
  const o = meta.orientation || 1;
  const swap = o >= 5 && o <= 8;
  return swap ? { w: meta.height, h: meta.width } : { w: meta.width, h: meta.height };
}

/** 换图指纹：路径 + 方向生效后的宽高。只比路径会漏掉「同一文件被覆盖成另一张」 */
export function keyOfDoc(meta: ImageMeta): string {
  const d = docOf(meta);
  return `${meta.path}|${d.w}x${d.h}`;
}

/** 新图（或比例变了）的默认框：自由比例 = 全幅；有比例 = 最大内接 */
export function resetRect(doc: Doc, ratio = 0): Rect {
  const full = { x: 0, y: 0, w: doc.w, h: doc.h };
  return ratio > 0 ? (fitRatio(full, ratio) as Rect) : full;
}

export type SizeError = 'empty' | 'bad-format' | 'zero' | 'too-big';
export type SizeParse =
  | { ok: true; w: number; h: number }
  | { ok: false; code: SizeError; why: string };

/**
 * 手输尺寸。接受 x / × / * / X；不接受 0、负数、小数、单边 >30000。
 * 返回 code 而不是抛异常：面板要把「哪一条不对」写在输入框下面。
 */
export function parseSize(text: string): SizeParse {
  const s = String(text == null ? '' : text).trim();
  if (!s) return { ok: false, code: 'empty', why: '请输入尺寸，例如 800×600' };
  const m = s.match(/^(\d{1,5})\s*[x×*X]\s*(\d{1,5})$/);
  if (!m) return { ok: false, code: 'bad-format', why: '尺寸格式应为 宽×高，例如 800×600' };
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (!w || !h) return { ok: false, code: 'zero', why: '宽高都必须大于 0' };
  if (w > 30000 || h > 30000) return { ok: false, code: 'too-big', why: '单边不能超过 30000px' };
  return { ok: true, w, h };
}
