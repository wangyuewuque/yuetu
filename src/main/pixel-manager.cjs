/* pixel-manager：编辑档像素进程的生命周期（主进程侧）
 *
 * 职责只有四件：懒启动、请求转发、优雅关闭、失败兜底。
 * 不在这里做像素运算 —— 那是 pixel-worker 的事，主进程一阻塞，整个 UI 都卡。
 *
 * 关闭协议（用户明确要求，不许省）：
 *   1. 发 shutdown，等子进程自己 exit（正常 5–10ms）
 *   2. 1500ms 没退 → kill()，再等 800ms
 *   3. 仍不退 → 记一笔 kill-failed，但不无限等（Chromium 的 Job 对象会在父进程退出时兜底）
 * 幂等：并发调用共享同一个 Promise，不会 fork 两个进程、也不会杀两次。
 */
'use strict';

const path = require('node:path');
const { app, utilityProcess } = require('electron');

const WORKER = path.join(__dirname, 'pixel-worker.cjs');
const SPAWN_TIMEOUT = 8000;      // 首次启动要加载 Electron runtime，留足
const EXIT_GRACE = 1500;         // 请求退出后等多久
const KILL_GRACE = 800;          // kill 之后再等多久

/**
 * sharp 的真实目录。
 *
 * 为什么不在 worker 里自己猜：三种运行形态的「上两级」各不相同 ——
 *   1. 真 exe            resources/node_modules/sharp
 *   2. dev electron 跑 asar   <dist>/resources/../程序/resources/node_modules
 *   3. dev 跑源码        <项目根>/node_modules
 * worker 只能看到 __dirname，猜不出 2。主进程知道 app.getAppPath()，所以由它算好传进去。
 *
 * 定位逻辑抽到 sharp-locate.cjs：预览解码（主进程内）与编辑档（worker）都要用，
 * 两份「猜路径」迟早会在 asar 上分叉。
 */
const { resolveSharpDir } = require('./sharp-locate.cjs');

/** 把会破坏 Electron 启动的环境变量摘掉（gate/CI 里常带着它们） */
function cleanEnv(sharpDir) {
  const env = Object.assign({}, process.env);
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  if (sharpDir) env.PV_SHARP_DIR = sharpDir;
  return env;
}

class PixelWorker {
  constructor() {
    this.child = null;
    this.seq = 0;
    this.waiters = new Map();
    this.readyProm = null;
    this.expectExit = false;
    this.shutdownProm = null;
    this.state = { open: false, w: 0, h: 0, ch: 0, file: '', bytes: 0 };
    this.metrics = {
      forks: 0, forkMs: [], opens: 0, openMs: [],
      tiles: 0, tileMs: [], closes: 0,
      shutdowns: 0, shutdownMs: [], kills: 0, killFailed: 0, crashes: 0
    };
    this.lastExit = null;
    this.stderr = '';
    /* P1-45：非预期退出要能通知出去（health 负责记账与文案，这里只管「发生了什么」）。
       lastFile 留着不是为了日志 —— 是用来把崩溃前的文档重新打开，见 recover()。 */
    this.onCrash = null;
    this.lastFile = '';
    this.recovering = null;
    this.recoverQueued = false;
    this.recoverTries = 0;
  }

  /* ---------------- 启动 ---------------- */

  ensure() {
    if (this.child) return this.readyProm || Promise.resolve({ pid: this.child.pid });
    if (this.readyProm) return this.readyProm;   // 正在起，别 fork 第二个

    const t0 = Date.now();
    const child = utilityProcess.fork(WORKER, [], {
      serviceName: 'pv-pixel',
      env: cleanEnv(resolveSharpDir()),
      stdio: 'pipe'
    });
    this.child = child;
    this.expectExit = false;
    this.metrics.forks++;

    if (child.stderr) {
      child.stderr.on('data', (b) => {
        // 只留最后 4KB：sharp 加载失败时会打一长串，全留没意义
        this.stderr = (this.stderr + b.toString()).slice(-4096);
      });
    }

    this.readyProm = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`pixel-worker 启动超时 ${SPAWN_TIMEOUT}ms`)), SPAWN_TIMEOUT);
      const onMsg = (m) => {
        if (!m) return;
        if (m.t === 'ready') {
          clearTimeout(timer);
          this.metrics.forkMs.push(Date.now() - t0);
          resolve({ pid: m.pid, node: m.node, ms: Date.now() - t0 });
          return;
        }
        if (m.t === 'ack' && m.id) {
          const w = this.waiters.get(m.id);
          if (w) { this.waiters.delete(m.id); w(m); }
        }
      };
      child.on('message', onMsg);
      child.on('exit', (code) => {
        clearTimeout(timer);
        this.onExit(child, code);
      });
    });
    // 启动失败不能把异常抛到没人接的地方；同时要允许下次重试
    this.readyProm.catch(() => {
      try { child.kill(); } catch { /* 忽略 */ }
      if (this.child === child) { this.child = null; this.readyProm = null; }
    });
    return this.readyProm;
  }

  onExit(child, code) {
    if (this.child !== child) return;    // 旧进程的迟到事件
    this.child = null;
    this.readyProm = null;
    this.state = { open: false, w: 0, h: 0, ch: 0, file: '', bytes: 0 };
    for (const [, w] of this.waiters) w({ error: 'worker-exit:' + code });
    this.waiters.clear();
    const expected = this.expectExit;
    this.expectExit = false;
    if (!expected) this.metrics.crashes++;
    this.lastExit = { code, at: Date.now(), expected, stderrTail: this.stderr.slice(-600) };
    if (!expected && typeof this.onCrash === 'function') {
      try {
        this.onCrash({
          code,
          reason: 'exit:' + code,
          stderrTail: this.lastExit.stderrTail,
          file: this.lastFile,
          hadDoc: !!this.lastFile
        });
      } catch { /* 通知失败不许影响进程状态（已经在重建路径上） */ }
    }
  }

  /**
   * 崩溃后重来一次：重新 fork，并把崩溃前打开的文档重新 open 回去。
   *
   * 为什么由 manager 自己做，而不是让 main.js 串两步：`ensure()` + `open()` 之间有状态
   * （lastFile 在崩溃时不清、state 已归零），外面看不到这个窗口期 —— 两步分开放，
   * 中间来一次 tile 请求就会撞上 no-open。
   *
   * **只重试一次**：连续崩的判定（60s 内 ≥3 次 → 降级）在 health 那一层，
   * 这里不计数 —— 但 main.js 只会在非 degraded 时调用它。
   */
  recover() {
    /* 正在恢复时又崩了（这在真机上真的会发生：用户连续打开几张坏图，或者 fork 出来的
       新进程在加载 sharp 时就挂了）。**必须排队再试一次** —— 第一版直接 return 同一个
       Promise，于是第二次崩溃被吞掉，recover 以 ok:false 结束，之后没有任何人去重启，
       进程永久为空、编辑档再也取不到瓦片。探针 probe-service.cjs 第一次跑就撞上了这个。 */
    if (this.recovering) { this.recoverQueued = true; return this.recovering; }
    /* 上限 3 次：这三下都崩说明不是偶然（坏文件 / sharp 加载不了 / 机器内存见底），
       再试只是让界面反复弹提示。health 那边的降级阈值也是 3，两边对齐。 */
    if (this.recoverTries >= 3) {
      return Promise.resolve({ ok: false, error: 'recover-too-many', stage: 'giveup' });
    }
    this.recoverTries += 1;

    const file = this.lastFile;
    const attempt = (async () => {
      try {
        await this.ensure();
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e), stage: 'spawn' };
      }
      if (!file) return { ok: true, reopened: false };
      const r = await this.open(file);
      if (r && r.error) return { ok: false, error: r.error, stage: 'open' };
      return { ok: true, reopened: true, pid: this.child && this.child.pid };
    })();

    this.recovering = attempt.then((r) => {
      const again = this.recoverQueued && !this.child;
      this.recoverQueued = false;
      this.recovering = null;
      /* 只在「恢复期间又崩了、而且现在确实没有进程」时再来一轮。
         有进程就不重复 open —— 那会把用户正在看的图再解一次 48MP。 */
      if (r && r.ok) this.recoverTries = 0;
      if (again) return this.recover();
      return r;
    }, (e) => {
      const again = this.recoverQueued && !this.child;
      this.recoverQueued = false;
      this.recovering = null;
      const out = { ok: false, error: String((e && e.message) || e), stage: 'unknown' };
      if (again) return this.recover();
      return out;
    });
    return this.recovering;
  }

  /* ---------------- 请求 ---------------- */

  req(msg, timeout) {
    if (!this.child) return Promise.resolve({ error: 'no-worker' });
    return new Promise((resolve) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        resolve({ error: `timeout:${msg.t}:${timeout}ms` });
      }, timeout || 20000);
      this.waiters.set(id, (m) => { clearTimeout(timer); resolve(m); });
      try {
        this.child.postMessage(Object.assign({ id }, msg));
      } catch (e) {
        clearTimeout(timer);
        this.waiters.delete(id);
        resolve({ error: 'post-failed:' + String((e && e.message) || e) });
      }
    });
  }

  /* ---------------- 对外能力 ---------------- */

  async open(file) {
    if (!file) return { error: 'no-file' };
    try { await this.ensure(); }
    catch (e) { return { error: 'spawn:' + String((e && e.message) || e), stderrTail: this.stderr.slice(-400) }; }
    const t0 = Date.now();
    let r = await this.req({ t: 'open', file }, 30000);
    /* 刚 fork 出来就 exit(0) 的竞态：上一步 close/shutdown 与新 fork 之间有一个窗口，
     * 请求发出去的时候子进程已经在退出的路上，回的是 `worker-exit:0`。
     * 门禁 sys/util-restart 在被杀进程重开之后紧接着 open 就撞上了这一条
     * （2026-12-04 全量：像素进程没起来 → 这条判不了）。
     * 只重试**一次**、且只对「进程没了」这一类错误：真正的解码失败不能重试，
     * 那会把一张坏图解码两遍。 */
    if (r.error && /^(worker-exit|no-worker)/.test(r.error)) {
      this.child = null;
      this.readyProm = null;
      try { await this.ensure(); } catch (e) {
        return { error: 'spawn:' + String((e && e.message) || e), stderrTail: this.stderr.slice(-400) };
      }
      r = await this.req({ t: 'open', file }, 30000);
    }
    if (r.error) return { error: r.error, from: 'worker', stderrTail: this.stderr.slice(-400) };
    this.state = { open: true, w: r.w, h: r.h, ch: r.ch, file, bytes: r.bytes };
    /* 只有真的开着文档才记它：崩了要能把这份文档重新打开（recover），
       用户已经关掉编辑档时不该再偷偷解码一次 48MP。 */
    this.lastFile = file;
    this.metrics.opens++;
    this.metrics.openMs.push(r.ms || Date.now() - t0);
    return Object.assign({ pid: this.child && this.child.pid }, r);
  }

  async tile(x, y, w, h) {
    if (!this.state.open) return { error: 'no-open' };
    const r = await this.req({ t: 'tile', x, y, w, h }, 10000);
    if (!r.error) { this.metrics.tiles++; if (typeof r.ms === 'number') this.metrics.tileMs.push(r.ms); }
    return r;
  }

  /** 只释放像素，进程留着复用（退出编辑档、换图时用） */
  async close() {
    /* 主动关了就不再「恢复现场」：这时候崩溃多半是用户关窗口带出来的，
       再去 open 一次等于把刚释放的 48MP 又解回来。 */
    this.lastFile = '';
    if (!this.child) { this.state = { open: false, w: 0, h: 0, ch: 0, file: '', bytes: 0 }; return { ok: true, noop: true }; }
    const r = await this.req({ t: 'close' }, 5000);
    this.state = { open: false, w: 0, h: 0, ch: 0, file: '', bytes: 0 };
    this.metrics.closes++;
    return r;
  }

  stats() {
    return {
      alive: !!this.child,
      pid: this.child ? this.child.pid : 0,
      state: this.state,
      metrics: this.metrics,
      lastExit: this.lastExit,
      /** 崩了会不会把文档重新打开（判据用它确认「恢复现场」这件事真的被记着） */
      willRecover: !!this.lastFile
    };
  }

  /**
   * 同步杀，只给 app 退出钩子用。
   * before-quit 里不能 await（会把退出挂住），但也不能什么都不做 —— 不给 kill 的话
   * 只能指望 Chromium 的 Job 对象兜底。spike 证明它会兜，但显式杀更可控。
   */
  killNow() {
    if (!this.child) return false;
    this.expectExit = true;
    this.lastFile = '';
    try { this.child.kill(); } catch { /* 已经挂了 */ }
    return true;
  }

  /* ---------------- 关闭 ---------------- */

  shutdown(reason) {
    if (this.shutdownProm) return this.shutdownProm;   // 幂等
    this.lastFile = '';                                // 正常关闭：不进入「恢复现场」路径
    if (!this.child) return Promise.resolve({ ok: true, ms: 0, already: true, reason: reason || '' });

    const child = this.child;
    this.expectExit = true;
    const t0 = Date.now();

    this.shutdownProm = (async () => {
      let exited = false;
      const waitExit = new Promise((resolve) => {
        const onExit = () => { exited = true; resolve(true); };
        child.once('exit', onExit);
        setTimeout(() => resolve(false), EXIT_GRACE);
      });

      try { child.postMessage({ t: 'shutdown' }); } catch { /* 进程可能已经挂了 */ }
      const graceful = await waitExit;

      let killed = false;
      if (!graceful) {
        this.metrics.kills++;
        try { child.kill(); } catch { /* 忽略 */ }
        killed = true;
        await new Promise((resolve) => {
          const t = setTimeout(resolve, KILL_GRACE);
          child.once('exit', () => { clearTimeout(t); resolve(); });
        });
        if (this.child === child) {
          // 还没退出：Chromium Job 会在父进程退出时接手，这里只记账
          this.metrics.killFailed++;
        }
      }

      const ms = Date.now() - t0;
      this.metrics.shutdowns++;
      this.metrics.shutdownMs.push(ms);
      this.shutdownProm = null;
      return { ok: true, ms, graceful: !!graceful, killed, reason: reason || '' };
    })();
    return this.shutdownProm;
  }
}

let inst = null;
function pixel() {
  if (!inst) inst = new PixelWorker();
  return inst;
}

module.exports = { PixelWorker, pixel, WORKER };
