/* 本地离线 OCR 组件管理器
 *
 * 与 ai-models.cjs 同一套四验：存在 → 字节数 → sha256 → 清单版本。
 * 四个文件落在 userData/models（与 AI 组件同一目录，ORT 运行时可共用）：
 *   ort-wasm-simd-threaded.mjs/.wasm  —— ONNX Runtime Web 的 wasm 后端
 *   ocr-det.tar / ocr-rec.tar          —— PaddleOCR PP-OCRv5 mobile 检测/识别模型
 *
 * 为什么不把模型打进安装包：21.5MB 模型 + 14.9MB wasm 会直接破坏体积绿线；
 * 组件按需下载，下载完完全离线。OR 运行时不重复下载：AI 组件已下过同一份
 * ort-wasm-simd-threaded.* 时，四验会直接判定就位。
 */
'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const ai = require('./ai-models.cjs');

const SCHEME = 'pv-model';
const VERSION = 1;

const FILES = [
  {
    name: 'ort-wasm-simd-threaded.mjs',
    role: 'runtime',
    bytes: 24738,
    sha256: '30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3',
    sources: [
      'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.mjs',
      'https://unpkg.com/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.mjs'
    ]
  },
  {
    name: 'ort-wasm-simd-threaded.wasm',
    role: 'runtime',
    bytes: 14848852,
    sha256: '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d',
    sources: [
      'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm',
      'https://unpkg.com/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm'
    ]
  },
  {
    name: 'ocr-det.tar',
    role: 'model',
    bytes: 4843520,
    sha256: '781056046c9ed77a15c94681605db6a0f62317c2e9cce6931c71da2478d4bc30',
    sources: [
      'https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/PP-OCRv5_mobile_det_onnx_infer.tar'
    ]
  },
  {
    name: 'ocr-rec.tar',
    role: 'model',
    bytes: 16701440,
    sha256: 'f7e792bc836f36e7ef895ad47c426d75b0b75b1650caa6d63fe9418441ffba8c',
    sources: [
      'https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/PP-OCRv5_mobile_rec_onnx_infer.tar'
    ]
  }
];

const TOTAL_BYTES = FILES.reduce((n, f) => n + f.bytes, 0);

function modelDir(userData) {
  return path.join(userData, 'models');
}

function manifest() {
  return { version: VERSION, totalBytes: TOTAL_BYTES, files: FILES.map((f) => ({ ...f, sources: [...f.sources] })) };
}

async function checkAll(dir) {
  const files = [];
  for (const f of FILES) files.push(await ai.checkFile(dir, f));
  const bad = files.filter((r) => !r.ok);
  return {
    version: VERSION,
    dir,
    ready: bad.length === 0,
    totalBytes: TOTAL_BYTES,
    files,
    missing: bad.filter((r) => r.why === 'missing').map((r) => r.name),
    broken: bad.filter((r) => r.why !== 'missing').map((r) => `${r.name}:${r.why}`)
  };
}

/** 删掉本清单里已经没人认领的 .part；超过 7 天或比声明大也删。
 *  规则与 AI 组件同一份（ai.prunePartsOf），这里只换清单、没有 obsolete 名单。 */
function pruneParts(dir, opt) {
  return ai.prunePartsOf(dir, FILES, [], opt);
}

/** 只清 OCR 的两个模型 tar；ORT 运行时可能正在给 AI 抠图用，不能一起删。 */
async function clearAll(dir) {
  const names = ['ocr-det.tar', 'ocr-rec.tar'];
  const removed = [];
  for (const n of names) {
    try { await fsp.unlink(path.join(dir, n)); removed.push(n); } catch { /* 本来就没有 */ }
    try { await fsp.unlink(path.join(dir, `${n}.part`)); } catch { /* 本来就没有 */ }
  }
  return { removed, status: await checkAll(dir) };
}

async function download(dir, opt) {
  const r = await ai.downloadFiles(dir, FILES, opt || {});
  return { ...r, status: await checkAll(dir) };
}

module.exports = {
  SCHEME, VERSION, FILES, TOTAL_BYTES, modelDir, manifest,
  checkAll, pruneParts, clearAll, download
};
