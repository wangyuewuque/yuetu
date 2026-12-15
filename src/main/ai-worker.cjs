/* ai-worker：BiRefNet-lite 的独立推理进程（Electron utilityProcess）
 *
 * 这个进程只做四件事：加载 ORT Web 的 Node 构建、建会话、把 512 RGBA
 * 预处理成 NCHW、跑一次模型并返回 sigmoid 后的 alpha。
 * **不做画布、不做蒙版回拉、不做脊线判据** —— 那些留在渲染层，
 * 这样主窗口不需要加载 ONNX Runtime，也不需要把 2.3GB 的会话挂在 DOM 进程里。
 *
 * 输入：{ t:'run', px: Uint8ClampedArray(512*512*4) }
 * 输出：{ t:'ack', id, alpha: Float32Array(512*512), ms, rssMb, threads }
 *
 * wasm 的两个文件（ort-wasm-simd-threaded.mjs/.wasm）由主进程从 aiModelDir 传入；
 * 模型路径也由主进程按清单算好，渲染层没有路径能力。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const ort = require('onnxruntime-web');

const send = (m) => {
  try { process.send(m); } catch { /* 父进程已退出 */ }
};
const SIDE = 512;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

let sess = null;
let threads = 0;
let modelPath = '';
let wasmDir = '';
let createMs = 0;

async function init(msg) {
  modelPath = msg.modelPath || '';
  wasmDir = msg.wasmDir || '';
  if (!modelPath || !wasmDir) throw new Error('ai-model-path-missing');
  const wasmFile = path.join(wasmDir, 'ort-wasm-simd-threaded.wasm');
  if (!fs.existsSync(modelPath)) throw new Error('model-missing');
  if (!fs.existsSync(wasmFile)) throw new Error('ort-wasm-missing');

  ort.env.wasm.wasmPaths = pathToFileURL(wasmDir + path.sep).href;
  ort.env.wasm.wasmBinary = fs.readFileSync(wasmFile);
  ort.env.wasm.proxy = false;
  ort.env.logLevel = 'error';

  const opt = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  const t0 = Date.now();
  /* Electron 的 child_process.fork + ELECTRON_RUN_AS_NODE 里 wasm pthread 池正常；
     反倒是 utilityProcess 的 pthread 会在 sess.run 里挂住（2026-12-13 实测）。
     4 线程是  产品实测 3.6s 的那条路；建会话失败才退回 1 线程。 */
  try {
    ort.env.wasm.numThreads = 4;
    sess = await ort.InferenceSession.create(modelPath, opt);
    threads = 4;
  } catch (e) {
    ort.env.wasm.numThreads = 1;
    sess = await ort.InferenceSession.create(modelPath, opt);
    threads = 1;
  }
  createMs = Date.now() - t0;
  return {
    ok: true,
    pid: process.pid,
    createMs,
    threads,
    rssMb: Math.round(process.memoryUsage().rss / 1048576 * 10) / 10,
    model: path.basename(modelPath)
  };
}

async function run(msg) {
  if (!sess) throw new Error('not-initialized');
  /* IPC 走 JSON：1MB RGBA 以 base64 传，避免 Buffer 被序列化成对象。 */
  const px = Buffer.from(msg.pxB64 || '', 'base64');
  if (px.length !== SIDE * SIDE * 4) throw new Error('bad-input');
  const plane = SIDE * SIDE;
  const arr = new Float32Array(plane * 3);
  for (let d = 0, s = 0; d < plane; d++, s += 4) {
    arr[d] = (px[s] / 255 - MEAN[0]) / STD[0];
    arr[plane + d] = (px[s + 1] / 255 - MEAN[1]) / STD[1];
    arr[plane * 2 + d] = (px[s + 2] / 255 - MEAN[2]) / STD[2];
  }
  const t0 = Date.now();
  const feed = { [sess.inputNames[0]]: new ort.Tensor('float32', arr, [1, 3, SIDE, SIDE]) };
  const out = await sess.run(feed);
  const key = sess.outputNames.includes('output_image') ? 'output_image' : sess.outputNames[0];
  const o = out[key];
  if (!o || !o.data || o.data.length !== plane) throw new Error('bad-output');
  const alpha = new Float32Array(plane);
  for (let i = 0; i < plane; i++) {
    const z = o.data[i];
    /* BiRefNet 输出 logits，sigmoid 后才是 alpha；不做 min-max 归一化。 */
    alpha[i] = z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z));
  }
  return {
    ok: true,
    alphaB64: Buffer.from(alpha.buffer, alpha.byteOffset, alpha.byteLength).toString('base64'),
    ms: Date.now() - t0,
    rssMb: Math.round(process.memoryUsage().rss / 1048576 * 10) / 10,
    threads
  };
}

async function shutdown() {
  if (sess && typeof sess.release === 'function') {
    try { await sess.release(); } catch { /* 忽略 */ }
  }
  sess = null;
  setTimeout(() => process.exit(0), 20);
  return { ok: true, pid: process.pid };
}

const handlers = {
  init,
  run,
  shutdown,
  ping: () => ({ ok: true, pong: true, pid: process.pid }),
  stat: () => ({
    ok: true,
    pid: process.pid,
    threads,
    createMs,
    model: path.basename(modelPath || ''),
    rssMb: Math.round(process.memoryUsage().rss / 1048576 * 10) / 10,
    uptimeMs: Math.round(process.uptime() * 1000)
  })
};

process.on('message', async (ev) => {
  const msg = (ev && ev.data) || ev;
  if (!msg || !msg.t) return;
  const h = handlers[msg.t];
  if (!h) {
    send({ t: 'ack', id: msg.id, error: 'unknown:' + msg.t });
    return;
  }
  try {
    const res = await h(msg);
    send(Object.assign({ t: 'ack', id: msg.id }, res));
  } catch (e) {
    send({ t: 'ack', id: msg.id, error: String((e && e.message) || e) });
  }
});

send({ t: 'ready', pid: process.pid });
