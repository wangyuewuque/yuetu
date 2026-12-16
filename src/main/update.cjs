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

const OWNER = 'wangyuewuque';
const REPO = 'yuetu';
const API = `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`;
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
    return {
      ver,
      tag,
      name: a.name,
      url: a.browser_download_url,
      size: Number(a.size) || 0,
      notes: String(j.body || '').slice(0, 1200),
      at: String(j.published_at || ''),
      page: String(j.html_url || '')
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 流式下载：任何 5 秒没有新字节就判卡死，交给上层重试或报错 */
const STALL_MS = Math.max(1000, Number(process.env.PV_UP_STALL_MS || 8000));

async function download(url, dest, opt) {
  const { onProgress = () => {}, signal, fetchImpl = fetch, total = 0 } = opt || {};
  const part = dest + '.part';
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const res = await fetchImpl(url, {
    signal,
    headers: { 'User-Agent': UA, Accept: 'application/octet-stream' },
    redirect: 'follow'
  });
  if (!res.ok || !res.body) throw new UpdateError('http', `下载失败 HTTP ${res.status}`);
  const totalBytes = Number(res.headers.get('content-length')) || total || 0;
  /* got 提到外层：下面要用它跟 content-length 对账（第一版写在 Promise 里，
     外面读到的是「未定义」，于是每次都抛 ReferenceError —— 本地假服务器抓到的）。 */
  let got = 0;
  await new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(part);
    let stall = null;
    const arm = () => {
      if (stall) clearTimeout(stall);
      stall = setTimeout(() => {
        try { ws.destroy(); } catch { /* 忽略 */ }
        reject(new UpdateError('stall', `超过 ${Math.round(STALL_MS / 1000)} 秒没有新数据`));
      }, STALL_MS);
    };
    ws.on('error', (e) => { if (stall) clearTimeout(stall); reject(e); });
    ws.on('finish', () => { if (stall) clearTimeout(stall); resolve(); });
    arm();
    const pump = async () => {
      const reader = res.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        got += value.byteLength;
        arm();
        if (!ws.write(Buffer.from(value))) await new Promise((r) => ws.once('drain', r));
        onProgress({ got, total: totalBytes });
      }
      ws.end();
    };
    pump().catch((e) => {
      if (stall) clearTimeout(stall);
      try { ws.destroy(); } catch { /* 忽略 */ }
      reject(e);
    });
  });
  if (totalBytes && got !== totalBytes) {
    const st = await fsp.stat(part).catch(() => null);
    if (!st || st.size !== totalBytes) throw new UpdateError('size', `只下到 ${st ? st.size : 0} / ${totalBytes} 字节`);
  }
  await fsp.rename(part, dest);
  return dest;
}

module.exports = { OWNER, REPO, API, parseVer, compare, latest, download, UpdateError, STALL_MS };