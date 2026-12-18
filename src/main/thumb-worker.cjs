'use strict';
/* 缩略图 worker：唯一目的是绕开 libuv 的 4 线程池。
 *
 * 为什么需要它：sharp 的 toBuffer 是异步的，调度走 libuv，而 libuv 默认只有 4 个线程。
 * 主进程里即使发 22 路并发，实际也只有 4 张在解 —— 实测每批恰好 4 张、批间 55ms，
 * 22 张 24MP 要 490ms（首屏预算 300ms）。
 * 把 UV_THREADPOOL_SIZE 调大到 16 能解，但 idle 私有内存从 212 涨到 305（16 个线程栈），
 * 直接顶破 215 的预算，不能这么换。
 *
 * 每个 Worker 有自己的 libuv 线程池，2 个 worker + 主进程 = 12 路真并发。
 * 单张约 50ms，22 张从 490ms 降到 ~150ms。
 *
 * 约定：只传路径与尺寸，返回 JPEG 字节（4-8KB，直接结构化拷贝，不走 transfer）。
 */
const { parentPort, workerData } = require('node:worker_threads');

let sharp = null;
try {
  sharp = require(workerData.sharpDir);
  // 每个 worker 只给 1 个 libvips 线程：并发度由 worker 个数控制，
  // 否则 2 个 worker × 16 线程会把 CPU 打满，反而比串行还慢。
  sharp.concurrency(1);
  // R57 第 6 条：worker 也不能留 libvips 进程级操作缓存，否则删文件/文件夹时
  // 回收站操作会被这些缓存句柄顶住（主进程的 releaseVipsCache 管不到 worker）。
  sharp.cache(false);
} catch {
  sharp = null;
}

parentPort.on('message', async (m) => {
  if (m && m.flush) {
    if (sharp) { try { sharp.cache(false); } catch { /* 忽略 */ } }
    return;
  }
  if (!sharp) {
    parentPort.postMessage({ id: m.id, ok: false, error: 'no-sharp' });
    return;
  }
  try {
    let q = sharp(m.path);
    /* 是否按 EXIF 摆正由主进程传进来（P1-12 的开关）。
       不在这里读设置：worker 读不到主进程那份 settings，自己读盘会读到另一份
       （便携模式与安装模式的数据目录不是一个），而且每张图读一次盘纯属浪费。
       m.orient 缺省时按 true 处理 —— 与主进程 exifOrientOn() 的默认值一致。 */
    if (m.orient !== false) q = q.rotate();
    const buf = await q
      .resize(m.max, m.max, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: m.quality || 82, chromaSubsampling: '4:2:0' })
      .toBuffer();
    parentPort.postMessage({ id: m.id, ok: true, buf });
  } catch (e) {
    parentPort.postMessage({ id: m.id, ok: false, error: String((e && e.message) || e) });
  }
});
