/* AI 组件管理器（P1-30②）：清单、四验、下载、清理半截文件
 *
 * 为什么这个文件不 require('electron')：四验与下载是**可以脱离窗口跑**的，
 * 门禁里要用假目录把它判红判绿（改一位 sha、放一个 .part、断网）。带 electron 进来就跑不了。
 *
 * 一件事说三遍的背景：**安装包里一个字节都不放**。wasm 14.2MB + 模型 94MB 会直接破 285MB 绿线
 * （当前 284.8），所以组件全部落在 userData/models，装不上就降级到 autoMatte。
 *
 * 清单为什么写死在代码里、不读网络上的 manifest.json：
 *   sha256 是**安全边界**（我们要 eval 这份 JS、把这份 wasm 编译进渲染进程），
 *   不是「完整性提示」。从同一个 CDN 取清单等于让被投毒的那一端自己签名。
 *   所以清单跟着版本走，升级组件 = 改代码 = 走一次发布。
 */
'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEME = 'pv-model';
/** 清单版本。改了任何一个文件都必须 +1（缓存与「已就位」判断都看它）
 *  v4（2026-12-12）：模型 modnet(24.7MB) → BiRefNet-lite 512 fp16(93.9MiB)，
 *  组件总量 38.8MB → 108.2MiB。文件名变了，v3 的 modnet 不会被误判成就位。 */
const VERSION = 4;

/* 顺序即下载顺序：先小文件（出问题最早暴露），wasm 放中间，模型最后。
 * 四件缺一不可 —— 只给 .wasm 会在建会话时报
 * `no available backend found. ERR: [wasm] Failed to fetch dynamically imported module`，
 * 因为 1.31.1 把 Emscripten 胶水拆成了独立的 .mjs（2026-12-03 实测，见 docs/H 轮依据）。 */
const FILES = [
  {
    name: 'ort.wasm.min.js',
    role: 'lib',
    bytes: 53796,
    sha256: 'b8a78c408c40da65fdc8ba0846f7b2948e92a4c6d6b23cc8e4165e428ad95443',
    sources: [
      'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.wasm.min.js',
      'https://unpkg.com/onnxruntime-web@1.31.1/dist/ort.wasm.min.js'
    ]
  },
  {
    name: 'ort-wasm-simd-threaded.mjs',
    role: 'glue',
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
    name: 'birefnet-lite-512-fp16.onnx',
    role: 'model',
    bytes: 98484532,
    sha256: 'eff9216bb2f9d3f023d9c2b7196845a7485739ab1f231593633e4d2344ffc516',
    sources: [
      'https://hf-mirror.com/studioludens/birefnet-lite-512/resolve/main/onnx/model_fp16.onnx',
      'https://huggingface.co/studioludens/birefnet-lite-512/resolve/main/onnx/model_fp16.onnx'
    ]
  }
];

/** 上一版清单里有、这一版没有的模型。v4 起 modnet 不再被引擎加载；
 *  先留在目录里当回滚副本，确认 BiRefNet 稳定后再由维护脚本清掉（不在这里自动删）。 */
const OBSOLETE = ['u2netp.onnx'];

const TOTAL_BYTES = FILES.reduce((n, f) => n + f.bytes, 0);

/** 组件目录：userData/models。**不跟便携目录走** —— 19MB 塞进 U 盘目录是用户没同意的写入。 */
function modelDir(userData) {
  return path.join(userData, 'models');
}

function manifest() {
  return { version: VERSION, totalBytes: TOTAL_BYTES, files: FILES.map((f) => ({ ...f, sources: [...f.sources] })) };
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const st = fs.createReadStream(file);
    st.on('error', reject);
    st.on('data', (b) => h.update(b));
    st.on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * 单个文件的三验：存在 → 字节数 → sha256。
 * 为什么字节数不跳过直接算 sha：14.8MB 的 sha 要 30–60ms，而 stat 是 0.1ms。
 * 用户每次开程序都要过一遍，能省的那一步要省；但**省掉的步不能变成判据的漏洞** ——
 * 所以字节数对不上直接判错，不去算 hash。
 */
/** 进程内 sha256 缓存：key = 绝对路径，值 = { size, mtimeMs, sha }。
 *  BiRefNet 一个文件就 93.9MB，冷启动/每次开面板都现算要 0.6–2s（杀软在场更久）。
 *  命中要求 size 与 mtimeMs 都相等；只活在本次进程内，重启必重算。 */
const shaCache = new Map();
async function shaOfCached(file, st) {
  const hit = shaCache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.sha;
  const sha = await sha256(file);
  shaCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, sha });
  return sha;
}

async function checkFile(dir, f) {
  const file = path.join(dir, f.name);
  let st = null;
  try { st = await fsp.stat(file); } catch { /* 不存在 */ }
  if (!st || !st.isFile()) return { name: f.name, ok: false, why: 'missing', bytes: 0, want: f.bytes };
  if (st.size !== f.bytes) return { name: f.name, ok: false, why: 'size', bytes: st.size, want: f.bytes };
  const got = await shaOfCached(file, st);
  if (got !== f.sha256) return { name: f.name, ok: false, why: 'sha', bytes: st.size, want: f.bytes, sha: got };
  return { name: f.name, ok: true, why: '', bytes: st.size, want: f.bytes };
}

/** 四件全过才算「就位」。任何一件不过都当没装（不做「缺模型先用着」的半套）。
 *  分成 checkFiles(dir, list)：判据要用小文件造现场，不能只认这份真实清单。 */
async function checkFiles(dir, list) {
  const files = [];
  for (const f of list) files.push(await checkFile(dir, f));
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

async function checkAll(dir) { return checkFiles(dir, FILES); }

/** 启动时清理「没用的」.part —— **有效的小半截不再删**（M2 起支持续传）：
 *   · 不在清单里的（旧版本/改过名的）→ 删
 *   · 比自己声明的字节数还大 → 删（那种文件靠 Range 修不好）
 *   · 超过 7 天没动过 → 删（磁盘不是免费仓库）
 *  为什么不再「一启动就全删」：376 秒下到 90% 被关掉一次，全删等于让用户重来。
 *  代价是目录里可能留一个孤零零的 .part，所以给它一个过期时间。 */
function pruneParts(dir, opt) { return prunePartsOf(dir, FILES, OBSOLETE, opt); }

/** 通用版：ocr-models 用同一套规则清自己那份清单（obsolete 传空数组）。
 *  为什么抽出来：这段「按清单判 .part 该不该留」的规则必须只有一份 ——
 *  抄第二份就会出现「AI 组件清得对、OCR 组件越清越乱」这种只在半夜出现的 bug。 */
function prunePartsOf(dir, list, obsolete, opt) {
  const maxAge = Number((opt && opt.maxAgeMs) || 7 * 86400000);
  let n = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      /* 换模型后上一版的成品：整份删掉（不是 .part，续传逻辑管不着它） */
      if (obsolete.includes(name)) {
        try { fs.unlinkSync(path.join(dir, name)); n++; } catch { /* 占用中就算了，下次启动再删 */ }
        continue;
      }
      if (!name.endsWith('.part')) continue;
      const f = list.find((x) => name === `${x.name}.part`);
      let kill = !f;
      if (f) {
        try {
          const st = fs.statSync(path.join(dir, name));
          if (st.size > f.bytes) kill = true;
          else if (Date.now() - st.mtimeMs > maxAge) kill = true;
        } catch { kill = true; }
      }
      if (kill) { try { fs.unlinkSync(path.join(dir, name)); n++; } catch { /* 占用中就算了 */ } }
    }
  } catch { /* 目录不存在 */ }
  return n;
}

class DownloadError extends Error {
  constructor(kind, msg) { super(msg); this.kind = kind; }
}

/** 卡死判定：多久没有收到任何字节就算这条连接死了。
 *  为什么必须有：`reader.read()` 在 TCP 半开时**可以永远不返回** —— 没有这个计时器，
 *  一次掉线就是「永远卡在 87%」，而用户唯一能做的是杀进程。
 *  8 秒的依据：慢网实测（P1-92）0.05MB/s 下块间隔约 200ms，8 秒收不到一个块只能是死了。 */
const STALL_MS = Math.max(200, Number(process.env.PV_DL_STALL_MS || 8000));
/** 同一条源再续一次的资格：这次至少真进了 64KB。
 *  一次就断在 0 字节，说明这条源不可用，再试只是多等一个 8 秒。 */
const RESUME_MIN = 64 * 1024;

const sizeOf = async (file) => {
  try { const st = await fsp.stat(file); return st.isFile() ? st.size : 0; } catch { return 0; }
};
const rmQuiet = async (file) => { try { await fsp.unlink(file); } catch { /* 本来就没有 */ } };

/** 已经落盘那一段的 hash：续传时不能只算新字节，否则 sha 永远是错的 */
async function hashUpTo(file, upto) {
  const h = crypto.createHash('sha256');
  if (!upto) return h;
  const st = fs.createReadStream(file, { start: 0, end: upto - 1 });
  for await (const b of st) h.update(b);
  return h;
}

/**
 * 一条流 → 文件，边写边算 hash。
 * opt.from > 0 时走 Range 续传：`Range: bytes=N-` + 只接受 206，且 Content-Range 的起点必须等于 N；
 * 服务器回 200（不认 Range）就抛 `range`，由调用方删掉半截重来 —— **绝不在 200 的响应后面追加**，
 * 那会拼出一个字节数对、内容错的成品。
 * 错误分四类：cancel / stall / range / net，调用方据此决定「留半截」还是「删了重来」。
 */
async function streamTo(fetchImpl, url, dest, onBytes, signal, opt) {
  const o = opt || {};
  const from = Math.max(0, Number(o.from) || 0);
  const host = new URL(url).host;
  const cc = new AbortController();
  let stalled = false;
  let cancelled = false;
  const onAbort = () => { cancelled = true; try { cc.abort(); } catch { /* 已结束 */ } };
  if (signal) {
    if (signal.aborted) throw new DownloadError('cancel', '已取消');
    signal.addEventListener('abort', onAbort, { once: true });
  }
  let lastByte = Date.now();
  const wd = setInterval(() => {
    if (Date.now() - lastByte >= STALL_MS) { stalled = true; try { cc.abort(); } catch { /* 已结束 */ } }
  }, Math.min(250, Math.max(50, Math.floor(STALL_MS / 4))));

  const cleanup = () => {
    clearInterval(wd);
    if (signal) { try { signal.removeEventListener('abort', onAbort); } catch { /* 忽略 */ } }
  };

  let res;
  try {
    res = await fetchImpl(url, {
      signal: cc.signal,
      redirect: 'follow',
      headers: from > 0 ? { Range: `bytes=${from}-` } : undefined
    });
  } catch (e) {
    cleanup();
    if (cancelled) throw new DownloadError('cancel', '已取消');
    if (stalled) throw new DownloadError('stall', `${host} 连接后 ${Math.round(STALL_MS / 1000)}s 没有数据`);
    throw new DownloadError('net', `连不上 ${host}：${(e && e.message) || e}`);
  }

  const fail = (kind, msg, cap) => { cleanup(); throw new DownloadError(kind, msg, cap); };
  if (!res.ok) fail('http', `${host} 返回 ${res.status}`);
  if (!res.body) fail('http', `${host} 没有响应体`);

  if (from > 0) {
    if (res.status !== 206) fail('range', `${host} 不认续传（回 ${res.status}），只能从头下`);
    const cr = String(res.headers.get('content-range') || '');
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(cr);
    if (!m || Number(m[1]) !== from) fail('range', `${host} 续传起点不对（${cr || '没有 Content-Range'}）`);
  }

  /* 半截的 hash 先算出来再接新字节；只有 from 段真的等于 N 才会走到这里 */
  let h;
  try { h = await hashUpTo(dest, from); }
  catch (e) { fail('range', `读不了半截文件：${(e && e.message) || e}`); }

  const out = fs.createWriteStream(dest, { flags: from > 0 ? 'a' : 'w' });
  let got = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (cancelled) throw new DownloadError('cancel', '已取消');
      lastByte = Date.now();
      got += value.byteLength;
      h.update(value);
      if (!out.write(value)) await new Promise((r) => out.once('drain', r));
      if (onBytes) onBytes(from + got);
    }
  } catch (e) {
    /* 先把已经写进去的**冲干净**再抛：续传的起点就是靠这个字节数算的，
       残留的缓冲没落盘会让下次 Range 从错的位置开始。 */
    await new Promise((r) => out.end(r));
    cleanup();
    if (e instanceof DownloadError) throw e;
    if (cancelled) throw new DownloadError('cancel', '已取消');
    if (stalled) throw new DownloadError('stall', `${host} 传了 ${((from + got) / 1048576).toFixed(1)}MB 后 ${Math.round(STALL_MS / 1000)}s 没有新数据`);
    throw new DownloadError('net', `下载中断：${(e && e.message) || e}`);
  }
  await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
  cleanup();
  return { bytes: from + got, from, sha: h.digest('hex') };
}

/**
 * 下载清单里缺的那些文件。已就位的跳过（重跑不清空已下好的）。
 *
 * 每个文件：源按顺序试；同一个源只在「这次真进了 64KB」时用 Range 再续一次 ——
 * 断在半路（Stall/对端关连接）是续传最值钱的场景，而「连都连不上」再试只是多等。
 * sha 不对/续传被拒 → 删半截、换源，不覆盖已改名的成品。
 */
async function downloadFiles(dir, list, opt) {
  const { fetchImpl = fetch, onProgress = () => {}, signal } = opt || {};
  await fsp.mkdir(dir, { recursive: true });
  const before = await checkFiles(dir, list);
  const plan = list.filter((f) => {
    const r = before.files.find((x) => x.name === f.name);
    return !r || !r.ok;
  });
  if (!plan.length) return { ok: true, skipped: true, status: before };

  const done = [];
  let resumed = 0;
  let tries = 0;
  for (let i = 0; i < plan.length; i++) {
    const f = plan[i];
    const dest = path.join(dir, f.name);
    const part = dest + '.part';
    let partBytes = await sizeOf(part);
    if (partBytes > f.bytes) { await rmQuiet(part); partBytes = 0; }
    let last = null;
    let ok = false;
    for (let k = 0; k < f.sources.length && !ok; k++) {
      const url = f.sources[k];
      /* 同一条源最多三次：①从头 ②断了续 ③「不认 Range」时退回从头。
         第三条不是浪费：有的 CDN 对 Range 回 200 但内容是对的，删了半截重下就能成。 */
      for (let a = 0; a < 3 && !ok; a++) {
        tries++;
        const from = partBytes;
        if (from > 0) {
          resumed++;
          onProgress({ phase: 'resume', name: f.name, idx: i, count: plan.length, src: url, got: from, total: f.bytes });
        }
        try {
          onProgress({ phase: 'start', name: f.name, idx: i, count: plan.length, src: url, got: from, total: f.bytes });
          const r = await streamTo(fetchImpl, url, part, (got) => {
            onProgress({ phase: 'bytes', name: f.name, idx: i, count: plan.length, src: url, got, total: f.bytes });
          }, signal, { from });
          if (r.bytes !== f.bytes) throw new DownloadError('size', `字节数不对：${r.bytes} ≠ ${f.bytes}`);
          if (r.sha !== f.sha256) throw new DownloadError('hash', '校验和不符（可能被代理改写）');
          await fsp.rename(part, dest);   /* 同盘 rename 是原子的：改名成功即「成品」 */
          ok = true;
          done.push(f.name);
        } catch (e) {
          last = e;
          if (e && e.kind === 'cancel') {
            return { ok: false, kind: 'cancel', err: '已取消（已下的部分保留，下次接着下）', status: await checkFiles(dir, list) };
          }
          const nowBytes = await sizeOf(part);
          /* 校验和不符 / 不认续传：半截不可信，删掉；其余（stall/net/size）留着当续传起点 */
          if (e && (e.kind === 'hash' || e.kind === 'range')) { await rmQuiet(part); partBytes = 0; }
          else partBytes = nowBytes;
          onProgress({
            phase: 'retry', name: f.name, idx: i, count: plan.length, src: url,
            got: partBytes, total: f.bytes, err: String((e && e.message) || e)
          });
          /* 这次一个块都没多进（或半截被删了）→ 换源，别在死源上再等一个超时。
             「不认续传」例外：半截刚删干净，下一条就是从头下，值得在同一条源上再试一次。 */
          if (e && e.kind === 'range') continue;
          if (nowBytes - from < RESUME_MIN) break;
        }
      }
    }
    if (!ok) {
      const err = last || new DownloadError('net', '没有可用下载源');
      return {
        ok: false, kind: err.kind || 'net', err: String(err.message || err),
        resumed, tries, status: await checkFiles(dir, list)
      };
    }
  }
  const status = await checkFiles(dir, list);
  return {
    ok: status.ready, kind: status.ready ? '' : 'verify', err: status.ready ? '' : '下载完成但校验未通过',
    done, resumed, tries, status
  };
}

/** 真实清单的入口（判据用 downloadFiles 造小文件现场） */
async function download(dir, opt) { return downloadFiles(dir, FILES, opt); }

/** 删除组件（设置里的「清除」）。只删清单里的四个 + 它们的 .part，不删目录（用户可能自己放了东西） */
async function clearAll(dir) {
  const names = FILES.map((f) => f.name);
  const removed = [];
  for (const n of names) {
    try { await fsp.unlink(path.join(dir, n)); removed.push(n); } catch { /* 本来就没有 */ }
    await rmQuiet(path.join(dir, `${n}.part`));
  }
  pruneParts(dir);
  return { removed, status: await checkAll(dir) };
}

module.exports = {
  SCHEME, VERSION, FILES, OBSOLETE, TOTAL_BYTES, STALL_MS,
  modelDir, manifest, sha256, checkFile, checkFiles, checkAll, pruneParts, prunePartsOf,
  download, downloadFiles, streamTo, clearAll, DownloadError
};
