/* F5.5 透视面板 —— 状态、四角框、GL 预览、提交
 *
 * 分工沿用 crop/rotate/level：
 *   shared/persp.ts  纯几何（四角校验、矩阵、输出尺寸）+ warpRGBA（唯一的像素实现）
 *   persp.ts         状态 / 四角框 / 手柄 / 预览 / 把两条路接起来
 *   main.ts          文档替换、op 链、撤销
 *
 * 三条口径（都是踩过或差点踩的）：
 *
 * 1. **主画面显示原图，结果在右下角预览窗里。**
 *    反过来（主画面直接显示结果）的话，四角手柄会落在结果矩形的四个角上 ——
 *    而那四个角永远铺满视口，用户没有东西可拖。旧壳也是这么分的（主画面拖框 + 右下角预览）。
 *
 * 2. **拖动时每一步都重算校验**，不合法就把「完成」灰掉并写原因。
 *    允许拖出一个凹四边形再在点「完成」时报错，等于让用户白拖一次。
 *
 * 3. **提交时烘一次预览位图**（不是全分辨率）。全分辨率在导出时从源文件重放，
 *    与 rotate 的「不烘像素、保存时重放」同一套。区别是这里烘的那一次
 *    **必须**用 shared/persp 的 warpRGBA —— 与主进程导出同一份实现，
 *    否则「预览没缝、导出有缝」这类偏差永远不会被测出来。
 */
import { fitView } from '../shared/rotate';
import {
  HIT_RADIUS,
  clampPoint,
  fullQuad,
  isFullQuad,
  nearestCorner,
  outSizeOf,
  outToSrc,
  quadValid,
  srcToOut,
  warpRGBA
} from '../shared/persp';
import type { Point, Quad, QuadCheck, Size } from '../shared/persp';
import type { BitmapSrc } from '../shared/types';
import { createWarper } from './gl-warp';
import type { Warper } from './gl-warp';

export interface PerspMeta { path: string; width: number; height: number }

export interface PerspHost {
  ctx(): CanvasRenderingContext2D | null;
  box(): Size;
  stage(): string;
  base(): { bmp: BitmapSrc; doc: Size } | null;
  /** 画面上「现在看到的」位图（调过色的）。只给 draw / renderPreview，烘结果仍用 base */
  shown(): { bmp: BitmapSrc; doc: Size } | null;
  /** 屏幕设备像素 → 文档坐标 */
  toDoc(sx: number, sy: number): Point;
  /** 文档坐标 → 屏幕设备像素 */
  toScreen(p: Point): Point;
  /** 屏幕设备像素 / 文档像素（当前缩放） */
  scale(): number;
  redraw(): void;
  toast(text: string, ms?: number): void;
  changed(): void;
  /** 点「完成」：quad/out/m 都给出去（m 是 源→输出，主进程要的是它的逆），
   *  canvas 是已烘好的预览位图结果 —— main 直接换文档，不再自己算一遍 */
  onCommit(quad: Quad, out: Size, m: number[], meta: PerspMeta, canvas: HTMLCanvasElement): Promise<void>;
}

export interface PerspState {
  active: boolean;
  doc: Size;
  quad: Quad;
  out: Size;
  check: { ok: boolean; why: string; ratio: number };
  identity: boolean;
  guide: boolean;
  preview: { kind: string; ms: number; draws: number } | null;
  text: string;
}

interface Inner {
  active: boolean;
  meta: PerspMeta;
  doc: Size;
  quad: Quad;
  /** 选中（最后拖过）的角，方向键移动它。-1 = 没选 */
  sel: number;
  drag: number;
  hover: number;
  guide: boolean;
  check: QuadCheck;
  previewMs: number;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const dpr = (): number => Math.max(1, Math.round(window.devicePixelRatio || 1));

function accent(): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
  return v || '#4da3ff';
}

/**
 * 把一条透视 op 在**预览位图**上重放一遍，返回结果画布（F11 第三轮：编辑内容恢复用）。
 *
 * 为什么单独开一个导出函数，而不是让恢复去「假装打开面板再点完成」：
 *   ① 恢复发生在启动那一刻，弹一下透视面板再收起来，用户看到的是界面在闪；
 *   ② 面板那条路要求 `cur` 是当前文档、场景为空 —— 这些前置在恢复里是**结果**不是前提；
 *   ③ 最关键：面板的 `commit()` 里有「关闭面板、刷新状态栏、发 toast」等一堆 UI 副作用，
 *      恢复时它们全都该省略。
 *
 * 与 `commit()` 的一致性靠什么保证：这里用的是 `renderResult()` 里**同一段几何**
 * （outToSrc 求源→输出的逆映射，warpRGBA 逐像素反采样），只是不经过面板。
 * 所以「恢复出来的」与「当时点完成得到的」是同一份数学，不是第二套实现。
 *
 * `doc` 是**该步的文档坐标尺寸**（快照里记着的那个），不是全分辨率：
 * quad/out 都在这套坐标里，与 preview 位图的像素尺寸用 kx/ky 换算 —— 与 renderResult 一致。
 */
export function warpPreview(
  bmp: BitmapSrc,
  doc: Size,
  quad: Quad,
  out: Size
): { canvas: HTMLCanvasElement; out: Size } | null {
  if (!bmp || !doc.w || !doc.h) return null;
  const kx = bmp.width / doc.w;
  const ky = bmp.height / doc.h;
  const qb = quad.map((p) => ({ x: p.x * kx, y: p.y * ky })) as Quad;
  const ob = {
    w: Math.max(1, Math.round(out.w * kx)),
    h: Math.max(1, Math.round(out.h * ky))
  };
  const mb = outToSrc(qb, ob);
  if (!mb) return null;

  const src = document.createElement('canvas');
  src.width = bmp.width;
  src.height = bmp.height;
  const sg = src.getContext('2d', { willReadFrequently: true });
  if (!sg) return null;
  sg.drawImage(bmp, 0, 0);
  const data = sg.getImageData(0, 0, src.width, src.height).data;
  src.width = 1;
  src.height = 1;

  const rgba = warpRGBA(data, bmp.width, bmp.height, 4, mb, ob.w, ob.h);
  const cv = document.createElement('canvas');
  cv.width = ob.w;
  cv.height = ob.h;
  const g = cv.getContext('2d');
  if (!g) return null;
  const img = new ImageData(ob.w, ob.h);
  img.data.set(rgba);
  g.putImageData(img, 0, 0);
  return { canvas: cv, out };
}

export function createPersp(host: PerspHost) {
  let st: Inner = {
    active: false, meta: { path: '', width: 0, height: 0 }, doc: { w: 0, h: 0 },
    quad: [{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }],
    sel: -1, drag: -1, hover: -1, guide: true,
    check: { ok: false, why: '', area: 0, ratio: 0 }, previewMs: 0
  };

  const warper: Warper = createWarper();

  /* ---------------- 面板同步 ---------------- */
  function sync(light = false): void {
    const put = (el: HTMLElement | null, v: string): void => {
      if (el && el.textContent !== v) el.textContent = v;
    };
    const out = outSizeOf(st.quad);
    put($('psOut'), `${out.w} × ${out.h}`);
    put($('psDims'), `${st.doc.w} × ${st.doc.h}`);

    const note = $('psNote');
    if (note) {
      let text = '';
      let warn = false;
      if (!st.check.ok) { text = st.check.why; warn = true; }
      else if (isFullQuad(st.quad, st.doc)) text = '当前等于原图：拖四个角框住要拉正的四边形';
      else text = `占画面 ${(st.check.ratio * 100).toFixed(1)}% · 拖动角时可随时微调`;
      if (note.hidden !== (text === '')) note.hidden = text === '';
      note.classList.toggle('warn', warn);
      put(note, text);
    }

    const apply = $('psApply') as HTMLButtonElement | null;
    const off = !st.check.ok || isFullQuad(st.quad, st.doc);
    if (apply && apply.disabled !== off) apply.disabled = off;

    const gb = $('psGuide');
    if (gb) gb.classList.toggle('on', st.guide);

    const pv = $('psPrev');
    if (pv) pv.hidden = !st.active;

    if (document.body.classList.contains('persp') !== st.active) {
      document.body.classList.toggle('persp', st.active);
    }
    if (!light) host.changed();
  }

  function state(): PerspState | null {
    if (!st.active) return null;
    const out = outSizeOf(st.quad);
    return {
      active: true,
      doc: { ...st.doc },
      quad: st.quad.map((p) => ({ ...p })) as Quad,
      out,
      check: { ok: st.check.ok, why: st.check.why, ratio: st.check.ratio },
      identity: isFullQuad(st.quad, st.doc),
      guide: st.guide,
      preview: warper.ok ? { kind: warper.kind, ms: Math.round(st.previewMs), draws: warper.draws } : null,
      text: `透视 ${out.w}×${out.h}`
    };
  }

  /* ---------------- 预览 ---------------- */

  /** 预览窗的设备像素尺寸。跟着 CSS 走，窗口 resize 后自己会变 */
  function previewBox(): Size {
    const cv = $('psPrevCv') as HTMLCanvasElement | null;
    const d = dpr();
    const w = cv && cv.clientWidth ? cv.clientWidth : 320;
    const h = cv && cv.clientHeight ? cv.clientHeight : 240;
    return { w: Math.max(2, Math.round(w * d)), h: Math.max(2, Math.round(h * d)) };
  }

  /**
   * 画预览。**只画结果**（四边形内部），不做遮罩、不做手柄 ——
   * 那些属于主画面，混在一起会让预览窗里的东西跟着手柄一起抖。
   */
  function renderPreview(): void {
    const b = host.shown();
    if (!b || !st.active) return;
    const cv = $('psPrevCv') as HTMLCanvasElement | null;
    if (!cv) return;
    const box = previewBox();
    if (cv.width !== box.w || cv.height !== box.h) { cv.width = box.w; cv.height = box.h; }

    const out = outSizeOf(st.quad);
    const m = outToSrc(st.quad, out);
    if (!m) return;
    const view = fitView(out, box, 0);

    /* 透明区画成棋盘格：外接矩形四角是「没有内容」，不能填成黑色让人以为照片角是黑的 */
    const g = cv.getContext('2d');
    if (!g) return;

    const t0 = performance.now();
    if (!view) { g.clearRect(0, 0, box.w, box.h); return; }

    if (warper.ok) {
      const gl = warper.render({ bmp: b.bmp, doc: st.doc, m, out, view, box });
      if (gl) {
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.clearRect(0, 0, box.w, box.h);
        g.drawImage(gl, 0, 0);
        st.previewMs = performance.now() - t0;
        return;
      }
    }
    /* 回退：没有 WebGL 时用「四点拟合的平行四边形」近似 —— 明确告诉用户是近似，
       不做 JS 逐像素兜底（2.2MP 50ms/帧，拖动会变成幻灯片，比一个诚实的近似更糟）。 */
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, box.w, box.h);
    const q = st.quad;
    const ax = (q[1].x - q[0].x) / Math.max(1, out.w);
    const ay = (q[1].y - q[0].y) / Math.max(1, out.w);
    const bx = (q[3].x - q[0].x) / Math.max(1, out.h);
    const by = (q[3].y - q[0].y) / Math.max(1, out.h);
    g.setTransform(ax * view.scale, ay * view.scale, bx * view.scale, by * view.scale,
      q[0].x * view.scale + view.tx, q[0].y * view.scale + view.ty);
    g.imageSmoothingQuality = 'high';
    g.drawImage(b.bmp, 0, 0, st.doc.w, st.doc.h);
    g.setTransform(1, 0, 0, 1, 0, 0);
    st.previewMs = performance.now() - t0;
  }

  /* ---------------- 打开 / 关闭 ---------------- */

  function open(meta: PerspMeta): PerspState | null {
    const b = host.base();
    if (!b) return null;
    st = {
      active: true, meta: { ...meta }, doc: { w: meta.width, h: meta.height },
      quad: fullQuad({ w: meta.width, h: meta.height }),
      sel: -1, drag: -1, hover: -1, guide: true,
      check: { ok: false, why: '', area: 0, ratio: 0 }, previewMs: 0
    };
    /* 全幅四点是「合法但不做事」：校验要能在恒等状态下说「面积 100%」，
       但「完成」按 isFullQuad 禁用，不看 ok —— 否则一打开就亮着可点。 */
    st.check = quadValid(st.quad, st.doc);
    $('ps').hidden = false;
    sync();
    host.redraw();
    renderPreview();
    return state();
  }

  function close(): void {
    st.active = false;
    st.drag = -1;
    st.hover = -1;
    $('ps').hidden = true;
    const pv = $('psPrev');
    if (pv) pv.hidden = true;
    document.body.classList.remove('persp');
    host.redraw();
    host.changed();
  }

  function cancel(): PerspState | null {
    const s = state();
    close();
    return s;
  }

  /* ---------------- 编辑 ---------------- */

  function setQuad(q: Quad): PerspState | null {
    if (!st.active) return null;
    st.quad = q.map((p) => clampPoint({ x: p.x, y: p.y }, st.doc)) as Quad;
    st.check = quadValid(st.quad, st.doc);
    sync(true);
    host.redraw();
    renderPreview();
    return state();
  }

  function moveCorner(i: number, p: Point): PerspState | null {
    if (!st.active || i < 0 || i > 3) return null;
    st.quad[i] = clampPoint(p, st.doc);
    st.sel = i;
    st.check = quadValid(st.quad, st.doc);
    sync(true);
    host.redraw();
    renderPreview();
    return state();
  }

  /** 屏幕设备像素按下：命中哪个角就拖它。返回 false = 没命中，交给画布平移 */
  function dragStart(sx: number, sy: number): boolean {
    if (!st.active) return false;
    const d = host.toDoc(sx, sy);
    const tol = HIT_RADIUS / Math.max(1e-6, host.scale());
    const i = nearestCorner(st.quad, d, tol);
    if (i < 0) return false;
    st.drag = i;
    st.sel = i;
    return true;
  }

  function dragMove(sx: number, sy: number): void {
    if (!st.active || st.drag < 0) return;
    moveCorner(st.drag, host.toDoc(sx, sy));
  }

  function dragEnd(): void {
    if (!st.active || st.drag < 0) return;
    st.drag = -1;
    if (!st.check.ok) host.toast(st.check.why, 2400);
    sync();
    /* 放大镜只在拖动时出现，松手必须立刻重画掉它；
       这里以前只有 sync()（只刷面板），圈会一直留在画面上直到下次重绘。 */
    host.redraw();
  }

  /** 方向键微调选中的角：1px，Shift 10px（与裁剪同口径） */
  function nudge(key: string, shift = false): PerspState | null {
    if (!st.active || st.sel < 0) {
      if (st.active) host.toast('先点一个角，再用方向键微调', 1800);
      return state();
    }
    const step = shift ? 10 : 1;
    const k = String(key).toLowerCase();
    let dx = 0;
    let dy = 0;
    if (k === 'arrowleft' || k === 'left') dx = -step;
    else if (k === 'arrowright' || k === 'right') dx = step;
    else if (k === 'arrowup' || k === 'up') dy = -step;
    else if (k === 'arrowdown' || k === 'down') dy = step;
    if (!dx && !dy) return state();
    const p = st.quad[st.sel];
    return moveCorner(st.sel, { x: p.x + dx, y: p.y + dy });
  }

  function reset(): PerspState | null {
    if (!st.active) return null;
    st.quad = fullQuad(st.doc);
    st.sel = -1;
    st.check = quadValid(st.quad, st.doc);
    sync();
    host.redraw();
    renderPreview();
    return state();
  }

  function setGuide(on: boolean): PerspState | null {
    if (!st.active) return null;
    st.guide = !!on;
    sync();
    host.redraw();
    return state();
  }

  /* ---------------- 提交 ---------------- */

  /**
   * 烘预览位图：把当前位图按四边形采样成结果。
   *
   * 位图坐标 = 文档坐标 × (bmpW/docW)。**不能**直接把文档坐标喂给位图采样 ——
   * 预览位图长边 1800，文档可能是 6000，差 3.3 倍，喂错了就是「只采样左上角那一小块」。
   */
  function renderResult(): { canvas: HTMLCanvasElement; out: Size } | null {
    const b = host.base();
    if (!b) return null;
    const out = outSizeOf(st.quad);
    const kx = b.bmp.width / st.doc.w;
    const ky = b.bmp.height / st.doc.h;
    const qb = st.quad.map((p) => ({ x: p.x * kx, y: p.y * ky })) as Quad;
    const ob = {
      w: Math.max(1, Math.round(out.w * kx)),
      h: Math.max(1, Math.round(out.h * ky))
    };
    const mb = outToSrc(qb, ob);
    if (!mb) return null;

    const src = document.createElement('canvas');
    src.width = b.bmp.width;
    src.height = b.bmp.height;
    const sg = src.getContext('2d', { willReadFrequently: true });
    if (!sg) return null;
    sg.drawImage(b.bmp, 0, 0);
    const data = sg.getImageData(0, 0, src.width, src.height).data;
    src.width = 1;
    src.height = 1;

    const rgba = warpRGBA(data, b.bmp.width, b.bmp.height, 4, mb, ob.w, ob.h);
    const outCv = document.createElement('canvas');
    outCv.width = ob.w;
    outCv.height = ob.h;
    const og = outCv.getContext('2d');
    if (!og) return null;
    /* 不用 new ImageData(rgba,…)：TS 5.7+ 的 ImageDataArray 要求 ArrayBuffer，
       而 Uint8ClampedArray 的底层类型是 ArrayBufferLike（可能是 SharedArrayBuffer），
       类型过不去。先建空 ImageData 再 set，语义相同、多一次约 10MB 的拷贝（预览位图级别）。 */
    const img = new ImageData(ob.w, ob.h);
    img.data.set(rgba);
    og.putImageData(img, 0, 0);
    return { canvas: outCv, out };
  }

  async function commit(): Promise<boolean> {
    if (!st.active) return false;
    if (!st.check.ok) {
      host.toast(st.check.why || '四个角的位置不合法', 2600);
      return false;
    }
    if (isFullQuad(st.quad, st.doc)) {
      host.toast('四个角还在原图上：没有需要应用的透视', 2200);
      return false;
    }
    const out = outSizeOf(st.quad);
    const m = srcToOut(st.quad, out);
    if (!m) {
      host.toast('这四个点算不出变换（几乎退化），再拖一下', 2600);
      return false;
    }
    /* 烘预览失败也要继续：导出是从源文件重放的，预览位图只是当下的画面。
       但失败必须说出来，不能默默用一张没变形的图冒充结果。 */
    const r = renderResult();
    if (r) {
      await host.onCommit(st.quad.map((p) => ({ ...p })) as Quad, out, m, { ...st.meta }, r.canvas);
    } else {
      host.toast('透视结果生成失败（预览位图不可用）', 3000);
      return false;
    }
    /* 2026-12-09（用户第 3 条回改）：四角回到文档四边 —— 内缩后角点落在画面中间，
       反而更难判断“这一条边到底压在哪”。 */
    st.doc = { w: out.w, h: out.h };
    st.quad = fullQuad(st.doc);
    st.check = quadValid(st.quad, st.doc);
    st.sel = -1; st.drag = -1; st.hover = -1;
    sync();
    host.redraw();
    renderPreview();
    return true;
  }

  /* ---------------- 画 ---------------- */

  function dot(ctx: CanvasRenderingContext2D, p: Point, r: number, fill: string, ring: string): void {
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = ring;
    ctx.stroke();
  }

  function draw(): void {
    const ctx = host.ctx();
    const b = host.shown();
    if (!ctx || !b) return;
    const box = host.box();
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = host.stage();
    ctx.fillRect(0, 0, box.w, box.h);

    /* 原图：按常规 view 摆位（不自己 fit）——主画面是「拖框的参考层」，
       用常规 view 才能让滚轮缩放、平移照常工作。 */
    const s = host.scale();
    const p0 = host.toScreen({ x: 0, y: 0 });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(b.bmp, p0.x, p0.y, st.doc.w * s, st.doc.h * s);

    const pts = st.quad.map((p) => host.toScreen(p));
    const path = (): void => {
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < 4; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.closePath();
    };

    /* 框外压暗：和裁剪同一种做法（evenodd 挖洞），
       但**不画九宫格到框外** —— 这里框外是「被拉掉的区域」，压暗就够。 */
    ctx.beginPath();
    ctx.rect(0, 0, box.w, box.h);
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < 4; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(0,0,0,0.46)';
    ctx.fill('evenodd');

    /* 三分辅助线：在单位正方形里画 1/3、2/3，再投影回源空间 ——
       这样线在梯形里也是「把内容三等分」的，而不是把外接框三等分 */
    if (st.guide && st.check.ok) {
      const k = outToSrc(st.quad, outSizeOf(st.quad));
      if (k) {
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.lineWidth = 1;
        ctx.strokeStyle = 'rgba(255,255,255,0.55)';
        const out = outSizeOf(st.quad);
        const at = (u: number, v: number): Point => {
          const x = u * out.w;
          const y = v * out.h;
          const w = k[6] * x + k[7] * y + k[8];
          return host.toScreen({ x: (k[0] * x + k[1] * y + k[2]) / w, y: (k[3] * x + k[4] * y + k[5]) / w });
        };
        for (const t of [1 / 3, 2 / 3]) {
          const a1 = at(t, 0), a2 = at(t, 1);
          const b1 = at(0, t), b2 = at(1, t);
          ctx.beginPath(); ctx.moveTo(a1.x, a1.y); ctx.lineTo(a2.x, a2.y); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(b1.x, b1.y); ctx.lineTo(b2.x, b2.y); ctx.stroke();
        }
        ctx.restore();
      }
    }

    /* 边框：坏状态整条变橙，和拉平的坏线同一套语义 */
    path();
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(0,0,0,0.5)';
    ctx.stroke();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = st.check.ok ? accent() : '#e0663a';
    ctx.stroke();

    /* 手柄：拖着的最大，悬停次之，其余常规。选中角加一圈内环，方向键调的是它 */
    for (let i = 0; i < 4; i++) {
      const r = (st.drag === i ? 9 : st.hover === i ? 8 : 7) * Math.max(1, dpr() / 1.25);
      const active = st.drag === i || st.hover === i || st.sel === i;
      dot(ctx, pts[i], r, active ? '#fff' : 'rgba(20,24,32,0.82)', st.check.ok ? accent() : '#e0663a');
      if (st.sel === i && st.drag !== i) {
        ctx.beginPath();
        ctx.arc(pts[i].x, pts[i].y, r + 3.5, 0, Math.PI * 2);
        ctx.lineWidth = 1;
        ctx.strokeStyle = st.check.ok ? accent() : '#e0663a';
        ctx.stroke();
      }
    }

    /* 边标注：长边中点写像素数，用**输出尺寸**（用户关心的是「拉正后多大」） */
    const out = outSizeOf(st.quad);
    const label = (text: string, x: number, y: number, bad: boolean): void => {
      ctx.save();
      ctx.font = '600 11px system-ui, "Segoe UI", sans-serif';
      const w = Math.ceil(ctx.measureText(text).width) + 10;
      ctx.fillStyle = bad ? 'rgba(150,60,20,0.92)' : 'rgba(0,0,0,0.7)';
      ctx.fillRect(Math.round(x - w / 2), Math.round(y - 9), w, 18);
      ctx.fillStyle = '#fff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, Math.round(x), Math.round(y) + 0.5);
      ctx.restore();
    };
    const bad = !st.check.ok;
    label(`${out.w}`, (pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2 - 14, bad);
    label(`${out.h}`, (pts[1].x + pts[2].x) / 2 + 34, (pts[1].y + pts[2].y) / 2, bad);

    /* 拖四个角时给一块 4× 放大镜。
       透视落点差 1px，拉正后就差一条边；在 fit 视图上凭肉眼对不齐。
       做法与旋转页的参考线放大镜同一套：光标上方画圆、圆形裁剪里把原图按 4× 画一遍，
       贴到上沿就翻到下方，左右夹进画布。只在真的拖角时出现。 */
    if (st.drag >= 0) {
      const p = pts[st.drag];
      const R = 62 * Math.max(1, dpr() / 1.25);
      const K = 4;
      let cx2 = p.x;
      let cy2 = p.y - R - 22;
      if (cy2 - R < 4) cy2 = p.y + R + 22;
      if (cx2 - R < 4) cx2 = R + 4;
      if (cx2 + R > box.w - 4) cx2 = box.w - R - 4;
      if (cy2 + R > box.h - 4) cy2 = box.h - R - 4;

      ctx.save();
      ctx.beginPath();
      ctx.arc(cx2, cy2, R, 0, Math.PI * 2);
      ctx.closePath();
      ctx.fillStyle = host.stage();
      ctx.fill();
      ctx.clip();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(
        b.bmp,
        cx2 - K * (p.x - p0.x), cy2 - K * (p.y - p0.y),
        st.doc.w * s * K, st.doc.h * s * K
      );
      ctx.restore();

      ctx.save();
      ctx.beginPath();
      ctx.arc(cx2, cy2, R, 0, Math.PI * 2);
      ctx.lineWidth = 2;
      ctx.strokeStyle = 'rgba(0,0,0,0.55)';
      ctx.stroke();
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255,255,255,0.75)';
      ctx.beginPath();
      ctx.moveTo(cx2 - 12, cy2 + 0.5); ctx.lineTo(cx2 + 12, cy2 + 0.5);
      ctx.moveTo(cx2 + 0.5, cy2 - 12); ctx.lineTo(cx2 + 0.5, cy2 + 12);
      ctx.stroke();
      ctx.font = '10px ui-monospace, monospace';
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.fillText('4×', cx2 - R + 6, cy2 + R - 6);
      ctx.restore();
    }

    ctx.restore();
  }

  /* ---------------- 面板 ---------------- */

  function buildPanel(): void {
    const byId = (id: string): HTMLElement | null => $(id);
    byId('psReset')?.addEventListener('click', () => { reset(); });
    byId('psCancel')?.addEventListener('click', () => { cancel(); });
    byId('psApply')?.addEventListener('click', () => { commit(); });
    byId('psGuide')?.addEventListener('click', () => { setGuide(!st.guide); });
  }

  /** 拖动帧率探针（门禁与 probe 用）：连续改角 + 重绘，数 rAF 帧 */
  async function fps(ms = 600): Promise<{ frames: number; ms: number; fps: number } | null> {
    if (!st.active) return null;
    const saved = st.quad.map((p) => ({ ...p })) as Quad;
    const base = st.doc;
    let n = 0;
    const t0 = performance.now();
    await new Promise<void>((res) => {
      const tick = (): void => {
        n++;
        const d = ((n % 20) - 10) * base.w * 0.004;
        st.quad[0] = { x: base.w * 0.05 + d, y: base.h * 0.05 + d * 0.3 };
        st.check = quadValid(st.quad, st.doc);
        host.redraw();
        renderPreview();
        if (performance.now() - t0 < ms) requestAnimationFrame(tick);
        else res();
      };
      requestAnimationFrame(tick);
    });
    const dt = performance.now() - t0;
    st.quad = saved;
    st.check = quadValid(st.quad, st.doc);
    host.redraw();
    renderPreview();
    return { frames: n, ms: Math.round(dt), fps: +(n / (dt / 1000)).toFixed(1) };
  }

  return {
    active: () => st.active,
    warper: () => ({ ok: warper.ok, kind: warper.kind, reason: warper.reason }),
    open, close, cancel, state, setQuad, moveCorner,
    dragStart, dragMove, dragEnd, nudge, reset, setGuide, commit,
    draw, buildPanel, renderPreview, fps,
    dragging: () => st.drag >= 0,
    /** 悬停命中变化时返回 true（调用方据此决定要不要重画），不是返回命中的角 */
    hover: (sx: number, sy: number): boolean => {
      if (!st.active) return false;
      const d = host.toDoc(sx, sy);
      const tol = HIT_RADIUS / Math.max(1e-6, host.scale());
      const h = st.drag >= 0 ? st.drag : nearestCorner(st.quad, d, tol);
      if (h === st.hover) return false;
      st.hover = h;
      return true;
    }
  };
}
