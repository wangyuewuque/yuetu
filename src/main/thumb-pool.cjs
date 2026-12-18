'use strict';
/* 缩略图 worker 池。
 *
 * 只做一件事：把「解 24MP 到 160px」这种 CPU 活甩到独立线程，
 * 每个 worker 有独立 libuv 线程池，合起来 8 路（池内 2 个）+ 主进程 4 路 = 12 路。
 *
 * 生命周期：
 *   - 懒启动：第一次预热/请求缩略图才建，空载时一个线程都没有（idle 预算不受影响）
 *   - 空闲 8s 自动退出：缩略图是一次性批量活，没必要常驻占内存
 *   - app 退出时 shutdown()，worker 都 unref 过，不阻止进程结束
 *
 * 失败一律「往下掉」：worker 起不来、sharp 加载不了、单张解码失败，
 * 都让调用方退回主进程 sharp → Shell，缩略图不能因为这条路坏了就整体失效。
 */
const path = require('node:path');
const { Worker } = require('node:worker_threads');

/* 4 个 worker + 主进程 4 路 = 8 路真并发。
   只开 2 个会更慢：那时池里 2 路顶替了主进程的 4 路（实测 819ms）。
   每个 worker 增量约 15MB（libvips 的 .node 是 mmap 共享的），且空闲 8s 就退出。 */
const POOL_SIZE = 4;
/* 2.5s：一批胶片条缩略图 0.5s 内就完事，留着线程只是白占内存。
   连开 200 张那种场景里 worker 早就该退出了（门禁会等它退干净再采内存）。 */
const IDLE_MS = 2500;

let seq = 0;
let sharpDir = '';
let workerFile = '';
const slots = [];          // { w, busy, pending }
const queue = [];          // { p, max, quality, res, rej }
let idleTimer = 0;
let broken = false;
/* P1-45：崩了要让外面知道（否则用户只感到「胶片条变慢了」）。
   一批 4 个 worker 常常一起崩，所以 60 秒内只报一次 —— 报 4 次会把降级阈值直接打满，
   文案会变成「反复异常 4 次」，而其实是同一件事。 */
let onCrash = null;
let lastCrashAt = 0;
let closing = false;

function noteCrash(reason) {
  const now = Date.now();
  if (now - lastCrashAt < 60000) return;
  lastCrashAt = now;
  if (typeof onCrash === 'function') {
    try { onCrash({ reason }); } catch { /* 通知失败不影响「退回主进程」这条主路径 */ }
  }
}

/** worker 脚本的两种位置：打包后在 resources/，开发态在 build/main/ */
function locateWorker() {
  const cands = [
    path.join(process.resourcesPath || '', 'thumb-worker.cjs'),
    path.join(__dirname, '..', '..', 'build', 'main', 'thumb-worker.cjs')
  ];
  for (const c of cands) {
    try { if (require('node:fs').existsSync(c)) return c; } catch { /* 忽略 */ }
  }
  return '';
}

function ensure(dir) {
  if (broken) return false;
  if (slots.length) {
    /* 槽位全死了就必须说「不能用」。否则调用方会 await run()，而 run 在没有
       可用槽位时**永远不 settle** —— 胶片条既不加速也不回退，就是静默卡住。 */
    if (slots.every((s) => s.dead)) { broken = true; return false; }
    armIdle();
    return true;
  }
  if (!dir) return false;
  sharpDir = dir;
  workerFile = locateWorker();
  if (!workerFile) { broken = true; return false; }
  try {
    for (let i = 0; i < POOL_SIZE; i++) slots.push(spawnOne());
  } catch {
    broken = true;
    return false;
  }
  armIdle();
  return true;
}

function spawnOne() {
  const w = new Worker(workerFile, { workerData: { sharpDir } });
  const slot = { w, busy: false, dead: false, pending: null };
  w.on('message', (m) => {
    const p = slot.pending;
    slot.pending = null;
    slot.busy = false;
    if (p) {
      if (m && m.ok) p.res(Buffer.from(m.buf));
      else p.rej(new Error((m && m.error) || 'thumb worker failed'));
    }
    pump();
  });
  // worker 崩了：这一路作废，任务交给主进程。不重建 —— 反复崩说明环境有问题，
  // 重建只会一直崩；主进程 sharp 是可靠兜底。
  w.on('error', (e) => {
    const p = slot.pending;
    slot.pending = null;
    slot.busy = true;            // 标记为不可用
    slot.dead = true;
    if (p) p.rej(new Error('thumb worker crashed'));
    noteCrash('error:' + String((e && e.message) || e));
    pump();
  });
  /* 被系统杀掉（OOM/杀软）只走 exit，不走 error —— 这一条不挂的话，
     「worker 全没了但队列还在排队」就是静默卡住：没人 reject，也没人往主进程回退。 */
  w.on('exit', (code) => {
    if (closing || code === 0) return;
    const p = slot.pending;
    slot.pending = null;
    slot.busy = true;
    slot.dead = true;
    if (p) p.rej(new Error('thumb worker exit ' + code));
    noteCrash('exit:' + code);
    pump();
  });
  w.unref();
  return slot;
}

function pump() {
  while (queue.length) {
    const slot = slots.find((s) => !s.busy && !s.dead);
    if (!slot) {
      /* 没有空闲槽位，分两种情况，必须分开处理：
         - 还有活的在忙 → 等它回消息时会再 pump，什么都不用做；
         - 全死了 → 队列里那些任务的 Promise **永远不会 settle**，调用方就卡在
           await 上（胶片条既不出图也不回退）。必须在这里 reject 掉，让它走主进程。 */
      if (!slots.length) {
        /* 池根本没起来（或已经 shutdown）：同样不能挂着，立刻 reject 让调用方回退。
           这一条是「先 run 后 ensure」这种写错顺序的兜底 —— 它以前会永远等下去。 */
        while (queue.length) queue.shift().rej(new Error('thumb pool not started'));
        return;
      }
      if (slots.every((s) => s.dead)) {
        broken = true;
        while (queue.length) queue.shift().rej(new Error('thumb pool dead'));
      }
      return;
    }
    const job = queue.shift();
    slot.busy = true;
    slot.pending = job;
    try {
      slot.w.postMessage({ id: ++seq, path: job.p, max: job.max, quality: job.quality, orient: job.orient });
    } catch {
      // postMessage 失败（worker 已退出）：还回去，让调用方走别的路
      slot.busy = true;
      slot.dead = true;
      job.rej(new Error('thumb worker post failed'));
    }
  }
}

/** 解一张。失败会 reject，调用方必须能接住并回退。
 *  orient：是否按 EXIF 摆正（P1-12 的开关，主进程传；false 时 worker 不转）。 */
function run(p, max, quality, orient) {
  return new Promise((res, rej) => {
    queue.push({ p, max, quality, orient, res, rej });
    pump();
  });
}

function armIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = 0;
    if (queue.length || slots.some((s) => s.busy)) { armIdle(); return; }
    shutdown();
  }, IDLE_MS);
  if (idleTimer.unref) idleTimer.unref();
}

function shutdown() {
  const olds = slots.splice(0);
  /* closing 只用来压住「我们自己 terminate 引发的 exit」：
     不置它的话，每轮空闲退出都会记一次崩溃，用户会莫名收到「缩略图服务异常」。 */
  closing = true;
  const done = Promise.all(olds.map((s) => {
    try {
      const r = s.w.terminate();
      return r && typeof r.then === 'function' ? r.catch(() => null) : Promise.resolve();
    } catch { return Promise.resolve(); }
  })).then(() => { closing = false; });
  broken = false;
  return done;
}

/** P1-45：注册崩溃通知（main.js 注入，由 health 记账与出文案） */
function setOnCrash(fn) {
  onCrash = typeof fn === 'function' ? fn : null;
}

function stat() {
  return { size: slots.length, busy: slots.filter((s) => s.busy).length, queued: queue.length, broken };
}

/** R57 第 6 条：让每个活着的 worker 松开 libvips 缓存（删除文件夹/文件前调用）。
 *  带队列里的缩略图任务不取消，只清缓存；主进程另有退避重试兜底。 */
function flushCaches() {
  for (const s of slots) {
    if (s.dead) continue;
    try { s.w.postMessage({ flush: true }); } catch { /* worker 已退出，忽略 */ }
  }
}

module.exports = { ensure, run, shutdown, stat, setOnCrash, flushCaches };
