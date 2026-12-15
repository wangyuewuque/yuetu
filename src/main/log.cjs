'use strict';
/**
 * 运行日志：只记「发生了什么」，**不记图片内容**（方案 1716 行的口径）。
 *
 * 为什么是纯函数模块而不是直接 fs.appendFileSync 散在主进程里：
 *   ① 日志要在 app ready 之前就能用 —— 单实例抢锁失败发生在 ready 之前，
 *      那条记录恰恰是最需要留下的；
 *   ② 不落盘的部分（裁剪、脱敏、轮转该删哪个文件）必须能被判据逐条钉住，
 *      而不是「跑一遍看看有没有写出来」。
 * 所以这里只做字符串与文件名，落盘由调用方（main.js）负责。
 */

/** 级别只用于过滤与排序，不做花哨的等级体系 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * 这些键**永远不许**进日志。
 *
 * 为什么要有这张表而不是靠调用方自觉：日志是「顺手多记一点」最容易失控的地方。
 * 一次 `log('debug', 'save', { buf })` 就能把 24MP 的像素写进磁盘，
 * 而这既不报错也不影响功能 —— 只会让日志从几 KB 涨到几十 MB，且泄露用户图片内容。
 * 判别用「键名」而不是「值长什么样」：base64 与普通长字符串在值上无法区分，
 * 但调用方一定知道这个键里装的是什么。
 *
 * `bytes` **不在**这张表里，这是被自己的判据打回来改的：本项目里 `bytes` 一律是
 * 「多少字节」这个数（导出行、开图行都在记），而方案要求日志记录「尺寸」。
 * 第一版把它当载体剔掉，结果日志里出现 `"bytes":"[已剔除]"` ——
 * 用户问「存下来的图多大」时，我们自己的日志答不上来。
 * 真正的载体会叫 buf / buffer / data / pixels / bitmap，那几个都在这张表里。
 */
const SECRET_KEYS = /^(data|b64|base64|buf|buffer|pixels|raw|rgba|image|img|thumb|bitmap)$/i;

/** 单个字符串上限。堆栈要能留下，但不能让一段 96MB 的字符串涌进来 */
const MAX_STR = 2000;
/** 单个对象/数组最多保留几项：够看出是哪张图、哪个操作，不够装下一整批 */
const MAX_ITEMS = 20;
/** 递归深度：extra 是给人看的补充，不是数据备份 */
const MAX_DEPTH = 3;
/** 单文件上限，超过就换 .1（2MB 够装几万行，也够小到能用记事本打开） */
const MAX_BYTES = 2 * 1024 * 1024;
/** 保留天数。日志是排障用的，不是档案 */
const KEEP_DAYS = 7;

const FILE_RE = /^app-(\d{4})-(\d{2})-(\d{2})\.log(\.\d+)?$/;

function clip(s, max) {
  const str = String(s);
  const lim = max || MAX_STR;
  return str.length <= lim ? str : str.slice(0, lim) + '…(' + str.length + ' 字符)';
}

/** 递归脱敏。返回的东西一定可以 JSON.stringify */
function sanitize(v, depth) {
  const d = depth || 0;
  if (v == null) return v;
  const t = typeof v;
  if (t === 'string') return clip(v);
  if (t === 'number') return Number.isFinite(v) ? v : String(v);
  if (t === 'boolean') return v;
  if (t === 'bigint') return String(v);
  if (t === 'function') return '[function]';
  if (t === 'symbol') return String(v);
  if (d >= MAX_DEPTH) return '[deep]';
  if (Array.isArray(v)) {
    const out = v.slice(0, MAX_ITEMS).map((x) => sanitize(x, d + 1));
    if (v.length > MAX_ITEMS) out.push('…共 ' + v.length + ' 项');
    return out;
  }
  if (v instanceof Error) {
    return { name: v.name, message: clip(v.message), stack: clip(v.stack || '') };
  }
  const out = {};
  let n = 0;
  for (const k of Object.keys(v)) {
    if (SECRET_KEYS.test(k)) { out[k] = '[已剔除]'; continue; }
    if (n++ >= MAX_ITEMS) { out['…'] = '共 ' + Object.keys(v).length + ' 个键'; break; }
    out[k] = sanitize(v[k], d + 1);
  }
  return out;
}

/** 认得出 'warn' / 'WARNING' / 'Err' 这些写法，认不出的按 info（宁可多留，不可丢） */
function normalizeLevel(x) {
  const s = String(x == null ? '' : x).trim().toLowerCase();
  if (!s) return 'info';
  if (s === 'warn' || s === 'warning') return 'warn';
  if (s === 'err' || s === 'error' || s === 'fatal') return 'error';
  if (s === 'debug' || s === 'trace' || s === 'verbose') return 'debug';
  if (s === 'info' || s === 'log' || s === 'notice') return 'info';
  return 'info';
}

function rank(level) {
  return LEVELS[normalizeLevel(level)] || LEVELS.info;
}

/**
 * 本地时间戳，**不是 UTC**。
 *
 * 用户翻日志时想看到的是「我几点几分点的保存」，不是减 8 小时后的数。
 * 手写而不是 toISOString()：后者永远是 UTC，且没有毫秒对齐的本地版。
 */
function stamp(d) {
  const t = d instanceof Date ? d : new Date(d == null ? Date.now() : d);
  const p = (n, w) => String(n).padStart(w || 2, '0');
  return t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate())
    + ' ' + p(t.getHours()) + ':' + p(t.getMinutes()) + ':' + p(t.getSeconds())
    + '.' + p(t.getMilliseconds(), 3);
}

/** 文件名用的日期（本地），轮转与保留都按它 */
function dayOf(d) {
  const t = d instanceof Date ? d : new Date(d == null ? Date.now() : d);
  const p = (n) => String(n).padStart(2, '0');
  return t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate());
}

function fileForDay(dir, d) {
  return String(dir).replace(/[\\/]+$/, '') + '/app-' + dayOf(d) + '.log';
}

/**
 * 一行日志。
 * 格式 `时间 级别 消息 {补充}`，补充永远是可解析的 JSON（`[已剔除]` 也是合法值）——
 * 用 grep 找得到，用眼睛也读得懂。
 */
function formatLine(entry) {
  const e = entry || {};
  const level = normalizeLevel(e.level);
  const msg = clip(e.msg == null ? '' : e.msg, 500).replace(/\r?\n/g, ' ⏎ ');
  let line = stamp(e.at) + ' ' + level.toUpperCase().padEnd(5, ' ') + ' ' + msg;
  if (e.extra !== undefined && e.extra !== null) {
    let json;
    try { json = JSON.stringify(sanitize(e.extra)); } catch { json = '"[取不到]"'; }
    line += ' ' + clip(json, 4000);
  }
  return line;
}

/** 超过上限就该换文件了。用 > 而不是 >=：正好等于上限时还能再写一行 */
function shouldRotate(size, max) {
  return Number(size) > (max || MAX_BYTES);
}

/**
 * 启动时该删哪些旧日志。
 *
 * 只认 `app-YYYY-MM-DD.log` 与它的 `.1` 轮转文件：这个目录是我们自己的，
 * 但「自己的目录」不等于可以按 *.log 一把删 —— 用户可能把别的东西放进来排查问题。
 * 判据按**文件名里的日期**算天数，不按 mtime：mtime 会被复制/备份改掉。
 */
function pruneList(names, now, keepDays) {
  const t = now instanceof Date ? now : new Date(now == null ? Date.now() : now);
  const days = keepDays == null ? KEEP_DAYS : keepDays;
  const cutoff = new Date(t.getFullYear(), t.getMonth(), t.getDate());
  cutoff.setDate(cutoff.getDate() - days);
  const out = [];
  for (const n of (names || [])) {
    const m = FILE_RE.exec(String(n));
    if (!m) continue;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (Number.isNaN(d.getTime())) continue;
    if (d < cutoff) out.push(n);
  }
  return out;
}

/** 轮转后的名字：app-2026-12-01.log → app-2026-12-01.log.1，已有 .1 就 .2，最多 .3 */
function rotateName(name, existing) {
  const set = new Set(existing || []);
  for (let i = 1; i <= 3; i++) {
    const cand = name + '.' + i;
    if (!set.has(cand)) return cand;
  }
  return name + '.1';
}

module.exports = {
  LEVELS, SECRET_KEYS, MAX_STR, MAX_ITEMS, MAX_DEPTH, MAX_BYTES, KEEP_DAYS,
  clip, sanitize, normalizeLevel, rank, stamp, dayOf, fileForDay,
  formatLine, shouldRotate, pruneList, rotateName
};
