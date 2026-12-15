/* pixel-worker：编辑档的全分辨率像素容器（Electron utilityProcess）
 *
 * 为什么单独开一个进程：渲染进程里驻留 48MP 全分辨率位图（约 192MB 解码后 / 137MB RGB raw），
 * 关文档时只能 close ImageBitmap，WorkingSet 却降不回去（实测真 exe 关完还有 618MB）。
 * utility 进程整个退出时 OS 必然归还，这是这套架构唯一的目的。
 *
 * 边界（spike 实测，不要在这里试第二次）：
 * - 没有 document / OffscreenCanvas / WebGL —— 只能做纯像素存取，合成必须留在渲染进程；
 * - ArrayBuffer 的 transfer list 是假的（报 "Port at index 0 is not a valid port"，静默退化成拷贝）；
 * - SharedArrayBuffer 跨不过去（renderer 侧 crossOriginIsolated=false）。
 * 所以：只传瓦片，不传整图，不做零拷贝幻想。
 *
 * 协议（主进程 ↔ 本进程，全部走 parentPort 的 request/ack）：
 *   open  {file}                 → {w,h,ch,bytes,ms,cached}
 *   tile  {x,y,w,h}              → {x,y,w,h,ch,buf}  buf 是 RGBA（渲染层 createImageBitmap 只吃 RGBA）
 *   close                        → 释放 raw，进程保留（下次 open 复用）
 *   stat                         → {open,w,h,ch,bytes,rssMb,pid,uptimeMs}
 *   shutdown                     → 主动退出（主进程仍会在超时后 kill 兜底）
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const parent = process.parentPort;

const S = {
  sharp: null,
  raw: null,
  w: 0,
  h: 0,
  ch: 0,
  file: '',
  openedAt: 0,
  tiles: 0,
  bytesOut: 0
};

function resolveSharp() {
  if (S.sharp) return S.sharp;
  /*
   * 优先用主进程算好的目录：三种运行形态（真 exe / dev+asar / dev 源码）的
   * 「上两级」不一样，worker 自己猜不出 dev+asar 那种，只能由主进程传。
   */
  const fromEnv = process.env.PV_SHARP_DIR || '';
  if (fromEnv && fs.existsSync(path.join(fromEnv, 'package.json'))) {
    S.sharp = require(fromEnv);
    S.from = 'env:' + fromEnv;
    return S.sharp;
  }
  const packedRoot = process.resourcesPath || '';
  const packed = path.join(packedRoot, 'node_modules', 'sharp');
  if (packedRoot && fs.existsSync(packed)) {
    S.sharp = require(packed);
    S.from = 'packed';
  } else {
    // dev：build/main/ → 上两级是项目根
    S.sharp = require(path.join(__dirname, '..', '..', 'node_modules', 'sharp'));
    S.from = 'dev';
  }
  return S.sharp;
}

function release() {
  const freed = S.raw ? S.raw.length : 0;
  S.raw = null; S.w = 0; S.h = 0; S.ch = 0; S.file = ''; S.openedAt = 0;
  return freed;
}

async function open(msg) {
  if (!msg || !msg.file) return { error: 'no-file' };
  // 同一文件重复进入编辑档：不重解码。48MP 解码 250ms，用户来回切工具时不该反复付
  if (S.raw && S.file === msg.file) {
    return { w: S.w, h: S.h, ch: S.ch, bytes: S.raw.length, ms: 0, cached: true, from: S.from };
  }
  release();
  const sharp = resolveSharp();
  const t0 = performance.now();
  const { data, info } = await sharp(msg.file)
    .rotate()                       // 与预览路径同一套 EXIF 语义，否则编辑档坐标和屏幕对不上
    .raw()
    .toBuffer({ resolveWithObject: true });
  const ms = performance.now() - t0;
  S.raw = data; S.w = info.width; S.h = info.height; S.ch = info.channels;
  S.file = msg.file; S.openedAt = Date.now();
  return {
    w: S.w, h: S.h, ch: S.ch, bytes: data.length,
    ms: Math.round(ms * 10) / 10, cached: false, from: S.from
  };
}

/**
 * 切一块瓦片，输出 RGBA。
 * 必须复制到独立 Buffer：直接 slice 会和底层 144MB 共享同一个 ArrayBuffer，
 * 序列化时整块被克隆（spike 实测 202–241ms），瓦片的意义就没了。
 */
function tile(msg) {
  if (!S.raw) return { error: 'no-open' };
  const t0 = performance.now();
  const tw = Math.max(1, Math.min(Math.round(msg.w) || 512, S.w));
  const th = Math.max(1, Math.min(Math.round(msg.h) || 512, S.h));
  const x = Math.max(0, Math.min(Math.round(msg.x) || 0, S.w - tw));
  const y = Math.max(0, Math.min(Math.round(msg.y) || 0, S.h - th));
  const src = S.ch;
  const out = Buffer.allocUnsafe(tw * th * 4);
  const srcRow = S.w * src;
  if (src === 4) {
    for (let r = 0; r < th; r++) {
      S.raw.copy(out, r * tw * 4, (y + r) * srcRow + x * 4, (y + r) * srcRow + x * 4 + tw * 4);
    }
  } else {
    for (let r = 0; r < th; r++) {
      const so = (y + r) * srcRow + x * src;
      const dof = r * tw * 4;
      for (let i = 0; i < tw; i++) {
        out[dof + i * 4] = S.raw[so + i * src];
        out[dof + i * 4 + 1] = S.raw[so + i * src + 1];
        out[dof + i * 4 + 2] = S.raw[so + i * src + 2];
        out[dof + i * 4 + 3] = 255;
      }
    }
  }
  S.tiles++; S.bytesOut += out.length;
  return {
    x, y, w: tw, h: th, ch: 4, buf: out,
    ms: Math.round((performance.now() - t0) * 100) / 100
  };
}

function stat() {
  return {
    open: !!S.raw, w: S.w, h: S.h, ch: S.ch,
    bytes: S.raw ? S.raw.length : 0,
    file: S.file,
    uptimeMs: process.uptime ? Math.round(process.uptime() * 1000) : -1,
    openedMs: S.openedAt ? Date.now() - S.openedAt : 0,
    tiles: S.tiles, bytesOut: S.bytesOut,
    rssMb: Math.round((process.memoryUsage().rss / 1048576) * 10) / 10,
    pid: process.pid,
    sharp: S.sharp ? S.sharp.versions.sharp : null
  };
}

const handlers = {
  open: (m) => open(m),
  tile,
  close: () => ({ freed: release(), rssMb: Math.round((process.memoryUsage().rss / 1048576) * 10) / 10 }),
  stat,
  ping: () => ({ pong: true, pid: process.pid }),
  shutdown: () => {
    release();
    // 留一点时间让这条 ack 先发出去，再退出
    setTimeout(() => process.exit(0), 20);
    return { ok: true, pid: process.pid };
  }
};

parent.on('message', async (ev) => {
  const msg = (ev && ev.data) || ev;
  if (!msg || !msg.t) return;
  const h = handlers[msg.t];
  if (!h) {
    parent.postMessage({ t: 'ack', id: msg.id, error: 'unknown:' + msg.t });
    return;
  }
  try {
    const res = await h(msg);
    parent.postMessage(Object.assign({ t: 'ack', id: msg.id }, res));
  } catch (e) {
    parent.postMessage({
      t: 'ack', id: msg.id,
      error: String((e && e.message) || e)
    });
  }
});

parent.postMessage({
  t: 'ready',
  pid: process.pid,
  node: process.versions.node,
  hasOffscreenCanvas: typeof OffscreenCanvas !== 'undefined'
});
