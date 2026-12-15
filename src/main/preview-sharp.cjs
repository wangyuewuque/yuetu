/* 预览解码：用 sharp 代替 Chromium 解大 JPEG（主进程侧）
 *
 * 为什么要换：Chromium 的 createImageBitmap(blob, {resizeWidth}) 会先把 8000×6000
 * 全解再缩，arena 约 192MB，而且 **close() 之后不还给 OS** —— 真 exe 实测
 * after48 里渲染进程私有内存 +287MB，关文档后仍高 322MB。这不是编辑档的问题，
 * 是预览路径的问题（docs/f1-browse-shell-2026-11-28.md §5.2）。
 *
 * 为什么 32MP 以上压在 1600px：8000px 源上实测有一条很硬的悬崖 ——
 *   目标 ≤1600 → 215ms；1601 → 408ms；1614 → 417ms；2000 → 433ms；4000 → 1217ms。
 * 差值不是「稍微慢一点」，是解码像素翻了 4 倍。所以这里不猜 libvips 的档位算法，
 * 直接按实测的便宜档封顶。1600 不是「缩水版」：拿 2048 版缩到 1600 做基准，
 * 1600 直出的平均像素差 1.73，而「1000 上采样到 1600」是 3.55 —— 细节是真的。
 * 24MP 的同类曲线没有悬崖（1600/1614/2000 都是 100–105ms），所以只封 32MP 以上。
 *
 * 为什么在主进程而不是 utility：实测事件循环最大停顿 6.4ms（libvips 的解码在
 * libuv/vips 线程里，不占 JS 主线程），省掉 fork 的 200–260ms；而「启动就 fork」
 * 会让空载 +90MB，等于用一个 DoD 换另一个 DoD。
 *
 * 边界：只处理 JPEG。GIF（动图）、PNG、WebP、TIFF/HEIC（外来格式走 decodeForeign）
 * 一律返回 skip，由调用方回退到原路径 —— 这一步不改它们的语义。
 */
'use strict';

const fsp = require('node:fs').promises;
const path = require('node:path');
const { loadSharp } = require('./sharp-locate.cjs');

const JPEG_EXT = new Set(['.jpg', '.jpeg', '.jfif']);
const MAX_BYTES = 512 * 1024 * 1024;
const QUALITY = 82;             // 82 + 4:2:0：实测 48MP 预览 128KB，肉眼与原图无差
const HEAD_BYTES = 96 * 1024;   // EXIF/SOF 都在最前面，读这么多足够
/** 超过这个像素数才封顶到 BIG_EDGE —— 24MP 没有这条悬崖，不该跟着降清晰度 */
const BIG_MP = 32e6;
/** 32MP 以上源的预览长边上限（实测的便宜档，见文件头） */
const BIG_EDGE = 1600;

/** 文件头解析由 main.js 注入：它已经有 parseHeadSize / parseJpegOrientation，不复制第二份 */
let hooks = { size: null, orient: null };
let cacheOff = false;
function init(h) {
  hooks = Object.assign(hooks, h || {});
  return module.exports;
}

/**
 * 关掉 libvips 的图片缓存。
 *
 * 预览是一次性的：解完就变成 JPEG 交给渲染层，没有任何「再解一次同一张」的场景。
 * 但 libvips 默认会把解码结果留在 cache 里（node 实测 RSS 64MB → 关掉后 55MB）。
 * 对一个「关文档后内存要 ≤500MB」的目标，这 9MB 是白拿的。
 * 只在第一次真正解码时设置：提前 require 会破坏懒加载（空载 +8MB、+166ms）。
 */
function disableCache(sharp) {
  if (cacheOff) return;
  cacheOff = true;
  try { sharp.cache(false); } catch { /* 老版本没有这个 API，忽略 */ }
}

/**
 * 统计。给门禁与报告用：calls/ok/fail 能证明「这一轮真的走了 sharp」，
 * 不是悄悄回退到 Chromium 还判绿。
 */
const stats = { calls: 0, ok: 0, fail: 0, ms: [], last: null };

/**
 * 解码期间主进程事件循环的最大停顿。
 *
 * 这条数不是装饰：把 214ms 的原生解码放进主进程，唯一说得过去的理由是
 * 「它不占 JS 线程」。一旦哪天 libvips 改成同步调用，这里会立刻变成 200ms+，
 * 用户表现为「拖窗口卡一下」，而首帧指标完全看不出来。
 */
function lagProbe() {
  let max = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const d = now - last - 10;
    if (d > max) max = d;
    last = now;
  }, 10);
  if (timer.unref) timer.unref();
  return () => { clearInterval(timer); return Math.round(max * 10) / 10; };
}

async function preview(file, opts) {
  const t0 = performance.now();
  stats.calls++;
  const ext = path.extname(String(file || '')).toLowerCase();
  if (!JPEG_EXT.has(ext)) return { ok: false, skip: 'ext', error: '非 JPEG：交给渲染层解码' };
  const lib = loadSharp();
  if (!lib) return { ok: false, skip: 'no-sharp', error: 'sharp 不可用' };
  disableCache(lib.sharp);
  disableCache(lib.sharp);

  let st;
  try { st = await fsp.stat(file); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  if (!st.isFile()) return { ok: false, error: '不是文件' };
  if (st.size > MAX_BYTES) return { ok: false, error: '文件超过 512MB' };

  // 源尺寸与 EXIF 朝向：只读文件头，不惊动 libvips
  let srcW = 0, srcH = 0, orient = 1, exifOrientation = 1;
  try {
    const fh = await fsp.open(file, 'r');
    try {
      const buf = Buffer.allocUnsafe(HEAD_BYTES);
      const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
      const head = buf.subarray(0, bytesRead);
      const sz = hooks.size && hooks.size(head);
      if (sz && sz.w > 0 && sz.h > 0) {
        /* 关掉摆正时 orient 报 1、宽高不互换 —— 与 main.js 的 file:read 同一条口径：
           orient 的语义是「已经应用到这张位图上的方向」，不是「文件里写的值」。
           exifOrientation 才是文件里写的那个（渲染层做逆变换时要用）。 */
        const on = !(opts && opts.exifOrient === false);
        exifOrientation = (hooks.orient && hooks.orient(head)) || 1;
        orient = on ? exifOrientation : 1;
        const swap = orient >= 5 && orient <= 8;
        srcW = swap ? sz.h : sz.w;
        srcH = swap ? sz.w : sz.h;
      }
    } finally { await fh.close(); }
  } catch { /* 头解析失败：srcW/H 留 0，渲染层按位图尺寸兜底 */ }

  const want = Math.max(200, Math.min(4000, Math.round(Number(opts && opts.maxEdge) || 0) || 1600));
  let edge = want;
  if (srcW * srcH > BIG_MP && edge > BIG_EDGE) edge = BIG_EDGE;

  const stop = lagProbe();
  let data, info;
  try {
    let pipe = lib.sharp(file, { failOn: 'none', sequentialRead: true });
    /* 第二条方向路径（P1-12）：预览档也要跟开关走。
       与渲染层的 createImageBitmap(imageOrientation) 必须同进同退，
       否则 sharp 档预览是竖的、Chromium 档是横的，切一次 PV_PREVIEW 就换了张脸。 */
    if (!(opts && opts.exifOrient === false)) pipe = pipe.rotate();  // 与渲染层同一套 EXIF 语义，坐标才对得上
    const r = await pipe
      .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: QUALITY, chromaSubsampling: '4:2:0' })
      .toBuffer({ resolveWithObject: true });
    data = r.data;
    info = r.info;
  } catch (e) {
    const lagMax = stop();
    stats.fail++;
    stats.last = { file: path.basename(file), ok: false, error: String((e && e.message) || e), lagMax };
    return { ok: false, error: String((e && e.message) || e), lagMax };
  }
  const lagMax = stop();

  const ms = Math.round((performance.now() - t0) * 10) / 10;
  stats.ok++;
  stats.ms.push(ms);
  if (stats.ms.length > 50) stats.ms.shift();
  stats.last = { file: path.basename(file), ok: true, ms, lagMax, w: info.width, h: info.height };
  return {
    ok: true,
    data,                       // JPEG 字节；过 IPC 变成 Uint8Array
    format: 'JPEG',
    w: info.width,
    h: info.height,
    srcW,
    srcH,
    orient,
    exifOrientation,            // 文件里写的方向（关掉摆正时与 orient 不同，渲染层做逆变换要用）
    edge,
    ms,
    lagMax,                     // 主进程事件循环最大停顿（ms）
    from: lib.dir
  };
}

module.exports = { init, preview, stats, QUALITY, BIG_MP };
