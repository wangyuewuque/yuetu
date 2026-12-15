/* 目录监听（F2 ② 数据层）—— 外部增删改后让网格自己刷新
 *
 * 为什么单独成模块、不写进 main.js：
 *   ① main.js 是主进程入口，require 它就起 app，测试没法在 node 里跑；
 *   ② 防抖 + 增量分类（added / removed）是可以脱离 Electron 验的纯行为，
 *      写在这里 tools/watch-spec.js 能用真实临时目录判 5 条。
 *
 * 为什么要防抖 300ms：
 *   复制 20 张图进目录，Windows 会为每个文件各发 1–2 次事件；不合并就是几十次
 *   readdir + 几十次网格重建，用户看到的是列表不停闪。300ms 的依据是方案 §12 F2
 *   「`fs.watch` 防抖 300ms」——比这更短会让「复制中」的中间态被渲染出来
 *   （只到一半的文件列表），更长会让用户觉得「我删了它怎么还在」。
 *
 * 为什么不信任事件里的 filename：
 *   Windows 上 filename 可能是 null（尤其是整目录替换 / 网络盘）。所以 filename
 *   只用来记「脏了」，真正的 added/removed 由前后两次 readdir 快照做差集 ——
 *   这也能把「改名」正确表现为 1 删 1 增。
 */
'use strict';

const fs = require('node:fs');

const DEBOUNCE_MS = 300;

/**
 * @param {object} opts
 * @param {string} opts.dir            监听目录
 * @param {(e:{dir:string,added:string[],removed:string[],names:string[]})=>void} opts.onEvent
 * @param {number} [opts.debounceMs]   默认 300
 * @param {()=>string[]} [opts.list]   取当前文件名（默认 readdirSync）；测试可注入
 * @param {(n:string)=>boolean} [opts.filter] 只关心哪些名字（默认全收；产品传图片扩展名）
 * @param {(e:{reason:string,dir:string})=>void} [opts.onFail] 监视「本来在工作、后来断了」时通知
 *        （P1-45：目录被删/移动/权限变化都属于这一类，用户会以为「我删了它怎么还在」）
 */
function createWatcher(opts) {
  const dir = opts.dir;
  const onEvent = opts.onEvent || (() => {});
  const debounceMs = opts.debounceMs == null ? DEBOUNCE_MS : opts.debounceMs;
  const list = opts.list || (() => fs.readdirSync(dir));
  const filter = opts.filter || (() => true);
  const onFail = typeof opts.onFail === 'function' ? opts.onFail : () => {};

  const read = () => {
    try { return (list() || []).filter(filter); } catch { return []; }
  };

  let prev = new Set(read());
  let dirty = new Set();
  let timer = 0;
  let watch = null;
  let stopped = false;

  function flush() {
    timer = 0;
    if (stopped) return;
    const next = new Set(read());
    const added = [...next].filter((n) => !prev.has(n));
    const removed = [...prev].filter((n) => !next.has(n));
    /* dirty 也要过 filter：往目录里丢一个 .txt 不该触发网格重建 */
    const names = [...dirty].filter(filter);
    dirty = new Set();
    prev = next;
    if (!added.length && !removed.length && !names.length) return;
    onEvent({ dir, added, removed, names });
  }

  const api = {
    start() {
      if (watch || stopped) return api;
      try {
        watch = fs.watch(dir, { persistent: false }, (_ev, filename) => {
          if (filename) dirty.add(String(filename));
          if (timer) clearTimeout(timer);
          timer = setTimeout(flush, debounceMs);
        });
        /* 目录被删、移动、权限变化：watch 会 error。**这里必须说一句**（P1-45）：
           原来是一声不响地 stopWatching()，表现是「别处删了图，网格里它还在」，
           用户会以为网格坏了或者文件删不掉。 */
        watch.on('error', (e) => {
          stopWatching();
          onFail({ reason: 'watch-error:' + String((e && e.message) || e), dir });
        });
      } catch {
        /* 目录一开始就不可 watch（网络盘 / 权限 / 盘符没了）：**不说**。
           这不是「坏了」而是「这里本来就不支持」，一打开网络盘目录就弹一条提示
           只会训练用户无视提示条。手动刷新按钮照旧可用。 */
      }
      return api;
    },
    stop() { stopWatching(); return api; },
    /** 不等 300ms 立刻结算（测试与「用户点了手动刷新」用） */
    flush() {
      if (timer) clearTimeout(timer);
      flush();
      return api;
    },
    state() { return { watching: !!watch, pending: timer !== 0, tracked: prev.size, stopped }; }
  };

  function stopWatching() {
    stopped = true;
    if (timer) { clearTimeout(timer); timer = 0; }
    if (watch) { try { watch.close(); } catch { /* 已关闭 */ } watch = null; }
  }

  return api;
}

module.exports = { createWatcher, DEBOUNCE_MS };
