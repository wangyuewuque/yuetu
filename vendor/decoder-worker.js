'use strict';
/**
 * 外来格式解码线程
 *
 * 为什么放在 worker_threads 而不是主进程：
 * 一张 24MP 的 TIFF 解码要 0.4~1.2 秒，HEIC 走 wasm 更久。放主进程会把整个窗口
 * （包括双击响应、拖动）一起冻住；放线程里主进程还能照常回 IPC。
 *
 * 为什么输出 PNG 而不是原始像素：
 * 原始 24MP RGBA 是 96MB，过 IPC 要整块拷一次；PNG 一般 8~20MB，
 * 渲染端 createImageBitmap 直接吃，链路最短。
 *
 * 协议（structured clone）：
 *   → { id, kind: 'tiff'|'heic', data: Uint8Array, maxEdge?: number, firstPageOnly?: boolean }
 *   ← { id, ok: true, png: Uint8Array, w, h, pages, note }
 *   ← { id, ok: false, error, detail }
 */
const { parentPort } = require('node:worker_threads');
const path = require('node:path');
const zlib = require('node:zlib');

const HERE = __dirname;

/* ================= 最小 PNG 编码器 ================= */
/* 只为内部传递用，不追求极致压缩率；不引 pngjs 是为了少一个依赖。 */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(buf, off, len) {
  let c = -1;
  const end = off + len;
  for (let i = off; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  if (data.length) Buffer.from(data.buffer, data.byteOffset, data.length).copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 4 + data.length), 8 + data.length);
  return out;
}

/**
 * @param {Uint8Array|Uint8ClampedArray} rgba 紧密排列的 RGBA8
 * @param {number} w
 * @param {number} h
 * @param {number} level zlib 级别，大图用低一点换速度
 */
function encodePNG(rgba, w, h, level) {
  const stride = w * 4;
  // 每行前面补一个 filter 字节。Up 滤波（2）对照片几乎总是比 None 小，
  // 且实现只是逐字节相减，比 Sub/Average 快。
  const raw = Buffer.allocUnsafe((stride + 1) * h);
  let prevOff = -1;
  for (let y = 0; y < h; y++) {
    const src = y * stride;
    const dst = y * (stride + 1);
    raw[dst] = 2;
    if (prevOff < 0) {
      for (let i = 0; i < stride; i++) raw[dst + 1 + i] = rgba[src + i];
    } else {
      for (let i = 0; i < stride; i++) raw[dst + 1 + i] = (rgba[src + i] - rgba[prevOff + i]) & 0xff;
    }
    prevOff = src;
  }
  const idat = zlib.deflateSync(raw, { level: level || 3 });

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // color type: RGBA
  ihdr[10] = 0;  // compression
  ihdr[11] = 0;  // filter
  ihdr[12] = 0;  // interlace

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

/* ================= 缩放（只给缩略图用） ================= */
function shrink(rgba, w, h, maxEdge) {
  const long = Math.max(w, h);
  if (!maxEdge || long <= maxEdge * 1.04) return { data: rgba, w, h };
  const k = maxEdge / long;
  const tw = Math.max(1, Math.round(w * k));
  const th = Math.max(1, Math.round(h * k));
  const out = new Uint8Array(tw * th * 4);
  // 双线性：缩略图看的是「像不像」，邻域采样比最近邻干净得多
  const xs = new Int32Array(tw);
  const xf = new Float32Array(tw);
  for (let x = 0; x < tw; x++) {
    const s = Math.min(w - 1, (x + 0.5) / k - 0.5);
    const i0 = Math.max(0, Math.floor(s));
    xs[x] = i0;
    xf[x] = Math.min(1, Math.max(0, s - i0));
  }
  const x1 = new Int32Array(tw);
  for (let x = 0; x < tw; x++) x1[x] = Math.min(w - 1, xs[x] + 1);

  for (let y = 0; y < th; y++) {
    const sy = Math.min(h - 1, (y + 0.5) / k - 0.5);
    const y0 = Math.max(0, Math.floor(sy));
    const fy = Math.min(1, Math.max(0, sy - y0));
    const y1 = Math.min(h - 1, y0 + 1);
    const r0 = y0 * w * 4, r1 = y1 * w * 4;
    const dRow = y * tw * 4;
    for (let x = 0; x < tw; x++) {
      const c0 = xs[x] * 4, c1 = x1[x] * 4, fx = xf[x];
      const o = dRow + x * 4;
      for (let c = 0; c < 4; c++) {
        const a = rgba[r0 + c0 + c] + (rgba[r0 + c1 + c] - rgba[r0 + c0 + c]) * fx;
        const b = rgba[r1 + c0 + c] + (rgba[r1 + c1 + c] - rgba[r1 + c0 + c]) * fx;
        out[o + c] = (a + (b - a) * fy + 0.5) | 0;
      }
    }
  }
  return { data: out, w: tw, h: th };
}

/* ================= TIFF ================= */
let UTIF = null;
function loadUTIF() {
  if (!UTIF) UTIF = require(path.join(HERE, 'utif.js'));
  return UTIF;
}

/** TIFF tag 274（Orientation）→ 就地变换 */
function applyOrientation(rgba, w, h, ori) {
  if (!ori || ori === 1) return { data: rgba, w, h };
  const swap = ori >= 5 && ori <= 8;
  const ow = swap ? h : w;
  const oh = swap ? w : h;
  const out = new Uint8Array(ow * oh * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let dx, dy;
      switch (ori) {
        case 2: dx = w - 1 - x; dy = y; break;                       // 水平镜像
        case 3: dx = w - 1 - x; dy = h - 1 - y; break;               // 180°
        case 4: dx = x; dy = h - 1 - y; break;                       // 垂直镜像
        case 5: dx = y; dy = x; break;                               // 转置
        case 6: dx = h - 1 - y; dy = x; break;                       // 顺时针 90°
        case 7: dx = h - 1 - y; dy = w - 1 - x; break;               // 反转置
        case 8: dx = y; dy = w - 1 - x; break;                       // 逆时针 90°
        default: dx = x; dy = y;
      }
      const s = (y * w + x) * 4;
      const d = (dy * ow + dx) * 4;
      out[d] = rgba[s]; out[d + 1] = rgba[s + 1];
      out[d + 2] = rgba[s + 2]; out[d + 3] = rgba[s + 3];
    }
  }
  return { data: out, w: ow, h: oh };
}

function decodeTIFF(buf) {
  const U = loadUTIF();
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const ifds = U.decode(ab);
  if (!ifds || !ifds.length) throw new Error('文件里没有图像页');

  // 有些相机 / 扫描仪第一页是缩小的预览图，正文在第二页。
  // 取「像素面积最大」的那一页，比盲取第一页稳。
  /* UTIF.decode 只填好 IFD 标签，width/height 要等 decodeImage 才写；
     这里必须从 t256/t257 取尺寸，否则所有页都算出 0 面积，永远停在第 1 页。 */
  const areaOf = (d) => {
    const w = d.width || (d.t256 && d.t256[0]) || 0;
    const h = d.height || (d.t257 && d.t257[0]) || 0;
    return w * h;
  };
  let best = 0;
  for (let i = 1; i < ifds.length; i++) {
    if (areaOf(ifds[i]) > areaOf(ifds[best])) best = i;
  }
  const ifd = ifds[best];
  U.decodeImage(ab, ifd);
  let w = ifd.width, h = ifd.height;
  if (!w || !h) throw new Error('读不到图像尺寸');

  let rgba = U.toRGBA8(ifd);
  if (!rgba || rgba.length < w * h * 4) throw new Error('像素数据不完整（可能用了不支持的压缩方式）');

  let ori = 1;
  try { ori = (ifd['t274'] && ifd['t274'][0]) || 1; } catch { /* 忽略 */ }
  const r = applyOrientation(rgba, w, h, ori);

  return {
    data: r.data, w: r.w, h: r.h, pages: ifds.length,
    note: (ifds.length > 1 ? '共 ' + ifds.length + ' 页，已显示第 ' + (best + 1) + ' 页' : '')
  };
}

/* ================= HEIC / HEIF ================= */
let heifLib = null;
function loadHeif() {
  if (!heifLib) {
    // bundle 版把 wasm 以 base64 内嵌，不需要外部 .wasm，asar 里也能直接跑
    const factory = require(path.join(HERE, 'libheif-bundle.js'));
    heifLib = typeof factory === 'function' ? factory() : factory;
  }
  return heifLib;
}

async function decodeHEIC(buf) {
  const lib = loadHeif();
  const decoder = new lib.HeifDecoder();
  const images = decoder.decode(buf);
  if (!images || !images.length) throw new Error('容器里没有可解的图像');
  const img = images[0];
  const w = img.get_width();
  const h = img.get_height();
  if (!w || !h) throw new Error('读不到图像尺寸');

  const out = new Uint8ClampedArray(w * h * 4);
  const frame = await new Promise((resolve) => {
    let done = false;
    const fin = (d) => { if (!done) { done = true; resolve(d || null); } };
    try {
      const r = img.display({ data: out, width: w, height: h }, fin);
      if (r && typeof r.then === 'function') r.then(fin).catch(() => fin(null));
    } catch {
      fin(null);
    }
  });
  if (!frame && !(out[3] || out[0] || out[1] || out[2])) throw new Error('HEIF 解码失败（编码方式不支持或文件损坏）');

  return { data: frame && frame.data ? frame.data : out, w, h, pages: images.length, note: '' };
}

/* ================= 主循环 ================= */
parentPort.on('message', async (msg) => {
  const { id, kind, data, maxEdge, level } = msg || {};
  const t0 = Date.now();
  try {
    if (!data || !data.byteLength) throw new Error('没有文件内容');
    const buf = Buffer.from(data.buffer || data, data.byteOffset || 0, data.byteLength);

    let r;
    if (kind === 'tiff') r = decodeTIFF(buf);
    else if (kind === 'heic') r = await decodeHEIC(buf);
    else throw new Error('不认识的类型：' + kind);

    const s = shrink(r.data, r.w, r.h, maxEdge);
    const png = encodePNG(s.data, s.w, s.h, level);
    parentPort.postMessage({
      id, ok: true, png,
      w: s.w, h: s.h,     // 实际送出的尺寸
      srcW: r.w, srcH: r.h,
      pages: r.pages || 1,
      note: r.note || '',
      ms: Date.now() - t0
    });
  } catch (err) {
    /* 底层解码器（UTIF / libheif）抛的是英文，直接显示到状态栏就是
       「打开失败：unrecognized image format」；这里统一成用户看得懂的一句，
       原始细节留在 detail 里给日志/诊断用（消息协议本来就留了这个字段）。 */
    const raw = String((err && err.message) || err);
    const readable = /[\u3400-\u9fff]/.test(raw);
    parentPort.postMessage({
      id, ok: false,
      error: readable ? raw : '图片无法解码（文件可能已损坏，或用了不支持的编码）',
      detail: raw,
      ms: Date.now() - t0
    });
  }
});
