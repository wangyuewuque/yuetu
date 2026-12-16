'use strict';

/* 自动更新（2026-12-16 用户第 5 条）
 *
 * 为什么不直接上 electron-updater：
 *   ① 安装包是**自签证书**（CN=望月无缺），electron-updater 在 Windows 上会做
 *      publisherName 校验，自签根不被信任时的表现是「下载完静默失败」，排查成本比自写高；
 *   ② 本项目只发一个 NSIS 安装包，不需要差分、多平台、预发布通道；
 *   ③ 自写这一层只有「查一次 GitHub、下一个文件、起安装包」三件事，行为完全可见。
 *
 * 这一层只做三件事，UI 与权限全在主进程/渲染层：
 *   latest()   读 GitHub Releases 最新一条，挑出 *-x64.exe
 *   download() 流式下载到 <dest>.part → 改名（不落半截成品）
 *   compare()  三段式版本比较（1.0.10 > 1.0.9，不能按字符串比）
 */

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { streamTo } = require('./ai-models.cjs');

const OWNER = 'wangyuewuque';
const REPO = 'yuetu';
const API = `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`;

/* 2026-12-16（R56-2）下载源：镜像优先、直连兜底。
 *
 * 为什么改：首版只连 browser_download_url，实机 1.0.0 点「下载并安装」时
 *   release-assets.githubusercontent.com 只有 ~3.6KB/s（curl 实测 40s 146KB），
 *   91MB 要 7 小时 —— 8 秒卡死判据一到就报「超过 8 秒没有新数据」。
 *   浏览器里同样下不动（用户早先原话「浏览器下不下来，太慢了」）。
 *   同文件三个镜像实测 1MB 探测：ghfast.top 310KB/s、gh-proxy.org 361KB/s、gh-proxy.com 142KB/s。
 * 规矩与 Real-ESRGAN / AI 组件一致：先并发探测谁真给字节、按快慢排，再一条条试；
 *   镜像不可信，下完按 api.github.com 给的 sha256 digest 校验（digest 不在镜像链上）。 */
const MIRRORS = [
  'https://ghfast.top/',
  'https://gh-proxy.org/',
  'https://gh-proxy.com/'
];

/** 候选下载地址：只有 GitHub 域名的 url 才套镜像；其它（本地测试服务器等）只用原地址。
 *  PV_UP_SOURCES 可强制覆盖（逗号分隔），只给测试与排障用。 */
function sources(url) {
  const u = String(url || '');
  const env = String(process.env.PV_UP_SOURCES || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (env.length) return env;
  if (/^https:\/\/github\.com\//i.test(u)) return [...MIRRORS.map((m) => m + u), u];
  return [u];
}

/** 源竞速：并发发 Range 1 字节探测，真给字节的按快慢排前面；全失败保留原顺序 */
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
const UA = 'YueTu-Updater/1.0 (+https://github.com/wangyuewuque/yuetu)';

/** 三段式：内核.大版本.小版本。缺位按 0 补；非数字段落按 0（宁可放行一次检查，也不要抛） */
function parseVer(s) {
  const m = String(s || '').replace(/^v/i, '').split(/[.+-]/);
  const n = (i) => {
    const v = parseInt(String(m[i] || '0').replace(/\D.*$/, ''), 10);
    return Number.isFinite(v) ? v : 0;
  };
  return [n(0), n(1), n(2)];
}

/** latest 比 current 新 → 正数。只在「严格更新」时才提示，相等与更旧都返回 0/负 */
function compare(latest, current) {
  const a = parseVer(latest);
  const b = parseVer(current);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

class UpdateError extends Error {
  constructor(kind, msg) {
    super(msg);
    this.kind = kind;
  }
}

/** 读最新 Release。任何失败都抛，由调用方决定「静默」还是「报给用户」 */
async function latest(opt) {
  const { fetchImpl = fetch, timeoutMs = 9000 } = opt || {};
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(API, {
      signal: ac.signal,
      headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' }
    });
    if (!res.ok) throw new UpdateError('http', `GitHub ${res.status}`);
    const j = await res.json();
    const tag = String(j.tag_name || '').trim();
    const ver = tag.replace(/^v/i, '');
    if (!ver) throw new UpdateError('format', 'Release 没有 tag_name');
    const assets = Array.isArray(j.assets) ? j.assets : [];
    /* 只认安装包：zip 是便携版，自动更新换成 zip 会把用户装成两份 */
    const a = assets.find((x) => /-x64\.exe$/i.test(String(x.name || '')));
    if (!a) throw new UpdateError('asset', '这条 Release 里没有 *-x64.exe');
    /* GitHub API 对每个资产给的 sha256 digest（形如 "sha256:abcd…"）。
       老资产可能没有这个字段：那就留空，下载侧退化成只对字节数（有总比没有强，但镜像不可信时
       我们优先要 digest；1.1.0 起每次上传 GitHub 都会生成）。 */
    const dm = /^sha256:([0-9a-f]{64})$/i.exec(String(a.digest || ''));
    return {
      ver,
      tag,
      name: a.name,
      url: a.browser_download_url,
      size: Number(a.size) || 0,
      sha256: dm ? dm[1].toLowerCase() : '',
      notes: String(j.body || '').slice(0, 1200),
      at: String(j.published_at || ''),
      page: String(j.html_url || '')
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 卡死判定沿用 ai-models 的 streamTo（PV_DL_STALL_MS，默认 8 秒无字节）。
 *  STALL_MS 这个导出留着给旧引用，不再参与下载判断。 */
const STALL_MS = Math.max(1000, Number(process.env.PV_UP_STALL_MS || 8000));

/** 同一条源再续一次的资格：这次至少真进了 64KB（同 ai-models），否则换源 */
const RESUME_MIN = 64 * 1024;
const sizeOf = async (f) => { try { const st = await fsp.stat(f); return st.isFile() ? st.size : 0; } catch { return 0; } };
const rmQuiet = async (f) => { try { await fsp.unlink(f); } catch { /* 本来就没有 */ } };

/**
 * 流式下载安装包：镜像竞速排序 → 逐源试（支持 Range 续传）→ 按 GitHub digest 校验 → 改名成品。
 * 任何一步失败都会保留 .part（除非校验不符/不认续传）供下一次接着下。
 * onProgress({ got, total }) / onSource(url) 给主进程写日志与推 UI。
 */
async function download(url, dest, opt) {
  const { onProgress = () => {}, onSource = () => {}, signal, fetchImpl = fetch, total = 0, sha256 = '' } = opt || {};
  const part = dest + '.part';
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const want = Number(total) || 0;
  let have = await sizeOf(part);
  if (want && have > want) { await rmQuiet(part); have = 0; }
  /* 上次已经下满只差改名（例如进程在 rename 前被杀）：先校验再定去留 */
  if (want && have === want) {
    let ok = true;
    if (sha256) {
      try { ok = (await streamSha(part)) === sha256; } catch { ok = false; }
    }
    if (ok) { await fsp.rename(part, dest); return dest; }
    await rmQuiet(part);
    have = 0;
  }

  const urls = sources(url);
  const order = await raceSources(fetchImpl, urls, signal, 3500).catch(() => urls.slice());
  let last = null;
  for (const u of order) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const from = have;
      try {
        onSource(u);
        const r = await streamTo(fetchImpl, u, part, (got) => {
          onProgress({ got, total: want || got });
        }, signal, { from });
        if (want && r.bytes !== want) throw new UpdateError('size', `只下到 ${r.bytes} / ${want} 字节`);
        if (sha256 && r.sha !== sha256) throw new UpdateError('hash', '校验和不符（下载源内容和 GitHub 公布的不一致）');
        await fsp.rename(part, dest);
        return dest;
      } catch (e) {
        last = e;
        if (e && e.kind === 'cancel') throw e;
        const now = await sizeOf(part);
        /* 校验不符 / 不认续传：半截不可信，删掉重来；其余（stall/net/size）留着当续传起点 */
        if (e && (e.kind === 'hash' || e.kind === 'range')) { await rmQuiet(part); have = 0; }
        else have = now;
        if (e && e.kind === 'range') continue;       // 半截刚删干净，同一条源从头再试一次
        if (now - from < RESUME_MIN) break;          // 这条源没真进数据 → 换下一条
      }
    }
  }
  throw last || new UpdateError('net', '没有可用下载源');
}

/** 整文件 sha256（流式，不占内存） */
async function streamSha(file) {
  const h = require('node:crypto').createHash('sha256');
  await new Promise((resolve, reject) => {
    const s = fs.createReadStream(file);
    s.on('data', (b) => h.update(b));
    s.on('error', reject);
    s.on('end', resolve);
  });
  return h.digest('hex');
}

module.exports = { OWNER, REPO, API, parseVer, compare, latest, download, sources, UpdateError, STALL_MS };