/* ai-manager：AI 推理进程的生命周期（主进程侧）
 *
 * 为什么单独一个进程：BiRefNet-lite 的 wasm 会话常驻约 2.3GB，留在渲染进程里
 * 会把主窗口一起拖重，而且面板关掉也不释放。独立 Node 子进程的唯一目的
 * 就是「退出即归还」——空闲 30 秒或用户释放时，进程整个退出，OS 必然回收。
 *
 * 边界：主进程只做「收 512 RGBA → 转发 → 收 alpha」，不加载模型、不碰张量。
 * 模型路径由主进程按清单算好传进去，渲染层没有文件路径能力。
 *
 * 和 pixel-manager 一样，这里的关闭协议是显式的：
 *   发 shutdown → 等 1500ms → kill → 再等 800ms。
 * 但 AI 进程更简单：没有文档要恢复，崩了下次点击重新 fork 即可。
 */
'use strict';

const path = require('node:path');
const { fork } = require('node:child_process');

const WORKER = path.join(__dirname, 'ai-worker.cjs');
const SPAWN_TIMEOUT = 60000;   // 首次要加载 94MB 模型 + 建 wasm 会话，实测 9.8s
const EXIT_GRACE = 1500;
const KILL_GRACE = 800;

function cleanEnv() {
  const env = Object.assign({}, process.env);
  delete env.NODE_OPTIONS;
  /* 关键：用 Electron 自己的可执行文件跑 Node 子进程。
     为什么不用 utilityProcess：2026-12-13 实测它的 wasm pthread 池会在
     sess.run 里挂住（会话建好、run 一分钟不返回、CPU 空转）；同一个 worker
     用 ELECTRON_RUN_AS_NODE + child_process.fork 跑，4 线程 3.6s 正常。
     这仍然是独立 OS 进程，内存归还靠退出，不依赖渲染进程。 */
  env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

class AiWorker {
  constructor(opts) {
    this.modelPath = (opts && opts.modelPath) || '';
    this.wasmDir = (opts && opts.wasmDir) || '';
    this.idleMs = Math.max(5000, Number(opts && opts.idleMs) || 30000);
    this.child = null;
    this.ready = false;
    this.readyProm = null;
    this.initId = 0;
    /* 请求 id 从高位起，避免和 init 的 id=1 撞车：撞车时 onMsg 会把
       第一次 run 的 ack 误当成 init ack，ready 再 resolve 一次，真正的
       waiter 永远等不到。 */
    this.seq = 100000;
    this.waiters = new Map();
    this.idleTimer = 0;
    this.shutdownProm = null;
    this.expectExit = false;
    this.busy = false;
    this.calls = 0;
    this.lastMs = 0;
    this.lastError = '';
    this.stderr = '';
    this.lastExit = null;
  }

  ensure() {
    if (this.child && this.ready) return Promise.resolve({ pid: this.child.pid, ready: true });
    if (this.readyProm) return this.readyProm;
    if (!this.modelPath || !this.wasmDir) {
      return Promise.reject(new Error('ai-model-path-missing'));
    }

    const child = fork(WORKER, [], {
      execPath: process.execPath,
      env: cleanEnv(),
      /* 默认 JSON 序列化会把 1MB 的 Buffer 变成 {type:'Buffer',data:[...]}，
         worker 侧拿不到 .length，直接判 bad-input；advanced 在 Node→Electron
         跨 V8 版本又可能报 “invalid or unsupported version”。改走 base64，
         1.4MB 字符串，实测开销远小于一次推理。 */
      stdio: ['ignore', 'ignore', 'pipe', 'ipc']
    });
    this.child = child;
    this.ready = false;
    this.expectExit = false;
    if (child.stderr) {
      child.stderr.on('data', (b) => {
        this.stderr = (this.stderr + b.toString()).slice(-4096);
      });
    }

    const id = ++this.initId;
    this.readyProm = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`ai-worker 启动超时 ${SPAWN_TIMEOUT}ms`));
      }, SPAWN_TIMEOUT);
      const onMsg = (m) => {
        if (!m) return;
        if (m.t === 'ack' && m.id === id) {
          clearTimeout(timer);
          if (m.error) {
            reject(new Error(m.error));
            return;
          }
          this.ready = true;
          resolve({ pid: m.pid || (this.child && this.child.pid), createMs: m.createMs, threads: m.threads, rssMb: m.rssMb });
          return;
        }
        if (m.t === 'ack' && m.id) this.onAck(m);
      };
      child.on('message', onMsg);
      child.on('exit', (code) => this.onExit(child, code));
      try {
        child.send({ t: 'init', id, modelPath: this.modelPath, wasmDir: this.wasmDir });
      } catch (e) {
        clearTimeout(timer);
        reject(new Error('ai-worker-post-failed:' + String((e && e.message) || e)));
      }
    });
    this.readyProm.catch(() => {
      this.readyProm = null;
      this.ready = false;
      if (this.child === child) {
        try { child.kill(); } catch { /* 忽略 */ }
      }
    });
    return this.readyProm;
  }

  onAck(m) {
    const w = this.waiters.get(m.id);
    if (!w) return;
    this.waiters.delete(m.id);
    clearTimeout(w.timer);
    w.resolve(m);
  }

  onExit(child, code) {
    if (this.child !== child) return;  // 旧进程的迟到事件
    this.child = null;
    this.ready = false;
    this.readyProm = null;
    for (const [, w] of this.waiters) {
      clearTimeout(w.timer);
      w.resolve({ error: 'ai-worker-exit:' + code });
    }
    this.waiters.clear();
    const expected = this.expectExit;
    this.expectExit = false;
    this.lastExit = { code, at: Date.now(), expected };
    this.clearIdle();
  }

  req(msg, timeout) {
    if (!this.child || !this.ready) return Promise.resolve({ error: 'no-worker' });
    return new Promise((resolve) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        resolve({ error: `timeout:${msg.t}:${timeout}ms` });
      }, timeout || 60000);
      this.waiters.set(id, { resolve, timer });
      try {
        this.child.send(Object.assign({ id }, msg));
      } catch (e) {
        clearTimeout(timer);
        this.waiters.delete(id);
        resolve({ error: 'post-failed:' + String((e && e.message) || e) });
      }
    });
  }

  async infer(px) {
    if (this.busy) return { ok: false, err: 'busy' };
    if (!px || px.byteLength !== 512 * 512 * 4) return { ok: false, err: 'bad-input' };
    this.busy = true;
    const t0 = Date.now();
    try {
      await this.ensure();
      const pxB64 = Buffer.from(px.buffer, px.byteOffset, px.byteLength).toString('base64');
      const r = await this.req({ t: 'run', pxB64 }, 120000);
      if (r.error) {
        this.lastError = r.error;
        return { ok: false, err: r.error, pid: this.child && this.child.pid };
      }
      if (!r.alphaB64) {
        this.lastError = 'bad-alpha';
        return { ok: false, err: 'bad-alpha', pid: this.child && this.child.pid };
      }
      const raw = Buffer.from(r.alphaB64, 'base64');
      const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
      const alpha = new Float32Array(ab);
      if (alpha.length !== 512 * 512) {
        this.lastError = 'bad-alpha';
        return { ok: false, err: 'bad-alpha', pid: this.child && this.child.pid };
      }
      this.calls++;
      this.lastMs = r.ms || (Date.now() - t0);
      return {
        ok: true,
        alpha,
        ms: this.lastMs,
        pid: this.child && this.child.pid,
        rssMb: r.rssMb,
        threads: r.threads
      };
    } catch (e) {
      const err = String((e && e.message) || e);
      this.lastError = err;
      return { ok: false, err };
    } finally {
      this.busy = false;
      this.resetIdle();
    }
  }

  resetIdle() {
    this.clearIdle();
    if (!this.child || !this.ready || this.busy) return;
    this.idleTimer = setTimeout(() => {
      if (!this.busy) this.shutdown('idle');
    }, this.idleMs);
  }

  clearIdle() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = 0;
    }
  }

  stats() {
    return {
      alive: !!this.child,
      ready: this.ready,
      pid: this.child ? this.child.pid : 0,
      busy: this.busy,
      calls: this.calls,
      lastMs: this.lastMs,
      lastError: this.lastError,
      idleMs: this.idleMs,
      model: path.basename(this.modelPath || ''),
      lastExit: this.lastExit,
      stderrTail: this.stderr.slice(-600)
    };
  }

  /** 用户报错后的下一次重试 / 设置里主动释放，都走这里 */
  async release(reason) {
    return this.shutdown(reason || 'release');
  }

  shutdown(reason) {
    if (this.shutdownProm) return this.shutdownProm;
    this.clearIdle();
    if (!this.child) {
      this.ready = false;
      this.readyProm = null;
      return Promise.resolve({ ok: true, already: true, reason: reason || '' });
    }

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
      try { child.send({ t: 'shutdown' }); } catch { /* 进程可能已经挂了 */ }
      const graceful = await waitExit;
      let killed = false;
      if (!graceful) {
        killed = true;
        try { child.kill(); } catch { /* 忽略 */ }
        await new Promise((resolve) => {
          const t = setTimeout(resolve, KILL_GRACE);
          child.once('exit', () => { clearTimeout(t); resolve(); });
        });
      }
      this.shutdownProm = null;
      return { ok: true, ms: Date.now() - t0, graceful: !!graceful, killed, reason: reason || '' };
    })();
    return this.shutdownProm;
  }

  /** 同步杀，只给 app 退出钩子用。before-quit 不能 await。 */
  killNow() {
    this.clearIdle();
    this.expectExit = true;
    if (!this.child) return false;
    try { this.child.kill(); } catch { /* 已经挂了 */ }
    return true;
  }
}

module.exports = { AiWorker, WORKER };
