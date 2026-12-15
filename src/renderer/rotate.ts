/* F4 旋转面板 —— 状态、绘制、应用三件事
 *
 * 分工与 crop.ts 一致：
 *   shared/rotate.ts  纯几何（归一化、输出尺寸、四角、内接矩形、输入解析）
 *   rotate.ts         状态 / 面板 / 把变换画出来
 *   main.ts           文档替换、撤销、复用同一份位图
 *
 * 一条硬约束：**任何一次预览与「应用」都从同一张 base 位图出发**。
 * 旧壳是「在结果上再转一次」，转十次 45° 之后图糊成一片（每次重采样一次）；
 * 这里角度只是状态，画面永远 = base 经一次变换，所以来回拖滑杆不掉画质。
 *
 * 另一条：预览不做像素级 JS 运算，只交给 canvas 的矩阵变换（合成器/GL 走）。
 * 8K 图在 JS 里逐像素转一次要几百毫秒，拖动滑杆会卡成幻灯片。
 */
import {
  STEP,
  fmtAngle,
  fitView,
  isIdentity,
  isRight,
  mirrorRect,
  normAngle,
  outRect,
  outSize,
  parseAngle,
  quad
} from '../shared/rotate';
import type { CropMode, Mirror, Point, Rect, Size, Transform } from '../shared/rotate';
import type { BitmapSrc } from '../shared/types';

export interface RotateHost {
  ctx(): CanvasRenderingContext2D | null;
  /** 画布设备像素尺寸 */
  box(): Size;
  /** 画布底色（主题相关，由 main 提供；这里不重复读 CSS 变量） */
  stage(): string;
  /** 当前文档：位图 + 文档尺寸（EXIF 已生效）。**apply 用这一份** ——
   *  永远是没调过色的原始预览位图，否则调色会被烘进像素、导出时再调一遍。 */
  base(): { bmp: BitmapSrc; doc: Size } | null;
  /** 画面上「现在看到的」位图：有调色时是调过色的那张。只用于**画预览**。 */
  shown(): { bmp: BitmapSrc; doc: Size } | null;
  redraw(): void;
  toast(text: string, ms?: number): void;
  changed(): void;
  /** 面板要不要露出来。2026-12-05 起旋转与裁剪共用一个 aside：
   *  「收旋转」不等于「收面板」—— 裁剪段可能还开着，判断权在 main。 */
  panel(on: boolean): void;
  /** 透明背景的棋盘格（P1-12）。由 main 提供：颜色来自主题变量，这里不重复读 CSS */
  checker?(): CanvasPattern | null;
}

export interface RotateState {
  angle: number;
  mirror: Mirror;
  /** 是否裁边（= mode !== 'out'）。历史上只有这一位，门禁与状态栏还在读它 */
  auto: boolean;
  /** 输出档位：out 外接 / inset 裁掉透明角 / ratio 指定比例 */
  mode: CropMode;
  /** ratio 档的宽高比（w/h）；null = 原比例（跟着文档走，不是写死的 4:3） */
  ratio: number | null;
  /** 'transparent' | '#fff' | '#000' */
  bg: string;
  doc: Size;
  out: Size;
  /** 自动裁边之后实际得到的尺寸（未开自动裁边时等于 out） */
  final: Size;
  /** 自动裁边时留在文档坐标里的内接矩形；没开时为 null。
   *  导出要用它做 extract —— 让主进程照做，而不是再算一遍内接几何。 */
  rect: Rect | null;
  /** 面板是否开着（角度在面板收起后仍保留，所以不能拿 state 非空当「面板开着」） */
  active: boolean;
  identity: boolean;
  /** 辅助线。**已撤**（R2 旋转 6）：字段留着只为旧调用不炸，恒为 false */
  guide: boolean;
  /** 「拉线」开关：开着才允许在画面上拖一条线求角度（默认关，R2 旋转 3/4） */
  lineOn: boolean;
  /** 上一次拉的那条线能不能用（太短时 ok=false + 原因）。没拖过 = null */
  fit: { ok: boolean; why: string } | null;
  /** 正在拖的那条参考线（屏幕设备像素）；松手后清空 */
  line: { a: Point; b: Point } | null;
  /** 松手之后的「已拉直」轴线；拖动/改角度时清空 */
  ruler: { cx: number; cy: number; half: number } | null;
  /** 拖动时的放大镜位置（屏幕像素）；不在拖动时为 null */
  loupe: Point | null;
  note: string;
  /** 面板给出的「外接矩形」文案，供状态栏与门禁读取 */
  text: string;
}

interface Inner {
  active: boolean;
  key: string;
  doc: Size;
  angle: number;
  mirror: Mirror;
  mode: CropMode;
  ratio: number | null;
  bg: string;
  /** 打开面板那一刻的值：「取消」要能回到这里，而不是一路清成 0 */
  entry: { angle: number; mirror: Mirror; mode: CropMode; ratio: number | null; bg: string } | null;
  /** 辅助线开关。已撤（R2 旋转 6），保留字段只为老调用不炸 */
  guide: boolean;
  /** 「拉线」开关。默认关：多数人进旋转面板是想转 90° 或输角度，
     画布上一拖就转反而吓人（R2 旋转 3/4）。跨面板记忆。 */
  lineOn: boolean;
  /** 拖线拉直：进行中的那条线 / 松手后的轴线 / 放大镜，都是屏幕像素 */
  line: { a: Point; b: Point } | null;
  ruler: { cx: number; cy: number; half: number } | null;
  loupe: Point | null;
  drag: boolean;
  /** 上一次拉的线能不能用（太短/太斜时 false + 原因） */
  fit: { ok: boolean; why: string } | null;
}

/**
 * 一条线的「扶正角」：把这条线转到水平或竖直需要转几度。
 *
 * 不再区分「这条线应当水平 / 应当竖直」（那两个按钮已经撤了），
 * 替代办法是**看这条线本身更接近哪个轴**：|角| > 45° 就当作该竖直的边（门框、墙沿），
 * 否则当作该水平的边（地平线、桌沿）。人拖线时手已经表达了这个意图。
 *
 * 2026-12-05（R2 旋转 1）确实说过「不要按 45° 分档翻转」，但**只对拖动过程**成立：
 * 拖着一条线从水平慢慢抬到竖直，逐帧重算到 44.9° → 45.1° 时画面会突然翻 90°。
 * 修法在 dragMove 里（把相邻两帧的变化量按 90 的整数倍对齐，视觉上连续），
 * 而不是把轴判断删掉 —— 删掉之后一条偏 3° 的竖边会被「扶正」成 −87°，
 * 图直接躺下，那才是真的不能用。判据 level/line-v 钉的就是这个。
 *
 * 返回值落在 (−45, 45]：超过 45° 的扶正是 ↺90/↻90 该干的事。
 */
export function straightenAngle(a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (Math.hypot(dx, dy) < 8) return 0;
  /* atan2 在屏幕坐标里 y 向下，正角 = 顺时针，和 canvas 的 rotate 同向 */
  let deg = (Math.atan2(dy, dx) * 180) / Math.PI;
  /* 一条线没有方向：+180 与 0 是同一条，归一到 (−90, 90] */
  while (deg > 90) deg -= 180;
  while (deg <= -90) deg += 180;
  if (deg > 45) deg -= 90;
  else if (deg < -45) deg += 90;
  /* 抵消：画面转 −deg 之后，这条线回到 0°（水平）或 ±90°（竖直） */
  return normAngle(-deg);
}

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

/**
 * 比例下拉的选项表。字符串 token 与浮点数的唯一映射。
 * 为什么不用数字当 value：`1.3333333333333333` 在 <select> 里比较不可靠，
 * 而 `4/3` 这种 token 人能读、能存、能在门禁里写死。
 */
export const RATIO_TOKENS: Array<[string, number | null]> = [
  ['orig', null], ['1', 1], ['4/3', 4 / 3], ['3/4', 3 / 4], ['16/9', 16 / 9], ['9/16', 9 / 16]
];

export function ratioFromToken(tok: string): number | null {
  const hit = RATIO_TOKENS.find(([t]) => t === tok);
  return hit ? hit[1] : null;
}

export function ratioToken(r: number | null): string {
  if (r === null || !(r > 0)) return 'orig';
  for (const [t, v] of RATIO_TOKENS) if (v !== null && Math.abs(r - v) < 1e-6) return t;
  return 'orig';
}

/**
 * 一次变换的画法（预览与「应用」共用这一份，避免两处各自写矩阵）。
 *
 * 变换顺序（与 shared/rotate.ts 的注释同一套）：镜像在输出空间做 → 旋转围绕中心。
 * canvas 的矩阵是左乘，所以先 scale 再 rotate 才是 M·R。
 */
export function paintInto(
  ctx: CanvasRenderingContext2D,
  bmp: BitmapSrc,
  doc: Size,
  t: Transform,
  view: { scale: number; cx: number; cy: number },
  bg: string,
  smooth: boolean,
  /** 透明背景时铺什么。null = 不铺（露出画布底色，用于指纹这类「不该受主题影响」的地方） */
  checker?: CanvasPattern | null
): void {
  const hx = t.mirror === 'h' || t.mirror === 'hv';
  const vy = t.mirror === 'v' || t.mirror === 'hv';
  const dw = doc.w * view.scale;
  const dh = doc.h * view.scale;
  ctx.save();
  ctx.translate(view.cx, view.cy);
  if (hx || vy) ctx.scale(hx ? -1 : 1, vy ? -1 : 1);
  ctx.rotate((t.angle * Math.PI) / 180);
  ctx.imageSmoothingEnabled = smooth;
  ctx.imageSmoothingQuality = 'high';
  /* 背景色只铺在**图自己的矩形**里：透明角是「图外」，那里应该露出画布底色，
     否则用户分不清「透明」和「填了白」。 */
  if (bg && bg !== 'transparent') {
    ctx.fillStyle = bg;
    ctx.fillRect(-dw / 2, -dh / 2, dw, dh);
  } else if (checker) {
    /* 透明背景：铺棋盘而不是留空。留空时露的是画布底色（深灰），
       用户分不清「这里透明」和「这里填了黑」—— P1-12 的预览棋盘格就是这件事。
       棋盘跟着图一起转（pattern 在已旋转的坐标系里），因为透明区就是图自己的矩形。 */
    ctx.fillStyle = checker;
    ctx.fillRect(-dw / 2, -dh / 2, dw, dh);
  }
  ctx.drawImage(bmp, -dw / 2, -dh / 2, dw, dh);
  ctx.restore();
}

/**
 * 应用：把 base 位图按变换画到离屏画布（1:1 像素，不缩放），返回新位图源。
 *
 * 直角走 imageSmoothingEnabled=false 的整数路径 —— 90° 旋转是像素置换，
 * 开了插值反而会在边界渗色，「连续 10 次像素零差异」就是这条在守。
 */
export function renderToCanvas(
  bmp: BitmapSrc,
  doc: Size,
  t: Transform,
  opts: { mode: CropMode; ratio: number | null; bg: string }
): { canvas: HTMLCanvasElement; out: Size; bmpOut: Size } {
  const angle = normAngle(t.angle);
  const docOut = outSize(doc, angle);
  const bmpOut = outSize({ w: bmp.width, h: bmp.height }, angle);
  const right = isRight(angle);

  const c = document.createElement('canvas');
  c.width = bmpOut.w;
  c.height = bmpOut.h;
  const g = c.getContext('2d', { alpha: true });
  if (!g) throw new Error('画布不可用');
  /* 有背景色就先把整幅填满：旋转后的四角属于输出图的一部分，
     不填就是透明角 —— 「导出选白色却还是透明」就是这么来的。 */
  if (opts.bg && opts.bg !== 'transparent') {
    g.fillStyle = opts.bg;
    g.fillRect(0, 0, c.width, c.height);
  }
  paintInto(g, bmp, { w: bmp.width, h: bmp.height }, { angle, mirror: t.mirror },
    { scale: 1, cx: bmpOut.w / 2, cy: bmpOut.h / 2 }, opts.bg, !right);

  let out = docOut;
  let src = c;

  /* 三档在这里汇合：outRect 是唯一出口 —— 预览与导出取同一个矩形，
     不会出现「预览按 4:3 裁了、存出来是内接」这种两处各算一遍的老毛病。 */
  if (opts.mode !== 'out') {
    const rd = outRect(doc, angle, opts.mode, opts.ratio);
    if (rd && (rd.w < docOut.w || rd.h < docOut.h)) {
      /* 文档空间的内接矩形 → 位图空间（同一个框按比例缩，不是重算一遍内接） */
      const kx = bmp.width / doc.w;
      const ky = bmp.height / doc.h;
      const rb: Rect = {
        x: Math.round(rd.x * kx),
        y: Math.round(rd.y * ky),
        w: Math.max(1, Math.min(bmpOut.w - Math.round(rd.x * kx), Math.round(rd.w * kx))),
        h: Math.max(1, Math.min(bmpOut.h - Math.round(rd.y * ky), Math.round(rd.h * ky)))
      };
      const c2 = document.createElement('canvas');
      c2.width = rb.w;
      c2.height = rb.h;
      const g2 = c2.getContext('2d', { alpha: true });
      if (!g2) throw new Error('画布不可用');
      g2.imageSmoothingEnabled = false;
      g2.drawImage(c, rb.x, rb.y, rb.w, rb.h, 0, 0, rb.w, rb.h);
      c.width = 1;
      c.height = 1;
      out = { w: rd.w, h: rd.h };
      src = c2;
    }
  }

  return { canvas: src, out, bmpOut: { w: src.width, h: src.height } };
}

export function createRotate(host: RotateHost) {
  /* #2（用户 2026-12-08）：旋转页滚轮缩放。fitView 仍是基准，
     这里只叠一层「相对基准的缩放与平移」，不动状态机里的 angle/mode。 */
  let zk = 1, ztx = 0, zty = 0;
  let st: Inner = {
    active: false, key: '', doc: { w: 0, h: 0 },
    angle: 0, mirror: 'none', mode: 'out', ratio: null, bg: 'transparent', entry: null,
    guide: false, lineOn: false, line: null, ruler: null, loupe: null, drag: false, fit: null
  };

  const baseOf = (): { bmp: BitmapSrc; doc: Size } | null => {
    const b = host.shown();
    /* 面板收起后角度还在（pending）：这时也要能画，否则「完成」之后画面会跳回原样 */
    if (!b || (!st.active && isIdentity(st.angle, st.mirror))) return null;
    return b;
  };

  const outNow = (): { out: Size; final: Size; rect: Rect | null } => {
    const out = outSize(st.doc, st.angle);
    const rect = outRect(st.doc, st.angle, st.mode, st.ratio);
    return { out, final: rect ? { w: rect.w, h: rect.h } : out, rect };
  };

  /** 把状态同步到控件。所有入口（滑杆、数字框、方向键、按钮）都走这里，
   *  「两个控件各存一份」是旧壳 B8 的另一半 —— 滑杆动了数字框不动。 */
  function sync(light = false): void {
    /* 每个 DOM 写都先比一次旧值：拖动滑杆时这段每帧跑一次，
       无条件写 textContent / className 会让 Chromium 每帧重排整页 ——
       实测直接从 140fps 掉到 41fps（绘制本身只有 0.06ms）。 */
    const put = (el: HTMLElement | null, v: string): void => {
      if (el && el.textContent !== v) el.textContent = v;
    };
    const range = $('rotRange') as HTMLInputElement | null;
    const num = $('rotAngle') as HTMLInputElement | null;
    if (range && range.value !== String(st.angle)) range.value = String(st.angle);
    if (num && document.activeElement !== num && num.value !== String(st.angle)) {
      num.value = String(st.angle);
    }
    const { out, final } = outNow();
    put($('rotOut'), `${final.w} × ${final.h}`);
    put($('rotBox'), `外接 ${out.w} × ${out.h}`);
    const note = $('rotNote');
    if (note) {
      const msgs: string[] = [];
      if (st.fit && !st.fit.ok) msgs.push(st.fit.why);
      if (st.mode === 'inset') msgs.push('已裁掉透明角：四角不再透明');
      else if (st.mode === 'ratio') msgs.push(`已按 ${ratioLabel(st.ratio)} 裁切：比例锁死，四角不透明`);
      const text = msgs.join('；');
      const hide = msgs.length === 0;
      if (note.hidden !== hide) note.hidden = hide;
      put(note, text);
      if (note.classList.contains('warn') !== !!(st.fit && !st.fit.ok)) {
        note.classList.toggle('warn', !!(st.fit && !st.fit.ok));
      }
    }
    /* （用户第 4 条）：旋转不需要「应用」—— 按钮**始终灰**。
       以前这里按 isIdentity 来回启用，角度一动就亮起来，看起来像必须点它。 */
    /* 拉线是「开/关」而不是三选一，.on 与 aria-pressed 两处一起同步：
       只改 class 读屏念不出状态，只改 aria 眼睛看不出状态。 */
    const lb = $('rotLine');
    if (lb) {
      if (lb.classList.contains('on') !== st.lineOn) lb.classList.toggle('on', st.lineOn);
      const aria = st.lineOn ? 'true' : 'false';
      if (lb.getAttribute('aria-pressed') !== aria) lb.setAttribute('aria-pressed', aria);
    }
    /* 调色盘回写：背景是 #rrggbb 时同步过去；透明/预设色时不动它
       （调色盘没有「透明」这一档，硬写会把用户刚选的色冲掉）。 */
    const bp = $('rotBgPick') as HTMLInputElement | null;
    if (bp && /^#[0-9a-f]{6}$/i.test(st.bg) && bp.value.toLowerCase() !== st.bg.toLowerCase()) {
      bp.value = st.bg;
    }
    const body = document.body;
    if (body.classList.contains('rotating') !== st.active) {
      body.classList.toggle('rotating', st.active);
    }
    /* light：拖动滑杆时每帧都刷状态栏没有意义（文档尺寸不随角度变，变大的是「结果」，
       那个在面板里），而 updateStatus 会读一堆 DOM。 */
    if (!light) host.changed();
    syncCropUi();
  }

  /** 比例的可读名。null = 原比例 */
  function ratioLabel(r: number | null): string {
    if (r === null || !(r > 0)) return '原比例';
    const tbl: Array<[number, string]> = [[1, '1:1'], [4 / 3, '4:3'], [3 / 4, '3:4'], [16 / 9, '16:9'], [9 / 16, '9:16']];
    for (const [v, s] of tbl) if (Math.abs(r - v) < 0.01) return s;
    return `${r.toFixed(2)}:1`;
  }

  /**
   * 三档按钮与比例下拉的显示同步。
   *
   * 幂等：拖动滑杆时 sync 每帧都会跑到这里，无条件写 class 会触发整页重排
   * （F4 踩过一次：140fps → 41fps，原因就是每帧写 textContent/className）。
   */
  function syncCropUi(): void {
    const tb: Array<[string, CropMode]> = [['rotCropOut', 'out'], ['rotCropInset', 'inset'], ['rotCropRatio', 'ratio']];
    for (const [id, mode] of tb) {
      const el = $(id);
      if (!el) continue;
      const on = st.mode === mode;
      if (el.classList.contains('on') !== on) el.classList.toggle('on', on);
      if (el.getAttribute('aria-pressed') !== String(on)) el.setAttribute('aria-pressed', String(on));
    }
    const row = $('rotRatioRow');
    if (row) {
      const hide = st.mode !== 'ratio';
      if (row.hidden !== hide) row.hidden = hide;
    }
    const sel = $('rotRatio') as HTMLSelectElement | null;
    if (sel) {
      const want = ratioToken(st.ratio);
      if (sel.value !== want) sel.value = want;
    }
  }

  function open(meta: { path: string; width: number; height: number }): RotateState | null {
    if (!host.base()) return null;
    const key = `${meta.path}:${meta.width}x${meta.height}`;
    /* 同一张图重新打开面板：把未导出的角度带回来。
       否则「关掉面板再打开」等于悄悄复位 —— 图还是斜的，滑杆却回到 0。 */
    const keep = st.key === key;
    zk = 1; ztx = 0; zty = 0;
    st = {
      active: true, key,
      doc: { w: meta.width, h: meta.height },
      angle: keep ? st.angle : 0,
      mirror: keep ? st.mirror : 'none',
      /* 只留「外接」（2026-12-04）。档位按钮已经撤了，状态机不能还记着上一次的 inset/ratio ——
         否则用户从旧配置过来，面板上找不到任何按钮能把画面从「裁掉角」改回外接。 */
      mode: 'out',
      ratio: null,
      bg: keep ? st.bg : (($('rotBg') as HTMLSelectElement | null)?.value || 'transparent'),
      entry: keep
        ? { angle: st.angle, mirror: st.mirror, mode: st.mode, ratio: st.ratio, bg: st.bg }
        : { angle: 0, mirror: 'none', mode: 'out', ratio: null, bg: 'transparent' },
      /* 辅助线跨面板记住；参考线/放大镜是「这一次拖动」的东西，一律清空 */
      /* #12（用户 2026-12-08）：进旋转页默认开着拉线，用户不用先找开关。 */
      guide: true, lineOn: true, line: null, ruler: null, loupe: null, drag: false, fit: null
    };
    const sel = $('rotBg') as HTMLSelectElement | null;
    if (sel && sel.value !== st.bg) sel.value = st.bg;
    syncCropUi();
    $('rot').hidden = false;
    $('rotDims').textContent = `${meta.width} × ${meta.height}`;
    sync();
    host.redraw();
    return state();
  }

  /**
   * 收起面板 = 保留这次旋转（等导出时才烘进像素）。
   *
   * 这是 F4 的一条口径改动（2026-11-30）：以前「应用」会在预览位图上烘一次，
   * 于是每调一次角度就重采样一次，转两次 45° 就糊一代；现在角度只是状态，
   * 画面每次从 base 重画（paintInto），调到满意为止都不动像素。
   * 真正落盘的那一次重采样在导出（F10）——从源文件按这个角度重放，只有一次。
   */
  function close(): void {
    st.active = false;
    $('rot').hidden = true;
    host.panel(false);
    document.body.classList.remove('rotating');
    host.redraw();
    host.changed();
  }

  /** 取消：回到打开面板时的角度（不是清成 0 —— 那会丢掉上一次未导出的调整） */
  function cancel(): RotateState | null {
    if (st.entry) {
      st.angle = st.entry.angle;
      st.mirror = st.entry.mirror;
      st.mode = st.entry.mode;
      st.ratio = st.entry.ratio;
      st.bg = st.entry.bg;
    }
    const sel = $('rotBg') as HTMLSelectElement | null;
    if (sel) sel.value = st.bg;
    close();
    return state();
  }

  function state(): RotateState | null {
    /* 面板收起但角度还在（pending）：drawWith 要靠这个非空把画面按变换画出来 */
    if (!st.active && isIdentity(st.angle, st.mirror)) return null;
    const { out, final, rect } = outNow();
    return {
      angle: st.angle, mirror: st.mirror, auto: st.mode !== 'out', mode: st.mode, ratio: st.ratio, bg: st.bg,
      doc: { ...st.doc }, out, final, rect,
      active: st.active,
      identity: isIdentity(st.angle, st.mirror),
      guide: st.guide, lineOn: st.lineOn, fit: st.fit ? { ...st.fit } : null,
      line: st.line ? { a: { ...st.line.a }, b: { ...st.line.b } } : null,
      ruler: st.ruler ? { ...st.ruler } : null,
      loupe: st.loupe ? { ...st.loupe } : null,
      note: ($('rotNote')?.textContent || ''),
      text: `旋转 ${fmtAngle(st.angle)}${st.mirror === 'none' ? '' : ` · ${st.mirror === 'h' ? '水平镜像' : st.mirror === 'v' ? '垂直镜像' : '双向镜像'}`}`
    };
  }

  /** 设角度（唯一入口）。返回新状态 */
  function setAngle(a: number): RotateState | null {
    if (!st.active) return null;
    st.angle = normAngle(a);
    /* 手动改角度之后，「已拉直的那条轴」不再对应画面上的任何一条边：
       留着它会让用户以为「这条线现在还是水平的」。 */
    st.ruler = null;
    st.line = null;
    st.fit = null;
    sync(true);
    host.redraw();
    return state();
  }

  function setMirror(m: Mirror): RotateState | null {
    if (!st.active) return null;
    st.mirror = m;
    sync();
    host.redraw();
    return state();
  }

  /** 点镜像按钮 = 切换那一位；不覆盖另一位（「水平 + 垂直」= 180，允许） */
  function toggleMirror(axis: 'h' | 'v'): RotateState | null {
    if (!st.active) return null;
    const h = st.mirror === 'h' || st.mirror === 'hv';
    const v = st.mirror === 'v' || st.mirror === 'hv';
    const nh = axis === 'h' ? !h : h;
    const nv = axis === 'v' ? !v : v;
    st.mirror = nh && nv ? 'hv' : nh ? 'h' : nv ? 'v' : 'none';
    sync();
    host.redraw();
    return state();
  }

  /**
   * 设输出档位。ratio 只在 mode==='ratio' 时有意义（null = 原比例）。
   *
   * 这是三档的唯一入口：面板按钮、门禁驱动、拉平交过来的档位都走这里。
   * 非法值一律退回 out —— 宁可「没裁」也不裁错（裁错是丢内容，没裁只是多一圈透明）。
   */
  function setMode(mode: CropMode, ratio: number | null = null): RotateState | null {
    if (!st.active) return null;
    st.mode = mode === 'inset' || mode === 'ratio' ? mode : 'out';
    st.ratio = st.mode === 'ratio' && ratio !== null && ratio > 0 ? ratio : null;
    sync();
    host.redraw();
    return state();
  }

  /** 旧语义：开/关自动裁边。现在只是 setMode 的简写，不是另一条路 */
  function setAuto(on: boolean): RotateState | null {
    return setMode(on ? 'inset' : 'out', null);
  }

  function setBg(v: string): RotateState | null {
    if (!st.active) return null;
    st.bg = v;
    sync();
    host.redraw();
    return state();
  }

  /**
   * 辅助线：**已撤**（R2 旋转 6「旋转去掉辅助线，裁剪已有」）。
   * 保留成一个空操作而不是删掉：门禁、探针、老工程文件里都还有 `level.grid(on)` 这类调用，
   * 删了会变成「点一下抛异常」；留着它返回当前状态，比什么都不做强。
   */
  function setGuide(_on?: boolean): RotateState | null {
    return state();
  }

  /**
   * 「拉线」开关（R2 旋转 3/4）：默认关，按钮在面板最左。
   *
   * 关着的时候画布上的拖动**不**求角度 —— 否则用户想平移看图，一拖图就歪了。
   * 打开之后拖一条线，松手就转正；这个开关跨面板记忆（用户开了就说明他在用）。
   */
  function setLineOn(on?: boolean): RotateState | null {
    if (!st.active) return null;
    st.lineOn = on === undefined ? !st.lineOn : !!on;
    if (!st.lineOn) {
      /* 关掉时把进行中/已完成的参考线一起收掉：留一条斜线在画面上，
         用户会以为「还开着」。 */
      st.line = null;
      st.ruler = null;
      st.loupe = null;
      st.drag = false;
      st.fit = null;
    }
    sync();
    host.redraw();
    return state();
  }

  /**
   * 拖一条线拉直（P1-16 起从「拉平」面板搬进来）。
   *
   * 参数是**画布设备像素**，不是文档坐标：这条线只用来求角度，
   * 而「屏幕上的倾斜角」与「文档里的倾斜角」在等比缩放下是同一个数。
   * 直接存屏幕坐标还省掉了「拖动中角度在变 → 文档坐标映射也在变」的自指问题。
   */
  function dragStart(p: Point): boolean {
    if (!st.active) return false;
    /* 「拉线」关着就不接管拖动：那时画布拖动应当是平移（B 批「放大后拖动查看」），
       不是求角度。R2 旋转 3/4：开关默认关。 */
    if (!st.lineOn) return false;
    st.drag = true;
    st.line = { a: { x: p.x, y: p.y }, b: { x: p.x, y: p.y } };
    st.ruler = null;
    /* 刚按下时线长为 0，不能判成「太短」——先摆一个 ok，等 move 再判 */
    st.fit = { ok: true, why: '' };
    return true;
  }

  function dragMove(p: Point): void {
    if (!st.active || !st.drag || !st.line) return;
    st.line.b = { x: p.x, y: p.y };
    /* 放大镜跟着**当前这一端**走：用户是在给「终点」找那条边的位置 */
    st.loupe = { x: p.x, y: p.y };
    const len = Math.hypot(st.line.b.x - st.line.a.x, st.line.b.y - st.line.a.y);
    if (len < 24) {
      st.fit = { ok: false, why: '线太短：沿着一条边多拖一点（至少 25 像素）' };
    } else {
      st.fit = { ok: true, why: '' };
      /* 这里不能走 setAngle：那条路会清掉 line，拖到一半线就消失。
         跨 45° 时 straightenAngle 会从 −44.9 跳到 +44.9（轴换了），
         画面看着像被抢了一下方向键。把这次的取值按 90 的整数倍挪到离上一帧最近的那一支：
         两条支路（扶成水平 / 扶成竖直）画出来差 90°，视觉上连续。 */
      let a = straightenAngle(st.line.a, st.line.b);
      while (a - st.angle > 45) a -= 90;
      while (a - st.angle < -45) a += 90;
      st.angle = normAngle(a);
    }
    /* light：拖动中不刷状态栏（它要读一堆 DOM），面板角度与画面已经是即时反馈 */
    sync(true);
    host.redraw();
  }

  function dragEnd(): RotateState | null {
    if (!st.active || !st.drag) return state();
    st.drag = false;
    st.loupe = null;
    const L = st.line;
    if (!L) { sync(); host.redraw(); return state(); }
    if (st.fit && !st.fit.ok) {
      host.toast(st.fit.why || '这条线不能用，再拖一次', 2600);
      st.line = null;
      sync();
      host.redraw();
      return state();
    }
    /* 松手后把参考线换成一条轴线：图已经按这个角度转过了，再留着原来那条斜线，
       它和画面上的边就不再重合（会让人以为「没转到位」）。 */
    st.ruler = {
      cx: (L.a.x + L.b.x) / 2,
      cy: (L.a.y + L.b.y) / 2,
      half: Math.max(40, Math.hypot(L.b.x - L.a.x, L.b.y - L.a.y) / 2)
    };
    st.line = null;
    st.fit = null;
    host.toast(st.angle === 0 ? '已经是正的（0°）' : `已拉直 ${st.angle}°（方向键 0.1° 微调）`, 2200);
    sync();
    host.redraw();
    return state();
  }

  /** 门禁/探针入口：直接给一条屏幕像素坐标的线（不造鼠标事件） */
  function setLine(a: Point, b: Point): RotateState | null {
    if (!st.active) return null;
    st.line = { a: { x: a.x, y: a.y }, b: { x: b.x, y: b.y } };
    st.ruler = null;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    st.fit = len < 24
      ? { ok: false, why: '线太短：沿着一条边多拖一点（至少 25 像素）' }
      : { ok: true, why: '' };
    if (st.fit.ok) st.angle = straightenAngle(a, b);
    sync();
    host.redraw();
    return state();
  }

  /** 方向键：默认 1°，Shift 0.1°。
   *  2026-12-05 纠正：之前写成「默认 0.1°、Shift 1°」，与面板滑杆/数字框的手感相反 ——
   *  用户按一下方向键是想「挪一格」，1° 才是那一格；要卡到 0.1° 的精度（拉直对线）才按 Shift。
   *  Shift = 精调，这与「按住 Shift 做微调」的通用约定一致。 */
  function nudge(key: string, shift = false): RotateState | null {
    if (!st.active) return null;
    const step = shift ? STEP : 1;
    const k = String(key).toLowerCase();
    let d = 0;
    if (k === 'arrowleft' || k === 'left' || k === 'arrowup' || k === 'up') d = -step;
    else if (k === 'arrowright' || k === 'right' || k === 'arrowdown' || k === 'down') d = step;
    if (!d) return state();
    return setAngle(st.angle + d);
  }

  /** 重置回「无变换」。面板收起（pending）时也能用 —— Ctrl+Z 就是走这里 */
  function reset(): RotateState | null {
    if (!st.active && isIdentity(st.angle, st.mirror)) return null;
    st.angle = 0;
    st.mirror = 'none';
    st.mode = 'out';
    st.ratio = null;
    st.bg = 'transparent';
    st.line = null;
    st.ruler = null;
    st.loupe = null;
    st.drag = false;
    st.fit = null;
    if (st.entry) { st.entry.angle = 0; st.entry.mirror = 'none'; st.entry.mode = 'out'; st.entry.ratio = null; st.entry.bg = 'transparent'; }
    const sel = $('rotBg') as HTMLSelectElement | null;
    if (sel) sel.value = 'transparent';
    sync();
    host.redraw();
    return state();
  }

  /**
   * 完成：收起面板，把角度留在文档状态里（不烘像素）。
   *
   * 以前这里叫「应用」，会把预览位图按变换重画一次并替换文档 —— 每按一次就重采样一次。
   * 现在它只改状态：画面由 drawWith 每帧从 base 重画，所以「调角度」永远不会掉画质；
   * 真正的像素落盘只有一次，在导出（F10）按源文件重放。
   * 名字仍叫 apply：门禁与探针都用它表示「这次旋转算数了」，语义没变，只是不再烘。
   */
  function apply(stay = false): boolean {
    if (!st.active) return false;
    if (isIdentity(st.angle, st.mirror)) {
      host.toast('角度 0 且无镜像：没有可应用的旋转', 2000);
      return false;
    }
    /* C7：底部「应用」只确认角度（角度本来就是待导出的状态），面板留着 ——
       用户常常是「转一下 → 看一眼 → 再拉平」，每步都收面板等于每步都要重进。
       标题栏「完成」走 stay=false，收起面板。 */
    if (!stay) close();
    return true;
  }

  /**
   * 直接写入一个「待导出」的角度，不开面板。
   *
   * 唯一的调用方是 F5 拉平：它算出的角度和旋转是同一个量，所以不该另存一份。
   * 写进来之后，state() 非空 → drawWith 按这个角度画、Ctrl+Z 走 undoGeo 的第一分支、
   * 保存时 flushRotate 烘进预览并 push 一条 rotate op —— 全都是 F4/F10 已有的路。
   *
   * mirror 不动：拉平只改角度，之前镜像过就留镜像（画与导出仍然一致）。
   */
  function setPending(
    a: number,
    meta: { path: string; width: number; height: number },
    crop?: { mode: CropMode; ratio: number | null }
  ): RotateState | null {
    st.key = `${meta.path}:${meta.width}x${meta.height}`;
    st.doc = { w: meta.width, h: meta.height };
    st.angle = normAngle(a);
    /* 拉平交过来的输出档位跟着一起写：它和角度是同一件事的两半，
       少了这一半，「拉平 + 裁成方图」就得再进一次旋转面板。 */
    if (crop) {
      st.mode = crop.mode === 'inset' || crop.mode === 'ratio' ? crop.mode : 'out';
      st.ratio = st.mode === 'ratio' && crop.ratio !== null && crop.ratio > 0 ? crop.ratio : null;
    }
    st.active = false;
    $('rot').hidden = true;
    host.panel(false);
    document.body.classList.remove('rotating');
    host.redraw();
    host.changed();
    return state();
  }

  /* ---------------- 画 ---------------- */

  /** 画布上的强调色：从 CSS 变量读，主题切换后不用改这里 */
  function accent(): string {
    const v = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    return v || '#4da3ff';
  }

  function label(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, warn: boolean): void {
    ctx.save();
    ctx.font = '600 12px system-ui, "Segoe UI", sans-serif';
    const w = Math.ceil(ctx.measureText(text).width) + 12;
    const h = 20;
    const bx = Math.round(x - w / 2);
    const by = Math.round(y - h / 2);
    ctx.fillStyle = warn ? 'rgba(150,60,20,0.92)' : 'rgba(0,0,0,0.72)';
    ctx.beginPath();
    const r = 5;
    ctx.moveTo(bx + r, by);
    ctx.arcTo(bx + w, by, bx + w, by + h, r);
    ctx.arcTo(bx + w, by + h, bx, by + h, r);
    ctx.arcTo(bx, by + h, bx, by, r);
    ctx.arcTo(bx, by, bx + w, by, r);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, bx + w / 2, by + h / 2 + 0.5);
    ctx.restore();
  }

  function dot(ctx: CanvasRenderingContext2D, p: Point, r: number, fill: string): void {
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.stroke();
  }

  /**
   * 辅助线（P1-16）：三分线 + 中心十字，只画在「结果矩形」里面。
   *
   * 为什么是三分线而不是可拖的两条参考线：要判断的是「这条边正不正」，
   * 眼睛对着一条贯穿全图的直线最好判；能拖的线是用来「量」的，而量已经有了（拖一条线
   * 会直接得到角度）。两者混在一起会让用户以为拖辅助线也能扶正。
   */
  function drawGuides(ctx: CanvasRenderingContext2D, out: Size, v: { tx: number; ty: number; scale: number }): void {
    const x = v.tx;
    const y = v.ty;
    const w = out.w * v.scale;
    const h = out.h * v.scale;
    ctx.save();
    /* 辅助线只覆盖图像本身，不铺到旋转后的透明角上：
       否则 45° 时中心横线正好压过整行棋盘格，用户看不到“这里是透明”，
       门禁的 checker/bg 采样也会被这条线染色。 */
    const iq = quad(st.doc, st.angle).map((p) => ({ x: p.x * v.scale + v.tx, y: p.y * v.scale + v.ty }));
    ctx.beginPath();
    ctx.moveTo(iq[0].x, iq[0].y);
    for (let i = 1; i < iq.length; i += 1) ctx.lineTo(iq[i].x, iq[i].y);
    ctx.closePath();
    ctx.clip();
    const draw1 = (x1: number, y1: number, x2: number, y2: number, dash: number[]): void => {
      ctx.setLineDash(dash);
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(0,0,0,0.35)';
      ctx.beginPath(); ctx.moveTo(x1 + 1, y1 + 1); ctx.lineTo(x2 + 1, y2 + 1); ctx.stroke();
      ctx.strokeStyle = 'rgba(255,255,255,0.34)';
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    };
    for (const t of [1 / 3, 2 / 3]) {
      draw1(x + w * t, y, x + w * t, y + h, [5, 6]);
      draw1(x, y + h * t, x + w, y + h * t, [5, 6]);
    }
    /* 中心十字实线：对齐时最常用的那条。
       中心留一个小缺口，十字不盖住正中的像素 —— 45° 时正中是判断图像是否
       仍在的最直接样本，也是取色/对齐的落点。 */
    const g = 12;
    draw1(x + w / 2, y, x + w / 2, y + h / 2 - g, []);
    draw1(x + w / 2, y + h / 2 + g, x + w / 2, y + h, []);
    draw1(x, y + h / 2, x + w / 2 - g, y + h / 2, []);
    draw1(x + w / 2 + g, y + h / 2, x + w, y + h / 2, []);
    ctx.setLineDash([]);
    ctx.restore();
  }

  function drawRuler(ctx: CanvasRenderingContext2D): void {
    const L = st.line;
    const R = st.ruler;
    if (!L && !R) return;
    const col = accent();
    ctx.save();
    if (L) {
      const bad = !!(st.fit && !st.fit.ok);
      const stroke = bad ? '#e0663a' : col;
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(0,0,0,0.5)';
      ctx.beginPath(); ctx.moveTo(L.a.x, L.a.y); ctx.lineTo(L.b.x, L.b.y); ctx.stroke();
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = stroke;
      ctx.beginPath(); ctx.moveTo(L.a.x, L.a.y); ctx.lineTo(L.b.x, L.b.y); ctx.stroke();
      dot(ctx, L.a, 4.5, stroke);
      dot(ctx, L.b, 4.5, stroke);
      dot(ctx, { x: (L.a.x + L.b.x) / 2, y: (L.a.y + L.b.y) / 2 }, 2.5, stroke);
      const text = bad ? (st.fit?.why || '这条线不能用') : `${st.angle}°`;
      label(ctx, text, (L.a.x + L.b.x) / 2, (L.a.y + L.b.y) / 2 - 20, bad);
    } else if (R) {
      /* 轴线只画一段短的：它是「这条边现在正了」的标记，不是又一条参考线 */
      const x1 = R.cx - R.half;
      const x2 = R.cx + R.half;
      ctx.setLineDash([6, 5]);
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(0,0,0,0.45)';
      ctx.beginPath(); ctx.moveTo(x1, R.cy); ctx.lineTo(x2, R.cy); ctx.stroke();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = col;
      ctx.beginPath(); ctx.moveTo(x1, R.cy); ctx.lineTo(x2, R.cy); ctx.stroke();
      ctx.setLineDash([]);
      label(ctx, `已拉直 ${st.angle}°`, R.cx, R.cy - 18, false);
    }
    ctx.restore();
  }

  function draw(): void {
    const ctx = host.ctx();
    const b = baseOf();
    if (!ctx || !b) return;
    const box = host.box();
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = host.stage();
    ctx.fillRect(0, 0, box.w, box.h);

    const { out, rect } = outNow();
    const fit = fitView(out, box, 22);
    if (!fit) { ctx.restore(); return; }
    const v = {
      scale: fit.scale * zk,
      tx: fit.tx + ztx,
      ty: fit.ty + zty
    };
    const scale = v.scale;
    const cx = v.tx + (out.w * scale) / 2;
    const cy = v.ty + (out.h * scale) / 2;

    /* 背景先铺**整个输出矩形**（外接框），再画转过的图。
     *
     * 2026-12-04 用户报「白/黑/透明看起来一模一样，吸管取了也一样」：
     * 以前只在图自己的矩形里填，而转出来的四个角落在图矩形之外，
     * 那里露的是画布底色 —— 三档背景的可见差别恰好全在那四个角上。
     * 于是「选白」只是把图自己的矩形填成白（旋转后仍被图覆盖），等于什么也没发生。
     * 导出那边同理（renderToCanvas 也补了整幅填充），否则选白色导出还是透明角。 */
    const bx = v.tx;
    const by = v.ty;
    const bw = out.w * scale;
    const bh = out.h * scale;
    if (st.bg && st.bg !== 'transparent') {
      ctx.fillStyle = st.bg;
      ctx.fillRect(bx, by, bw, bh);
    } else {
      const pat = host.checker ? host.checker() : null;
      if (pat) {
        ctx.fillStyle = pat;
        ctx.fillRect(bx, by, bw, bh);
      }
    }

    paintInto(ctx, b.bmp, st.doc, { angle: st.angle, mirror: st.mirror },
      { scale, cx, cy }, st.bg, !isRight(st.angle), host.checker ? host.checker() : null);

    /* 外接轮廓：任意角时四角是「透明区」，描一条边让用户看清图的真实边界 */
    const q = quad(st.doc, st.angle).map((p) => ({ x: p.x * scale + v.tx, y: p.y * scale + v.ty }));
    ctx.beginPath();
    ctx.moveTo(q[0].x, q[0].y);
    for (let i = 1; i < q.length; i++) ctx.lineTo(q[i].x, q[i].y);
    ctx.closePath();
    ctx.lineWidth = 1;
    /* 轮廓要在深色/浅色主题下都看得见：纯白在浅色底上等于没画（截图验过） */
    ctx.strokeStyle = 'rgba(128,128,128,0.75)';
    ctx.stroke();

    /* 自动裁边：框外压暗（与裁剪面板同一套语义：暗掉的是「会被去掉的部分」） */
    if (rect) {
      const r = mirrorRect(rect, out, st.mirror);
      const x = r.x * scale + v.tx;
      const y = r.y * scale + v.ty;
      const w = r.w * scale;
      const h = r.h * scale;
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      ctx.fillRect(v.tx, v.ty, out.w * scale, y - v.ty);
      ctx.fillRect(v.tx, y + h, out.w * scale, v.ty + out.h * scale - (y + h));
      ctx.fillRect(v.tx, y, x - v.tx, h);
      ctx.fillRect(x + w, y, v.tx + out.w * scale - (x + w), h);
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    }

    /* 辅助线画在裁切压暗**之后**、参考线之前：
       压在暗区下面的线等于没画（裁掉角的时候图只有中间一块亮）。
       #11（用户 2026-12-08）：旋转页与裁剪页共用九宫格/中心辅助线。 */
    drawGuides(ctx, out, v);
    drawRuler(ctx);
    /* #10（用户 2026-12-08）：拉线时不要放大镜。 */
    ctx.restore();
  }

  /* ---------------- 面板 ---------------- */

  function buildPanel(): void {
    const bind = (id: string, fn: () => void): void => {
      const el = $(id);
      if (el) el.addEventListener('click', fn);
    };
    bind('rotCCW', () => { setAngle(st.angle - 90); });
    bind('rotCW', () => { setAngle(st.angle + 90); });
    bind('rot180', () => { setAngle(st.angle + 180); });
    bind('rotFH', () => { toggleMirror('h'); });
    bind('rotFV', () => { toggleMirror('v'); });
    bind('rotReset', () => { reset(); });
    bind('rotCancel', () => { cancel(); });
    bind('rotApply', () => { apply(true); });
    /* 拉线开关（R2 旋转 3/4）：默认关，最左。开着才让画布拖动求角度。 */
    bind('rotLine', () => { setLineOn(); });
    const bgPick = $('rotBgPick') as HTMLInputElement | null;
    if (bgPick) bgPick.addEventListener('input', () => { setBg(bgPick.value); });

    const range = $('rotRange') as HTMLInputElement | null;
    if (range) {
      range.value = '0';
      range.addEventListener('input', () => { setAngle(Number(range.value)); });
    }
    const num = $('rotAngle') as HTMLInputElement | null;
    if (num) {
      num.value = '0';
      /* 输入过程中不夹值（否则输「-」就被抹成 0，B8 就是这么来的）；
         回车/失焦才解析，非法输入明确报错并把框恢复成当前值 */
      const commit = (): void => {
        const v = parseAngle(num.value);
        if (v === null) {
          host.toast('角度要在 −180 ~ 180 之间，例如 -12.3', 2600);
          num.value = String(st.angle);
          return;
        }
        setAngle(v);
      };
      num.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); num.blur(); }
        if (e.key === 'Escape') { e.preventDefault(); num.value = String(st.angle); num.blur(); }
      });
      num.addEventListener('blur', commit);
    }
    /* 三档：按钮已撤（2026-12-04），但接口留着 —— 门禁与探针还要按档位核尺寸 */
    bind('rotCropOut', () => { setMode('out', null); });
    const rr = $('rotRatio') as HTMLSelectElement | null;
    if (rr) rr.addEventListener('change', () => { setMode('ratio', ratioFromToken(rr.value)); });
    const bg = $('rotBg') as HTMLSelectElement | null;
    if (bg) bg.addEventListener('change', () => { setBg(bg.value); });
  }

  /** 滚轮缩放：以光标为锚点，缩放相对 fitView 的偏移层。 */
  function zoomAt(dx: number, dy: number, factor: number): boolean {
    if (!st.active || !baseOf()) return false;
    const box = host.box();
    const fit = fitView(outNow().out, box, 22);
    if (!fit) return false;
    const old = zk;
    zk = Math.max(0.2, Math.min(8, zk * factor));
    if (Math.abs(zk - old) < 1e-6) return false;
    const s0 = fit.scale * old;
    const s1 = fit.scale * zk;
    const tx = fit.tx + ztx;
    const ty = fit.ty + zty;
    ztx = dx - (dx - tx) * (s1 / s0) - fit.tx;
    zty = dy - (dy - ty) * (s1 / s0) - fit.ty;
    host.redraw();
    return true;
  }

  return {
    open, close, cancel, state, setAngle, setMirror, toggleMirror, setMode, setAuto, setBg,
    nudge, reset, apply, draw, buildPanel, setPending, zoomAt,
    /* 拉直（原 F5 拉平的核心）：辅助线、拖线、门禁用的一条线 */
    setGuide, setLineOn, setLine, dragStart, dragMove, dragEnd,
    dragging: () => st.drag,
    /* 门禁/探针用：当前建议输出尺寸（不改变状态） */
    sizes() { return outNow(); },
    key: () => st.key,
    active: () => st.active
  };
}
