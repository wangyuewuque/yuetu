'use strict';
/**
 * UTIF 只用到 pako.inflate（TIFF 的 Deflate 压缩，compression = 8 / 32946）。
 * 为了不额外背 100KB 的 pako，这里用 Node 自带的 zlib 顶上。
 *
 * TIFF 规范里 Deflate 是 zlib 格式（RFC1950，带 2 字节头），
 * 但市面上确实有写 raw deflate 的生成器，所以先按 zlib 解，失败再按 raw 解一次。
 */
const zlib = require('node:zlib');

function inflate(src) {
  const buf = Buffer.from(src.buffer || src, src.byteOffset || 0, src.byteLength != null ? src.byteLength : src.length);
  try {
    return new Uint8Array(zlib.inflateSync(buf));
  } catch {
    return new Uint8Array(zlib.inflateRawSync(buf));
  }
}

module.exports = { inflate, inflateRaw: inflate };
