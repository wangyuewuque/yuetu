/* Real-ESRGAN 超分组件
 *
 * 与 AI 抠图组件同一套规矩：**安装包里一个字节都不放**。exe + dll + 模型约 40MB，
 * 放进安装包会把体积顶上去；模型放 userData/models/realesrgan，下载后四验。
 *
 * 为什么不是 ONNX：Real-ESRGAN 的 ncnn-vulkan 版是官方 Windows 便携包，
 * 直接调 exe 就能用 GPU；转 ONNX 再引 onnxruntime-node 反而多 100MB 运行时，
 * 且 Vulkan 后端在 2060 上实测 960→3840 约 10s，够用。
 *
 * 为什么下载 zip 再解压：GitHub release 只提供 zip；单个文件的 raw 链接不稳定。
 * 解压只调 Windows 自带 PowerShell Expand-Archive，不引第三方 zip 库（包体 + 许可都省）。
 */
'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { streamTo, sha256 } = require('./ai-models.cjs');

const VERSION = 1;
const DIR_NAME = 'realesrgan';
const ZIP_NAME = 'realesrgan-ncnn-vulkan-windows.zip';
const ZIP_BYTES = 45474481;
const ZIP_SHA = 'abc02804e17982a3be33675e4d471e91ea374e65b70167abc09e31acb412802d';
const SOURCES = [
  'https://ghfast.top/https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip',
  'https://gh-proxy.com/https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip',
  'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip'
];

/* 最终目录结构（exe 的 cwd 就是 dir，模型必须在 dir/models 下）：
 *   dir/realesrgan-ncnn-vulkan.exe
 *   dir/vcomp140.dll
 *   dir/models/realesrgan-x4plus.param
 *   dir/models/realesrgan-x4plus.bin
 */
const FILES = [
  { name: 'realesrgan-ncnn-vulkan.exe', bytes: 6161408, sha256: '07e49f7cbb4ede01ae4dd4c399d3a7e5846e3d2085c3128eff881e55cb7b1a0c', from: 'realesrgan-ncnn-vulkan.exe' },
  { name: 'vcomp140.dll', bytes: 182704, sha256: '8f72ef2e483465444b2059fc6744d6cb22cd8d8a27f6fa56befd2a42dcd0f78b', from: 'vcomp140.dll' },
  { name: 'models/realesrgan-x4plus.param', bytes: 116029, sha256: '35330ececcea33b6c397a72548e788d5d53becee4734c50b7fada36e89f10a86', from: 'models/realesrgan-x4plus.param' },
  { name: 'models/realesrgan-x4plus.bin', bytes: 33424520, sha256: '713ee713b0353afaa27976f0563a64a5043bd70b9bd8936c2e26e25ebcdbcddf', from: 'models/realesrgan-x4plus.bin' }
];
const TOTAL_BYTES = FILES.reduce((n, f) => n + f.bytes, 0);

function dirOf(userData) { return path.join(userData, 'models', DIR_NAME); }

/* 进程内 sha256 缓存：key = 绝对路径，值 = { size, mtimeMs, sha }。
 * 为什么要有：upscale:status 每开一次导出面板就问一次，四验里 33MB 的 bin 要现算 sha256，
 * E 盘机械盘/杀软在场时 1–2s —— 用户看到的就是「校验有点慢」，而且这个数一秒都没变过。
 * 安全性：命中要求 size 与 mtimeMs **都** 相等；缓存只活在本次进程内，重启必重算。
 * 这不是把校验省掉，是把「同一个文件同一份 mtime 反复算同一件事」省掉。 */
const shaCache = new Map();
async function shaOfCached(file, st) {
  const hit = shaCache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.sha;
  const sha = await sha256(file);
  shaCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, sha });
  return sha;
}

async function checkOne(dir, f) {
  const file = path.join(dir, f.name);
  let st = null;
  try { st = await fsp.stat(file); } catch { /* missing */ }
  if (!st || !st.isFile()) return { name: f.name, ok: false, why: 'missing', bytes: 0, want: f.bytes };
  if (st.size !== f.bytes) return { name: f.name, ok: false, why: 'size', bytes: st.size, want: f.bytes };
  const got = await shaOfCached(file, st);
  if (got !== f.sha256) return { name: f.name, ok: false, why: 'sha', bytes: st.size, want: f.bytes, sha: got };
  return { name: f.name, ok: true, why: '', bytes: st.size, want: f.bytes };
}

async function checkAll(dir) {
  const files = [];
  for (const f of FILES) files.push(await checkOne(dir, f));
  const bad = files.filter((x) => !x.ok);
  return {
    version: VERSION,
    dir,
    ready: bad.length === 0,
    totalBytes: TOTAL_BYTES,
    files,
    missing: bad.filter((x) => x.why === 'missing').map((x) => x.name),
    broken: bad.filter((x) => x.why !== 'missing').map((x) => `${x.name}:${x.why}`)
  };
}

const sizeOf = async (p) => { try { const st = await fsp.stat(p); return st.isFile() ? st.size : 0; } catch { return 0; } };

function psQuote(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }

/** 源竞速：并发发一个 2 字节的 Range 探测，把「真正给了字节」的源按快慢排到前面。
 *  为什么：实测（2026-12-15，本机）三份组件里 jsdelivr/hf-mirror 那条链下 108MB 用 51s
 *  （≈2.1MB/s），而 ghfast.top 下这个 45MB 包用了 117s（≈0.39MB/s）。串行试源的毛病是
 *  「慢但通」的源不会触发换源，用户只能干等 —— 所以先挑一条快的再整包下。
 *  兜底：探测全失败（离线/代理不认 Range）就返回原顺序，后面的逻辑一个字都不用变。
 *  探测只读 1 个字节，代价可忽略。 */
async function raceSources(fetchImpl, urls, signal, timeoutMs) {
  const t = Math.max(800, Number(timeoutMs) || 3500);
  const probe = (url) => new Promise((resolve) => {
    const ac = new AbortController();
    const done = (v) => {
      clearTimeout(timer);
      if (signal) { try { signal.removeEventListener('abort', onMain); } catch { /* 已结束 */ } }
      resolve(v);
    };
    const onMain = () => { try { ac.abort(); } catch { /* 已结束 */ } done(null); };
    const timer = setTimeout(() => { try { ac.abort(); } catch { /* 已结束 */ } done(null); }, t);
    if (signal) {
      if (signal.aborted) { done(null); return; }
      signal.addEventListener('abort', onMain, { once: true });
    }
    const t0 = Date.now();
    fetchImpl(url, { signal: ac.signal, redirect: 'follow', headers: { Range: 'bytes=0-1' } })
      .then(async (r) => {
        if (!r.ok) throw new Error(`http ${r.status}`);
        if (!r.body || !r.body.getReader) throw new Error('没有响应体');
        const rd = r.body.getReader();
        const one = await rd.read();
        try { rd.releaseLock(); } catch { /* 已释放 */ }
        if (one.done && !one.value) throw new Error('空响应');
        done({ url, ms: Date.now() - t0 });
      })
      .catch(() => done(null));
  });
  const hits = (await Promise.all(urls.map(probe))).filter(Boolean).sort((a, b) => a.ms - b.ms);
  if (!hits.length) return urls.slice();
  const fast = hits.map((h) => h.url);
  return [...fast, ...urls.filter((u) => !fast.includes(u))];
}

function expandZip(zip, dest) {
  const script = `$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath ${psQuote(zip)} -DestinationPath ${psQuote(dest)} -Force`;
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) reject(new Error(String(stderr || err.message || err)));
        else resolve(String(stdout || ''));
      });
  });
}

/**
 * 下载并解压。已就位直接返回；半截 zip 支持续传。
 * onProgress: {phase:'start'|'bytes'|'extract'|'verify', got, total}
 */
async function download(userData, opt) {
  const { fetchImpl = fetch, onProgress = () => {}, signal } = opt || {};
  const dir = dirOf(userData);
  await fsp.mkdir(path.join(dir, 'models'), { recursive: true });
  const before = await checkAll(dir);
  if (before.ready) return { ok: true, skipped: true, status: before };

  const zip = path.join(dir, ZIP_NAME);
  const part = zip + '.part';
  let have = await sizeOf(zip);
  if (have === ZIP_BYTES) {
    const got = await sha256(zip);
    if (got === ZIP_SHA) {
      /* 已经下好、只是没解压（上次解压失败） */
    } else {
      await fsp.unlink(zip).catch(() => {});
      have = 0;
    }
  } else if (have > 0) {
    /* 校验半截不可能，按 part 续传；成品 zip 不完整就删掉 */
    await fsp.unlink(zip).catch(() => {});
    have = 0;
  }
  if (!(await sizeOf(zip))) {
    let from = await sizeOf(part);
    if (from > ZIP_BYTES) { await fsp.unlink(part).catch(() => {}); from = 0; }
    let lastErr = null;
    let ok = false;
    /* 先竞速排序：把「真给字节且最快」的源放前面。探测失败就还是原顺序。 */
    const order = await raceSources(fetchImpl, SOURCES, signal, 3500).catch(() => SOURCES.slice());
    for (const url of order) {
      for (let attempt = 0; attempt < 2 && !ok; attempt++) {
        const before = from;
        try {
          onProgress({ phase: 'start', got: from, total: ZIP_BYTES, src: url });
          const r = await streamTo(fetchImpl, url, part, (got) => {
            onProgress({ phase: 'bytes', got, total: ZIP_BYTES, src: url });
          }, signal, { from });
          if (r.bytes !== ZIP_BYTES) throw new Error(`字节数不对：${r.bytes} ≠ ${ZIP_BYTES}`);
          if (r.sha !== ZIP_SHA) throw new Error('校验和不符（可能被代理改写）');
          await fsp.rename(part, zip);
          ok = true;
        } catch (e) {
          lastErr = e;
          if (e && (e.kind === 'cancel' || /取消/.test(String(e.message)))) {
            return { ok: false, kind: 'cancel', err: '已取消（已下的部分保留，下次接着下）', status: await checkAll(dir) };
          }
          const now = await sizeOf(part);
          if (e && (e.kind === 'hash' || e.kind === 'range')) { await fsp.unlink(part).catch(() => {}); from = 0; }
          else from = now;
          onProgress({ phase: 'retry', got: from, total: ZIP_BYTES, src: url, err: String((e && e.message) || e) });
          /* 本轮一个字节都没多出来：换源。hash/range 已经清空重来，不能按「没进展」退出。 */
          if (!(e && (e.kind === 'hash' || e.kind === 'range')) && now <= before) break;
        }
      }
    }
    if (!ok) {
      const err = lastErr || new Error('没有可用下载源');
      return { ok: false, kind: err.kind || 'net', err: String(err.message || err), status: await checkAll(dir) };
    }
  }

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pv-esrgan-'));
  try {
    onProgress({ phase: 'extract', got: 0, total: ZIP_BYTES });
    await expandZip(zip, tmp);
    for (const f of FILES) {
      const src = path.join(tmp, f.from);
      const dst = path.join(dir, f.name);
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      await fsp.copyFile(src, dst + '.part');
      const st = await fsp.stat(dst + '.part');
      const got = await sha256(dst + '.part');
      if (st.size !== f.bytes || got !== f.sha256) {
        await fsp.unlink(dst + '.part').catch(() => {});
        throw new Error(`解压出的 ${f.name} 校验失败`);
      }
      await fsp.rename(dst + '.part', dst);
    }
    onProgress({ phase: 'verify', got: ZIP_BYTES, total: ZIP_BYTES });
    const st = await checkAll(dir);
    if (st.ready) await fsp.unlink(zip).catch(() => {});
    return { ok: st.ready, kind: st.ready ? '' : 'verify', err: st.ready ? '' : '解压完成但四验未通过', status: st };
  } catch (e) {
    return { ok: false, kind: 'extract', err: String((e && e.message) || e), status: await checkAll(dir) };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 临时目录，删不掉留给系统 */ }
  }
}

/** 跑一张。input/output 都是绝对路径；成功返回 {ok, ms, stderr}。 */
function run(input, output, scale, opt) {
  const dir = (opt && opt.dir) || '';
  const exe = path.join(dir, 'realesrgan-ncnn-vulkan.exe');
  const s = Math.max(2, Math.min(4, Math.round(Number(scale) || 4)));
  return new Promise((resolve) => {
    const t0 = Date.now();
    execFile(exe, ['-i', input, '-o', output, '-n', 'realesrgan-x4plus', '-s', String(s), '-f', 'png'], {
      cwd: dir,
      windowsHide: true,
      timeout: Number((opt && opt.timeoutMs) || 180000),
      maxBuffer: 8 * 1024 * 1024
    }, (err, stdout, stderr) => {
      if (err) { resolve({ ok: false, ms: Date.now() - t0, error: String(stderr || err.message || err), stderr: String(stderr || '') }); return; }
      let bytes = 0;
      try { bytes = fs.statSync(output).size; } catch { bytes = 0; }
      if (!bytes) {
        resolve({ ok: false, ms: Date.now() - t0, error: '没有生成输出文件（exe 退出码为 0，但输出不存在）', stderr: String(stderr || '') });
        return;
      }
      resolve({ ok: true, ms: Date.now() - t0, bytes, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

module.exports = {
  VERSION, DIR_NAME, ZIP_NAME, ZIP_BYTES, ZIP_SHA, SOURCES, FILES, TOTAL_BYTES,
  dirOf, checkAll, download, run, raceSources
};
