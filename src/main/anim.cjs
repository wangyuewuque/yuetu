/* 动图解码（主进程）：把 GIF / 动 WebP / APNG / AVIF 序列解成一组 JPEG 帧
 *
 * 为什么不用 <img> 让它自己动：那是浏览器的事，我们拿不到三样东西 ——
 *   ① 帧数（要显示「3/48」）；② 暂停在**当前这一帧**（换成静态图会跳回第一帧）；
 *   ③ 内存上限。原生解码的内存由 Chromium 管，一个 1080p 300 帧的 GIF
 *      按 300 × 1920×1080×4 ≈ 2.4GB 全解，我们既量不到也拦不住。
 * 所以自己解：帧数、逐帧延时、抽帧策略、字节上限全在手里，代价是解码成本归我们。
 *
 * 上限是硬数（P1-01 要求）：
 *   MAX_FRAMES 240  —— 再多的动图按「等间隔抽帧」保留，时长按累计延时不变
 *   MAX_BYTES  24MB —— 编码后总量；超过就少留帧，而不是把每帧压到不可看
 *   MAX_EDGE   1280 —— 单帧长边；动图是「看个动」，不是放大看细节
 *   MAX_MS     8000 —— 整包解码超时就返回已解好的部分并标 slow
 * 抽帧不是「截断」：留下的是原时间轴上的等间隔采样，每帧的 delay 是该段累计值，
 * 所以播出来的总时长与原图一致 —— 截断会让循环点提前，看起来像卡带。
 */
'use strict';

const path = require('node:path');
const { loadSharp } = require('./sharp-locate.cjs');

const MAX_FRAMES = 240;
const MAX_BYTES = 24 * 1024 * 1024;
const MAX_EDGE = 1280;
const MAX_MS = 8000;
const QUALITY = 86;

/** 只对这些容器尝试：它们**可能**是动图，其余格式连 metadata 都不读 */
const ANIM_EXT = new Set(['.gif', '.webp', '.avif', '.png', '.apng']);

let cacheOff = false;
function disableCache(sharp) {
  if (cacheOff) return;
  cacheOff = true;
  try { sharp.cache(false); } catch { /* 老版本没有这个 API */ }
}

/** 统计：给门禁证明「这一轮真的解了动图」，而不是悄悄回退成静态首帧 */
const stats = { calls: 0, ok: 0, fail: 0, frames: 0, bytes: 0, last: null };

/**
 * 延时归一化。
 *
 * GIF 里 delay 的单位是 1/100 秒，但写 0 或 1 的图到处都是（那是「尽快」的意思，
 * 老图甚至用它做 10ms 的闪烁）。Chromium 的做法是 **≤10ms 一律按 100ms**，
 * 我们也按这个来 —— 不这么做，一张 50 帧 delay=0 的图会在一帧内跑完，
 * 看起来像「打开就跳到最后一帧」。
 */
function normDelay(ms) {
  const d = Number(ms);
  if (!Number.isFinite(d) || d <= 10) return 100;
  return Math.min(10000, Math.round(d));
}

function extOf(p) {
  return path.extname(String(p || '')).toLowerCase();
}

/**
 * 这张图**实际上**用没用透明（而不是「容器支不支持透明」）。
 *
 * 为什么值得单独探一次：GIF/PNG 的 metadata 里 hasAlpha 对「支持透明的容器」几乎恒为真，
 * 而编码成 PNG 与 JPEG 的每帧体积差 5 倍 —— 拿 hasAlpha 当判据会让一张普通 GIF 的
 * 帧预算掉一个数量级（实测 4 帧 GIF：PNG 12KB vs JPEG 821B）。
 *
 * 取样 64px 就够：这里问的是「有没有一处不透明」，不是「哪个像素透明」。
 * 任何一步失败都返回 true（保守：宁可帧少，也不要把透明区压成黑块）。
 */
async function detectAlpha(sharp, p, claimed) {
  if (!claimed) return false;
  try {
    const st = await sharp(p, { page: 0, pages: 1, failOn: 'none' })
      .resize(64, 64, { fit: 'inside', withoutEnlargement: true })
      .stats();
    const a = st && st.channels && st.channels[3];
    if (!a) return false;                  // 只有 3 个通道 = 声明有 alpha 却解不出 alpha
    return Number(a.min) < 250;            // 有一处不是全不透明，就按有 alpha 处理
  } catch {
    return true;
  }
}

/**
 * 只读元数据。给渲染层决定「要不要显示播放按钮、显示几帧」。
 *
 * 便宜（几毫秒）：sharp 读头不读像素。但它仍然**只在可疑扩展名上调用**，
 * 因为开图路径上有首帧预算，每张 PNG 都多花 8ms 是白扔。
 */
async function info(p) {
  const ext = extOf(p);
  if (!ANIM_EXT.has(ext)) return { ok: true, animated: false, pages: 1, why: 'ext' };
  let sharp;
  try {
    /* loadSharp() 回的是 { sharp, dir }，不是 sharp 本身 —— 直接当函数调会抛
     "sharp is not a function"，而它被 catch 吃掉，于是每张动图都静默退回静态首帧。 */
    sharp = (await loadSharp() || {}).sharp;
  } catch (e) {
    return { ok: false, error: `sharp 不可用：${(e && e.message) || e}` };
  }
  try {
    const md = await sharp(p, { animated: true, failOn: 'none' }).metadata();
    const pages = Math.max(1, Number(md.pages) || 1);
    const delay = Array.isArray(md.delay) ? md.delay.slice(0, pages).map(normDelay)
      : new Array(pages).fill(100);
    return {
      ok: true,
      animated: pages > 1,
      pages,
      delay,
      loop: Number.isFinite(md.loop) ? md.loop : 0,
      /* 动图 metadata 的 height 是**所有帧竖着摞起来**的高度（GIF 实测 6 帧 120 → 720），
         单帧高度要看 pageHeight；拿错就会把 160×120 的图报成 160×720。 */
      w: md.width,
      h: md.pageHeight || (pages > 1 ? Math.round(md.height / pages) : md.height),
      /* 带 alpha 的动图（动 WebP / APNG）必须用 PNG 编码交回渲染层：
         改成 JPEG 会把透明区压成黑块，而黑块在深色底上几乎看不出来 ——
         用户只会觉得「这张图边缘脏」，不会想到是解码层丢的 alpha。 */
      hasAlpha: !!md.hasAlpha,
      fmt: md.format
    };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/**
 * 解码整包（或抽帧后的子集）。
 *
 * 两遍：先解第 0 帧拿到「一帧大约多少字节」，据此决定留几帧，再解其余。
 * 一遍解完再判断就晚了 —— 300 帧 1080p 全解完是 2.4GB 的峰值，正是要避免的那件事。
 */
async function load(p, opts) {
  stats.calls += 1;
  const t0 = Date.now();
  const maxEdge = Math.min(MAX_EDGE, Math.max(64, Number((opts && opts.maxEdge) || MAX_EDGE)));
  let sharp;
  try {
    /* loadSharp() 回的是 { sharp, dir }，不是 sharp 本身 —— 直接当函数调会抛
     "sharp is not a function"，而它被 catch 吃掉，于是每张动图都静默退回静态首帧。 */
    sharp = (await loadSharp() || {}).sharp;
  } catch (e) {
    stats.fail += 1;
    return { ok: false, error: `sharp 不可用：${(e && e.message) || e}` };
  }
  disableCache(sharp);

  const meta = await info(p);
  if (!meta.ok) { stats.fail += 1; return meta; }
  if (!meta.animated) {
    return { ok: true, animated: false, pages: 1, kept: 0, delay: [], frames: [], totalBytes: 0,
      w: meta.w, h: meta.h, loop: meta.loop, fmt: meta.fmt, sampled: false };
  }

  const pages = meta.pages;
  /* 有 alpha 走 PNG，没有才走 JPEG。JPEG 的每帧体积大约是 PNG 的 1/5，
     所以「带不带透明」直接决定帧预算能留多少帧 —— 这个取舍必须显式写在这里，
     而不是让编码器按扩展名猜。
   *
   * 但 `md.hasAlpha` 不能直接用：**GIF 一律报 hasAlpha=true**（调色板里天生有一个
   * 透明索引），实测一张完全不透明的 4 帧 GIF 也报 true。真按它编码，每帧从 JPEG 的
   * 200B 变成 PNG 的 3KB，24MB 预算能留的帧数掉一个数量级。
   * 所以取一帧缩到 64px 看 alpha 通道最小值：min≥250 视为「实际上不透明」。
   * 测不出就按有 alpha 处理 —— 宁可帧少，不可把透明压成黑块。 */
  const alphaReal = await detectAlpha(sharp, p, meta.hasAlpha);
  const mime = alphaReal ? 'image/png' : 'image/jpeg';
  const frame = async (i) => {
    let q = sharp(p, { page: i, pages: 1, failOn: 'none', sequentialRead: true, limitInputPixels: false });
    /* 单帧比 maxEdge 大就缩；小图不放大（放大只增体积不增信息） */
    if (Math.max(meta.w, meta.h) > maxEdge) {
      q = q.resize({ width: meta.w >= meta.h ? maxEdge : null, height: meta.h > meta.w ? maxEdge : null,
        fit: 'inside', withoutEnlargement: true });
    }
    const buf = alphaReal
      ? await q.png({ compressionLevel: 4, palette: false }).toBuffer()
      : await q.jpeg({ quality: QUALITY, chromaSubsampling: '4:2:0' }).toBuffer();
    return buf;
  };

  let first;
  try {
    first = await frame(0);
  } catch (e) {
    stats.fail += 1;
    return { ok: false, error: `第 0 帧解码失败：${(e && e.message) || e}` };
  }

  /* 留几帧：帧数上限、字节上限、以及「别为了几帧让用户等 8 秒」 */
  const est = Math.max(1024, first.length);
  let kept = Math.min(pages, MAX_FRAMES, Math.max(1, Math.floor(MAX_BYTES / est)));
  /* 至少留 2 帧，否则「动图」变成一张静态图 —— 宁可超一点字节 */
  kept = Math.max(2, Math.min(kept, pages));

  const idx = [];
  if (kept >= pages) {
    for (let i = 0; i < pages; i += 1) idx.push(i);
  } else {
    /* 等间隔采样：i 落在 [0, pages)，取 floor，末尾补上最后一帧的位置由采样自然覆盖 */
    for (let k = 0; k < kept; k += 1) idx.push(Math.min(pages - 1, Math.floor((k * pages) / kept)));
  }

  const frames = [first];
  const bytes = [first.length];
  let slow = false;
  for (let k = 1; k < idx.length; k += 1) {
    if (Date.now() - t0 > MAX_MS) { slow = true; break; }
    let buf;
    try {
      buf = await frame(idx[k]);
    } catch { break; }             // 坏帧不整体失败：能播多少播多少
    frames.push(buf);
    bytes.push(buf.length);
  }
  /* 每帧占多久：第 k 帧从 idx[k] 演到 idx[k+1]（最后一帧演到结尾），
     这段时间里原图上所有帧的延时都要算到它头上。
   *
   * 第一版把「累加值」直接当成下一帧的延时 push 进去，于是数组整体错了一位：
   * 首帧延时 0（一亮就跳走）、第 1 帧拿到的是「首帧+次帧」的和。
   * 探针（tools/probe-anim.cjs）打印出 spin4 的 [0,240,120,120] 才暴露 ——
   * 总和碰巧对（480），所以只校验总和是查不出来的。 */
  const delay = [];
  /* 中途因超时停下（frames 比 idx 少）时，最后一帧只算自己的延时：
     否则它会把后面所有没解出来的帧的时长一起背上，变成"停在这一帧好几秒" */
  const truncated = frames.length < idx.length;
  for (let k = 0; k < frames.length; k += 1) {
    const from = idx[k];
    const to = k + 1 < frames.length ? idx[k + 1] : (truncated ? from + 1 : pages);
    let s = 0;
    for (let j = from; j < to; j += 1) s += normDelay(meta.delay[Math.min(j, meta.delay.length - 1)]);
    /* 一帧都不给时间就是「看不见」：至少 20ms，比 0 更接近用户的预期 */
    delay.push(Math.max(20, s));
  }

  const totalBytes = bytes.reduce((a, b) => a + b, 0);
  stats.ok += 1;
  stats.frames += frames.length;
  stats.bytes = totalBytes;
  stats.last = { path: String(p), pages, kept: frames.length, bytes: totalBytes, ms: Date.now() - t0 };

  return {
    ok: true,
    animated: true,
    pages,
    kept: frames.length,
    sampled: idx.length < pages,
    slow,
    delay,
    loop: meta.loop,
    w: meta.w,
    h: meta.h,
    mime,
    alpha: alphaReal,
    fmt: meta.fmt,
    maxEdge,
    totalBytes,
    ms: Date.now() - t0,
    frames
  };
}

module.exports = { init: () => module.exports, info, load, stats, normDelay,
  LIMITS: { MAX_FRAMES, MAX_BYTES, MAX_EDGE, MAX_MS }, ANIM_EXT };
