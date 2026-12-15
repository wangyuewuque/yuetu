/**
 * app:// 协议实现（主进程侧）
 *
 * 存在理由（S6 实测后修正过的三条，见方案 3.4）：
 *  1. CSP 只能靠响应头下发。file:// 下 eval 能跑（等于没有 CSP）。
 *  2. 标准 scheme 的 origin 语义：localStorage / codeCache / 相对路径都按 origin 走。
 *  3. 路径统一：asar 内相对路径歧义消失。
 *
 * 设计约束：
 *  - 只服务 GET；只服务一个 root（next）；越界一律 404 不解释。
 *  - 目录穿越必须在「规范化之后」判断，Windows 上还要管大小写与反斜杠混用。
 *  - 这个文件不 require('electron')，保持可单测（注册用注入的 protocol 对象）。
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { SCHEME, HOST_NEXT, CSP } from '../shared/constants';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8'
};

export interface Roots {
  /** app://next/ → 渲染层目录 */
  [HOST_NEXT]: string;
  /** 未知 host 一律不服务；索引签名让调用方可以传任意 host 来验证拒绝行为 */
  [host: string]: string | undefined;
}

export interface Resolved {
  file: string;
  mime: string;
  size: number;
}

/**
 * NUL 字符用码点常量表达。
 * 源码里写 `'\0'` 与写 `'\\0'` 只差一个反斜杠，肉眼极易看混（P0 监督报告就把它看反了），
 * 所以这里干脆不写转义。
 */
const NUL = String.fromCharCode(0);

const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);

/**
 * 把 app://host/a/b.js 解析成磁盘路径。
 * 返回 null 表示「不该给」（越界 / 不存在 / 非文件 / host 未知）。
 */
export function resolveAsset(roots: Partial<Roots>, host: string, urlPath: string): Resolved | null {
  const root = roots[host];
  if (!root) return null;

  // 1) 解码 + 统一分隔符
  let rel: string;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    return null; // 非法 %xx
  }
  if (rel.includes(NUL)) return null;
  // Windows 上反斜杠与正斜杠混用很常见（拖进来的路径尤其），统一成正斜杠再规范化
  rel = rel.split('\\').join('/');
  if (rel === '' || rel === '/') rel = '/index.html';

  // 2) 先拼成绝对路径再规范化，然后用「root + 分隔符」做前缀判断——
  //    直接 startsWith(root) 会被 E:\app-evil 这类同前缀目录绕过。
  const absRoot = path.resolve(root);
  const target = path.resolve(absRoot, '.' + (rel.startsWith('/') ? rel : '/' + rel));

  const prefix = norm(absRoot.endsWith(path.sep) ? absRoot : absRoot + path.sep);
  if (norm(target) !== norm(absRoot) && !norm(target).startsWith(prefix)) return null;

  // 3) 必须是已存在的普通文件
  let st: fs.Stats;
  try {
    st = fs.statSync(target);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;

  // 4) 符号链接逃逸：stat 跟的是最终目标，realpath 再核一次前缀。
  //    asar 内路径 realpath 可能不认，失败就跳过（不做成漏洞，也不误伤正常加载）。
  try {
    const realTarget = norm(fs.realpathSync(target));
    const realRoot = norm(fs.realpathSync(absRoot));
    const realPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
    if (realTarget !== realRoot && !realTarget.startsWith(realPrefix)) return null;
  } catch { /* asar / 权限问题：跳过这一层 */ }

  const ext = path.extname(target).toLowerCase();
  return { file: target, mime: MIME[ext] || 'application/octet-stream', size: st.size };
}

/**
 * 构造响应；HTML 带 CSP，其余带 nosniff。
 * 用异步读：D1 是 readFileSync，一个大资源就能把主进程消息循环按住几十毫秒，
 * 启动时的并发请求会互相放大抖动。
 */
export async function makeResponse(resolved: Resolved): Promise<Response> {
  let body: Buffer;
  try {
    body = await fsp.readFile(resolved.file);
  } catch {
    return notFound();
  }
  const headers: Record<string, string> = {
    'content-type': resolved.mime,
    'content-length': String(body.length),
    'x-content-type-options': 'nosniff',
    /* BiRefNet 4 线程需要 SharedArrayBuffer，页面必须跨源隔离。
       两条头对所有 app:// 响应都加：只给 HTML 不够，worker 脚本也要在同一条链上。 */
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-embedder-policy': 'require-corp',
    // 本地资源，允许缓存但不许被外层嵌入
    'cache-control': 'no-cache'
  };
  if (resolved.mime.startsWith('text/html')) headers['content-security-policy'] = CSP;
  // Buffer 与 DOM 的 BodyInit 在类型上不兼容（Node 与 TS DOM lib 的老问题），
  // 但运行时 Response 接受任何 Uint8Array 视图，包一层视图即可，不做拷贝
  const init = new Uint8Array(body.buffer, body.byteOffset, body.byteLength) as unknown as BodyInit;
  return new Response(init, { status: 200, headers });
}

/**
 * 协议处理函数（不依赖 electron 类型，便于单测）。
 * 返回 Response；任何异常都退化成 404，不让渲染进程看到栈，也不回显请求路径。
 */
export async function handleRequest(roots: Partial<Roots>, url: string): Promise<Response> {
  try {
    const u = new URL(url);
    if (u.protocol !== SCHEME + ':') return notFound();
    const r = resolveAsset(roots, u.hostname, u.pathname);
    if (!r) return notFound();
    return await makeResponse(r);
  } catch {
    return notFound();
  }
}

function notFound(): Response {
  // 不回显请求路径：404 body 会进 DevTools / 日志，回显等于把探测结果白送
  return new Response('404', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8' }
  });
}

/** 注册 scheme 的权限（必须在 app ready 之前调用） */
export const SCHEME_PRIVILEGES = {
  scheme: SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    // 让 <video>/<audio> 与流式读取可用；不影响 CSP
    stream: true
  }
} as const;
