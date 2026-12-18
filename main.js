'use strict';

/* 关于 libuv 线程池：sharp 的 toBuffer 走它，默认只有 4 个线程，所以发 8 路并发
   实际只有 4 张在解（实测每批恰好 4 张、批间 45ms）。
   试过 UV_THREADPOOL_SIZE=16：缩略图快了（415→222ms），但 idle 私有内存
   从 212 涨到 305（16 个线程栈），直接顶破 215 的预算。**不能这么换。**
   改用「扫描完就预热前 32 张」，让缩略图与清单扫描并行，而不是加线程。 */

const { app, BrowserWindow, ipcMain, dialog, shell, nativeImage, Menu, screen, clipboard, session, protocol } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const { execFile, spawn } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const fsp = fs.promises;
/* sharp 的目录定位（真 exe / asar / 源码三种形态各不相同），缩略图与预览共用。
   ！路径必须是 build/main/：build.js 的 ROOT_ALLOW 只收 build/，src 不进 asar，
   这里写 src/main 在打包后就是「Cannot find module」。 */
/* 排序抽到 shared/order.ts（F2 ②）：原来的内联 localeCompare 换成纯函数，
   这样「img2 在 img10 前」「中文按拼音」「大小写同名顺序确定」有 9 条判据（npm run check:data）。 */
const { sortEntries } = require('./build/shared/order.cjs');
const { validateName } = require('./build/shared/names.cjs');
/* 透视的像素实现只在 shared/persp.ts 里有一份，渲染层与这里共用（见该文件头的注释）。
   主进程自己写一遍的后果是「预览没缝、导出有缝」—— 那种偏差不会被任何判据抓到。 */
const { warpRGBA, invert3, mul3 } = require('./build/shared/persp.cjs');
/* 标注：主进程没有 canvas，但 sharp 带的 librsvg 能栅格化 SVG（cairo 1.18.6）。
   形状几何与 SVG 生成都在 shared/annot.ts 里，与预览共用同一份数学；
   这里只做「校验 → 拼 SVG → composite」。 */
const { toSvg: annotToSvg, sanitizeAnno } = require('./build/shared/annot.cjs');
/* 调色：曲线/增益表与逐像素算式都在 shared/tone.ts 里，与预览**共用同一组数组**。
   B10（预览与输出差 17/255）的根因就是两边各有一套系数，这里不给它复发的机会。 */
const { toneTables, sanitizeTone, isNeutral, applyTone, normalizeMyPresets } = require('./build/shared/tone.cjs');
/* 扫描：底色估计 / Otsu / 增益表 / 逐像素查表全在 shared/scan.ts，
   与预览（渲染进程的 worker）**共用同一个函数**。
   旧壳的分歧点就在这里：预览与「应用」各自算 Otsu，同一张图两张脸。 */
const { enhanceRGBA: scanEnhance, sanitizeScan, ScanCanceled } = require('./build/shared/scan.cjs');
/* 细节层（清晰度/锐化）：卷积看邻域，折不进 lut —— 所以它必须真的逐像素跑。
   预览侧（渲染进程）调的是**同一个 applyConv**，差别只有采样密度。
   这是 B10 那条线在这一层的执行方式：不给"两套系数"任何位置。 */
const { applyConv, sanitizeConv, isConvNeutral: isConvOff } = require('./build/shared/conv.cjs');
/* 抠图（F9）：蒙版来自渲染层（编辑分辨率），羽化 / 放大 / 合成都在 shared/matte.ts，
   与预览**同一套函数**。这里不重算蒙版 —— 重算就得知道用户画了什么，那是渲染层的事。 */
const { featherMatte, scaleMask, compositeBackground } = require('./build/shared/matte.cjs');
/* 裁剪形状：路径字符串由 shared/shape 生成，渲染层画预览、这里做蒙版 —— 同一条 d，
   不会出现「预览是圆的、导出是缺角的」。 */
const { shapeSvgPath } = require('./build/shared/shape.cjs');
const { svgPathOf: polySvgPath } = require('./build/shared/poly.cjs');
/* 输出（F10）：尺寸/格式能力/体积/命名都是纯函数，判据在 tools/f10-spec.js。
   BMP / ICO 的编码器也在 shared —— 它们太简单，引一个库不如写 60 行，还能逐字节判。 */
const { encodeBMP } = require('./build/shared/bmp.cjs');
const { buildICO, ICO_SIZES } = require('./build/shared/ico.cjs');
/* 文字水印（SVG 叠图）与 Real-ESRGAN 组件管理。
   两者都只在导出时用，缺失时降级/报错，不允许在启动阶段把应用带崩。 */
let WM_MOD = null;
function watermarkSvgOf(wm, w, h, ratio) {
  if (!WM_MOD) {
    try { WM_MOD = require('./build/shared/watermark.cjs'); } catch { WM_MOD = null; }
  }
  if (!WM_MOD || typeof WM_MOD.watermarkSvg !== 'function') return '';
  try { return WM_MOD.watermarkSvg(wm, w, h, ratio); } catch { return ''; }
}
let UP_MOD = null;
function upscaleMod() {
  if (!UP_MOD) {
    try { UP_MOD = require('./build/main/upscale.cjs'); } catch { UP_MOD = null; }
  }
  return UP_MOD;
}
const OUTPUT = require('./build/shared/output.cjs');
const {
  resolveSize, kbToBytes, withinTarget, isSourcePath
} = OUTPUT;
/* 设置（F11）：schemaVersion / 迁移 / 键位规范化 / 便携目录判定都是纯函数，
   判据在 tools/f11-spec.js（40 条 + 16 变异）。主进程只负责读盘写盘。 */
const SET = require('./build/shared/settings.cjs');
/* 界面缩放四档（P1-59）。从 shared 里取，不在主进程重写一遍数字 —— 写两遍早晚分叉。 */
const ZOOM_STEPS = SET.ZOOM_STEPS;
/* 运行日志（F11 系统集成）：裁剪 / 脱敏 / 轮转全是纯函数，判据在 tools/f11b-spec.js。
   落盘路径要等 app ready 才知道（便携模式跟着 exe 走），所以这里只拿函数。 */
const LOG = require('./build/main/log.cjs');
/* stdout / stderr 被父进程关掉时（`| head` 读完就退、快捷方式把输出丢掉、被当成服务拉起），
   console 写入会 **emit 'error'(EPIPE)**。注意它不是被 throw 的 —— pvLog 里那圈 try/catch
   抓不到；没人监听就升级成 uncaughtException，而崩溃处理器又会 pvLog → console → 再 EPIPE，
   自我放大。2026-12-05 实测一分钟刷 3778 条「主进程未捕获异常」，把「启动」那几行
   挤出日志（被轮转掉了），排障锚点直接消失，门禁 sys/log-boot 也就红在那。
   这里统一吞掉管道错误：走文件那条路（appendFileSync）不受影响，照写不误。 */
for (const stream of [process.stdout, process.stderr]) {
  try {
    if (stream && typeof stream.on === 'function') stream.on('error', () => { /* 管道断了就断了 */ });
  } catch { /* 极端情况下连 on 都没有，忽略 */ }
}
/* 编辑内容恢复（F11 第三轮）：编码 / 校验 / 门控是纯函数，判据在 tools/f11c-spec.js。
   这里只用它的 pack/unpack —— 「认不出的 op 就整份拒绝」这条规则必须只有一份实现。 */
const REC = require('./build/main/recover.cjs');
/* PDF 页面服务（F8/F10 共用）。它只做「页」，不做图片编码 —— 见 src/pdf/index.ts 文件头。 */
const pdfSvc = require('./build/shared/pdf.cjs');
/* 便携模式转换的「计划」部分：纯函数，tools/portable-spec.js 单独判（P1-38） */
/* 注意路径必须是 build/main：src/ 不进包（electron-builder 的 files 白名单里没有），
   写成 ./src/main/… 时 dev 跑得好好的、打包后直接 "Cannot find module"，
   整个应用起不来还不会留日志。见 pack-check 的 pack/require-resolves。 */
const PORTABLE = require('./build/main/portable.cjs');
const sharpLocate = require('./build/main/sharp-locate.cjs');
/* 缩略图 worker 池：绕开 libuv 的 4 线程池，详见 src/main/thumb-pool.cjs */
const thumbPool = require('./build/main/thumb-pool.cjs');
/* 目录监听（F2 ⑥）：外部增删改后让网格/胶片条自己刷新。
   防抖 300ms + readdir 差集，判据在 tools/watch-spec.js（5 条，真实临时目录）。 */
const { createWatcher } = require('./build/main/watch.cjs');
/* 自动更新（2026-12-16 用户第 5 条）：自己查 Releases、自己下、自己起安装包 */
let UPD = null;
try { UPD = require('./build/main/update.cjs'); } catch { UPD = null; }

/*
 * 被别的窗口完全挡住 / 最小化时，Chromium 会暂停渲染并节流定时器。
 * 对一个看图工具这是错的：用户切回来应该立刻看到已经画好的图，而不是等一次重绘；
 * 更现实的是它会把「打开一张图要多久」的测量彻底搞坏 —— 真 exe 上实测过
 * present 段 7606ms，而 read 9ms / decode 104ms 都正常，也就是图早画完了，
 * 只是在等一个回不来的 rAF。
 * 这三个开关必须在 app ready 之前 append，从命令行传（gate-exe 的 args）不一定生效。
 */
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');

/**
 * 编辑档的像素进程（utilityProcess）。懒启动：不打开编辑档就不 fork。
 * 单独一个进程的唯一目的是「退出即可归还」——渲染进程里驻留 48MP 位图，
 * 关文档后 WorkingSet 降不回去（真 exe 实测 618MB），而进程退出 OS 必然回收。
 */
let pixelMod = null;
try {
  pixelMod = require('./build/main/pixel-manager.cjs');
} catch (e) {
  console.warn('[pixel] manager 缺失，编辑档退回渲染进程位图：', e && e.message);
}
const pixelWorker = pixelMod ? pixelMod.pixel() : null;

/* ---------------- 后台服务健康检查（P1-45） ----------------
 * 治的是「静默失效」：像素进程 / 缩略图 worker / 目录监视挂掉时，程序不崩、也不报错，
 * 只是某个功能悄悄变差或不动（编辑档不刷新、胶片条变慢、外部改动不刷新）。
 * 这一层的职责只有「记账 + 说一句」，重启由各服务自己做（谁 fork 的谁负责重建）。
 *
 * 三个位置必须一起看：
 *   ① 记账与文案 → src/main/health.cjs（60s 内 ≥3 次判降级）
 *   ② 这里只做接线：异常 → report → 推给渲染层
 *   ③ 渲染层把提示显示在 #toast（role=status，读屏也会念）
 */
let health = null;
try {
  health = require('./build/main/health.cjs').create({
    log: (level, msg, extra) => pvLog(level, msg, extra),
    notice: (info) => {
      if (!win || win.isDestroyed()) return;
      try { win.webContents.send('app:service', info); } catch { /* 窗口正在关 */ }
    }
  });
} catch (e) {
  console.warn('[health] 模块缺失，后台服务异常将只剩日志：', e && e.message);
}
/** health 缺失时的空实现，免得下面每一处都要判断两次 */
const HEALTH = health || { report: () => null, ok: () => null, snapshot: () => ({}), reset: () => ({}) };

if (pixelWorker) {
  /* 崩溃 → 先重试一次（重开崩溃前那份文档），**成了之后**才说「已重启」。
     顺序不能反：先报「已重启」再去重启，失败时那句提示就成了假话。 */
  pixelWorker.onCrash = (info) => {
    const before = HEALTH.snapshot().pixel || {};
    if (before.state === 'degraded') {
      /* 已经降级：继续记账（排障要看崩了几次），但不再弹提示 ——
         反复崩的场景里每崩一次弹一次，用户只能学会无视提示条。 */
      HEALTH.report('pixel', { reason: info.reason, recovered: false });
      return;
    }
    pixelWorker.recover().then((r) => {
      const ok = !!(r && r.ok);
      HEALTH.report('pixel', { reason: info.reason, recovered: ok });
      pvLog(ok ? 'info' : 'error', ok ? '图片解码服务已重启' : '图片解码服务重启失败',
        { reason: info.reason, pid: (r && r.pid) || 0, reopened: !!(r && r.reopened), stderrTail: info.stderrTail });
    }, (e) => {
      const msg = String((e && e.message) || e);
      HEALTH.report('pixel', { reason: info.reason + ' / recover:' + msg, recovered: false });
      pvLog('error', '图片解码服务重启抛出', { reason: info.reason, error: msg });
    });
  };
}

/* 缩略图 worker 崩了：它**不重建**（反复崩说明环境有问题，重建只会一直崩），
   一律退回主进程解码 —— 能出图，只是慢。所以文案是「已退回兼容模式」，
   而不是「已重启」（说重启是假的）。 */
try {
  thumbPool.setOnCrash((info) => {
    HEALTH.report('thumb', { reason: info && info.reason });
  });
} catch (e) {
  console.warn('[health] thumb-pool 不支持崩溃通知（旧产物？）：', e && e.message);
}

/**
 * 预览解码（sharp）。和编辑档的 pixel-worker 是两件事：
 *   预览 = 一次性的 1600px JPEG，解码完就交给渲染层，主进程不持有；
 *   编辑 = 全分辨率 raw 常驻在 utility 里，关文档才退出。
 * 预览换 sharp 的唯一目的是避开 Chromium 的全尺寸解码 arena（48MP 约 192MB，
 * close() 后不还给 OS）。实测 48MP→1600 是 214ms，比 Chromium 的 244ms 还快。
 */
let previewSharp = null;
try {
  previewSharp = require('./build/main/preview-sharp.cjs').init({
    size: parseHeadSize,
    orient: parseJpegOrientation
  });
} catch (e) {
  console.warn('[preview] sharp 模块缺失，预览退回 Chromium 解码：', e && e.message);
}
/**
 * 动图解码（P1-01）。和 preview 分开两个模块，因为它们的两条边界不同：
 *   预览 = 只接 JPEG、只要一帧、解完就扔；
 *   动图 = 只接 GIF/WebP/AVIF/APNG、要整包帧、有 240 帧 / 24MB 的硬上限。
 * 合在一个模块里只会让两边的「什么时候能跳过」互相污染。
 */
let animSharp = null;
try {
  animSharp = require('./build/main/anim.cjs');
} catch (e) {
  console.warn('[anim] sharp 模块缺失，动图只能看首帧：', e && e.message);
}
/**
 * 预览解码走哪条路。**默认关**，理由要写清楚，免得下次有人以为漏了：
 *
 * 加这条路径是为了压 48MP 预览的内存（Chromium 全尺寸解码 arena）。实测结论是
 * **它不省内存**：after48 / 关闭后两条路完全一样。真正占着内存的是 Chromium 的
 * 图像缓存（连开同一张图会把它填到 ~340MB 上限，与解码器无关）。
 * 它真正的收益在延迟：48MP 首帧 278 → 228ms（-18%），代价是冷启动第一个文件 +146ms
 * （第一次要 require sharp）。
 *
 * 所以默认保持旧路径（产品行为与已验收的版本完全一致），需要时用 PV_PREVIEW=sharp 打开：
 *   chromium = 默认，老路径
 *   sharp    = 新路径，**失败不许回退**（否则门禁会把「悄悄走了 Chromium」判绿）
 *   auto     = 能用就用，不能用就退回 Chromium
 */
const PREVIEW_MODE = String(process.env.PV_PREVIEW || 'chromium').toLowerCase();

/**
 * 构建通道。用户/测试靠它区分「跑的是哪套渲染层」，否则 bug 报告混在一起没法归因。
 * 2026-12 起只剩 next-alpha（旧壳已删），PV_CHANNEL 仍可覆盖（诊断/门禁用）。
 */
function buildChannel() {
  if (process.env.PV_CHANNEL) return process.env.PV_CHANNEL;
  return 'next-alpha';
}

/* ---------------- app:// 协议 ----------------
 * next = 渲染层（build/renderer/）。协议起不来时自动退回 file://，不阻塞启动。
 */
let pvProto = null;
try {
  pvProto = require('./build/main/protocol.cjs');
} catch (e) {
  console.warn('[shell] app:// 协议模块缺失，退回 file://（先跑 npm run build:src）');
}

if (pvProto) {
  try {
    protocol.registerSchemesAsPrivileged([pvProto.SCHEME_PRIVILEGES]);
  } catch (e) {
    console.warn('[shell] registerSchemesAsPrivileged 失败', e && e.message);
  }
}

/* ---------------- AI 组件（P1-30②） ----------------
 * 组件（ort 的 js/mjs/wasm + u2netp）不进安装包，落在 userData/models。
 * 渲染层只通过 pv-model:// 取它们 —— 原因见 docs/p1-30-ai-runtime：file:// 给不出
 * application/wasm，也没有 origin；这条协议是 2026-12-03 的 spike 验过的唯一可行路。
 *
 * 登记必须在 app ready 之前（spike 踩过：放后面 fetch 会以「不是 http(s)」拒绝，
 * 而报错信息完全不提登记顺序）。所以单独再登记一次 —— 与 app:// 的登记互不影响。
 */
let aiModels = null;
try {
  aiModels = require('./build/main/ai-models.cjs');
} catch (e) {
  console.warn('[ai] 组件管理模块缺失，AI 抠图不可用：', e && e.message);
}
/* 本地离线 OCR 组件（PaddleOCR + ORT wasm）。与 AI 组件共用 userData/models，
   ORT 两个运行时文件若 AI 已下过就直接复用。 */
let ocrModels = null;
try {
  ocrModels = require('./build/main/ocr-models.cjs');
} catch (e) {
  console.warn('[ocr] 本地离线组件管理模块缺失，离线识别不可用：', e && e.message);
}
if (aiModels) {
  try {
    protocol.registerSchemesAsPrivileged([{
      scheme: aiModels.SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true, bypassCSP: false }
    }]);
  } catch (e) {
    console.warn('[ai] pv-model 登记失败', e && e.message);
  }
}

/** 组件目录：跟着数据目录走（2026-12-05 用户要求缓存全部放到指定位置）。
 *  PV_MODELS_DIR 只给门禁/探针用：要在临时目录里造「就位 / 缺一件 / sha 不对」三种现场，
 *  不能拿用户真的数据目录当试验田。生产运行不设这个变量。 */
function aiModelDir() {
  if (!aiModels) return '';
  const ov = process.env.PV_MODELS_DIR;
  if (ov) return ov;
  return aiModels.modelDir(dataDir());
}

/* AI 推理进程（utilityProcess）。懒启动：不点 AI 就不 fork。
   模型和 wasm 的路径由这里按清单算，渲染层只送 512 RGBA。
   空闲 30 秒退出，这就是「用完能归还内存」的唯一实现。 */
let aiManagerMod = null;
try {
  aiManagerMod = require('./build/main/ai-manager.cjs');
} catch (e) {
  console.warn('[ai] manager 缺失，AI 推理不可用：', e && e.message);
}
let aiWorker = null;
function aiWorkerInst() {
  if (!aiManagerMod || !aiModels) return null;
  const model = aiModels.FILES.find((f) => f.role === 'model');
  const dir = aiModelDir();
  if (!model || !dir) return null;
  if (!aiWorker) {
    aiWorker = new aiManagerMod.AiWorker({
      modelPath: path.join(dir, model.name),
      wasmDir: dir,
      idleMs: 30000
    });
  }
  return aiWorker;
}

/** 本地 OCR 组件与 AI 组件同目录；没有单独的 userData 子目录。 */
function ocrModelDir() {
  return aiModelDir();
}

/**
 * pv-model://models/<名字> 的唯一服务端。
 * 只服务清单里的四个文件名（不是「目录里有什么给什么」）：
 * 这个目录用户能写，白名单是它和「任意本地文件读取」之间的那条线。
 * 目录穿越在这里不是「挡一下」，而是**根本没有路径拼接** —— 名字必须逐字命中。
 */
const AI_MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream',
  '.tar': 'application/octet-stream'
};
function aiServeUrl(rawUrl) {  let name = '';
  try { name = decodeURIComponent(new URL(rawUrl).pathname).replace(/^\/+/, ''); } catch { /* 非法 URL */ }
  /* AI 四件 + 本地 OCR 四件共用这条协议。名字必须逐字命中任一清单。 */
  const all = [...(aiModels ? aiModels.FILES : []), ...(ocrModels ? ocrModels.FILES : [])];
  const hit = all.find((f) => f.name === name);
  if (!hit) return new Response('forbidden', { status: 403 });
  const file = path.join(aiModelDir(), hit.name);
  let st;
  try { st = fs.statSync(file); } catch { return new Response('not found', { status: 404 }); }
  if (!st.isFile()) return new Response('not found', { status: 404 });
  /* BiRefNet 模型 94MB，不能再 readFileSync 整个读进主进程。
     流式返回；content-length 用 stat 给，ORT 的 fetch 才能显示/校验进度。
     COEP 页面里的 pv-model 资源需要 CORP；CORS 给 fetch 用。 */
  const body = Readable.toWeb(fs.createReadStream(file));
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': AI_MIME[path.extname(hit.name).toLowerCase()] || 'application/octet-stream',
      'content-length': String(st.size),
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'cross-origin-resource-policy': 'cross-origin'
    }
  });
}

/** 当前壳：'' | 'next'，供渲染层与调试查询。
 *  初始值是空串而不是猜一个名字：在 loadShell 定下来之前猜错方向，
 *  诊断时最误导。 */
let currentShell = '';
/**
 * 真实加载模式。currentShell 只说「想用哪个壳」，这里说「最后怎么加载成功的」。
 *   next-app | next-file | error
 */
/**
 * 当前加载模式。初始必须是 'loading'：
 * 外部工具（门禁、诊断）在加载完成前读 shell:info 时，提前给出的名字会被误读。
 */
let shellMode = 'loading';
let shellError = '';
let appProtocolReady = false;

function shellRoots() {
  return {
    next: path.join(__dirname, 'build', 'renderer')
  };
}

/**
 * 选择要加载的壳。
 *
 * 2026-12 起只有 next 一个壳（旧壳 app/ 与 --shell=legacy 已删）。
 * 仍然保留 --shell / PV_SHELL 的解析，是为了让旧快捷方式与调试脚本给出
 * 明确的一行日志，而不是静默跑在新壳上。
 */
function pickShell() {
  const arg = process.argv.find((a) => a.startsWith('--shell='));
  let want = arg ? arg.slice('--shell='.length) : '';
  if (!want && process.argv.includes('--next')) want = 'next';
  if (!want && process.env.PV_SHELL) want = process.env.PV_SHELL;
  if (!want) return 'next';
  if (want === 'next') return want;
  console.warn(`[shell] 忽略 --shell=${want}（旧壳已移除），按 next 启动`);
  return 'next';
}

/**
 * 真正会被加载的壳。现在只有一个，函数保留是为了给 createWindow 一个
 * 与 loadShell 同源的判断点（preload 必须与页面同一套契约）。
 */
function effectiveShell() {
  return 'next';
}

const IMG_EXT = new Set([
  '.jpg', '.jpeg', '.jfif', '.png', '.webp', '.bmp', '.gif', '.ico', '.avif',
  '.tif', '.tiff', '.heic', '.heif'
]);

let win = null;
/* PDF 查看窗口。Electron 自带 Chromium PDF 阅读器，单独开一个原生查看窗口
   比在主界面里模拟一套翻页/缩放更可靠；它是同一个应用的子窗口，不是甩给外部程序。 */
let pdfWin = null;
let pendingOpen = null;
/* 窗口「真的显示出来」的信号。渲染层拿到命令行路径就立刻开图，而那一刻窗口可能还是
   构造时的尺寸 —— 预览长边取的是 cv 的宽高，于是第一张图的预览比稳定值大一点。
   等这个 promise 再交付路径，预览就在最终尺寸上算。 */
let winShown = Promise.resolve();
let allowClose = false;   // 用户确认过（或没有未保存修改），可以真关
let closeAsking = false;  // 已经发过“要不要保存”的询问，别重复弹
/* 渲染进程崩溃时刻。窗口重建不是无条件的：页面里若有「一启动就崩」的 bug，
   无脑重建会变成无限重启，用户看到的是程序在疯狂闪烁。 */
let crashTimes = [];

/* ---------------- 设置持久化 ----------------
 *
 * 三层职责分清楚，别混：
 *   ① 目录选哪个 —— SET.dataDirFor（便携模式：exe 同级有 data\ 就用它）
 *   ② 文件里该有什么形状 —— SET.migrate（版本号 / 夹取 / 未知键原样带走）
 *   ③ 怎么落盘 —— 这里（临时文件 + rename，中途失败不留半个 JSON）
 *
 * 为什么③要原子写：settings.json 是**唯一**记着主题、最近打开、窗口位置的地方。
 * 直接 writeFileSync 写到一半断电，下次启动就是一个被截断的 JSON，
 * 用户看到的是「设置全丢了」而且程序还没法告诉他为什么。 */
let dataDirCache = '';
/** 安装器「存储位置」页选的数据目录（R2 安装 1）。
 *
 *  载体是 `<程序目录>\data-dir.txt`（NSIS 写 UTF-16LE），不是注册表：
 *  注册表要读就得起 `reg query`，而它的输出走控制台代码页 —— 中文路径在
 *  UTF-8 解码下会烂掉，还得判系统语言。文件没有这个歧义。
 *
 *  只认打包态：开发时的 exe 是 node_modules 里的 electron.exe，
 *  那儿出现的 data-dir.txt 只可能是上一次装的东西，与当前仓库无关。
 */
function installDataDir() {
  try {
    if (!app.isPackaged) return '';
    const p = path.join(path.dirname(app.getPath('exe')), 'data-dir.txt');
    if (!fs.existsSync(p)) return '';
    return SET.parseInstallDataDir(fs.readFileSync(p, 'utf16le'));
  } catch { return ''; }
}
function dataDir() {
  if (dataDirCache) return dataDirCache;
  const ud = app.getPath('userData');
  let dir = ud;
  try {
    /* 用户指定的数据目录优先（2026-12-05：缓存不要固定在 C 盘）。
       只认绝对路径 —— 相对路径取决于进程的工作目录，写进设置之后没法解释。 */
    const want = settings && typeof settings.dataDir === 'string' ? settings.dataDir : '';
    /* 三档，顺序有意义：程序里选过的 > 装的时候选的 > 便携/默认。
       中间这档就是「安装 1」：装的时候选了 D:\图片数据，程序第一次跑就该落在那里，
       而不是先用 %APPDATA% 建一堆缓存、等用户进设置再搬。 */
    const tries = [want, installDataDir()].filter((x) => x && /^[A-Za-z]:[\\/]|^\\\\/.test(x));
    for (const w of tries) {
      try { fs.mkdirSync(w, { recursive: true }); } catch { /* 建不出来就试下一档 */ }
      if (fs.existsSync(w)) { dir = w; break; }
    }
    if (dir === ud && !tries.length && app.isPackaged) {
      /* 只在打包态认便携：开发时的 exe 是 node_modules 里的 electron.exe，
         在那儿认 data 目录毫无意义（而且会往依赖目录里写东西）。 */
      const exeDir = path.dirname(app.getPath('exe'));
      dir = SET.dataDirFor(exeDir, ud, fs.existsSync(path.join(exeDir, 'data')));
    }
  } catch { /* 拿不到就退回 userData */ }
  dataDirCache = dir;
  return dir;
}
function settingsPath() {
  return path.join(dataDir(), 'settings.json');
}
/** 迁移时改了什么（给「设置」面板显示一行提示，别让用户以为我们偷偷改了东西） */
let settingsNotes = [];
function readSettings() {
  let raw = {};
  const file = settingsPath();
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    /* 文件不存在是全新安装（正常）；存在但读不动才是要记的 */
    if (fs.existsSync(file)) {
      /* 启动时 createWindow 会用默认设置覆盖 settings.json。先留一份 .bak，
         用户才有机会找回坏文件里还能认出的内容；提示文案也必须说真话。 */
      let backed = false;
      try {
        fs.copyFileSync(file, file + '.bak');
        backed = true;
      } catch { /* 备份失败就按原样处理，至少不谎称已备份 */ }
      settingsNotes = [backed
        ? '设置文件读不动，已按默认值启动（原文件已备份为 settings.json.bak）'
        : '设置文件读不动，按默认值启动（原文件保留未动）'];
    }
    raw = {};
  }
  const m = SET.migrate(raw);
  /* 读不动与迁移说明都要留着：坏文件按默认值启动后同样会走一遍迁移，
     若用迁移说明覆盖掉「读不动（已备份）」，面板就会误报成「设置已升级」。 */
  if (m.notes.length) settingsNotes = settingsNotes.concat(m.notes);
  return m.value;
}
let settings = {};
let settingsTimer = 0;
function doWriteSettings() {
  const file = settingsPath();
  const tmp = file + '.tmp';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), 'utf8');
    fs.renameSync(tmp, file);          // 同分区 rename 是原子的：要么旧文件，要么新文件
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* 没写成就没有 tmp */ }
  }
}
function writeSettings() {
  if (settingsTimer) { clearTimeout(settingsTimer); settingsTimer = 0; }
  doWriteSettings();
}
/* 预加载会频繁读文件，记录“最近打开”没必要每次都写盘 */
function writeSettingsSoon() {
  if (settingsTimer) return;
  settingsTimer = setTimeout(() => { settingsTimer = 0; doWriteSettings(); }, 500);
}

/* ---------------- 编辑内容恢复（F11 第三轮） ----------------
 * 方案 679 行：编辑中每 3 分钟写 `.pvrecover`，启动提示恢复。
 *
 * 分工：**形状与取舍在 src/main/recover.cjs**（纯函数、有判据），这里只做三件事 ——
 *   ① 选路径（走 dataDir，便携模式下跟着 exe 走）；
 *   ② 原子落盘（tmp + rename，与 settings 同一条路）；
 *   ③ 决定「读完这份快照还能不能用」（源文件还在不在）。
 *
 * 为什么「源文件不在就丢掉快照」而不是留着：快照里只有 op 链与参数，没有像素 ——
 * 源文件没了，这份快照**一像素也重放不出来**。留着它只会让下次启动再提示一次
 * 「有未保存的编辑」，把用户引到一个永远恢复不了的死胡同。
 */
function recoverFile() {
  return REC.snapshotPath(dataDir(), path);
}

/** 落盘一份快照。渲染层送来的 matte.data 已经按字节数组传过 IPC（省一次 base64）。 */
function saveRecover(snap) {
  const p = REC.pack(snap);
  if (!p.ok) return { ok: false, why: p.why };
  const file = recoverFile();
  const tmp = file + '.tmp';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, p.text, 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 没写成就没有 tmp */ }
    return { ok: false, why: String((e && e.message) || e) };
  }
  return { ok: true, bytes: p.text.length, file };
}

/**
 * 读一份快照。**不删** —— 删的时机在渲染层成功恢复之后（recover:drop）。
 *
 * 为什么不在这里删：读完就删，一旦渲染层在重放中途崩掉（正是这个功能要救的场景），
 * 快照就没了，用户第二次开机连提示都看不到。
 */
function peekRecover() {
  const file = recoverFile();
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { ok: false, why: '没有快照' };
  }
  const u = REC.unpack(text);
  if (!u.ok) {
    /* 读不懂的快照留档再让路：这份文件是我们写坏的证据，删掉就再也查不出为什么 */
    try { fs.renameSync(file, file + '.bad-' + Date.now()); } catch { /* 改名失败就下次再说 */ }
    LOG.warn('恢复', '快照读不懂，已改名留档', { why: u.why });
    return { ok: false, why: u.why, bad: true };
  }
  const snap = u.snap;
  if (!fs.existsSync(snap.src)) {
    try { fs.unlinkSync(file); } catch { /* 删不掉也不影响本次启动 */ }
    LOG.warn('恢复', '源文件已不在，快照作废', { src: snap.src });
    return { ok: false, why: `源文件已不在：${snap.src}`, dropped: true };
  }
  return { ok: true, snap };
}

function dropRecover() {
  try { fs.unlinkSync(recoverFile()); return { ok: true }; } catch { return { ok: true, noop: true }; }
}

/* ---------------- 日志 ----------------
 * 口径（方案 1716 行）：记录路径 / 格式 / 尺寸 / 操作 / 堆栈，**不记录图片内容**。
 * 脱敏在 src/main/log.cjs 里做（键名黑名单 + 长度上限），这里只管落盘。
 *
 * 三条设计约束，都是踩过的：
 *   ① 日志写不进去**不能**影响用户 —— 磁盘满、目录只读、被杀软锁住都发生过，
 *      所以每一次文件操作都包 try，失败就只剩控制台那一份；
 *   ② 必须在 app ready 之前可用：单实例抢锁失败就发生在 ready 前，
 *      而「为什么第二个窗口没起来」正是最需要日志的一刻 → dataDir() 内部自己兜底；
 *   ③ 单文件有上限：不加的话一次调试开着程序跑一天就能写出几十 MB，
 *      用户想发给开发者都没法发。
 */
let logDirReady = false;
function logDir() {
  const dir = path.join(dataDir(), 'logs');
  if (!logDirReady) {
    logDirReady = true;
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 建不出来就一直走控制台 */ }
    /* 启动时清一次旧日志，不用定时器：一天可能只启动一次，
       定时器要等 24 小时才有机会跑，而那台机器早就关了。 */
    try {
      const names = fs.readdirSync(dir);
      for (const n of LOG.pruneList(names, Date.now())) {
        try { fs.unlinkSync(path.join(dir, n)); } catch { /* 被占用就下次再说 */ }
      }
    } catch { /* 忽略 */ }
  }
  return dir;
}

/** 写一行日志。任何情况下都不抛 */
function pvLog(level, msg, extra) {
  try {
    const lv = LOG.normalizeLevel(level);
    const c = lv === 'error' ? 'error' : (lv === 'warn' ? 'warn' : 'log');
    if (extra === undefined) console[c]('[log]', msg);
    else console[c]('[log]', msg, extra);
  } catch { /* 忽略 */ }
  let line = '';
  try { line = LOG.formatLine({ at: Date.now(), level, msg, extra }); } catch { return; }
  if (!line) return;
  try {
    const dir = logDir();
    const file = LOG.fileForDay(dir, Date.now());
    let size = 0;
    try { size = fs.statSync(file).size; } catch { /* 今天第一次写 */ }
    if (LOG.shouldRotate(size)) {
      let names = [];
      try { names = fs.readdirSync(dir); } catch { /* 忽略 */ }
      const to = path.join(dir, LOG.rotateName(path.basename(file), names));
      try { fs.renameSync(file, to); } catch { /* 换不动就继续往原文件写 */ }
    }
    fs.appendFileSync(file, line + '\n', 'utf8');
  } catch { /* 磁盘满 / 没权限：不该影响用户 */ }
}

/* ---------------- 主题 ----------------
 * 主进程只管「窗口外壳」这三样：backgroundColor、标题栏遮罩色、窗口控件符号色。
 * 页面配色全在 src/renderer/shell.css 的 [data-theme="..."] 里 —— 颜色只有一份。
 *
 * 为什么主进程还要存这几个值：窗口在页面加载完之前就得有底色，否则主题是浅色时
 * 会先闪一帧深灰。所以 bg 必须和 CSS 的 --bg 完全一致，这不是注释约定：
 * 门禁会拿 win.getBackgroundColor() 和 computed --bg 对账，不一致直接判红。
 */
const THEMES = {
  dark: { bg: '#16171b', panel: '#1b1d22', symbol: '#b9bfc9' },
  midnight: { bg: '#0f1521', panel: '#141c2b', symbol: '#b7c6dd' },
  warm: { bg: '#1a1613', panel: '#201b16', symbol: '#d8c6b0' },
  light: { bg: '#f2f3f6', panel: '#ffffff', symbol: '#3b414b' }
};
const THEME_NAMES = Object.keys(THEMES);
function pickTheme(v) { return THEME_NAMES.includes(v) ? v : 'dark'; }
function themeOf() { return pickTheme(settings.theme); }

/** 把 #rrggbb 按 k（0~1）压暗。弹窗遮罩是「页面压暗 45%」，
    标题栏是系统画的、不参与合成，只能自己算出同一个暗度推过去，
    否则用户看到的就是「弹窗开着，右上角三颗按钮还是亮的白」。 */
function dimHex(hex, k) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255]
    .map((v) => Math.round(v * (1 - k)).toString(16).padStart(2, '0'));
  return '#' + ch.join('');
}

function applyWindowTheme(name, dim) {
  const c = THEMES[pickTheme(name)];
  if (!win || win.isDestroyed()) return;
  try { win.setBackgroundColor(c.bg); } catch { /* 平台不支持就只留页面配色 */ }
  try {
    // 标题栏是系统画的（titleBarOverlay），页面改了颜色它不会跟，必须单独推。
    // dim = 有模态弹窗开着（2026-12-05 R2 通用 15）。
    win.setTitleBarOverlay({
      color: dim ? dimHex(c.panel, 0.45) : c.panel,
      symbolColor: dim ? dimHex(c.symbol, 0.35) : c.symbol,
      height: 40
    });
  } catch { /* 非 Windows / 旧 Electron 忽略 */ }
}

/* ---------------- 命令行 / 打开方式 ---------------- */
function argImagePath(argv) {
  for (const a of argv.slice(1).reverse()) {
    if (!a || a.startsWith('-')) continue;
    try {
      const p = path.resolve(a);
      const st = fs.statSync(p);
      if (st.isFile() && (IMG_EXT.has(path.extname(p).toLowerCase()) || path.extname(p).toLowerCase() === '.pdf')) return p;
      if (st.isDirectory()) return p;
    } catch { /* 不是路径 */ }
  }
  return null;
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  /* 第二个实例：把「没抢到锁」记下来再退。用户报「双击两次只出来一个窗口、
     第二个是不是悄悄死了」时，这条是唯一凭据。 */
  pvLog('info', '已有实例在运行，本进程退出', { argv: process.argv.slice(1) });
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
    const p = argImagePath(argv);
    if (p && win) win.webContents.send('open-path', p);
  });
}

/* ---------------- 窗口 ---------------- */
/** 上次记住的窗口位置可能落在已拔掉的显示器上，校验一下免得窗口“消失” */
function usableBounds(b) {
  if (!b || !b.width || !b.height) return null;
  try {
    const ok = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y;
    });
    return ok ? b : null;
  } catch {
    return null;
  }
}

/**
 * 加载后确认「真的是我们的页面」，而不是 Chromium 的错误页。
 * 只看 loadURL 有没有 resolve 是不够的：协议 404 也会 resolve 成错误页。
 *
 * 第三版复测 M5：next 的 boot 是异步的，页面加载完成时 __pv.ready 还是 false；
 * 之前只查 body.childElementCount，于是「boot 抛错、页面只剩一坨 <pre>」也算活着，
 * 不会触发回退，用户停留在一个半残页面上。这里对 next 额外要求：
 *   #stage 存在 + __pv.ready === true，并且排除错误页形态（#main-frame-error / body>pre）。
 * 两个页面模板都没有 <pre>，所以 body>pre 只可能是 boot 失败注入的。
 */
async function pageIsAlive(w, wantNext = false) {
  const t0 = Date.now();
  const limit = wantNext ? 3000 : 800;
  for (;;) {
    let r = null;
    try {
      r = await w.webContents.executeJavaScript(
        `(() => ({
           ready: document.readyState,
           kids: document.body ? document.body.childElementCount : 0,
           err: !!document.querySelector('#main-frame-error, body > pre'),
           stage: !!document.getElementById('stage'),
           pv: !!(window.__pv && window.__pv.ready)
         }))()`,
        true
      );
    } catch {
      return false;   // 导航未完成或渲染进程已崩：此时任何结论都不可靠
    }
    const ok = !!(r && !r.err && r.kids > 0 && r.ready !== 'loading'
      && (!wantNext || (r.stage && r.pv)));
    if (ok) return true;
    // next 的 boot 是异步的（__pv.ready 在 boot() 末尾才置 true），不能第一次就判死
    if (Date.now() - t0 > limit) return false;
    await new Promise((res) => setTimeout(res, 150));
  }
}

/**
 * 加载渲染层。两级回退，任何一级失败都不会白屏：
 *   app://next/ → file://next/
 * 每一级都验页面真活着；全挂则显示内置错误页并把原因暴露给 shell:info。
 */
async function loadShell(w) {
  const roots = shellRoots();
  currentShell = 'next';
  /* 只在没显式指定壳时打一行，方便排「旧快捷方式还在传 --shell」 */
  if (!process.argv.some((a) => a.startsWith('--shell='))) {
    console.log('[shell] 按 next 启动');
  }

  // 第一级：app://（协议没起来就直接走 file://）
  if (appProtocolReady) {
    try {
      await w.loadURL('app://next/index.html');
      if (await pageIsAlive(w, true)) {
        shellMode = 'next-app';
        shellError = '';
        return;
      }
      console.warn('[shell] app:// 加载出来是空页面，退回 file://');
      shellError = 'app:// 空白页';
    } catch (e) {
      console.warn('[shell] app:// 加载失败，退回 file://：', e && e.message);
      shellError = 'app:// ' + ((e && e.message) || '失败');
    }
  }

  // 第二级：file://（同壳降级）
  try {
    if (fs.existsSync(path.join(roots.next, 'index.html'))) {
      await w.loadFile(path.join(roots.next, 'index.html'));
      if (await pageIsAlive(w, true)) {
        shellMode = 'next-file';
        return;
      }
      shellError += ' / next-file 空白页';
    } else {
      shellError += ' / next-file 不存在';
    }
  } catch (e) {
    shellError += ' / next-file ' + ((e && e.message) || '失败');
  }

  // 全挂：给一个能看懂的错误页，而不是白屏
  shellMode = 'error';
  console.error('[shell] 所有渲染层都加载失败：', shellError);
  try {
    await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
      `<!doctype html><meta charset="utf-8"><body style="background:#16171b;color:#e6e8ee;font:14px/1.7 'Microsoft YaHei UI',sans-serif;padding:40px">
       <h2 style="color:#ff6b6b">界面加载失败</h2>
       <p>渲染层文件缺失或损坏。请重新运行 <code>npm run build</code> 或重装程序。</p>
       <p style="color:#8b93a1">诊断：${String(shellError).replace(/[<>&]/g, '')}</p></body>`
    ));
  } catch { /* 连 data: 都失败就真的没辙了 */ }
}

function createWindow() {
  /* 尺寸语义（2026-11-29 修）：settings.bounds 存的是**客户区**尺寸。
     原先存 getBounds()（窗口外框宽）再当 BrowserWindow.width 用，两者在 125% 缩放下并不互逆 ——
     每开一次窗口就多吃一条隐藏边框。实测同一张图连开 6 次：
     innerWidth 1462 → 1468 → 1474 → 1480 → 1484 → 1490，用户看到的是「预览一次比一次大」。
     外框坐标 x/y 两边共用，只有宽高换成客户区。构造参数在 hidden titleBar 下仍按外框算，
     所以下面 :941-942 显式 setContentSize() 对齐一次，不靠构造参数。 */
  const saved = usableBounds(settings.bounds);
  /* 旧格式（2026-11-29 之前写的 settings.json）存的是外框，没有 content 标记。
     先用它按外框建窗，创建后立刻把真实客户区尺寸按新格式记回去，下一次启动就对齐。 */
  const oldBounds = !!(saved && !saved.content);
  const bounds = saved || { width: 1460, height: 940, content: true };
  /* preload 只有一份：页面与它必须同一套契约（旧壳已删，不再有第二种组合） */
  const preload = 'preload-next.js';
  const th = THEMES[themeOf()];

  win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    minWidth: 980,
    minHeight: 640,
    show: false,
    /* 窗口底色 + 标题栏色都跟主题走：页面还没画出第一帧时，用户看到的就是这个颜色。
       和 shell.css 的 --bg / --panel 不一致就会闪一下（浅色主题最明显）。 */
    backgroundColor: th.bg,
    title: '阅图',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: th.panel, symbolColor: th.symbol, height: 40 },
    webPreferences: {
      preload: path.join(__dirname, preload),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false,
      /* 界面缩放（P1-59）：必须在这里给，不能等 dom-ready 再 setZoomFactor ——
         那样第一帧是 100%，加载完才跳到 150%，每次启动都会闪一下。
         这是「启动时生效」的路径，运行中改档走 applyZoom()。 */
      zoomFactor: ZOOM_OK(settings.zoom) ? Number(settings.zoom) : 1
    }
  });

  Menu.setApplicationMenu(null);
  loadShell(win).catch((e) => {
    shellMode = 'error';
    shellError = String((e && e.message) || e);
    console.error('[shell] loadShell 抛错', e);
  });

  let markShown;
  winShown = new Promise((r) => { markShown = r; });
  win.once('ready-to-show', () => {
    win.show();
    markShown();
  });

  const saveBounds = () => {
    if (!win || win.isDestroyed() || win.isMaximized() || win.isFullScreen()) return;
    const b = win.getBounds();
    const [w, h] = win.getContentSize();
    /* content: true 是格式标记，别删 —— 没有它的旧数据会被当成外框（见 createWindow 顶部）。
       width/height 必须是客户区，否则下次启动又回到「每开一次大 6px」。 */
    settings.bounds = { x: b.x, y: b.y, width: w, height: h, content: true };
    writeSettings();
  };
  /* 构造参数在「Windows + titleBarStyle:'hidden'」下会被多算一条隐藏边框：
     设 1462 实际得到 1468，把 1468 存回去下次就变 1474（实测每轮 +6，用户看到预览一次比一次大）。
     窗口存在之后调 setContentSize() 是收敛的（1463→1464→1464），所以这里显式对齐一次。
     放在 show 之前：窗口还没显示，用户看不到任何中间态。
     旧格式（没有 content 标记）不强行改尺寸，只把真实客户区记成新格式。 */
  if (oldBounds) win.setContentSize(...win.getContentSize());
  else win.setContentSize(bounds.width, bounds.height);
  {
    const b = win.getBounds();
    const [w, h] = win.getContentSize();
    settings.bounds = { x: b.x, y: b.y, width: w, height: h, content: true };
    writeSettings();
  }
  win.on('resize', debounce(saveBounds, 400));
  win.on('move', debounce(saveBounds, 400));

  // 关闭前先问渲染进程：有未保存的修改就别直接关
  win.on('close', (e) => {
    if (allowClose) return;
    if (win.webContents.isDestroyed() || win.webContents.isCrashed()) return; // 页面已经挂了，直接关
    e.preventDefault();
    if (closeAsking) { win.focus(); return; }
    closeAsking = true;
    win.webContents.send('app:request-close');
    // 兜底：渲染进程万一没回应，12 秒后允许再点一次，不至于永远关不掉
    setTimeout(() => { closeAsking = false; }, 12000);
  });
  win.on('closed', () => { win = null; allowClose = false; closeAsking = false; });
  // 关机 / 注销时别再拦，否则系统关不掉
  win.on('session-end', () => { allowClose = true; });
  /* 渲染进程挂了（OOM、原生模块段错误、页面里的致命错误）：Chromium 会留在原地显示
     一张「悲伤脸」，用户以为程序坏了，实际只是页面进程没了 —— 重建通常就好。
     三条约束：① clean-exit 不重建（正常关闭会走到这儿）；② 60 秒内超过 3 次就停手，
     并明确告诉用户「反复崩溃」，而不是让窗口不停闪；③ 每次都要留日志，
     否则用户来报「闪一下就没了」时我们手上什么都没有。 */
  win.webContents.on('render-process-gone', (_e, details) => {
    const d = details || {};
    pvLog('error', '渲染进程结束', { reason: d.reason, exitCode: d.exitCode, serviceName: d.serviceName });
    if (d.reason === 'clean-exit') return;
    const now = Date.now();
    crashTimes = crashTimes.filter((t) => now - t < 60000);
    crashTimes.push(now);
    if (crashTimes.length > 3) {
      pvLog('error', '渲染进程反复崩溃，停止自动重建', { count: crashTimes.length, windowSec: 60, lastReason: d.reason });
      shellMode = 'error';
      shellError = '渲染进程反复崩溃（' + (d.reason || 'unknown') + '），已停止自动重建。';
      return;
    }
    setTimeout(() => {
      if (!win || win.isDestroyed()) { createWindow(); return; }
      try { win.webContents.reload(); } catch { try { win.reload(); } catch { /* 都没了 */ } }
    }, 300);
  });
  /* 全屏状态由主进程推，不由渲染层自己记：Esc、系统手势、macOS 绿灯都能改全屏，
     渲染层只认自己那次 invoke 的返回值，工具栏就会收起来再也回不来。 */
  const pushFs = (on) => {
    if (!win || win.isDestroyed()) return;
    try { win.webContents.send('win:fullscreen-changed', on); } catch { /* 窗口正在关 */ }
  };
  win.on('enter-full-screen', () => pushFs(true));
  win.on('leave-full-screen', () => pushFs(false));

  // 外部链接用系统浏览器（只放行 http/https，别的一律拒：避免 file:/ms-msdt: 之类被当链接打开）
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // 拖链接进来也别让页面自己跳走
  win.webContents.on('will-navigate', (e, url) => {
    e.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  });
}

function debounce(fn, ms) {
  let t = null;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

/** 启动时静默查一次更新：只推事件给渲染层，不弹窗、不打断手上的活 */
let updPrompted = '';
async function autoCheckUpdate() {
  if (!UPD || !win || win.isDestroyed()) return;
  try {
    const j = await UPD.latest();
    if (UPD.compare(j.ver, app.getVersion()) <= 0) return;
    if (updPrompted === j.ver) return;
    updPrompted = j.ver;
    pvLog('info', '发现新版本', { current: app.getVersion(), latest: j.ver });
    win.webContents.send('update:available', {
      ver: j.ver, size: j.size, name: j.name, page: j.page, notes: j.notes
    });
  } catch { /* 断网 / GitHub 不通：当没更新，不打扰用户 */ }
}

app.whenReady().then(() => {
  settings = readSettings();

  /* 启动这几行是排障的锚点：用户报「昨天还好今天图打不开」时，
     先看版本、壳、是不是便携目录 —— 这三个一变，问题范围就缩小一半。 */
  pvLog('info', '启动', {
    version: app.getVersion(),
    shell: effectiveShell(),
    packaged: app.isPackaged,
    dataDir: dataDir(),
    portable: !!(settings && settings.portable && settings.portable.on),
    settingsNotes: (settings && settings.notes) || []
  });

  /* 预热 sharp：首张缩略图的 require 要 166ms，落在用户第一次展开胶片条的时刻正好顶破
     首屏预算（实测 491ms）。挪到窗口起来之后、用户还没操作的空档。
     **不能太早**：require 会把 libvips 的代码页映射进来（+8MB 私有内存），
     而空载预算只有 215 —— 放在 1.2s 时正好落进门禁的 idle 采样窗口里（实测把 208 顶到 216）。
     2.5s 之后才预热；用户从启动到展开胶片条一般超过这个时间。 */
  setTimeout(() => { try { thumbSharp(); } catch { /* 没装上就算了 */ } }, 2500);

  // app:// 落盘注册。必须在 ready 之后、窗口创建之前完成，否则首次加载会拿不到 handler。
  if (pvProto) {
    try {
      session.defaultSession.protocol.handle('app', (req) => pvProto.handleRequest(shellRoots(), req.url));
      appProtocolReady = true;
    } catch (e) {
      console.warn('[shell] app:// handler 注册失败，退回 file://：', e && e.message);
    }
  }

  /* AI 组件：注册 pv-model + 清掉上一轮没下完的 .part。
     清理放在启动（不是「用到时」）：用户看到 14MB 的 .part 躺在目录里只会问「这是坏的么」。 */
  if (aiModels) {
    try {
      session.defaultSession.protocol.handle(aiModels.SCHEME, (req) => aiServeUrl(req.url));
      const n = aiModels.pruneParts(aiModelDir());
      if (n) console.log(`[ai] 清掉 ${n} 个半截文件（.part）`);
      /* OCR 的 .part 与 AI 的清单不同，必须用它自己的 prune 再过一遍 */
      if (ocrModels) {
        const m = ocrModels.pruneParts(aiModelDir());
        if (m) console.log(`[ocr] 清掉 ${m} 个半截文件（.part）`);
      }
    } catch (e) {
      console.warn('[ai] pv-model handler 注册失败，AI 抠图不可用：', e && e.message);
    }
  }

  pendingOpen = argImagePath(process.argv);
  createWindow();
  /* 启动 9 秒后查一次更新，只查安装版（开发版没有 version 落地的安装包，查了也没法装）。
     为什么等：首屏预算（空闲内存、首图耗时）是硬指标，网络请求不能挤在启动路径上。 */
  if (app.isPackaged && !process.env.PV_NO_UPDATE) {
    setTimeout(() => { void autoCheckUpdate(); }, 9000);
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  if (settingsTimer) { clearTimeout(settingsTimer); settingsTimer = 0; doWriteSettings(); }
  killOcrServer();
  killDecWorker();
  if (aiWorker) aiWorker.killNow();
  // 同步杀：before-quit 不能 await。Chromium 的 Job 对象也会兜底，但显式更可控。
  if (pixelWorker) pixelWorker.killNow();
  try { thumbPool.shutdown(); } catch { /* 忽略 */ }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

/* ---------------- 进程级兜底 ----------------
 * 主进程里没有「窗口」可以重建，状态未知时继续跑，可能把 settings.json 与缩略图缓存
 * 写坏。所以策略分级，而不是一刀切：
 *   单次未捕获异常 → 记日志后继续（定时器里一个 TypeError 不该让用户丢掉手头的图）；
 *   60 秒内超过 5 次 → 说明是系统性坏掉，app.exit(1)，让用户重开。
 * 未处理的 Promise 拒绝单独记 warn、不计数：它常常只是「某个请求失败了」，
 * 与主进程状态无关，不该把程序拖下水。 */
let uncaughtTimes = [];
/* 重入守卫。stdout 是断开的管道时（`| head` 读完就退、被当服务拉起、快捷方式丢掉输出），
   pvLog 里的 console 写会抛 EPIPE；那异常又被 uncaughtException 接回本函数，
   于是 pvLog → console → EPIPE → onFatalStage → pvLog……自我放大。
   2026-12-05 实测一分钟刷 3834 条，日志被自己刷到 2MB 触发轮转，「启动」那行被转到
   .log.1 里，排障锚点消失（门禁 sys/log-boot 就是这么红的）。
   两条路一起堵：EPIPE 类错误直接不当作程序故障；处理期间再进来的只可能是它自己的失败。 */
let fatalBusy = false;
function onFatalStage(err) {
  const msg = String((err && err.message) || err || '');
  /* 「没人看输出」不是产品坏了：不记 error、不计数、不退出 */
  if (/EPIPE|EIO|ERR_STREAM_DESTROYED|broken pipe/i.test(msg)) return;
  if (fatalBusy) return;
  fatalBusy = true;
  try {
    pvLog('error', '主进程未捕获异常', err);
    const now = Date.now();
    uncaughtTimes = uncaughtTimes.filter((t) => now - t < 60000);
    uncaughtTimes.push(now);
    if (uncaughtTimes.length > 5) {
      pvLog('error', '主进程反复异常，退出', { count: uncaughtTimes.length, windowSec: 60 });
      try { app.exit(1); } catch { process.exit(1); }
    }
  } finally {
    fatalBusy = false;
  }
}
process.on('uncaughtException', onFatalStage);
process.on('unhandledRejection', (e) => pvLog('warn', '未处理的 Promise 拒绝', e));

/* GPU / 工具进程挂了：记一笔就够。Chromium 自己会重启它们，我们插手反而容易把画面弄黑。 */
app.on('child-process-gone', (_e, d) => {
  const x = d || {};
  pvLog('warn', '子进程结束', { type: x.type, reason: x.reason, exitCode: x.exitCode, name: x.name });
});

/* ---------------- IPC：文件 ---------------- */
async function listImages(dir, opts) {
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const picks = entries.filter((e) => e.isFile() && IMG_EXT.has(path.extname(e.name).toLowerCase()));
  const files = [];
  /* light：胶片条只要路径、名字、顺序。2000 个 stat 实测 190ms，占首屏预算的三分之二 ——
     而 size/mtime 在胶片条里一个都没用（缩略图缓存 key 由主进程自己 stat）。
     legacy 的列表要显示体积，所以它不传 light，走原来的全量 stat。 */
  if (opts && opts.light) {
    for (const e of picks) {
      files.push({ path: path.join(dir, e.name), name: e.name, size: 0, mtime: 0, ext: path.extname(e.name).toLowerCase(), isDir: false });
    }
    return sortEntries(files, { by: 'name', dir: 'asc' });
  }
  // 分批并发 stat：1200 张从“同步阻塞 147ms、窗口拖不动”变成不挡消息循环
  /* 2000 张目录实测：32 并发 195ms，96 并发约 90ms。
     首屏预算 300ms 里这段占掉三分之二，不能只按「不挡消息循环」来配。 */
  const CONC = 96;
  for (let i = 0; i < picks.length; i += CONC) {
    const part = await Promise.all(picks.slice(i, i + CONC).map(async (e) => {
      const full = path.join(dir, e.name);
      try {
        const st = await fsp.stat(full);
        return { path: full, name: e.name, size: st.size, mtime: st.mtimeMs, ext: path.extname(e.name).toLowerCase(), isDir: false };
      } catch {
        return null;
      }
    }));
    for (const f of part) if (f) files.push(f);
  }
  return sortEntries(files, { by: 'name', dir: 'asc' });
}

/** 记住上次选过的目录，下次打开对话框直接落在这里 */
function lastDir() {
  const d = settings.lastDir;
  try { if (d && fs.existsSync(d)) return d; } catch { /* 忽略 */ }
  return app.getPath('pictures');
}
function rememberDir(p) {
  if (!p) return;
  try { if (!fs.statSync(p).isDirectory()) p = path.dirname(p); } catch { return; }
  settings.lastDir = p;
  writeSettings();
}

ipcMain.handle('dialog:open-images', async (_e, opt) => {
  const o = opt || {};
  const r = await dialog.showOpenDialog(win, {
    title: o.title || '打开图片或 PDF',
    defaultPath: o.defaultPath || lastDir(),
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '图片', extensions: ['jpg', 'jpeg', 'jfif', 'png', 'webp', 'bmp', 'gif', 'ico', 'avif'] },
      { name: 'PDF', extensions: ['pdf'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  });
  if (r.canceled) return [];
  if (r.filePaths[0]) rememberDir(r.filePaths[0]);
  return r.filePaths;
});

ipcMain.handle('dialog:open-folder', async (_e, opt) => {
  const o = opt || {};
  const r = await dialog.showOpenDialog(win, {
    title: o.title || '打开文件夹',
    defaultPath: o.defaultPath || lastDir(),
    properties: ['openDirectory', 'createDirectory']
  });
  if (r.canceled || !r.filePaths[0]) return null;
  /* R57 第 7 条：调用方传 remember:false 时只把本次选的目录当对话框默认位置，
     不写进 settings.lastDir（例如工作台「移动到…」要求关闭软件后忘记目录）。 */
  if (o.remember !== false) rememberDir(r.filePaths[0]);
  return r.filePaths[0];
});

/* 多选目录（文件夹工作台）：一次挑多个文件夹加进库。
   与上面那条分开而不是加个 opt.multi 分支 —— 两条的返回类型不同（string | string[]），
   合在一起就得让调用方判断「这次是数组还是字符串」，那种分支迟早会有一边漏判。 */
ipcMain.handle('dialog:open-folders', async (_e, opt) => {
  const o = opt || {};
  const r = await dialog.showOpenDialog(win, {
    title: o.title || '添加文件夹（可多选）',
    defaultPath: o.defaultPath || lastDir(),
    properties: ['openDirectory', 'multiSelections', 'createDirectory'],
    buttonLabel: '添加'
  });
  if (r.canceled || !r.filePaths.length) return [];
  rememberDir(r.filePaths[0]);
  return r.filePaths;
});

/* ---------------- 目录监听：一次只盯当前目录 ----------------
 *
 * 只盯当前目录而不是递归盯整棵树：用户看的是这一个目录，递归 watch 一个
 * 几千个子目录的盘根会立刻把 handle 吃满（Windows 上还会静默丢事件）。
 *
 * 换目录就换 watcher：`createWatcher` 的 stop() 是终态（spec W04 判「stop 之后
 * 不再回调」），所以不能复用，直接丢掉旧的建新的。
 *
 * 事件推给渲染层的是差集（added/removed）加「脏名字」（changed）：
 * 渲染层不需要自己再 diff，也不需要知道 Windows 发了几次事件。
 */
let dirWatcher = null;
let dirWatched = '';
const isImgName = (n) => IMG_EXT.has(path.extname(n).toLowerCase());

function watchCurrentDir(dir) {
  if (dirWatched === dir && dirWatcher) return dirWatcher;
  if (dirWatcher) { try { dirWatcher.stop(); } catch { /* 已停 */ } }
  dirWatcher = null;
  dirWatched = '';
  if (!dir) return null;
  try {
    dirWatcher = createWatcher({
      dir,
      filter: isImgName,
      onEvent: (e) => {
        const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed());
        if (!w) return;
        const added = new Set(e.added);
        /* names 是「事件点到过的名字」，包含新增与删除的；这里只留「本来就在、
           这次被写过」的，交给渲染层去 invalidate 缩略图。 */
        const changed = e.names.filter((n) => !added.has(n) && !e.removed.includes(n));
        w.webContents.send('dir:changed', { dir: e.dir, added: e.added, removed: e.removed, changed });
      },
      onFail: (info) => {
        /* 监视「本来在工作、后来断了」（目录被删/移动/权限变了）：说一句。
           不说的后果是「别处删了图，这里还在，用户以为文件删不掉」。
           注意 `fs.watch` 一开始就抛的情况（网络盘）不走这里 —— 那不算坏。 */
        dirWatcher = null;
        dirWatched = '';
        HEALTH.report('watch', { reason: (info && info.reason) || 'watch-lost' });
      }
    }).start();
    dirWatched = dir;
  } catch { /* 监听不上（网络盘/权限）：退化成手动刷新，不弹错 */ }
  return dirWatcher;
}

ipcMain.handle('scan:dir', async (_e, dir, opts) => {
  /* 先把缩略图 worker 池支起来：它们要 require sharp（约 166ms × 4 并行），
     和扫描同时跑，等渲染层来要缩略图时已经就绪。晚一步就是 22 张全压在
     主进程的 4 路 libuv 上（实测 518ms）。 */
  if (opts && opts.light) thumbPool.ensure(sharpLocate.resolveSharpDir());
  const files = await listImages(dir, opts);
  settings.lastDir = dir;
  writeSettings();
  /* next 壳要的是「快出清单，缩略图随后补」：扫描一完成就预热前 32 张，
     让缩略图生成与首帧渲染并行，而不是等用户滚到胶片条才逐张算。 */
  if (opts && opts.light) void warmThumbs(files, 32);
  watchCurrentDir(dir);
  return { dir, files };
});

/* ---------------- 目录树：把「有图片的子文件夹」一起扫出来 ----------------
   工作台里左边栏要能表现父子关系，所以打开一个文件夹时顺手看看它的子目录。
   只保留「子树里至少有一张图片」的子目录，避免把 node_modules 这类空壳塞进去。 */
async function listDirs(dir) {
  let es = [];
  try { es = await fsp.readdir(dir, { withFileTypes: true }); } catch { return []; }
  /* 子目录**必须排序**（2026-12-06 用户定案：工作台「按照文件夹的顺序显示」）。
     readdir 给的是文件系统顺序：NTFS 上通常近似按名字，但不保证，FAT/网络盘上
     更可能是写入顺序 —— 于是「同一个文件夹，两次打开组的顺序不一样」，而工作台
     的清单是把每个文件夹的图整块拼起来的，组顺序一变，整片图就跟着跳。
     比较器与 listImages 共用 sortEntries 那一把尺子（zh-CN + numeric），
     所以「2024-9」排在「2024-10」前面，和文件名的规则一致。 */
  return sortEntries(
    es
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== '$RECYCLE.BIN')
      .map((e) => ({ name: e.name, path: path.join(dir, e.name), isDir: true })),
    { by: 'name', dir: 'asc', foldersFirst: true }
  ).map((e) => e.path);
}

async function scanNode(dir, depth, ctx) {
  if (ctx.nodes >= ctx.budget) return null;
  ctx.nodes++;
  const [files, subs] = await Promise.all([
    listImages(dir),
    depth < ctx.maxDepth ? listDirs(dir) : Promise.resolve([])
  ]);
  let name = path.basename(dir);
  if (!name) name = dir;            // 盘符根目录 C:\ 的 basename 是空串
  const node = { path: dir, name, files, children: [] };
  for (const s of subs) {
    if (ctx.nodes >= ctx.budget) break;
    const c = await scanNode(s, depth + 1, ctx);
    /* 只留「子树里真的有图」的目录（2026-12-04）。
       但工作台（keepEmpty，2026-12-05 用户要求「父文件夹下没有图片的所有子文件夹都要显示」）
       要把它们挂出来 —— 用户要在树里对空目录新建/改名/拖图，看不见就等于不存在。
       仍然是 opt-in：别的调用方（脏检查、缩略图预热）不需要为空目录付 IO。 */
    if (c && (ctx.keepEmpty || treeFileCount(c) > 0)) node.children.push(c);
  }
  return node;
}

/** 子树里的图片总数。dir:tree 的判断与工作台的计数共用这一个口径 */
function treeFileCount(node) {
  let n = node.files.length;
  for (const c of node.children) n += treeFileCount(c);
  return n;
}

ipcMain.handle('dir:tree', async (_e, p, opt) => {
  const o = opt || {};
  try {
    const st = await fsp.stat(p);
    if (!st.isDirectory()) return { ok: false, error: '不是文件夹' };
    const ctx = { nodes: 0, maxDepth: o.maxDepth == null ? 3 : o.maxDepth, budget: o.budget || 400, keepEmpty: !!o.keepEmpty };
    const node = await scanNode(p, 0, ctx);
    rememberDir(p);
    return { ok: true, node, nodes: ctx.nodes };
  } catch {
    return { ok: false, error: '文件夹不存在或无法访问' };
  }
});

ipcMain.handle('file:stat', async (_e, p) => {
  try {
    const st = await fsp.stat(p);
    if (st.isDirectory()) return { dir: true, list: await listImages(p) };
    return { dir: false, size: st.size, mtime: st.mtimeMs, name: path.basename(p), ext: path.extname(p).toLowerCase() };
  } catch {
    return null;
  }
});

/* ---------------- 外来格式解码：TIFF / HEIC ----------------
   Chromium 只认 PNG/JPEG/WebP/GIF/BMP/AVIF/ICO，TIFF 和 HEIC 丢进去就是
   「无法解码该图片格式」。这里用 worker 线程里的纯 JS / wasm 解码器转成 PNG
   再交给渲染进程：
   · 不放主进程 —— 24MP TIFF 要 0.5~1 秒，主进程一卡整个窗口都拖不动
   · 输出 PNG 而不是裸像素 —— 48MP 的 RGBA 是 192MB，过 IPC 太重
   · 线程常驻 —— HEIC 的 wasm 实例化约 200ms，只该付一次 */
const FOREIGN_EXT = new Set(['.tif', '.tiff', '.heic', '.heif']);
function isForeign(p) {
  return FOREIGN_EXT.has(path.extname(String(p || '')).toLowerCase());
}
function foreignKind(p) {
  const e = path.extname(String(p || '')).toLowerCase();
  if (e === '.tif' || e === '.tiff') return 'tiff';
  if (e === '.heic' || e === '.heif') return 'heic';
  return '';
}

let decWorker = null;
let decSeq = 0;
const decWaiters = new Map();

function killDecWorker() {
  if (!decWorker) return;
  const w = decWorker;
  decWorker = null;
  try { w.terminate(); } catch { /* 忽略 */ }
}

function decoderWorker() {
  if (decWorker) return decWorker;
  const w = new Worker(path.join(__dirname, 'vendor', 'decoder-worker.js'));
  const fail = (msg) => {
    for (const [, cb] of decWaiters) cb({ ok: false, error: msg });
    decWaiters.clear();
    if (decWorker === w) decWorker = null;
    try { w.terminate(); } catch { /* 忽略 */ }
  };
  w.on('message', (m) => {
    const cb = decWaiters.get(m && m.id);
    if (!cb) return;
    decWaiters.delete(m.id);
    cb(m);
  });
  w.on('error', (e) => fail('解码线程出错：' + ((e && e.message) || e)));
  w.on('exit', () => { if (decWorker === w) decWorker = null; });
  decWorker = w;
  return w;
}

/**
 * 把 TIFF / HEIC 解成 PNG。
 * @param {string} p
 * @param {{maxEdge?: number, level?: number}} [opts] maxEdge 用于缩略图，避免把原图整个传回来
 */
function decodeForeign(p, opts) {
  const kind = foreignKind(p);
  if (!kind) return Promise.resolve({ ok: false, error: '不是可解码的外来格式' });
  let buf;
  try {
    buf = fs.readFileSync(p);
  } catch (err) {
    return Promise.resolve({ ok: false, error: '读不到文件：' + String((err && err.code) || err) });
  }
  if (!buf.length) return Promise.resolve({ ok: false, error: '文件是空的' });

  return new Promise((resolve) => {
    let w;
    try { w = decoderWorker(); } catch (err) {
      resolve({ ok: false, error: '解码线程起不来：' + ((err && err.message) || err) });
      return;
    }
    const id = ++decSeq;
    // 病态文件（或超大图）会把线程一直占着，超时就换一个新线程，
    // 否则用户之后每张图都排在这一个坏文件后面。
    const timer = setTimeout(() => {
      if (!decWaiters.has(id)) return;
      decWaiters.delete(id);
      killDecWorker();
      resolve({ ok: false, error: '解码超时，文件可能过大或已损坏' });
    }, 60000);

    decWaiters.set(id, (m) => {
      clearTimeout(timer);
      if (m && m.ok) {
        resolve({
          ok: true, png: m.png,
          srcW: m.srcW, srcH: m.srcH, w: m.w, h: m.h,
          pages: m.pages || 1, note: m.note || '', ms: m.ms || 0
        });
      } else {
        resolve({ ok: false, error: (m && m.error) || '解码失败' });
      }
    });
    w.postMessage({
      id, kind, data: buf,
      maxEdge: (opts && opts.maxEdge) || 0,
      level: (opts && opts.level) || 0
    });
  });
}

/**
 * 读文件的耗时要能拆开（2026-11-30）。
 *
 * 起因：冷启动第一张 1.35MB 的 JPEG，状态栏显示「首帧 1342ms（读 1275 / 解 43 / 屏 6）」。
 * 1.35MB 冷读 1.27 秒不可能是磁盘吞吐（那等于 1MB/s），所以「读」这一段里混了别的东西 ——
 * 可能是 IPC 排队（主进程正在起 4 个缩略图 worker / 预热 32 张），可能是 stat 冷，
 * 也可能是 readFile 本身。三种原因的处置完全不同：排队要挪后台任务，stat 要缓存，
 * 磁盘慢只能如实告知。不拆开就只能猜。
 *
 * 渲染层把发起时刻（Date.now，墙钟，两进程同一台机可比）放在 opts.t0 里，
 * 于是 queue = 进 handler 时 - t0 就是「主进程有多久没空理这条消息」。
 * 只在 PV_IO_DEBUG=1 时打印，默认零输出。
 */
ipcMain.handle('file:read', async (_e, p, opts) => {
  const io = { queue: null, stat: 0, read: 0, foreign: 0, total: 0 };
  const t0 = Number(opts && opts.t0) || 0;
  const tEnter = Date.now();
  if (t0) io.queue = tEnter - t0;
  /* t0 只有「开图」这条路径会带（预取不带）：用它区分「用户正在等一张图」
     与「后台预取顺手读一读」，预热只给前者让路。 */
  if (t0) lastOpenAt = tEnter;
  const done = (r) => {
    io.total = Date.now() - tEnter;
    /* 只记「用户正在等的这一次开图」（带 t0），不记后台预取：
       预取一次会顺手读邻图，日志里就分不清哪张是用户真打开的。
       不记 data（那是图片本体，几 MB 的 Buffer）—— 由 log.cjs 的键名黑名单兜住。 */
    if (t0) {
      pvLog(r && r.ok ? 'info' : 'warn', r && r.ok ? '打开图片' : '打开图片失败', {
        path: p,
        w: r && r.srcW,
        h: r && r.srcH,
        bytes: r && r.size,
        foreign: !!(r && r.foreign),
        ms: io.total,
        error: r && r.error
      });
    }
    if (process.env.PV_IO_DEBUG) {
      console.log(`[io] ${path.basename(String(p || ''))} 排队 ${io.queue === null ? '-' : io.queue}`
        + ` / stat ${io.stat} / 读 ${io.read}${io.foreign ? ` / 外来解码 ${io.foreign}` : ''}`
        + ` / 合计 ${io.total}ms`);
    }
    return { ...r, io };
  };
  try {
    // 只读图片：这条 IPC 的能力边界就该这么窄。渲染层就算被注入脚本，
    // 也读不到 win.ini / 密钥 / 数据库（P0 报告实测过能读任意文件）。
    const ext = path.extname(String(p || '')).toLowerCase();
    if (!IMG_EXT.has(ext)) return done({ ok: false, error: '只支持读取图片文件' });
    const tStat = Date.now();
    const st = await fsp.stat(p);
    io.stat = Date.now() - tStat;
    if (!st.isFile()) return done({ ok: false, error: '不是文件' });
    // 上限 512MB：正常照片远到不了；超过就说明要么选错文件，要么该走别的路径
    if (st.size > 512 * 1024 * 1024) return done({ ok: false, error: '文件超过 512MB' });
    if (isForeign(p)) {
      const maxEdge = (opts && opts.maxEdge) || 0;
      const tForeign = Date.now();
      const r = await decodeForeign(p, { maxEdge, level: maxEdge ? 6 : 3 });
      io.foreign = Date.now() - tForeign;
      if (!r.ok) return done({ ok: false, error: r.error, foreign: true });
      return done({
        ok: true,
        data: r.png,
        size: r.png.length,
        // foreign 标记有两个用处：渲染端据此禁止“原地保存”（存回去会写坏原文件），
        // 以及用原生宽高显示分辨率（PNG 可能是缩过的预览）
        foreign: true,
        format: foreignKind(p) === 'tiff' ? 'TIFF' : 'HEIC',
        srcW: r.srcW, srcH: r.srcH,
        pages: r.pages, note: r.note
      });
    }
    // 顺手把源图尺寸带上：渲染层算「按长边缩放」必须先知道真实宽高，
    // 否则只能先整张解码再量（48MP 要多花 200ms）。文件已经在手里，解析头几乎零成本。
    const tRead = Date.now();
    const buf = await fsp.readFile(p);
    io.read = Date.now() - tRead;
    let srcW = 0, srcH = 0, orient = 1, exifOrientation = 1;
    try {
      const sz = parseHeadSize(buf);
      if (sz && sz.w > 0 && sz.h > 0) {
        /* exifOrientation = **文件里写的值**，永远如实报；orient = **已经应用到这份位图上的方向**。
           两者在开关打开时相等，关掉时 orient 被压成 1 而 exifOrientation 仍是真值。
           为什么要两个字段：Chromium 的 createImageBitmap 不认 imageOrientation:'none'
           （实测 Chromium 150 三种取值都返回转正后的位图），所以「不转」只能靠渲染层
           解完之后**反向变回来**，而它需要知道文件里写的是哪个方向 —— 那正是 exifOrientation。
           只报 orient=1 的话，渲染层拿到一张已经转正的图却不知道转了几度，无从还原。 */
        exifOrientation = parseJpegOrientation(buf);
        orient = exifOrientOn() ? exifOrientation : 1;
        // 浏览器解码会按 EXIF 转正，5~8 表示宽高互换
        const swap = orient >= 5 && orient <= 8;
        srcW = swap ? sz.h : sz.w;
        srcH = swap ? sz.w : sz.h;
      }
    } catch { /* 头部异常就交给渲染层退回慢路径 */ }
    return done({ ok: true, data: buf, size: buf.length, srcW, srcH, orient, exifOrientation });
  } catch (err) {
    return done({ ok: false, error: friendlyErr(err) });
  }
});

/**
 * 把 Node 的原始错误翻成一句人话。
 *
 * 起因（用户体验验收）：拽进一张刚被删掉的图，状态栏显示
 * 「ENOENT: no such file or directory, stat 'C:\Users\…\a.jpg'」——
 * 路径又是绝对路径、又带 errno，用户只想知道「图没了」。
 * 原始信息不能扔：日志里要留，排障全靠它。所以翻译归翻译，err 照样进 pvLog。
 */
function friendlyErr(err) {
  const code = String((err && err.code) || '');
  const msg = String((err && err.message) || err || '');
  if (code === 'ENOENT' || /\bENOENT\b/.test(msg)) return '文件不在了（可能被移动或删除）';
  if (code === 'EACCES' || code === 'EPERM' || /\bEACCES\b|\bEPERM\b/.test(msg)) return '没有权限读取这个文件';
  if (code === 'EISDIR' || /\bEISDIR\b/.test(msg)) return '这是一个文件夹，不是图片';
  if (code === 'EBUSY' || /\bEBUSY\b/.test(msg)) return '文件正被其他程序占用';
  if (code === 'ENOSPC' || /\bENOSPC\b/.test(msg)) return '磁盘空间不足';
  if (code === 'EMFILE' || code === 'ENFILE') return '同时打开的文件太多，请稍后再试';
  if (/\bENOTDIR\b/.test(msg)) return '路径不存在';
  /* 认不出来就退回原文，但砍掉 errno 那一段前缀里重复的路径 —— 至少别让状态栏炸成两行 */
  return msg.replace(/^[A-Z]+:\s*[^,]+,?\s*/, '').trim() || '打开失败';
}

/**
 * 写盘失败的翻译。不能复用 friendlyErr：写不进去时说「没有权限读取」「文件不在了」
 * 会把用户往错的方向引（源图好好的，是目标目录没了或不可写）。
 * detail 保留原文给日志。
 */
function friendlyWriteErr(err) {
  const code = String((err && err.code) || '');
  const msg = String((err && err.message) || err || '');
  if (code === 'ENOENT' || /\bENOENT\b/.test(msg)) return '保存位置不存在（文件夹可能已被移动或删除）';
  if (code === 'EACCES' || code === 'EPERM' || /\bEACCES\b|\bEPERM\b/.test(msg)) return '没有权限写入这个位置';
  if (code === 'EROFS' || /\bEROFS\b/.test(msg)) return '这个位置是只读的，不能写入';
  if (code === 'EBUSY' || /\bEBUSY\b/.test(msg)) return '目标文件正被其他程序占用';
  if (code === 'ENOSPC' || /\bENOSPC\b/.test(msg)) return '磁盘空间不足';
  if (code === 'EISDIR' || /\bEISDIR\b/.test(msg)) return '目标位置是一个文件夹，不能写成文件';
  if (code === 'ENOTDIR' || code === 'EEXIST' || /\bENOTDIR\b|\bEEXIST\b/.test(msg)) return '保存路径不对（中间某一段不是文件夹）';
  if (code === 'EMFILE' || code === 'ENFILE') return '同时打开的文件太多，请稍后再试';
  return msg.replace(/^[A-Z]+:\s*[^,]+,?\s*/, '').trim() || '写入失败';
}

/**
 * 预览解码：把 48MP JPEG 交给 sharp，只把 1600px 的 JPEG 交回渲染层。
 *
 * 为什么不在渲染层解：createImageBitmap(blob, resizeWidth) 会先把 8000×6000 全解，
 * arena 约 192MB 且 close() 不还 OS（真 exe after48 里渲染进程私有 +287MB）。
 * 为什么不 fork utility：sharp 的解码在 libvips 线程里，主进程事件循环最大停顿 6.4ms，
 * 不值得为它付 200–260ms 的 fork 成本，更不值得启动就 +90MB 空载。
 */
ipcMain.handle('file:preview', async (_e, p, opts) => {
  lastOpenAt = Date.now();
  if (!previewSharp || PREVIEW_MODE === 'chromium' || PREVIEW_MODE === 'off') {
    return { ok: false, off: true, error: '预览 sharp 已关闭' };
  }
  try {
    /* 开关由主进程注入，不让页面传：渲染层若能自己决定「要不要转」，
       同一个文件在两处解码就可能一横一竖（面板预览与主画面各说各话）。 */
    return await previewSharp.preview(String(p || ''), { ...(opts || {}), exifOrient: exifOrientOn() });
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

/**
 * 动图：只读元数据（几毫秒）。渲染层据此决定要不要显示播放按钮、写几帧。
 * 与下面的 anim-load 分开，是为了让「打开一张 GIF 但不播」不付解码成本。
 */
ipcMain.handle('file:anim-info', async (_e, p) => {
  if (!animSharp) return { ok: false, off: true, error: 'sharp 不可用' };
  try {
    return await animSharp.info(String(p || ''));
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

/** 动图整包解码（帧 + 逐帧延时 + 抽帧/截断说明）。上限见 src/main/anim.cjs 文件头。 */
ipcMain.handle('file:anim-load', async (_e, p, opts) => {
  if (!animSharp) return { ok: false, off: true, error: 'sharp 不可用' };
  try {
    return await animSharp.load(String(p || ''), opts || {});
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

/**
 * 原子写：先写同目录临时文件 → fsync → rename 覆盖。
 *
 * 直接 writeFile 会先把原文件截断，写到一半断电/磁盘满就把原图毁了。
 * 临时文件带 `.` 前缀且以 `.tmp` 结尾，落在同一目录（同一卷）才能 rename 原子换名。
 * 失败时把临时文件删掉，不给用户目录留垃圾。
 */
async function writeAtomic(filePath, buf) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, '.' + path.basename(filePath) + '.pv-' + Date.now() + '.tmp');
  try {
    await fsp.mkdir(dir, { recursive: true });
    const fh = await fsp.open(tmp, 'w');
    try {
      await fh.writeFile(buf);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fsp.rename(tmp, filePath);
    return { ok: true };
  } catch (err) {
    try { await fsp.unlink(tmp); } catch (e) { /* 已经没了 */ }
    return { ok: false, error: friendlyWriteErr(err), detail: String(err && err.message || err) };
  }
}

/* ---------------- 导出：按源文件重放几何链（F10 最小版） ----------------
 *
 * 为什么不在渲染层 toBlob 出来再写：
 *   预览位图长边 ≤1800，拿它当导出结果等于「导出缩略图」。F4 承诺的
 *   「角度不写进像素、导出时按源图重放一次」也要求从**源文件**开始。
 *
 * 为什么 op 里要带 rect/out：
 *   主进程不复制一份 shared/rotate.ts 的几何（那正是「两处各算一遍」的老毛病）。
 *   渲染层 push op 时已经把该步的输出尺寸与内接矩形算好，主进程只负责照做 + 校验。
 *
 * 变换顺序（与 shared/rotate.ts 的约定一致）：先旋转，再镜像（输出空间），
 * 直角/任意角都由 sharp 的 rotate 处理；sharp 的正角也是顺时针，和 canvas 同向。
 *
 * 校验：写盘前把 expect（渲染层报的最终尺寸）与 sharp 实际输出的 info 比一次。
 *   不一致就**不写盘**，返回两边尺寸 —— 预览说 3000×4000、存下来 3001×4001，
 *   比「导出失败」更坏（用户拿去印刷才发现）。
 */
/* 导出取消令牌（F8）。渲染层给每次导出一个 id；要取消就把 id 丢进来。
   只保留最近 16 个：导出是串行的，多余的 id 没有意义，而无限增长的内存泄漏
   在「一天点两百次取消」的机器上会被看见。 */
const exportCancels = new Set();

/**
 * 导出缓冲的冷 / 热（P1-31，2026-12-01 用户裁决）。
 *
 * 为什么导出报告里必须有这一维：24MP 导出的逐像素段，热态 16.2 ns/px、冷态（每次新
 * 分配 96MB，首触缺页）19.9 ns/px。同一份代码四条序列 360 / 414 / 452 / 477，
 * 「红」到底是算法退步还是这一趟缓冲是冷的，没有这个字段就分不清 —— 而 400ms 那条线
 * 当初正是拿热态数据（d108 360ms）定的，却用冷态路径来判。
 *
 * 判据：主进程自报 `buffer: 'cold' | 'hot'`，门禁按冷态退出（≤560ms）、按热态记能力
 * （≤400ms，不进退出）。缺字段 → INCONCLUSIVE，不猜。
 *
 * 现在恒为 'cold'，这是**事实陈述不是占位**：导出管线每趟 `toBuffer` 都是新分配，
 * 没有任何复用。池化（留着这 96MB 给下一趟）是单独立项 P1-47，不混进这次口径裁决；
 * 那天池真的命中，`pooled` 置真，这里自然变成 'hot'，判据也自动走能力线。
 * 所以字段由 pooled 决定，不是常量。
 */
const exportBuf = { px: 0, pooled: false };
const bufferStateOf = (px) => (exportBuf.pooled && exportBuf.px === px ? 'hot' : 'cold');

ipcMain.handle('image:export-cancel', (_e, token) => {
  const t = String(token || '').slice(0, 64);
  if (t) {
    exportCancels.add(t);
    while (exportCancels.size > 16) exportCancels.delete(exportCancels.values().next().value);
  }
  return { ok: true, n: exportCancels.size };
});

/**
 * 存文本（F8 的 OCR 结果）。
 *
 * 为什么可以开这条而 saveFile 仍然不开：saveFile 是「任意字节 + 任意路径」，
 * 等于把「页面能写什么文件」整个交出去。这条只有三件事收窄：
 *   ① 只接受字符串，主进程自己编 UTF-8（页面不能塞二进制）；
 *   ② 扩展名白名单 .txt/.md/.csv/.cube（写不到 .exe/.ps1/.lnk 上）；
 *   ③ 8MB 上限（一份 OCR 结果或一张 33³ LUT 都不会更大，超了就是被当成文件搬运通道）。
 * 路径仍然来自用户点的「另存为」对话框，不是页面自己拼的。
 *
 * `.cube`（P1-26 A4）与文本的区别只有一个：**不能带 BOM**。
 *   BOM 是给记事本认编码用的；而 .cube 是给 Resolve/ffmpeg 这类解析器读的，
 *   它们把第一行当 `TITLE`/`LUT_3D_SIZE`，前面多三个字节就整份读不进去 ——
 *   文件看起来"有内容"，软件里却什么也没变。所以由调用方显式关掉（bom:false），
 *   默认仍然是带 BOM（txt/csv 的老行为不许变）。
 */
ipcMain.handle('file:write-text', async (_e, req) => {
  try {
    const dest = String((req && req.dest) || '');
    const text = String((req && req.text) || '');
    if (!dest) return { ok: false, error: '缺少目标路径' };
    const ext = path.extname(dest).toLowerCase();
    /* '.json'：工程文件（P1-22 第三轮，.pvproj.json）。它走的是**用户在对话框里选的路径**，
       不是页面随便给的字符串 —— 与 saveFile（任意字节 + 任意路径）的区别就在这。 */
    const OK = ['.txt', '.md', '.csv', '.cube', '.json'];
    if (!OK.includes(ext)) {
      return { ok: false, error: `只能保存为 ${OK.join(' / ')}，不能写成 ${ext || '无扩展名'}` };
    }
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > 8 << 20) return { ok: false, error: `文字太大（${(bytes / 1048576).toFixed(1)}MB，上限 8MB）` };
    /* 带 BOM：记事本按 UTF-8 打开中文不乱码。Excel 打开 csv 也需要 */
    const bom = !(req && req.bom === false);
    const buf = Buffer.from(bom ? '\ufeff' + text : text, 'utf8');
    const w = await writeAtomic(dest, buf);
    if (!w.ok) return w;
    return { ok: true, path: dest, size: buf.length, bom };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

/* 读纯文本（工程文件 / 模板）。与 file:read 分开：那条是图片（要解码、要缓存、上限 512MB），
   这条只读字符，白名单扩展名 + 8MB 上限，统一按 UTF-8 读并去掉 BOM。
   为什么不做编码探测：多一条依赖，多一种「读出来是乱码但校验通过」的可能 ——
   这些文件都是我们自己按 UTF-8 写出去的。 */
ipcMain.handle('file:read-text', async (_e, p) => {
  try {
    const file = String(p || '');
    if (!file) return { ok: false, error: '缺少路径' };
    const ext = path.extname(file).toLowerCase();
    const OK = ['.json', '.txt', '.md'];
    if (!OK.includes(ext)) return { ok: false, error: `只能读 ${OK.join(' / ')}，不能读 ${ext || '无扩展名'}` };
    const st = await fsp.stat(file);
    if (!st.isFile()) return { ok: false, error: '不是文件' };
    if (st.size > 8 << 20) return { ok: false, error: `文件太大（${(st.size / 1048576).toFixed(1)}MB，上限 8MB）` };
    let text = await fsp.readFile(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return { ok: true, path: file, size: st.size, text };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle('dialog:open-text', async (_e, opt) => {
  const opts = opt || {};
  try {
    const r = await dialog.showOpenDialog(win, {
      title: opts.title || '打开',
      properties: ['openFile'],
      filters: opts.filters || [{ name: '文本', extensions: ['json'] }]
    });
    if (r.canceled || !r.filePaths.length) return null;
    return r.filePaths[0];
  } catch {
    return null;
  }
});

ipcMain.handle('image:export', async (_e, req) => {
  const r = req || {};
  const src = String(r.src || '');
  const dest = String(r.dest || '');
  const ops = Array.isArray(r.ops) ? r.ops : [];
  if (!src || !dest) return { ok: false, error: '缺少源文件或目标路径' };
  /* 三档的兜底（渲染层已经清零过一次，这里再按档位收一遍）。
     不留 mode 的老调用方（保存 / 多页 PDF / 探针）继续走旧行为。 */
  const mode = r.mode === 'normal' || r.mode === 'compress' || r.mode === 'enhance' ? r.mode : '';
  const isCompress = mode === 'compress';
  const isEnhance = mode === 'enhance';
  const isNormal = mode === 'normal';
  const reqKeepMeta = isCompress ? false : r.keepMeta;
  const reqAllowUp = isCompress ? false : (isEnhance ? true : !!r.allowUpscale);
  const reqTargetKB = isCompress && (path.extname(dest).toLowerCase() === '.jpg'
    || path.extname(dest).toLowerCase() === '.jpeg'
    || path.extname(dest).toLowerCase() === '.webp') ? r.targetKB : 0;
  const reqQuality = isCompress ? r.quality : (isNormal || isEnhance ? 92 : r.quality);
  /* 取消令牌（F8）。渲染层给每次导出一个 id，取消时把 id 丢进这个集合；
     op 循环按行检查。为什么不做成 AbortSignal：这条 IPC 是「一次 invoke 一直算到完」，
     没有中途回传通道，只能靠主进程侧共享状态。集合很小（导出是串行的），不清理也不会长。 */
  const token = typeof r.token === 'string' ? r.token.slice(0, 64) : '';
  const sender = _e && _e.sender && !_e.sender.isDestroyed() ? _e.sender : null;
  if (isForeign(dest)) {
    return { ok: false, error: '这一版不支持写入 TIFF / HEIC，请另存为 PNG 或 JPG' };
  }
  const ext = path.extname(dest).toLowerCase();
  /* .pdf 走「先编 JPEG 再套页面」：DCTDecode 直接引用 JPEG 字节，不二次编码（见 pdf/index.ts） */
  const FORMATS = {
    '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.webp': 'webp', '.pdf': 'pdf',
    '.bmp': 'bmp', '.ico': 'ico'
  };
  const fmt = FORMATS[ext];
  if (!fmt) return { ok: false, error: `不支持写成 ${ext || '无扩展名'}，请用 PNG / JPG / WebP / BMP / ICO / PDF` };
  /* 源文件保护（F10）：渲染层已经算过一遍路径（planExports），这里是第二道闸。
     「绝不覆盖源文件」不能只靠渲染层自觉 —— 它拼错一个字符，主进程就会把原图改写掉。
     显式覆盖走另一条路（先备份到回收站），req.allowOverwrite 必须显式为 true。 */
  if (isSourcePath(src, dest) && r.allowOverwrite !== true) {
    return { ok: false, error: '目标就是源文件本身。请换个名字，或在面板上显式勾选「覆盖原文件」' };
  }

  const lib = (() => { try { return sharpLocate.loadSharp(); } catch { return null; } })();
  if (!lib || !lib.sharp) return { ok: false, error: '本机没有可用的 sharp，无法导出（请用安装版）' };
  const sharp = lib.sharp;

  const t0 = Date.now();
  /* 逐 op 计时。为什么要这个：`tone/budget-24mp` 一开始只能量「带 tone 与不带 tone 的
     整次导出之差」，而那个差值里混着 PNG 编码（24MP 上 ~80%）。分不清「调色慢」
     与「编码慢」就只能猜。opMs 让每一段自己说话，也给以后加 stage 时留了口子。
     声明在 try 之前：失败路径也要能带出去（定位「第几段炸的」比只有一个报错文本有用）。 */
  const opMs = [];
  try {
    /* 任意角旋转要扩边，扩边的颜色取决于**输出格式**：
         PNG/WebP 要真透明（alpha:0）；
         JPG 没有 alpha，libvips 的 rotate 会把它当不透明黑铺上去 ——
         实测在这里 post-hoc flatten 是无效的（flatten 只看输入的 alpha，
         而 alpha 是 rotate 那一刻生成的），所以只能在 rotate 时就选对颜色。 */
    const RGB = (hex) => ({
      r: parseInt(hex.slice(1, 3), 16),
      g: parseInt(hex.slice(3, 5), 16),
      b: parseInt(hex.slice(5, 7), 16)
    });
    const solid = typeof r.bg === 'string' && /^#[0-9a-f]{6}$/i.test(r.bg) ? r.bg : '#ffffff';
    const padBg = fmt === 'jpeg' ? { ...RGB(solid), alpha: 1 } : { r: 0, g: 0, b: 0, alpha: 0 };

    let img = sharp(src, { failOn: 'none', sequentialRead: true, limitInputPixels: false });
    /* 关掉摆正时跳过 autoOrient：导出的是文件里真正存的像素方向，
       与预览里看到的一致。两条路取同一个 exifOrientOn()（见它的注释）。 */
    if (exifOrientOn()) img = img.autoOrient();
    const applied = [];
    /* 需要**告诉用户**的事实（不是日志）。P1-79 的锐化回落就写在这里，
       随导出结果一起回渲染层；不许只写进 applied 让用户自己猜。 */
    const notes = [];
    /* 已经排进这条 sharp 管线里的旋转角度。
     *
     * 为什么必须记账：sharp 的 rotate 是**单值属性**，不是队列 ——
     *    sharp(src).rotate(90).rotate(-2)  的结果是「只转了 −2°」，
     *    208×144 得到 213×151（若两次都生效应是 213×152 的量级，且内容完全不同）。
     * 单功能导出看不出来（F4 导出只有一条 rotate、F5 拉平也只压一条），
     * 但「旋转 90 后再拉平」就是两条 rotate：第一条被吞掉、第二条的 rect 还按链式空间算，
     * 于是 extract 越界（extract_area: bad extract area）或尺寸对、内容错。
     * 修法：在第二条 rotate 之前把已有像素落地一次（raw，不做编码），
     * 让后面的 rotate 作用在真实像素上。只有 >=2 条 rotate 才付这个代价。 */
    let rotPending = 0;
    /* 已经排进队列的那次旋转「能不能与下一次相加」的两个前提（见 rotate 分支）。
       quad: 角度是 90 的整数倍；none: 没有镜像。有 rect 的那次直接算「不能相加」，
       因为 rect 已经把画面裁过一次，后面旋转的中心与内容都变了。 */
    let rotGlass = { quad: false, none: true };
    let rotMerged = 0;
    const materialize = async () => {
      if (!rotPending) return;
      const raw = await img.raw().toBuffer({ resolveWithObject: true });
      img = sharp(raw.data, {
        raw: { width: raw.info.width, height: raw.info.height, channels: raw.info.channels }
      });
      rotPending = 0;
    };
    /* 逐 op 计时。
     *
     * 为什么不用 try/finally：循环里除了 op 自己没有任何别的工作，所以
     *   「上一段开始 → 这一段开始」的间隔正是上一段的花费。
     * 这样不必把下面 140 行 if 链整体缩进一格（缩进会碰到模板字符串，改动面太大），
     * 也不会因为漏写某个分支而少记一段。循环结束再收敛一次，最后一段也能量到。 */
    let opT0 = Date.now();
    let opKind = null;
    /* 有的 op 想把自己拆细（目前只有 tone：raw 往返 vs 逐像素过表）。
       拆出来的字段跟着这一段的记录一起走，省得再开一份平行的数组。 */
    let opExtra = null;
    const lap = () => {
      const now = Date.now();
      const k = opKind;
      const ex = opExtra;
      opKind = null;
      opExtra = null;
      if (k) opMs.push(Object.assign({ kind: k, ms: now - opT0 }, ex || {}));
      opT0 = now;
    };
    /* 下标循环（不是 for-of）：连续 persp 合并要「吃掉」后面几条 op，
       合并之后 k 直接跳到下一个非 persp，被吃掉的 op 不再单独计时 —— 那样
       记下来的 persp 条目耗时是整段的，`merged` 字段说明它吃了几条。 */
    for (let oi = 0; oi < ops.length; oi++) {
      const op = ops[oi];
      lap();
      if (!op || typeof op !== 'object') continue;
      opKind = String(op.kind || '');
      if (op.kind === 'rotate') {
        const angle = Number(op.angle) || 0;
        if (angle) {
          /* 连续旋转能不能直接把角度加起来（P1-20）？
           *
           * 只有在**中间那一步既没裁也没补边**时才成立：两条 op 都不带 rect、
           * 都没有镜像、且角度都是 90 的整数倍。此时 rotate(a) 再 rotate(b) 只是
           * 交换宽高，不产生画布外的像素，合成 rotate(a+b) 是逐像素等价的。
           *
           * 任意角度**不行**，而且不是「精度差一点」那种不行：中间那一步的 bbox
           * 会变大并补上背景色，第二次旋转就把那一圈补边当成**内容**转过去了；
           * 合并成一次旋转则根本没有那圈补边。两者不是同一个像素，
           * 「PSNR 不低于逐步版」这种容差判据也判不出来。所以这条路按 op 的
           * 几何语义拒绝，不按数值凑。见 docs/p1-18-20-merge-2026-12-03.md §3。 */
          const quad = angle % 90 === 0;
          const canSum = quad && !op.rect && rotPending !== 0 && rotGlass.quad && rotGlass.none
            && (!op.mirror || op.mirror === 'none');
          if (canSum) {
            rotPending += angle;
            rotMerged += 1;
            img = img.rotate(rotPending, { background: padBg });
          } else {
            await materialize();
            img = img.rotate(angle, { background: padBg });
            rotPending = angle;
            rotGlass = { quad, none: !op.mirror || op.mirror === 'none' };
          }
        }
        if (op.mirror === 'h' || op.mirror === 'hv') img = img.flop();
        if (op.mirror === 'v' || op.mirror === 'hv') img = img.flip();
        if (op.rect) img = img.extract(clampRect(op.rect));
        /* 相加之后报最终的合计角度（不是这一条的角度）：applied 是「实际做了什么」，
           逐步两个 30/15 与一次 45 之后，像素确实只转了一次 45。 */
        applied.push(`rotate ${rotPending}${rotMerged && rotPending && !op.rect ? ` (sum ${rotMerged + 1})` : ''}${op.mirror && op.mirror !== 'none' ? ' mirror=' + op.mirror : ''}${op.rect ? ' +crop' : ''}`);
      } else if (op.kind === 'crop') {
        /* 裁剪 = 取矩形 + **按 op.out 重采样**（P1-21，2026-12-01）。
         *
         * 为什么必须重采样而不是只 extract：F3 的预设承诺的是「输出像素恒定 2480×3508」，
         * 旧壳 crop.js:501 也是 extract 之后 upscaleCanvas 到 want。而 F10 最小版当初只
         * 重放 rect —— 预设比原图大时（128px 上选 A4），rect 只有 90×128，实际输出 90×128
         * 与预览报的 2480×3508 对不上，被写盘前的 expect 守卫拒掉。
         * 「预设 = 只按比例裁」在语义上说不通：A4 预设的全部意义就是 300dpi 的 A4 像素数。
         *
         * 什么时候真的缩放：只有 upscale（预设 > 原图）时 rect ≠ out；
         * 预设比原图小时 presetRect 的 scale=1，rect 就是预设像素，这里零重采样。
         *
         * 要不要在缩放之后把像素落地一次？**不要**（2026-12-01 实测后删掉了那版）：
         * 我原本以为 vips 只有一个 pre-extract 槽，两次裁剪会互相覆盖。实测三次连裁
         * （A4 放大 → 1:1 → 3:4）得到的 1860×2480 与「每步都落地」的参考实现
         * **逐像素相同（maxdiff 0）**，而多付一次 8.7MP 的 raw 往返（364ms → 313ms）。
         * 所以这里只排队 resize，extract 的槽位交给 sharp —— 它把 resize 之后的 extract
         * 当 post-extract 单独排队，不会覆盖前面那次。判据：crop/preset-double 与
         * crop/preset-triple（tools/gate.js）。 */
        const rw = Math.max(1, Math.round(Number(op.rect && op.rect.w) || 0));
        const rh = Math.max(1, Math.round(Number(op.rect && op.rect.h) || 0));
        const ow = Math.max(1, Math.round(Number(op.out && op.out.w) || 0));
        const oh = Math.max(1, Math.round(Number(op.out && op.out.h) || 0));
        const needScale = !!(ow && oh && (ow !== rw || oh !== rh));
        /* ---- 要缩放时先把当前管线「落地」一次（P1-50，2026-12-01）----
         *
         * 为什么：sharp 只留**一个** pre-extract 槽，第二次 extract 会被排成
         * post-extract（在 resize 之后执行）。于是「先不放大、后放大」这个组合
         * （P1-50 的默认路径 + 用户勾了开关）会变成：
         *     extract(第一次) → resize → extract(第二次) → 输出缩回第二次 rect 的尺寸。
         * 实测（128px 图）：op 链 rect 90×127 / out 2480×3508，applied 里明明有
         * 「scale 90x127→2480x3508」，成品却是 **90×127** —— 缩放白做，尺寸承诺失效。
         *
         * P1-21 当初删掉落地（三次连裁 maxdiff 0），是因为那几组连裁的第一次都带 resize，
         * 顺序天然正确。P1-50 让「第一次不 resize」成了默认路径，落地不再是可选项。
         * 代价只在真的放大时付：一次 raw 往返（24MP ≈ 140ms，128px ≈ 0ms）。
         * 判据：crop/preset-double（放大后连裁）、crop/preset-export（放大后导出）。 */
        /* 前一条是**任意角**旋转时先落地：libvips 的 rotate 输出尺寸与预览公式
           可能差 1px（round 的边界），而裁剪矩形常常贴满一边 —— 差这一行就
           整条导出失败。落地拿到真实宽高，extract 才有准确边界。
           直角旋转是纯像素置换、尺寸精确，不付这次 raw 往返。 */
        let bounds = null;
        const prev = ops[oi - 1];
        if (prev && prev.kind === 'rotate' && Number(prev.angle) % 90 !== 0) {
          const raw1 = await img.raw().toBuffer({ resolveWithObject: true });
          img = sharp(raw1.data, {
            raw: { width: raw1.info.width, height: raw1.info.height, channels: raw1.info.channels }
          });
          rotPending = 0;
          bounds = { w: raw1.info.width, h: raw1.info.height };
        }
        if (needScale) {
          const raw0 = await img.raw().toBuffer({ resolveWithObject: true });
          img = sharp(raw0.data, {
            raw: { width: raw0.info.width, height: raw0.info.height, channels: raw0.info.channels }
          });
          bounds = { w: raw0.info.width, h: raw0.info.height };
        }
        img = img.extract(clampRect(op.rect, bounds));
        applied.push(`crop ${rw}x${rh}`);
        if (needScale) {
          if (ow * oh > 40e6) throw new Error(`裁剪输出尺寸不合法：${ow}×${oh}`);
          img = img.resize(ow, oh, { kernel: 'lanczos3', fit: 'fill' });
          applied.push(`scale ${rw}x${rh}→${ow}x${oh}`);
          /* 轻锐化（P1-50，面板开关，默认关）：lanczos3 放大后边缘的过渡带被拉宽到 ~3px。
             参数在 2026-12-03 由 0.6/0.8 调到 **0.8/1.0**（P1-58 的三组夹具测量，
             tools/sharpen-4x-probe.cjs → docs/p1-58-sharpen-4x.json）：
               0.6/0.8：grad 38→40（+5%）、rise 3.02→2.88px、白边 9→10
               0.8/1.0：grad 38→42（+10.5%）、白边 9→11、clip 0
             为什么调：原本以为「+5% 是因为夹具是硬边、真实照片是软边所以会更高」。
             量下来不是 —— 放大本身就把硬边变成了 ~3px 软边，把软边再放宽到 5.6/8.3px 时
             相对增幅反而降到 +4%/0%（12.9px 时锐化完全看不见）。
             也就是说 0.6/0.8 在所有合理软边上都只有 +4~6%，是参数本身弱，不是夹具选错。
             软边/文字页三组都在 +6.3~6.4%，按事先写死的表（≤+8% → 上调）改成 0.8/1.0。
             ⚠ 台账里 2026-12-01 的「保持 0.6/0.8」被这一轮覆盖；依据与反悔条件见
             docs/p1-58-sharpen-4x-2026-12-03.md（真实照片组没有素材，C 组合成页，见该文 §5）。
             上限仍然由门禁钉住：crop/sharpen-restraint 要求 over ≤ +8、clip = 0。
             只有 op.sharpen 才做：渲染层只在真的放大时才记这个字段。 */
          if (op.sharpen) {
            /* P1-79：半径随倍率（0.8 → 封顶 1.25）+ 运行时守卫。参数与理由见
               sharpenSigmaFor() 的注释，判定数据见 docs/p1-79-r2-probe.json。 */
            const scaleN = ow / Math.max(1, rw);
            const sig = sharpenSigmaFor(scaleN);
            const baseRaw = await img.raw().toBuffer({ resolveWithObject: true });
            const fromRaw = (buf) => sharp(buf.data, {
              raw: { width: buf.info.width, height: buf.info.height, channels: buf.info.channels }
            });
            const runSharpen = (s) => fromRaw(baseRaw).sharpen({ sigma: s, m1: SHARPEN_GUARD.m1 })
              .raw().toBuffer({ resolveWithObject: true });
            let outRaw = await runSharpen(sig);
            let burn = 0;
            /* 只在「半径确实被放大」时才判：0.8 是回落值，判它等于自己判自己 */
            if (sig > SHARPEN_GUARD.base) {
              burn = countBurnMid(outRaw.data, baseRaw.data, baseRaw.info);
              const allow = SHARPEN_GUARD.burnRate * baseRaw.info.width * baseRaw.info.height;
              if (burn > allow) {
                outRaw = await runSharpen(SHARPEN_GUARD.base);
                applied.push(`sharpen s${sig.toFixed(2)}→${SHARPEN_GUARD.base} (burn ${burn})`);
                /* 回落要**说出来**（用户 12-03 的要求）：悄悄降质比降质本身更糟 */
                notes.push('已自动降低锐化以避免白底过曝');
              } else {
                applied.push(`sharpen s${sig.toFixed(2)}`);
              }
            } else {
              applied.push(`sharpen s${sig.toFixed(2)}`);
            }
            img = fromRaw(outRaw);
          }
        }
        /* 形状裁剪（非矩形）：形状之外的像素置为**透明**，不是填色。
         *
         * 为什么保留 alpha 而不是直接铺白：同一个形状导出 PNG/WebP 时用户要的就是
         * 「只有那朵云」——铺白是不可逆的。要铺底的格式（JPG/PDF）由下面编码前的
         * `flatten({background: solid})` 统一处理，那里本来就有这条路径（源带 alpha 时）。
         *
         * 先 materialize：composite 与排队中的 rotate 的相对顺序不由我们控制，
         * 落地一次拿到「裁剪完的真实像素」，蒙版才是贴着成品边缘的。
         * 蒙版用 shared/shape 的同一条 SVG path —— 预览侧 fill 的是同一条 d。
         * `dest-in`：目标保留、alpha 取自蒙版；用 `in` 会把底图颜色也乘进去。
         *
         * 蒙版之后**必须落地一次**（raw 往返）。原因不是洁癖：sharp 的 `flatten()`
         * 与 `composite()` 排在同一条管线上时，顺序不由调用顺序决定 —— 实测
         * 「composite(dest-in) → flatten(白) → jpeg」出来四角是**黑**的（alpha 也没被去掉），
         * 而把复合结果落成一张新的 raw 再 flatten 就是白的。导出 JPG/PDF 的四角变黑
         * 是用户第一眼就能看见的错，多付一次 raw 往返（只在非矩形裁剪时付）值得。 */
        const hasPoly = Array.isArray(op.poly) && op.poly.length >= 3;
        if (hasPoly || (op.shape && op.shape !== 'rect')) {
          await materialize();
          const rr = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
          const mw = rr.info.width;
          const mh = rr.info.height;
          /* 任意形状与预设形状共用同一条「SVG → dest-in」的通路：
             只是 path 的来源不同（顶点 vs shared/shape 的固定路径）。 */
          const d = hasPoly ? polySvgPath(op.poly, mw, mh) : shapeSvgPath(op.shape, mw, mh);
          const svg = Buffer.from(
            `<svg xmlns="http://www.w3.org/2000/svg" width="${mw}" height="${mh}">`
            + `<path d="${d}" fill="#fff"/></svg>`
          );
          const mr = await sharp(rr.data, { raw: { width: mw, height: mh, channels: rr.info.channels } })
            .composite([{ input: svg, blend: 'dest-in' }])
            .raw().toBuffer({ resolveWithObject: true });
          img = sharp(mr.data, {
            raw: { width: mr.info.width, height: mr.info.height, channels: mr.info.channels }
          });
          applied.push(hasPoly ? `poly ${op.poly.length}` : `shape ${op.shape}`);
        }
      } else if (op.kind === 'persp') {
        /* 透视：sharp 没有投影变换（`sharp.prototype.perspective` 为 undefined，
           vips 8.18.7），所以这里走 shared/persp 的双线性反采样。
           矩阵是渲染层算好的「源→输出」，求逆得到反采样方向 —— 主进程不重算几何。

           连续 N 条 persp 合并（P1-18）：投影变换的复合仍是投影变换，所以
           M = m_N · … · m_2 · m_1，只重采样一次。为什么可以直接乘、不用折 S：
           每条 op 的 out 就是下一条的输入画布（渲染层每次落地都会同步 srcW/srcH），
           两条之间没有裁剪或缩放，坐标系正好首尾相接。
           代价是「中间结果不可见」—— 但导出本来就不需要中间结果。
           判据：geo/persp-merged（`merged` 字段 + 与逐步参考逐点对比）。 */
        let M = Array.isArray(op.m) ? op.m.slice() : [];
        let ow = Math.max(1, Math.round(Number(op.out && op.out.w) || 0));
        let oh = Math.max(1, Math.round(Number(op.out && op.out.h) || 0));
        let merged = 1;
        while (oi + 1 < ops.length) {
          const nx = ops[oi + 1];
          if (!nx || typeof nx !== 'object' || nx.kind !== 'persp') break;
          const nw = Math.max(1, Math.round(Number(nx.out && nx.out.w) || 0));
          const nh = Math.max(1, Math.round(Number(nx.out && nx.out.h) || 0));
          if (!nw || !nh || nw * nh > 40e6) break;
          const nm = Array.isArray(nx.m) ? nx.m : null;
          if (!nm) break;
          M = mul3(nm, M);
          ow = nw;
          oh = nh;
          merged += 1;
          oi += 1;          // 吃掉这一条：它已经折进 M
          applied.push(`persp ${nw}x${nh} (merged)`);
        }
        if (!ow || !oh || ow * oh > 40e6) throw new Error(`透视输出尺寸不合法：${ow}×${oh}`);
        /* 合并后的矩阵一起报出去（只报 M，不报各段的 m —— 它们本来就在 op 里）：
           判据要能直接对「产品实际用的 M」和「门禁自己乘出来的 M」逐项比，
           只比像素的话乘序反了也常常过得去（透视的乘法不交换，但两次小畸变的
           差异会被 PSNR 的容差吃掉 —— 实测 m2 就是这么假绿的）。 */
        opExtra = merged > 1 ? { merged, m: M } : { merged };
        const inv = invert3(M);
        if (!inv) throw new Error('透视矩阵不可逆');
        /* 先把当前步骤的结果读成 raw。ensureAlpha：源可能是 JPG（3 通道），
           而 warpRGBA 的 ch=3 分支没有 alpha，输出一律 4 通道 —— 统一成 4 通道最省事，
           也保证「四边形外」能写出真透明。 */
        const raw = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        const out = warpRGBA(raw.data, raw.info.width, raw.info.height, raw.info.channels, inv, ow, oh);
        img = sharp(Buffer.from(out.buffer, out.byteOffset, out.byteLength), {
          raw: { width: ow, height: oh, channels: 4 }
        });
        applied.push(`persp ${ow}x${oh}${merged > 1 ? ` ×${merged}→1` : ''}`);
      } else if (op.kind === 'scan') {
        /* 扫描增强（F8）：读一次 raw，按 shared/scan 的表逐像素过一遍，写回后重建管线。
         *
         * 为什么不是 sharp 的 threshold/gamma 串起来：去底色要按「每一点的纸张底色」
         * 算增益，libvips 没有这个原语；拼出来就是「导出走一条与预览不同的数学」，
         * 也就是 B10 的复发路径。这里与预览调的是**同一个函数**。
         *
         * 位置：几何之后、调色之前。理由与 tone 相同 —— 用户看到的是「转正/裁好之后再扫」，
         * 而调色（亮度/对比）作用在扫描件上才是「扫描完再微调」的语序。
         *
         * token：导出可能跑几百毫秒，渲染层要能取消（验收项「取消 ≤500ms」）。
         * 取消后整条导出中止，不写盘 —— 半张图比没有图更难查。 */
        const sp = sanitizeScan(op.p);
        await materialize();
        const rawT0 = Date.now();
        const raw = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        const rawMs = Date.now() - rawT0;
        const W = raw.info.width;
        const H = raw.info.height;
        const C = raw.info.channels;
        if (!W || !H || W * H > 40e6) throw new Error(`扫描层尺寸不合法：${W}×${H}`);
        const apT0 = Date.now();
        let lastPush = 0;
        const st = scanEnhance(raw.data, W, H, sp, {
          shouldCancel: () => !!token && exportCancels.has(token),
          onProgress: (f) => {
            const now = Date.now();
            if (!sender || now - lastPush < 120) return;
            lastPush = now;
            try { sender.send('export:progress', { token, frac: f, stage: 'scan' }); } catch { /* 窗口没了就算了 */ }
          }
        });
        opExtra = {
          rawMs, applyMs: Date.now() - apT0, px: W * H,
          otsu: st.otsu, thr: st.threshold, ink: Number(st.inkRatio.toFixed(4))
        };
        img = sharp(raw.data, { raw: { width: W, height: H, channels: C } });
        applied.push(`scan ${sp.mode} thr=${st.threshold}`);
      } else if (op.kind === 'conv') {
        /* 细节层（P1-26 第三轮）：清晰度（r=6）/ 锐化（r=1）两遍反锐化掩模。
         *
         * 为什么它不是 lut 的一条：调色/色阶/曲线都是「逐通道一维函数」，能抄进
         * 256×3 的表；锐化的输出依赖**邻域**，也就是依赖像素的位置，任何"查表得像素"
         * 的路径都表达不了。所以这一层必须真的扫一遍像素。
         *
         * 与预览的一致性：渲染层预览调的是 shared/conv.applyConv，这里也是同一个函数、
         * 同一组半径、同一组满强度量。差别只有分辨率（预览是降采样位图，采样密度低），
         * 不是两套算法 —— B10 的复发路径被这一条掐住。
         *
         * 顺序：几何之后、**调色之前**。清晰度是"图本身的锐度"，调色是在它之上做明暗；
         * 反过来的话清晰度会在"已被色阶拉伸过的对比"上再拉一次，暗部噪点被放大。
         *
         * token：24MP 满强度实测 1.5s（两遍），比 scan 还慢一点，所以同样给取消点 ——
         * 取消后整条导出中止，不写盘。取消检查放在两遍之间（applyConv 内部循环不可中断，
         * 加回调会把内层循环变成每像素一次函数调用，那样 24MP 要慢一倍多）。
         *
         * 全 0 直接跳过：省一次 96MB 的 raw 往返，也让"没动过细节层"的导出与旧版逐字节一致。
         * 渲染层的 opsForExport 已经先判过一次 convOn()，这里是主进程侧的第二道（不可信输入）。
         */
        const cp = sanitizeConv(op.p);
        if (!isConvOff(cp)) {
          await materialize();
          if (token && exportCancels.has(token)) throw new ScanCanceled('已取消');
          const rawT0 = Date.now();
          const raw = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
          const rawMs = Date.now() - rawT0;
          const W = raw.info.width;
          const H = raw.info.height;
          const C = raw.info.channels;
          if (!W || !H || W * H > 40e6) throw new Error(`细节层尺寸不合法：${W}×${H}`);
          const apT0 = Date.now();
          const r = applyConv(raw.data, W, H, C, cp);
          const applyMs = Date.now() - apT0;
          if (token && exportCancels.has(token)) throw new ScanCanceled('已取消');
          opExtra = { rawMs, applyMs, px: W * H, passes: r.stat.passes, buffer: bufferStateOf(W * H) };
          img = sharp(Buffer.from(r.data.buffer, r.data.byteOffset, r.data.byteLength), {
            raw: { width: W, height: H, channels: C }
          });
          applied.push(`conv ${r.stat.passes.join('+')}`);
        }
      } else if (op.kind === 'tone') {
        /* 调色：读一次 raw，按 shared/tone 的表逐像素算，写回后重建管线。
         *
         * 为什么读整幅 raw 而不是用 sharp 的 modulate/linear：
         *   高光/阴影要按亮度查增益、饱和度要在 Y 周围伸缩 —— libvips 没有
         *   能一次表达这套语义的算子，串起来做（gamma→linear→modulate）就变成
         *   「导出走一条与预览不同的数学」，正是 B10 的复发路径。
         *   一次 raw 往返 + 一遍 JS：24MP 实测 200ms 量级，预算 400ms。
         *
         * 顺序：必须在 mosaic 之前（马赛克是对**调色之后**的画面打码），
         *   也在 annot 之前（标注画在成品上）。渲染层的 opsForExport 保证这个顺序。
         *
         * 参数是不可信输入：sanitizeTone 夹取 + 丢未知字段，NaN 进不来。
         * 全 0 直接跳过 —— 省一次 192MB 的往返，也让「没调过色」的导出与以前逐字节一致。 */
        const p = sanitizeTone(op.p);
        if (!isNeutral(p)) {
          await materialize();
          /* 拆两段：rawT0 之前是「把像素搬到内存里」（含 24MP JPEG 的解码，
             这笔钱任何导出都要付），之后是「逐像素过表」（调色自己的钱）。
             不拆开就分不清 400ms 里多少是解码、多少是我们的循环 —— 而只有后者
             是能优化的，前者换成什么都不省。 */
          const rawT0 = Date.now();
          const raw = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
          const rawMs = Date.now() - rawT0;
          const W = raw.info.width;
          const H = raw.info.height;
          const C = raw.info.channels;
          if (!W || !H || W * H > 40e6) throw new Error(`调色层尺寸不合法：${W}×${H}`);
          const apT0 = Date.now();
          applyTone(raw.data, raw.data.length, toneTables(p));
          /* buffer：这一趟的输入缓冲是冷的还是热的（见 file 顶部 bufferStateOf）。
             必须与 applyMs 同一行写进报告 —— 「532ms」离开冷热就只是一个数，
             没法回答「该按 560 判还是按 400 判」（P1-31）。 */
          opExtra = { rawMs, applyMs: Date.now() - apT0, px: W * H, buffer: bufferStateOf(W * H) };
          img = sharp(raw.data, { raw: { width: W, height: H, channels: C } });
          applied.push(`tone ${C}ch`);
        }
      } else if (op.kind === 'matte') {
        /* 抠图（F9）：蒙版来自渲染层，按**编辑分辨率**（长边 ≤2400）生成。
         *
         * 为什么蒙版不在这里重算：它是用户用笔刷/魔棒/套索**画**出来的，
         * 主进程没有「用户画了什么」，只有渲染层有。所以这条 op 的输入是像素级产物
         * （一个 w*h 的字节数组），而不是参数 —— 这与 scan/tone 的输入是参数不同，
         * 需要在文档里说清楚，否则以后会有人问「为什么抠图不能像扫描一样重放」。
         *
         * 三段工作：
         *   ① 羽化：半径按编辑比例换算（feather 是**输出像素**），
         *      先在小图上做 —— 5.7MP 两趟盒式 ≈ 40ms，48MP 要 300ms，结果几乎一样；
         *   ② 放大：scaleMask 双线性放到原图尺寸（这是与 F8「逐位相同」的有意偏离，
         *      代价是轮廓 1/ratio 像素的过渡，写在面板提示里）；
         *   ③ 合成：compositeBackground 一次算完（透明背景写 alpha，纯色背景铺底）。
         */
        const mp = op.p || {};
        const mk = op.mask || {};
        const mw = Math.max(0, Math.round(Number(mk.w) || 0));
        const mh = Math.max(0, Math.round(Number(mk.h) || 0));
        const md = mk.data;
        const mlen = md && typeof md.length === 'number' ? md.length : 0;
        if (!mw || !mh || mlen !== mw * mh) {
          throw new Error(`抠图蒙版尺寸不合法：${mw}×${mh}，数据 ${mlen} 字节`);
        }
        const feather = Math.max(0, Math.min(64, Math.round(Number(mp.feather) || 0)));
        const rawBg = mp.bg || { kind: 'transparent' };
        let bgSpec;
        if (rawBg.kind === 'solid') {
          const c = Array.isArray(rawBg.color) ? rawBg.color : [];
          const byte = (v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0)));
          bgSpec = { kind: 'solid', color: [byte(c[0]), byte(c[1]), byte(c[2])] };
        } else if (rawBg.kind === 'linear') {
          /* 线性背景暂时不开放（面板只给透明/纯色），但内核支持 —— 传进来就按内核算，
             免得「以后开放了导出还是错的」。 */
          const byte = (v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0)));
          const from = Array.isArray(rawBg.from) ? rawBg.from : [255, 255, 255];
          const to = Array.isArray(rawBg.to) ? rawBg.to : [0, 0, 0];
          bgSpec = {
            kind: 'linear',
            from: [byte(from[0]), byte(from[1]), byte(from[2])],
            to: [byte(to[0]), byte(to[1]), byte(to[2])],
            angle: Number(rawBg.angle) || 0
          };
        } else {
          bgSpec = { kind: 'transparent' };
        }
        await materialize();
        const mrawT0 = Date.now();
        const raw = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        const rawMs = Date.now() - mrawT0;
        const MW = raw.info.width;
        const MH = raw.info.height;
        if (!MW || !MH || MW * MH > 40e6) throw new Error(`抠图层尺寸不合法：${MW}×${MH}`);
        const apT0 = Date.now();
        /* 蒙版可能来自结构化克隆（Uint8Array）或直接调用（Uint8ClampedArray）。
           统一包一层视图，不复制 —— 48MP 的编辑分辨率 5.7MB，复制一次也不贵，
           但这里没有理由再花一次。 */
        const mask = {
          w: mw, h: mh,
          a: md instanceof Uint8ClampedArray ? md : new Uint8ClampedArray(md.buffer || md, md.byteOffset || 0, mw * mh)
        };
        if (feather) {
          const fr = Math.max(1, Math.round(feather * (mw / MW)));
          featherMatte(mask, fr);
        }
        const full = mw === MW && mh === MH ? mask : scaleMask(mask, MW, MH);
        const out = compositeBackground(raw.data, MW, MH, full, bgSpec);
        img = sharp(Buffer.from(out.buffer, out.byteOffset, out.byteLength), {
          raw: { width: MW, height: MH, channels: 4 }
        });
        opExtra = { rawMs, applyMs: Date.now() - apT0, px: MW * MH, mask: `${mw}x${mh}` };
        applied.push(`matte ${mw}x${mh} f=${feather} bg=${bgSpec.kind}`);
      } else if (op.kind === 'mosaic') {
        /* 马赛克：对**当前已经重放好的像素**做块平均。
         *
         * 为什么必须在 annot 之前、并且单独一条 op：
         *   librsvg 没有像素化原语，而且像素化要读「重放之后的那幅图」——
         *   SVG 里拿不到这幅图。语义上也该在前：马赛克遮的是照片，
         *   用户打完码再画个箭头指过去，箭头不该被方块化。
         *
         * 为什么读一次 raw 就够：libvips 的 resize 是整幅操作，N 个区域就是
         *   N 次「整图 → 缩 → 放」的往返；这里一次读成 raw（4 通道），
         *   在内存里按块算，写回后重建管线。区域小的时候几乎不花时间。
         */
        const ow = Math.max(1, Math.round(Number(op.out && op.out.w) || 0));
        const oh = Math.max(1, Math.round(Number(op.out && op.out.h) || 0));
        if (!ow || !oh || ow * oh > 40e6) throw new Error(`马赛克层尺寸不合法：${ow}×${oh}`);
        const boxes = Array.isArray(op.items) ? op.items.slice(0, 200) : [];
        if (boxes.length) {
          await materialize();
          /* ensureAlpha：源可能是 JPG（3 通道）。统一成 4 通道，
             后面 annot 的 composite 与 PNG 输出都不用再关心通道数。 */
          const raw = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
          const W = raw.info.width;
          const H = raw.info.height;
          const C = raw.info.channels;
          if (W !== ow || H !== oh) {
            /* 尺寸对不上就别硬画：块的位置会整体偏，遮错地方比不遮更糟 */
            throw new Error(`马赛克层 ${ow}×${oh} 与当前画面 ${W}×${H} 不一致`);
          }
          for (const m of boxes) pixelateRect(raw.data, W, H, C, m);
          img = sharp(raw.data, { raw: { width: W, height: H, channels: C } });
          applied.push(`mosaic ${boxes.length} 块`);
        }
      } else if (op.kind === 'blend') {
        /* 混合层（高亮）：栅格化出一层 overlay，再按 multiply 公式逐像素混合。
         * 详见 multiplyLayer 的注释（为什么不能交给 librsvg，也不能交给 sharp 的 blend）。 */
        const ow = Math.max(1, Math.round(Number(op.out && op.out.w) || 0));
        const oh = Math.max(1, Math.round(Number(op.out && op.out.h) || 0));
        if (!ow || !oh || ow * oh > 40e6) throw new Error(`混合层尺寸不合法：${ow}×${oh}`);
        const items = sanitizeAnno(op.items).slice(0, 200);
        if (items.length) {
          await materialize();
          const svg = annotToSvg(items, { w: ow, h: oh });
          const ov = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
          const raw = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
          if (ov.info.width !== raw.info.width || ov.info.height !== raw.info.height
            || ov.info.channels !== 4 || raw.info.channels !== 4) {
            throw new Error(`混合层 ${ov.info.width}×${ov.info.height}(${ov.info.channels}ch)`
              + ` 与画面 ${raw.info.width}×${raw.info.height}(${raw.info.channels}ch) 不一致`);
          }
          multiplyLayer(raw.data, ov.data, raw.data.length);
          img = sharp(raw.data, {
            raw: { width: raw.info.width, height: raw.info.height, channels: 4 }
          });
          applied.push(`blend ${items.length} 项`);
        }
      } else if (op.kind === 'annot') {
        /* 标注：把场景拼成一段 SVG，交给 librsvg 栅格化后叠在当前像素上。
         *
         * 为什么不是「渲染层烘一张 PNG 传过来」：48MP 的 RGBA 是 192MB，
         * 编码成 PNG 再解码也要几百毫秒 —— 而矢量描述只有几 KB，
         * librsvg 在同一个进程里直接画，省掉两次搬运。
         *
         * 顺序：这条永远是链尾（渲染层 opsForExport 保证），所以「先几何、后标注」，
         * 标注画在**成品画面**上。sanitizeAnno 是唯一的信任边界：
         * 渲染层传来的 NaN/1e12 坐标在这里被夹住，而不是让 composite 以
         * 「内存不足」这种指错方向的方式失败。 */
        const ow = Math.max(1, Math.round(Number(op.out && op.out.w) || 0));
        const oh = Math.max(1, Math.round(Number(op.out && op.out.h) || 0));
        if (!ow || !oh || ow * oh > 40e6) throw new Error(`标注层尺寸不合法：${ow}×${oh}`);
        const items = sanitizeAnno(op.items);
        if (items.length) {
          /* 先把已排进管线的旋转落地：composite 的叠加时机与 rotate 的相对顺序
             在 libvips 里不是我们能控制的，落地一次最稳（rotPending 为 0 时它什么也不做）。 */
          await materialize();
          const svg = annotToSvg(items, { w: ow, h: oh });
          try {
            img = img.composite([{ input: Buffer.from(svg), top: 0, left: 0 }]);
          } catch (e) {
            throw new Error(`标注合成失败（几何链尺寸与标注层 ${ow}×${oh} 不一致？）：${(e && e.message) || e}`);
          }
          applied.push(`annot ${items.length} 项`);
        }
      }
    }
    lap(); // 收敛最后一段
    /* 编码单独记一段。PNG level 3 在 24MP 上就要 ~1s，把它算进「调色预算」是错的
       （分档的来龙去脉见下面那段注释）。有了 encMs，「总耗时涨了」才分得清是
       op 变慢还是编码变慢。 */
    const encT0 = Date.now();
    /* 源本身带 alpha 且输出 JPG 时（裁剪出来的透明区），这里再铺一次。
       rotate 生成的透明角已经由 padBg 处理，这条兜另一种来源。
       PDF 内含的就是 JPEG，透明图进 PDF 同样要铺底，所以一起算。 */
    if (fmt === 'jpeg' || fmt === 'pdf') {
      img = img.flatten({ background: solid });
    }
    /* ---------- 输出尺寸（F10）：在编码之前改像素 ---------- */
    const sizeMode = r.size || 'keep';
    let targetSize = null;
    /* 源尺寸先算出来，不论走不走尺寸都要用：AI 超分判「目标是否真的大于源图」、
       水印按最终像素定位，都靠这两个数。 */
    let srcW = 0;
    let srcH = 0;
    /* Real-ESRGAN 的 PNG 输出不带源 ICC；AI 换掉 img 之后 keepIccProfile()
       只能从新输入读，P3 源会在这里丢掉颜色标签（实测 640×480 P3：普通导出
       icc=true，AI 增强后 icc=false）。先把源 profile 记下来，AI 成功后贴回去。 */
    let srcIcc = null;
    /* AI 成功后要把源 profile 重新钉在**编码前**，不能只挂在 img 上：
       encodeOnce 里的 keepIccProfile() 会按 AI 的 PNG 输入重读 profile（没有），
       把 img 上先贴的那份覆盖掉。路径固定到系统 temp（同进程复用，不累积）。 */
    let aiUsed = false;
    let aiIccPath = '';
    try {
      const md0 = await sharp(src, { failOn: 'none', limitInputPixels: false }).metadata();
      srcIcc = md0.icc || null;
    } catch { /* 读不到 profile 就按无 profile 处理 */ }
    if (r.srcSize && Number(r.srcSize.w) > 0 && Number(r.srcSize.h) > 0) {
      srcW = Math.round(Number(r.srcSize.w));
      srcH = Math.round(Number(r.srcSize.h));
    } else {
      /* 渲染层没给尺寸时的兜底：读源文件元数据，按 EXIF 方向换宽高。
         autoOrient 已经把像素转正了（见上面的 img 构造），所以不换的话
         竖拍照片会被当成横图 —— 方向 5..8 正好差一次交换。
         关掉摆正时 autoOrient 没跑，像素是原始方向，这里就**不能**再换。 */
      try {
        const md = await sharp(src, { failOn: 'none', limitInputPixels: false }).metadata();
        const o = exifOrientOn() ? (Number(md.orientation) || 1) : 1;
        const swap = o >= 5 && o <= 8;
        srcW = (swap ? md.height : md.width) || 0;
        srcH = (swap ? md.width : md.height) || 0;
      } catch { /* 读不到就按原样导出，不因为尺寸算不出来而失败 */ }
    }
    if (sizeMode && sizeMode !== 'keep' && srcW > 0 && srcH > 0) {
      const t = resolveSize(srcW, srcH, sizeMode, { allowUpscale: reqAllowUp });
      /* 压缩档的自定义尺寸只缩不放：resolveSize 已经按 allowUpscale=false 夹回，
         这里再取一次，保证 targetSize 是真的会写出的尺寸。 */
      if (t.w !== srcW || t.h !== srcH) {
        /* ----：增强档的 AI 超分 ----
         * 只有「目标像素数 > 源图像素数」才跑；目标不大于源图时 AI 没有意义
         * （放大再缩回去只会多一次重采样）。组件缺失/执行失败一律回落到 Lanczos，
         * 导出不能因为 AI 坏掉而失败 —— 但必须把回落写进 notes，不能让用户以为用了 AI。
         *
         * 顺序：AI 先把当前编辑结果整幅放大 → 再 lanczos 夹到精确目标尺寸
         * → 水印 → 编码。先缩后放会把 AI 补出来的细节先丢掉，等于白跑。
         */
        if (isEnhance && r.aiUpscale && t.w * t.h > srcW * srcH) {
          const up = upscaleMod();
          /* 不能按目标倍率传 -s 2：v0.2.5 的 ncnn x4plus 在 2× 下会输出
             整块拼贴（同一张 1080×1080 猫图，-s 2 每约 270px 换一块色，
             -s 4 正常）。模型原生就是 4×，统一跑 4× 再用 lanczos 夹到目标；
             这样也避开了 2× 的 tile 拼接缺陷。 */
          const scale = 4;
          const aiOutPx = srcW * srcH * scale * scale;
          let aiDone = false;
          if (aiOutPx > 128e6) {
            /* 4× 输出太大时不再硬跑：24MP 源会变成 384MP，显存/临时盘都会顶不住。
               128MP 对应源图约 8MP；小图才是 AI 超分真正有收益的场景。 */
            notes.push(`AI 超分跳过：源图 ${srcW}×${srcH}，4× 会生成 ${Math.round(aiOutPx / 1e6)}MP，超过 128MP 上限（已用标准插值）`);
          } else if (!up) {
            notes.push('AI 超分组件模块缺失，已用标准插值');
          } else {
            const st = up.checkAll ? await up.checkAll(up.dirOf(dataDir())) : { ok: false, missing: ['组件'] };
            if (!st || !st.ready) {
              notes.push('AI 超分组件未安装，已用标准插值（可在导出面板下载）');
            } else {
              let tmpDir = '';
              try {
                tmpDir = await fsp.mkdtemp(path.join(app.getPath('temp'), 'pv-up-'));
                const inPath = path.join(tmpDir, 'in.png');
                const outPath = path.join(tmpDir, 'out.png');
                /* 当前编辑链已经全部排进 img；先落成 PNG 给 exe 吃。
                   这里**不**编最终格式，也不写元数据 —— 那两步在 AI 之后。 */
                const png = await img.clone().png({ compressionLevel: 1 }).toBuffer();
                await fsp.writeFile(inPath, png);
                const run = await up.run(inPath, outPath, scale, { dir: up.dirOf(dataDir()), timeoutMs: 180000 });
                if (run && run.ok) {
                  /* 必须先把文件读成 Buffer：sharp(path) 是惰性的，下面 finally 会删临时目录，
                     等真正 resize/encode 时路径已经不存在（2026-12-13 实测报 Input file is missing）。 */
                  const aiBuf = await fsp.readFile(outPath);
                  img = sharp(aiBuf, { failOn: 'none', limitInputPixels: false });
                  /* withIccProfile 在调用时就把 profile 读进 pipeline，临时文件
                     可以在 finally 里安全删掉；只贴标签，不转像素 —— 与 keepIccProfile
                     的语义一致（P3 数值不能被硬改成 sRGB）。 */
                  if (srcIcc && srcIcc.length && typeof img.withIccProfile === 'function') {
                    try {
                      aiIccPath = path.join(app.getPath('temp'), `pv-src-icc-${process.pid}.icc`);
                      await fsp.writeFile(aiIccPath, srcIcc);
                      img = img.withIccProfile(aiIccPath);
                    } catch { notes.push('AI 超分输出未能保留 ICC 颜色配置'); }
                  }
                  aiDone = true;
                  aiUsed = true;
                  notes.push(`AI 超分：Real-ESRGAN ${scale}×（${Math.round(run.ms || 0)}ms）`);
                } else {
                  notes.push('AI 超分执行失败，已用标准插值：' + ((run && run.error) || '未知错误'));
                }
              } catch (e) {
                notes.push('AI 超分执行失败，已用标准插值：' + String((e && e.message) || e));
              } finally {
                if (tmpDir) { try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch { /* 临时目录清不掉不阻塞 */ } }
              }
            }
          }
          if (!aiDone) {
            /* 回落路径：img 仍是原 pipeline，下面的 resize 会按 lanczos3 放到目标 */
          }
        }
        img = img.resize(t.w, t.h, { kernel: 'lanczos3', fit: 'fill' });
        targetSize = t;
      }
    }

    /* ----：文字水印（最后一步叠图，之后才编码）----
       用 SVG + composite：sharp 自带 librsvg，不需要在 Node 侧找字体渲染器。
       几何与预览共用 shared/watermark；textRatio 由渲染层量，避免两边字体度量不同。
       水印不能写进 ops / 文档状态 —— 它只属于这次导出。 */
    const wm = r.watermark;
    if (wm && wm.on && String(wm.text || '').trim()) {
      const fw = targetSize ? targetSize.w : srcW;
      const fh = targetSize ? targetSize.h : srcH;
      if (fw > 0 && fh > 0) {
        const svg = watermarkSvgOf(wm, fw, fh, Number(r.wmTextRatio) || 0);
        if (svg) {
          img = img.composite([{ input: Buffer.from(svg), blend: 'over' }]);
        } else {
          notes.push('水印没有画上：水印模块不可用');
        }
      }
    }

    /* P1-14：默认保留拍摄信息。请求里没有这个字段（老调用方 / 批量通道）也按保留走，
       与面板默认一致；只有显式 false 才剥离。 */
    const keepMeta = reqKeepMeta !== false;
    const qBase = Math.max(1, Math.min(100, Number(reqQuality) || 92));
    let qUsed = qBase;
    /* PNG 压缩等级按像素数分档。
     *
     * 为什么改：F6 给导出加了 24MP 性能预算，一量才发现 24MP PNG 的 3.2s 里
     * **编码占 2~3s**（level 6 + adaptiveFiltering），标注层自己只占 84ms。
     * 实测（6000×4000，photo24.jpg，本机 2026-11-30）：
     *   level 6  = 3208ms / 24MB
     *   level 3  = 1039ms / 32MB   ← 快 3 倍，体积 +33%
     *   level 1  =  475ms / 更小收益递减
     * 这和上面 mozjpeg 那次是同一个取舍：这个工具是「转一下就想存」，
     * 拿 3 倍等待换 33% 体积不划算。小于 8MP 的图编码本来就快（几十毫秒），
     * 保留 level 6 拿更小的文件 —— 用户对截图的体积更敏感。
     *
     * 口径变更记录：docs/f6-annot-2026-11-30.md「导出 PNG 压缩等级分档」。 */
    const exp = targetSize || (r.expect && r.expect.w > 0 && r.expect.h > 0 ? r.expect : null);
    const bigPng = !!exp && exp.w * exp.h > 8e6;
    const targetBytes = reqTargetKB ? kbToBytes(reqTargetKB) : 0;

    /* 每种格式编一次。**必须用 clone**：sharp 的 pipeline 在 toBuffer 之后
       参数就定了，再改 quality 不会生效 —— 而「目标体积」那条路要编好几次。
       clone 会带上已经排好的 rotate / resize，但编码参数各自独立。 */
    const encodeOnce = async (qq) => {
      if (fmt === 'bmp') {
        /* BMP 没有 alpha：先铺底再取 RGBA。用 flatten 而不是「编码时跳过透明像素」，
           因为后者会把透明区留成上一轮缓冲里的残色。 */
        const o = await img.clone().flatten({ background: solid }).ensureAlpha().raw()
          .toBuffer({ resolveWithObject: true });
        return {
          data: Buffer.from(encodeBMP(o.data, o.info.width, o.info.height)),
          info: { width: o.info.width, height: o.info.height }
        };
      }
      let im = img.clone();
      /* ---- 保留源 ICC（P1-34，2026-12-01）----
       *
       * 改之前这里一行元数据都不写，等于**把 ICC 丢掉**。对 sRGB 源看不出问题
       * （没有 profile 就按 sRGB 解释，恰好对），所以这个缺陷一直没被发现。
       * 但 Display P3 / Adobe RGB 的源，像素数值是那个色彩空间里的，profile 一丢，
       * 看图软件按 sRGB 解释 → 饱和度掉一截、肤色偏。probe 实测（tools/probe-meta.cjs）：
       *   P3 PNG 源 icc 480B(sP3C) → 默认导出 icc 无、像素 Δ=0（数值一个没动，只是标签没了）。
       * 也就是说「透传」这个说法在导出链上根本不成立 —— 像素确实没转，标签却扔了。
       *
       * 为什么是 keepIccProfile() 而不是 withMetadata()：
       *   withMetadata 的实现是 `keepMetadata() + withIccProfile('srgb')`（见
       *   node_modules/sharp/dist/output.cjs:523）。它**不转换像素**，只把 profile
       *   硬改成 sRGB —— 对 P3 源来说等于「给 P3 数值贴 sRGB 标签」，比丢掉更糟。
       *   实测 auto+keep+meta 的 ICC sha 从 447aa0 变成 a8b2d1，像素 Δ 仍是 0。
       *
       * 范围只到色彩：EXIF 归 P1-14 的开关管（2026-12-03 起**默认保留**，见下面
       * 那段「拍摄信息」）。两条互不替代：ICC 是「颜色对不对」，EXIF 是「信息在不在」。
       *
       * CMYK 源是安全的：libvips 在 CMYK→RGB 时自己换 profile，实测输出
       * space=srgb + sRGB ICC（不是「RGB 像素 + CMYK 标签」），见 probe 结论 ⑬。
       *
       * 特性检测而不是直接调：打包态的 sharp 由 vendor 提供，版本不一定 >= 0.33
       * （keepIccProfile 是 0.33 才有的）。老版本上没有这个方法就退回旧行为，
       * 不能让「保住颜色」变成「导出直接报错」。 */
      if (typeof im.keepIccProfile === 'function') im = im.keepIccProfile();
      /* ---- 拍摄信息：默认保留（P1-14，2026-12-03）----
       *
       * 之前 EXIF 整块剥离，理由是「不在这里顺手开隐私口子」。但默认剥离其实替用户
       * 做了另一个方向的不可逆决定：导出的图往往就是最终交付物，相机/镜头/拍摄时间/方向
       * 没了补不回来；想隐藏 GPS 的人只需要关一次开关。所以默认反过来 —— **保留**。
       *
       * 为什么放在 keepIccProfile() 之后：
       *   keepMetadata() 带的是**源**的 ICC（实测 P3 PNG 导出后 sha 仍是 447aa0，两种顺序等价），
       *   但把 ICC 固定成最后钉的那一个，代码读起来只有一种可能 —— 「颜色不会被元数据开关影响」。
       *
       * 方向：autoOrient() 已经跑过（见上面 img 的构造），sharp 的 keepMetadata 会把方向位
       * 重写成 1 —— 实测 orient6 源导出后 orientation=1、像素 240×320。
       * 反过来用户关掉「按 EXIF 摆正」时 autoOrient 没跑、像素没转，keepMetadata 保留原值 6，
       * 正好正确（那只标签是唯一的方向信息，清掉等于把图躺平）。
       *
       * 特性检测：与 keepIccProfile 同一个理由 —— 打包态的 sharp 版本不保证有这个方法，
       * 缺了就退回旧行为（剥离），不能让「保留信息」把导出搞成报错。
       */
      if (keepMeta && typeof im.keepMetadata === 'function') im = im.keepMetadata();
      /* AI 换过输入：keepIccProfile 从 AI 输出重读不到源 profile，最后再钉一次。
         必须在 keepMetadata 之后 —— 它也会按新输入的元数据重写 ICC。 */
      if (aiUsed && aiIccPath && typeof im.withIccProfile === 'function') {
        try { im = im.withIccProfile(aiIccPath); }
        catch { notes.push('AI 超分输出未能保留 ICC 颜色配置'); }
      }
      if (fmt === 'png') {
        im = im.png(bigPng
          ? { compressionLevel: 3, adaptiveFiltering: false }
          : { compressionLevel: 6, adaptiveFiltering: true });
      } else if (fmt === 'jpeg' || fmt === 'pdf') {
        /* 不用 mozjpeg：48MP 上实测 9.7s / 7.5MB，标准编码 1.0s / 9.2MB ——
           拿 9 倍等待换 18% 体积，对一个「转一下就想存」的看图工具不划算。
           WebP 固定 effort:2：默认 effort 4 在 48MP 上要 22s；effort 3 也是 22s（跳变）；
           effort 1 直接报 webpsave unable to encode。只有 2 是 3.9s / 同体积 9.2MB。 */
        im = im.jpeg({ quality: qq });
      } else {
        im = im.webp({ quality: qq, effort: 2 });
      }
      const o = await im.toBuffer({ resolveWithObject: true });
      return { data: o.data, info: { width: o.info.width, height: o.info.height } };
    };

    /* 编码前的最后一道取消点。
     * 为什么必须有：扫描/细节层这两段在内部循环里查 shouldCancel（能中断），
     * 一旦进了 libvips 的编码就再也插不进去检查了。于是 2026-12-07 全量门禁
     * 撞到一次「取消发出去了但导出照完了」—— 取消到得晚（渲染进程正忙），
     * 那一刻扫描段已经结束、正在编码，后面写盘照旧。
     * 后果是用户点了「取消」、界面回「已取消」，文件却躺在磁盘上。
     * 这里和写盘前各补一次，代价是一次 Set.has。 */
    if (token && exportCancels.has(token)) throw new ScanCanceled('已取消');
    let out;
    if (fmt === 'ico') {
      /* ICO 是容器：每档单独缩到方形（contain + 透明边）编成 PNG 再拼。
         resize 到 size×size 会**覆盖** img 上已有的 resize —— 这正合适，
         每一档要自己的尺寸，不是「先缩到 4K 再缩到 16」。 */
      const items = [];
      for (const s2 of ICO_SIZES) {
        const o = await img.clone()
          .resize(s2, s2, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
          .png({ compressionLevel: 9 })
          .toBuffer();
        items.push({ size: s2, png: o });
      }
      out = { data: Buffer.from(buildICO(items)), info: { width: 256, height: 256 } };
    } else if (targetBytes > 0 && (fmt === 'jpeg' || fmt === 'webp')) {
      /* 目标体积：**区间二分**，不是幂律外推。
       *
       * 这里踩过两个坑，都记下来：
       *   ① sqrt 模型：q 92→74 时体积从 3.0MB 掉到 982KB，幂次远大于 2，估出的
       *      质量偏高（目标 2000KB 只压到 982KB，49%）。
       *   ② 两点幂律：看起来对，但实测 q=80 → 2288KB、q=75 → 1373KB ——
       *      libvips 的量化表是**分档**的，体积与质量根本不连续。任何平滑模型
       *      都会跳过目标区间，落在 69% 或 114%。
       *
       * 只有二分能保证「找到最大的 q 使字节 ≤ 目标」。1..92 需要 7 次，封顶 7 次；
       * 24MP 每次约 0.3–0.4s，最坏 2.8s —— 比「写出去一个超限文件」便宜得多。
       * 用户要的是「不超过 N KB」，所以宁可质量低一点，也不能超。 */
      let q = qBase;
      out = await encodeOnce(q);
      if (out.data.length > targetBytes) {
        let lo = 1;
        let hi = qBase;
        let best = null;
        let bestQ = 0;
        for (let i = 0; i < 7 && lo <= hi; i++) {
          const mid = Math.floor((lo + hi) / 2);
          if (mid < 1) break;
          const e = await encodeOnce(mid);
          if (e.data.length <= targetBytes) {
            best = e;
            bestQ = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        if (best) {
          out = best;
          q = bestQ;
        } else {
          /* 连 q=1 都超：把最小的那一版留着，交给下面的「压不到」报错
             （报错里要报**真实的最小可达体积**，不能报 qBase 那一版） */
          out = await encodeOnce(1);
          q = 1;
        }
      }
      qUsed = q;
      /* 压不到目标就**明说**，不要「尽力而为地写出去」。
         理由：用户设「≤200KB」是要上传，写个 242KB 的文件他上传时才发现超限，
         而我们的界面还显示成功了。质量已经降到 1 还超，说明这个尺寸下根本到不了 ——
         那是目标不合理（24MP 压 200KB ≈ 0.033 bit/px），不是编码器不行。 */
      /* 这里只判「不超过」：用户设上限的意思是「别超」，不是「必须贴着上限」。
         二分已经保证 best ≤ target（除非连 q=1 都超），所以这条只在真的压不到时触发。
         不在这里用 withinTarget：它还有一条「不能低于 90%」的下限，那是给「估算/诊断」
         用的语义 —— 体积与质量不连续时，最优解可能只有 84%，那不该算失败。 */
      if (out.data.length > targetBytes) {
        return {
          ok: false,
          error: `目标 ${Math.round(targetBytes / 1024)}KB 压不到：${out.info.width}×${out.info.height} 最低只能到 ${(out.data.length / 1024).toFixed(0)}KB（质量已降到 ${q}）。请放宽上限或缩小尺寸`,
          minBytes: out.data.length, quality: q, opMs, encMs: Date.now() - encT0
        };
      }
    } else {
      out = await encodeOnce(qBase);
    }
    const encMs = Date.now() - encT0;
    /* 允许 ±1：libvips 对任意角用 round，我们对文档用 ceil，差一像素只在实际发生时才报 */
    /* ICO 的 out 是容器本身（报 256×256），不参与「导出=预览」的尺寸校验 */
    if (fmt !== 'ico' && exp && (Math.abs(out.info.width - exp.w) > 1 || Math.abs(out.info.height - exp.h) > 1)) {
      return {
        ok: false,
        error: `导出尺寸与预览不一致：预览 ${exp.w}×${exp.h}，实际 ${out.info.width}×${out.info.height}`,
        expect: exp, actual: { w: out.info.width, h: out.info.height }, applied, notes, opMs, encMs
      };
    }
    /* PDF：图像字节已经编好，这里只套一页 A4（横向/纵向按图的长宽比自动选）。
       orient 显式传入就照办（用户可能在页面上要留白边写批注）。
       注意 size 报的是 PDF 的字节数，不是里面 JPEG 的 —— 调用方拿它显示"存了多大"。 */
    let bytes = out.data;
    if (fmt === 'pdf') {
      bytes = Buffer.from(pdfSvc.buildImagePDF(out.data, out.info.width, out.info.height, {
        orient: r.pdfOrient === 'portrait' || r.pdfOrient === 'landscape' ? r.pdfOrient : 'auto',
        margin: Number.isFinite(r.pdfMargin) ? r.pdfMargin : undefined
      }));
    }
    /* 覆盖源文件（「保存」这条路）：先把旧的复制一份，写成功才把备份送进回收站。
       *
       * 为什么不能直接写：rename 会覆盖 dest，一旦编码/写盘在中途炸掉，
       * 原图就没了 —— 而用户点的是「保存」，不是「删除」。备份到同目录是先手，
       * 写成功后用 shell.trashItem 送进回收站（用户点错了还能捞回来），
       * 写失败则丢掉备份、原文件分毫未动。
       *
       * 用 trashing 而不是「留着 .bak 文件」：留着会污染用户目录，
       * 而且下一次保存又生成一个，越攒越多。回收站是系统给的「可撤销」。 */
    let bak = '';
    if (isSourcePath(src, dest)) {
      bak = dest + '.pv-bak-' + Date.now() + '.tmp';
      try {
        await fsp.copyFile(src, bak);
      } catch (e) {
        return { ok: false, error: '无法备份原文件，未做任何改动：' + String((e && e.message) || e), opMs };
      }
    }
    /* 写盘前的第二道取消点：编码可能好几百毫秒，取消完全可能落在这中间。
       宁可白编一次，也不要在用户点了「取消」之后把文件写出去。 */
    if (token && exportCancels.has(token)) throw new ScanCanceled('已取消');
    const w = await writeAtomic(dest, bytes);
    if (!w.ok) {
      /* 原文件没被碰（rename 失败），备份可以丢 */
      if (bak) { try { await fsp.unlink(bak); } catch { /* 删不掉就算了 */ } }
      pvLog('error', '导出失败', { dest, error: w.detail || w.error, opMs });
      return w;
    }
    if (bak) {
      try {
        await shell.trashItem(bak);
      } catch {
        /* 回收站失败不阻断保存：文件已经写好了，备份留着比「报错让用户以为没存上」好 */
      }
    }
    if (!w.ok) return w;
    /* 一次导出 = 一行日志：格式 / 尺寸 / 体积 / 耗时 / 走了哪几步。
       这几个字段足够回答「他到底存没存上、存的是不是他要的那份」。
       不记像素、不记 bytes（导出链里的 bytes 是整张图）。 */
    pvLog('info', '导出', {
      dest, format: fmt, w: out.info.width, h: out.info.height,
      bytes: bytes.length, ms: Date.now() - t0, ops: applied, notes, overwrite: bak ? true : undefined
    });
    return {
      ok: true, path: dest, size: bytes.length, ms: Date.now() - t0,
      width: out.info.width, height: out.info.height, format: fmt, applied, notes, opMs, encMs, quality: qUsed
    };
  } catch (err) {
    /* 取消不是错误：渲染层按 canceled 显示「已取消」，不弹红条 */
    if (err instanceof ScanCanceled || (err && err.message === 'scan-canceled')) {
      pvLog('info', '导出取消', { dest, ms: Date.now() - t0 });
      return { ok: false, canceled: true, error: '已取消', opMs };
    }
    pvLog('error', '导出失败', { dest, error: String((err && err.message) || err), opMs });
    return { ok: false, error: friendlyErr(err), opMs };
  }
});
/** extract 的参数必须是正整数且不越界；越界由 sharp 报错，这里只做「不是 NaN」 */
/**
 * 按 CSS `mix-blend-mode: multiply` 的语义，把一层 overlay 混到 base 上（就地改 base）。
 *
 * 公式：`out = base × ((1 − a) + overlay/255 × a)`
 *   a=0（overlay 透明）→ out = base        （不动）
 *   a=1（overlay 不透明）→ out = base × overlay/255 （纯乘）
 *   a=0.5 且 overlay 全黄、base 纯蓝(51,102,255) → 51,102,127
 *
 * 为什么不用 librsvg 的 `mix-blend-mode`：SVG 是**隔离组** —— 它只与同一个 SVG
 * 文档里的其他元素混合，而我们的标注 SVG 里只有高亮自己、没有 backdrop，
 * 于是直接退化成普通 alpha（实测 153,178,126 而不是 51,102,127）。
 * 在 SVG 里垫一块同色矩形能把数值凑对，但那块假底会盖住照片。
 *
 * 为什么不用 sharp 的 `blend: 'multiply'`：libvips 对半透明 overlay 走预乘
 * （同一组输入实测 38,76,126），不是 CSS 语义。
 *
 * `ov` 的 RGB 必须是**非预乘**（straight alpha）：librsvg 输出的 PNG 就是这种。
 */
function multiplyLayer(base, ov, len) {
  for (let i = 0; i < len; i += 4) {
    const a = ov[i + 3];
    if (!a) continue; // 绝大多数像素在这里就跳过了（高亮只占一小块）
    const k = a / 255;
    const inv = 1 - k;
    base[i] = Math.round(base[i] * (inv + (ov[i] / 255) * k));
    base[i + 1] = Math.round(base[i + 1] * (inv + (ov[i + 1] / 255) * k));
    base[i + 2] = Math.round(base[i + 2] * (inv + (ov[i + 2] / 255) * k));
  }
}

function clampRect(rect, bounds) {
  const n = (v) => Math.max(0, Math.round(Number(v) || 0));
  let left = n(rect.x);
  let top = n(rect.y);
  let width = Math.max(1, n(rect.w));
  let height = Math.max(1, n(rect.h));
  /* 有真实宽高就夹住（2026-12-04）：libvips 的 rotate 输出尺寸用 round，
     预览侧也改成 round 之后两边应该一致，但边缘 ±0.5px 仍可能差 1。
     rect 贴满高度时差这 1px 会让整条导出失败（extract_area: bad extract area），
     而用户看到的只是「保存失败」。夹住最多丢 1 行像素，不丢整张图。 */
  if (bounds && bounds.w > 0 && bounds.h > 0) {
    left = Math.min(left, Math.max(0, bounds.w - 1));
    top = Math.min(top, Math.max(0, bounds.h - 1));
    width = Math.max(1, Math.min(width, bounds.w - left));
    height = Math.max(1, Math.min(height, bounds.h - top));
  }
  return { left, top, width, height };
}

/**
 * 把一个矩形区域像素化（块平均），就地改 raw 像素。
 *
 * 为什么自己在 JS 里算而不调 sharp：libvips 的 `resize` 是**整幅**操作，
 * 要像素化 N 个区域就得 N 次「整图 → 缩 → 放 → 合成」的往返，
 * 24MP 上每次都要几百毫秒。这里读一次 raw，然后在内存里按块算 ——
 * 一个 2000×1500 的区域大约 20~40ms，而且块多块少都只付一次解码。
 *
 * 块边界从区域**左上角**起算（不是从全图 0 点）：预览那边也是从区域左上
 * 开始 drawImage 缩小的，两边对齐才能让「第几块开始变色」一致。
 *
 * C 是通道数（ensureAlpha 之后是 4）。3 通道时不碰 alpha。
 */
function pixelateRect(data, W, H, C, m) {
  const b = m && m.box ? m.box : null;
  if (!b) return;
  const x0 = Math.max(0, Math.floor(Number(b.x) || 0));
  const y0 = Math.max(0, Math.floor(Number(b.y) || 0));
  const x1 = Math.min(W, Math.ceil((Number(b.x) || 0) + (Number(b.w) || 0)));
  const y1 = Math.min(H, Math.ceil((Number(b.y) || 0) + (Number(b.h) || 0)));
  if (x1 - x0 < 2 || y1 - y0 < 2) return;
  // 格子大小夹在渲染层同一区间（3..200），坏数据不至于把整幅变成一个色块
  const cell = Math.max(3, Math.min(200, Math.round(Number(m.cell) || 12)));
  for (let cy = y0; cy < y1; cy += cell) {
    const cy2 = Math.min(y1, cy + cell);
    for (let cx = x0; cx < x1; cx += cell) {
      const cx2 = Math.min(x1, cx + cell);
      let r = 0, g = 0, bl = 0, a = 0, n = 0;
      for (let y = cy; y < cy2; y++) {
        const row = y * W;
        for (let x = cx; x < cx2; x++) {
          const i = (row + x) * C;
          r += data[i]; g += data[i + 1]; bl += data[i + 2];
          if (C > 3) a += data[i + 3];
          n++;
        }
      }
      if (!n) continue;
      const ar = Math.round(r / n), ag = Math.round(g / n), ab = Math.round(bl / n);
      const aa = C > 3 ? Math.round(a / n) : 255;
      for (let y = cy; y < cy2; y++) {
        const row = y * W;
        for (let x = cx; x < cx2; x++) {
          const i = (row + x) * C;
          data[i] = ar; data[i + 1] = ag; data[i + 2] = ab;
          if (C > 3) data[i + 3] = aa;
        }
      }
    }
  }
}

/* 多页 PDF（F10 多页导出，2026-12-02）。
   为什么不复用 image:export 的 op 链：那条链是「一张文档 + 一条几何 op 链 → 一个输出」。
   多页的真实场景是「把这一批原图拼成一个 PDF」，网格里没有文档也没有编辑 op；
   硬塞进去就得给每张配一份空 op 列表，反而多一层可能错的转换。
   代价写清：**这一版多页 PDF 不带编辑**（旋转/裁剪/调色在导出的单张里做）。
   要带编辑得先把「一批各自的 op 链」这个模型做出来，那是下一步。 */
ipcMain.handle('pdf:multi', async (_e, req) => {
  const r = req || {};
  const dest = String(r.dest || '');
  const files = (Array.isArray(r.files) ? r.files : [])
    .map((x) => String(x || ''))
    .filter(Boolean);
  const reencode = r.reencode !== false;
  const isPdfTemp = (f) => /^\.pvpdf-/i.test(path.basename(f));
  const cleanupTemps = async () => {
    if (!r.cleanup) return;
    for (const f of files) {
      /* 只删自己生成的临时图：调用方传别的路径进来也不能在用户目录里乱删 */
      if (!isPdfTemp(f)) continue;
      await fsp.unlink(f).catch(() => null);
    }
  };
  if (!files.length) return { ok: false, error: '没有要导出的图片' };
  if (!dest) return { ok: false, error: '缺少目标路径' };
  const lowDest = path.resolve(dest).toLowerCase();
  if (files.some((f) => path.resolve(f).toLowerCase() === lowDest)) {
    return { ok: false, error: '目标 PDF 不能是其中一张源图' };
  }
  const lib = (() => { try { return sharpLocate.loadSharp(); } catch { return null; } })();
  if (!lib || !lib.sharp) return { ok: false, error: '本机没有可用的 sharp，无法导出（请用安装版）' };
  const sharp = lib.sharp;
  const quality = Math.max(50, Math.min(100, Number(r.quality) || 92));
  const pages = [];
  const failed = [];
  const t0 = Date.now();
  try {
    for (const f of files) {
      try {
        if (!reencode) {
          /* 渲染层已经按单张导出的 op 链/水印/尺寸编好了 JPEG：这里只读尺寸，
             不再 sharp 编一遍。二次编码会让 PDF 里的画质比「导出 JPG」糊一层。 */
          const jpeg = await fsp.readFile(f);
          const meta = await sharp(jpeg, { limitInputPixels: false }).metadata();
          if (meta.format !== 'jpeg' || !(meta.width > 0) || !(meta.height > 0)) {
            throw new Error(`不是有效的 JPEG（${(meta && meta.format) || '未知格式'}）`);
          }
          pages.push({ jpeg, w: meta.width, h: meta.height });
          continue;
        }
        let img = sharp(f, { failOn: 'none', sequentialRead: true, limitInputPixels: false });
        if (exifOrientOn()) img = img.autoOrient();
        /* PDF 的图像是 DeviceRGB，没有 alpha：透明必须先铺白，
           否则 JPEG 会把透明区编成黑（旧壳 B3 就是这个）。铺白与「导出 JPG」的底色一致。 */
        const buf = await img
          .flatten({ background: '#ffffff' })
          .toColourspace('srgb')
          .jpeg({ quality, chromaSubsampling: '4:4:4' })
          .toBuffer({ resolveWithObject: true });
        pages.push({ jpeg: buf.data, w: buf.info.width, h: buf.info.height });
      } catch (e) {
        failed.push({ path: f, error: String((e && e.message) || e) });
      }
    }
    if (!pages.length) {
      return { ok: false, error: `一张都没能编码：${(failed[0] && failed[0].error) || '未知原因'}`, failed };
    }
    const bytes = Buffer.from(pdfSvc.buildMultiPDF(pages, {
      orient: r.orient === 'portrait' || r.orient === 'landscape' ? r.orient : 'auto',
      margin: Number.isFinite(r.margin) ? r.margin : undefined
    }));
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.writeFile(dest, bytes);
    /* failed 一起返回：200 张里坏了 3 张时，产物是好的 PDF，但用户必须知道少了哪 3 张。
       只回 ok:true 等于把「少页」藏起来。 */
    return { ok: true, pages: pages.length, bytes: bytes.length, failed, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), failed };
  } finally {
    await cleanupTemps();
  }
});

/** 清理多页 PDF 的临时 JPEG（渲染层中途失败时也有一条明确的路，不留垃圾） */
ipcMain.handle('pdf:cleanup', async (_e, files) => {
  const list = (Array.isArray(files) ? files : []).map((x) => String(x || '')).filter(Boolean);
  const removed = [];
  for (const f of list) {
    /* 只认本功能生成的隐藏前缀；别的路径一律不碰 */
    if (!/^\.pvpdf-/i.test(path.basename(f))) continue;
    try {
      await fsp.unlink(f);
      removed.push(f);
    } catch (e) {
      if (e && e.code !== 'ENOENT') return { ok: false, removed, error: String((e && e.message) || e) };
    }
  }
  return { ok: true, removed };
});

/**
 * 批量旋转（**原地**）。三阶段，与批量改名 / 便携模式同一套提交模型：
 *   ① 计划：哪些能做（不支持的格式在这一步就判掉，不留到中途）
 *   ② 准备：全部编到同目录的 `.pvrot-*` 临时文件（编不进内存就不用管，文件系统在替我们缓冲）
 *   ③ 落地：逐个「原名→.pvrot-old，临时→原名」，全落地后再删 .pvrot-old
 *
 * 为什么值得占两倍磁盘一会儿：用户批量转 200 张扫描件时，最怕的是转到第 137 张失败，
 * 前 136 张已经是新方向、后 63 张还是旧方向，而文件名一模一样 —— 事后连「哪张转过」都数不出来。
 * 所以「准备阶段任何一个失败 → 整批放弃，一个源文件都不动」不是洁癖，是这条命令唯一安全的形状。
 *
 * 落地阶段理论上不会失败（同卷 rename），但真失败时按已落地的逆序回滚，
 * 并把 .pvrot-old 还回去 —— 不能停在「名字还是原名、内容是别人」的状态。
 */
const ROT_ENC = {
  '.png': (img) => img.png({ compressionLevel: 6 }),
  '.jpg': (img, q) => img.jpeg({ quality: q, chromaSubsampling: '4:4:4' }),
  '.jpeg': (img, q) => img.jpeg({ quality: q, chromaSubsampling: '4:4:4' }),
  '.webp': (img, q) => img.webp({ quality: q, effort: 4 }),
  '.tif': (img, q) => img.tiff({ quality: q }),
  '.tiff': (img, q) => img.tiff({ quality: q })
};

ipcMain.handle('image:rotate-many', async (_e, req) => {
  const r = req || {};
  const files = (Array.isArray(r.paths) ? r.paths : []).map((x) => String(x || '')).filter(Boolean);
  const empty = { ok: false, rotated: [], failed: [] };
  if (!files.length) return { ...empty, error: '没有要旋转的图片' };
  const raw = Number(r.angle);
  if (!Number.isFinite(raw)) return { ...empty, error: '角度不合法' };
  const norm = ((raw % 360) + 360) % 360;
  if (norm === 0) return { ...empty, error: '0° 不需要旋转', nothing: true };
  const lib = (() => { try { return sharpLocate.loadSharp(); } catch { return null; } })();
  if (!lib || !lib.sharp) return { ...empty, error: '本机没有可用的 sharp，无法原地旋转（请用安装版）' };
  const sharp = lib.sharp;
  const quality = Math.max(50, Math.min(100, Number(r.quality) || 92));
  const solid = typeof r.bg === 'string' && /^#[0-9a-f]{6}$/i.test(r.bg) ? r.bg : '#ffffff';

  const seen = new Set();
  const failed = [];
  const todo = [];
  for (const f of files) {
    const abs = path.resolve(f);
    const k = abs.toLowerCase();
    if (seen.has(k)) continue; /* 同一张传了两次：转两次等于没转，但用户不会这么想 */
    seen.add(k);
    const ext = path.extname(abs).toLowerCase();
    if (!ROT_ENC[ext]) {
      failed.push({ path: f, error: `${ext || '无扩展名'} 不支持原地旋转（先导出成 PNG / JPG 再转）` });
      continue;
    }
    let st = null;
    try { st = await fsp.stat(abs); } catch { failed.push({ path: f, error: '文件不在了' }); continue; }
    if (!st.isFile()) { failed.push({ path: f, error: '不是文件' }); continue; }
    todo.push(abs);
  }
  /* 不支持/丢了的那几张**整批拦**，而不是「转能转的、跳过其余」：
     跳过的后果是用户以为都转了，第二天发现有几张还是歪的 —— 而且他不会知道是哪几张。 */
  if (failed.length) {
    return { ...empty, failed, error: `有 ${failed.length} 张不能原地旋转，整批未执行：${failed[0].error}` };
  }
  if (!todo.length) return { ...empty, error: '没有可旋转的图片' };

  const t0 = Date.now();
  const RGB = (hex) => ({
    r: parseInt(hex.slice(1, 3), 16), g: parseInt(hex.slice(3, 5), 16), b: parseInt(hex.slice(5, 7), 16)
  });
  const staged = [];
  try {
    for (let i = 0; i < todo.length; i++) {
      const f = todo[i];
      const ext = path.extname(f).toLowerCase();
      const tmp = path.join(path.dirname(f), `.pvrot-${process.pid}-${i}${ext}`);
      /* 扩边的颜色跟输出格式走：JPG 没有 alpha，透明角会变黑（导出链踩过同一个坑，
         见 image:export 里 padBg 的注释）。原地旋转必须做同样的判断。 */
      const bg = (ext === '.png' || ext === '.webp')
        ? { r: 0, g: 0, b: 0, alpha: 0 }
        : { ...RGB(solid), alpha: 1 };
      let img = sharp(f, { failOn: 'none', sequentialRead: true, limitInputPixels: false });
      if (exifOrientOn()) img = img.autoOrient();
      await ROT_ENC[ext](img.rotate(norm, { background: bg }), quality).toFile(tmp);
      staged.push({ tmp, orig: f, bak: f + '.pvrot-old', stamped: false });
    }
  } catch (e) {
    for (const s of staged) { try { await fsp.unlink(s.tmp); } catch { /* 已经没了 */ } }
    return { ...empty, error: `准备阶段失败，整批未执行：${String((e && e.message) || e)}` };
  }

  const rotated = [];
  try {
    for (const s of staged) {
      await fsp.rename(s.orig, s.bak);
      s.stamped = true;
      await fsp.rename(s.tmp, s.orig);
      rotated.push(s.orig);
    }
  } catch (e) {
    for (const s of staged) {
      try { if (s.stamped) await fsp.rename(s.bak, s.orig); } catch { /* 回滚也失败：下面如实报 */ }
      try { await fsp.unlink(s.tmp); } catch { /* 可能已经被 rename 走了 */ }
    }
    return { ...empty, error: `落地阶段失败，已回滚：${String((e && e.message) || e)}` };
  }
  for (const s of staged) { try { await fsp.unlink(s.bak); } catch { /* 备份删不掉不影响结果 */ } }
  return { ok: true, rotated, failed: [], angle: norm, ms: Date.now() - t0 };
});

ipcMain.handle('dialog:save-as', async (_e, opt) => {
  const opts = opt || {};
  const r = await dialog.showSaveDialog(win, {
    title: opts.title || '另存为',
    defaultPath: opts.defaultPath || undefined,
    filters: opts.filters || [{ name: '图片', extensions: ['png'] }]
  });
  if (r.canceled || !r.filePath) return null;
  return r.filePath;
});

/* ---------------- 缩略图：磁盘缓存 ----------------
   createThumbnailFromPath 单张约 20ms，1200 张每次启动重算要 20 秒以上。
   这里按「路径 + 大小 + 修改时间」算 key，把 JPEG 落到 userData/thumbs，
   第二次起直接读文件；图被改过（mtime 变）自动失效。

   冷路径（新目录第一次打开）走 sharp，不走 Shell：
   Shell 的 createThumbnailFromPath 是 COM 单线程，22 张首屏要 417ms，超 300 预算；
   sharp 能真并发（libvips 线程池），6 路并发下 22 张 24MP 约 200ms。
   Shell 仍留作 fallback（sharp 没装上时）。 */
let thumbDirReady = false;
/** 胶片格 62px，dpr 2 → 124；160 留一点余量，再大只是白耗解码 */
const THUMB_MAX = 160;
const THUMB_CONC = 8;
let thumbBusy = 0;
const thumbWait = [];

async function thumbGate() {
  while (thumbBusy >= THUMB_CONC) await new Promise((res) => thumbWait.push(res));
  thumbBusy++;
}
function thumbUngate() {
  thumbBusy--;
  const next = thumbWait.shift();
  if (next) next();
}

let thumbSharpMod;
/** sharp 单例。首次 require 约 166ms —— 只在第一次要缩略图时付，不影响空载 */
function thumbSharp() {
  if (thumbSharpMod !== undefined) return thumbSharpMod;
  try {
    const m = sharpLocate.loadSharp();
    if (m) {
      /* 关键：sharp 默认每个实例吃满所有核。22 张并发时 8 个实例 × 16 线程互相抢，
         实测单张 60ms 变成三批 355ms。改成单线程 + 我们自己的 8 路并发，总线程数才可控。 */
      try { m.sharp.concurrency(1); } catch { /* 老版本没这个 API */ }
    }
    thumbSharpMod = m ? m.sharp : false;
  } catch { thumbSharpMod = false; }
  return thumbSharpMod;
}

async function thumbDirPath() {
  /* 便携模式下缩略图也跟着走（U 盘换机器还能用上缓存），所以走 dataDir 而不是 userData */
  const d = path.join(dataDir(), 'thumbs');
  if (!thumbDirReady) {
    thumbDirReady = true;
    try { await fsp.mkdir(d, { recursive: true }); } catch { /* 忽略 */ }
    // 安全阀：缓存目录过大就整个清掉（丢的只是缩略图，下次自动重建）
    try {
      const names = await fsp.readdir(d);
      if (names.length > 8000) {
        await Promise.all(names.map((n) => fsp.unlink(path.join(d, n)).catch(() => { })));
      }
    } catch { /* 忽略 */ }
  }
  return d;
}

async function thumbSlot(p) {
  const st = await fsp.stat(p);
  if (!st.isFile() || st.size === 0) return null;
  const key = crypto.createHash('sha1')
    // v2 = 160px + sharp 编码，与旧的 260px 缓存不能混用
    .update('v2-160|' + String(p).toLowerCase() + '|' + st.size + '|' + Math.round(st.mtimeMs))
    .digest('hex');
  const dir = await thumbDirPath();
  return { key, file: path.join(dir, key + '.jpg') };
}

/* 同 key 去重：预热与渲染层的请求会撞上同一张，不能算两遍 */
const thumbInflight = new Map();
/** 派发开关：偶数走 worker 池、奇数留主进程，让两条通道都满 */
let thumbTurn = 0;

/** 生成/取出某张图的缩略图 JPEG。null = 这张出不了图（坏图、不支持的格式） */
async function thumbBuf(p) {
  let slot = null;
  try { slot = await thumbSlot(p); } catch { slot = null; }

  // 命中磁盘缓存：一次 readFile（不到 1ms）
  if (slot) {
    try {
      const buf = await fsp.readFile(slot.file);
      if (buf.length > 64) return buf;
    } catch { /* 未命中，往下现算 */ }
  }

  const key = slot ? slot.key : ('p:' + p);
  const running = thumbInflight.get(key);
  if (running) return running;

  const job = (async () => {
    // TIFF / HEIC：系统缩略图接口不认，先解成 PNG 再交给 nativeImage
    if (isForeign(p)) {
      const r = await decodeForeign(p, { maxEdge: THUMB_MAX, level: 6 });
      if (!r.ok || !r.png) return null;
      const im = nativeImage.createFromBuffer(Buffer.from(r.png));
      if (!im || im.isEmpty()) return null;
      const jpg = im.toJPEG(84);
      if (slot && jpg && jpg.length) fsp.writeFile(slot.file, jpg).catch(() => { });
      return jpg;
    }

    /* 冷路径：worker 池与主进程**同时**用。
       主进程的 sharp 受 libuv 4 线程限制，池里的 worker 各有自己的线程池，
       两路合起来才是 8 路；只走池（4 路）反而比只走主进程更慢（实测 819 vs 518）。
       按调用序号交替派发，一半进池一半留主进程，两边都吃满。 */
    if (thumbPool.ensure(sharpLocate.resolveSharpDir()) && (thumbTurn++ % 2 === 0)) {
      try {
        const buf = await thumbPool.run(p, THUMB_MAX, 82, exifOrientOn());
        if (buf && buf.length > 64) {
          if (slot) fsp.writeFile(slot.file, buf).catch(() => { });
          return buf;
        }
      } catch { /* 池坏了/这张解不了，落到主进程 */ }
    }

    /* 主进程 sharp 兜底：失败（没装上 / 格式不认）再落回 Shell ——
       缩略图不能因为一个依赖缺失就整体失效。 */
    const sharpMod = thumbSharp();
    if (sharpMod) {
      await thumbGate();
      try {
        let q = sharpMod(p);
        /* 第四条方向路径（P1-12）：缩略图也要跟开关走。
           不改的话，关掉摆正的用户会看到网格里躺着的缩略图、点开却是竖的 ——
           同一个文件两种方向，最容易被当成「图坏了」。 */
        if (exifOrientOn()) q = q.rotate();   // 按 EXIF 摆正，与预览、编辑档一致
        const buf = await q
          .resize(THUMB_MAX, THUMB_MAX, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 82, chromaSubsampling: '4:2:0' })
          .toBuffer();
        if (buf && buf.length > 64) {
          if (slot) fsp.writeFile(slot.file, buf).catch(() => { });
          return buf;
        }
      } catch { /* 落回 Shell */ }
      finally { thumbUngate(); }
    }

    let img = null;
    try {
      img = await nativeImage.createThumbnailFromPath(p, { width: THUMB_MAX, height: THUMB_MAX });
    } catch { /* 回退 */ }
    if (!img || img.isEmpty()) {
      try {
        const st = await fsp.stat(p);
        if (st.size < 3 * 1024 * 1024) img = nativeImage.createFromPath(p);
      } catch { /* 忽略 */ }
    }
    if (!img || img.isEmpty()) return null;

    const sz = img.getSize();
    const scale = Math.min(THUMB_MAX / (sz.width || 1), THUMB_MAX / (sz.height || 1), 1);
    if (scale < 1) {
      img = img.resize({
        width: Math.max(1, Math.round(sz.width * scale)),
        height: Math.max(1, Math.round(sz.height * scale)),
        quality: 'good'
      });
    }
    const jpg = img.toJPEG(84);
    if (slot && jpg && jpg.length) {
      fsp.writeFile(slot.file, jpg).catch(() => { });   // 写盘不挡返回
    }
    return jpg;
  })();

  thumbInflight.set(key, job);
  try { return await job; } finally { thumbInflight.delete(key); }
}

ipcMain.handle('thumb:get', async (_e, p) => {
  const buf = await thumbBuf(p);
  return buf ? 'data:image/jpeg;base64,' + buf.toString('base64') : null;
});

/**
 * 预热：目录扫描一完成就把前 N 张缩略图排上。
 * 与渲染层的请求共用 thumbInflight，不会重复生成；用户滚到胶片条时多半已落盘。
 * 换目录就作废（warmGen），不替上一个目录白算。
 *
 * 但「扫描一完成」不等于「可以开跑」（2026-11-30 修）。
 * 现场：双击一张 93MB / 116MP 的 PNG，状态栏「首帧 1623ms」；而同一张图在只有它
 * 一个文件的目录里是 1355ms（tools/probe-cold-big.js）。差别就是预热：13 张大图的
 * 目录里，warmThumbs(32) 与首帧同时开跑，4 路并发把 116MP 全解成 160px，
 * 实测首帧 1355 → 5257ms、readFile 92 → 3669ms（读盘被解压和 IO 一起挤住）。
 *
 * 所以两条闸：① 有开图在途时，等它出完首帧再开始（渲染层画完发 app:first-frame）；
 * ② 先单独量一张，贵就把总量与并发都降下来 —— 116MP 单张缩略图约 900ms，
 *    32 张 × 4 路 = 8 秒满载，用户下一次翻页的首帧会被它一起拖住。
 */
let warmGen = 0;
/** 最近一次开图请求（file:read / file:preview 进 handler 的时刻） */
let lastOpenAt = 0;
/** 渲染层「首帧已上屏」的最新时刻，用来让预热排队 */
let lastFrameAt = 0;
ipcMain.on('app:first-frame', () => { lastFrameAt = Date.now(); });

/** 等到 since 之后的第一帧上屏，最多等 ms。没有开图（网格模式）时不调用它 */
function waitFirstFrameSince(since, ms = 3000) {
  if (lastFrameAt >= since) return Promise.resolve();
  const t0 = Date.now();
  return new Promise((res) => {
    const timer = setInterval(() => {
      if (lastFrameAt >= since || Date.now() - t0 >= ms) { clearInterval(timer); res(); }
    }, 60);
    if (timer.unref) timer.unref();
  });
}

async function warmThumbs(files, count) {
  const gen = ++warmGen;
  // 先把 worker 池支起来：它的启动成本（~60ms）要在用户滚到胶片条之前付掉
  thumbPool.ensure(sharpLocate.resolveSharpDir());
  /* 只有「刚刚开过图」才等首帧；网格模式没有 file:read，扫完就该直接铺缩略图 */
  const since = Date.now();
  if (Date.now() - lastOpenAt < 2000) await waitFirstFrameSince(since);
  if (gen !== warmGen) return;
  const list = files.slice(0, count);
  let i = 0;
  let budget = list.length;
  let workers = 4;

  /* 先串行做一张，量这个目录的「单张成本」。命中磁盘缓存时它 <1ms，不会误判。 */
  if (list.length > 1) {
    const t0 = Date.now();
    try { await thumbBuf(list[0].path); } catch { /* 单张失败不影响其他 */ }
    i = 1;
    if (Date.now() - t0 > 350) { budget = Math.min(budget, 8); workers = 2; }
    if (gen !== warmGen) return;
  }

  const worker = async () => {
    while (i < budget) {
      if (gen !== warmGen) return;
      /* 用户又开了一张：让它先出图，预热退到后面（不取消，只是让路） */
      if (Date.now() - lastOpenAt < 400) await new Promise((r) => setTimeout(r, 200));
      const f = list[i++];
      try { await thumbBuf(f.path); } catch { /* 单张失败不影响其他 */ }
    }
  };
  /* 4 路。试过 8 路，gallery2000 前 30 张（24 张 24MP）并没有更快（661 vs 611ms），
     因为瓶颈是解码总量不是排队宽度：24MP 单张缩略图的地板就是 27–28ms，
     4/6/8/10/12 个独立 worker 跑同 24 张分别 668/704/789/928/941ms —— 越多越慢。
     预热是后台尽力而为，开太宽反而和首屏自己的请求抢 CPU。 */
  await Promise.all(Array.from({ length: workers }, worker));
}

/* 右键菜单的「在文件夹中显示」。记下最后一次请求：资源管理器有没有弹出来
   没法从渲染层验证，但「主进程收到了哪个路径、文件还在不在」可以，门禁就判这个。 */
let lastReveal = '';
ipcMain.handle('shell:reveal', (_e, p) => {
  if (p && fs.existsSync(p)) {
    lastReveal = String(p);
    shell.showItemInFolder(p);
    return { ok: true, path: lastReveal };
  }
  return { ok: false, error: '文件不存在' };
});

/* 在资源管理器里**打开一个目录**（2026-12-05）。
   为什么不复用 shell:reveal：那个是 showItemInFolder，语义是「在父目录里选中它」；
   而「打开缓存目录」要的是「进去看」。更要紧的是缓存目录可能还不存在
   （从没生成过缩略图），existsSync 直接 false —— 用户点「打开目录」毫无反应，
   正是他报的那条。这里先 mkdir -p 再 openPath。 */
ipcMain.handle('shell:open-dir', async (_e, p) => {
  const dir = String(p || '');
  if (!dir) return { ok: false, error: '没有目录' };
  try { await fsp.mkdir(dir, { recursive: true }); } catch { /* 建不出来就让 openPath 报 */ }
  try {
    const r = await shell.openPath(dir);
    if (r) return { ok: false, error: r, dir };
    return { ok: true, dir };
  } catch (err) {
    return { ok: false, error: friendlyErr(err), dir };
  }
});

/* PDF 查看。Electron 自带 Chromium PDF 阅读器（单页/缩略图/缩放/搜索都有），
   用同一个应用的子窗口打开；不是 shell.openPath，不会甩到系统阅读器。
   主界面不内嵌 PDF 是因为它会和画布、胶片条、缩放键位抢事件；单独窗口更稳。 */
async function openPdfViewer(file) {
  const url = pathToFileURL(file).href;
  const base = path.basename(file);
  if (pdfWin && !pdfWin.isDestroyed()) {
    pdfWin.setTitle(`PDF · ${base}`);
    await pdfWin.loadURL(url);
    pdfWin.show();
    pdfWin.focus();
    return { ok: true, path: file };
  }
  const w = new BrowserWindow({
    width: 1040,
    height: 820,
    minWidth: 720,
    minHeight: 520,
    show: false,
    title: `PDF · ${base}`,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    backgroundColor: '#2b2d31',
    autoHideMenuBar: true,
    parent: win && !win.isDestroyed() ? win : undefined,
    webPreferences: {
      plugins: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false
    }
  });
  pdfWin = w;
  Menu.setApplicationMenu(null);
  w.setMenuBarVisibility(false);
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.on('closed', () => { if (pdfWin === w) pdfWin = null; });
  try {
    await w.loadURL(url);
    w.show();
    w.focus();
    return { ok: true, path: file };
  } catch (err) {
    try { w.destroy(); } catch { /* 已销毁就算了 */ }
    if (pdfWin === w) pdfWin = null;
    return { ok: false, error: friendlyErr(err) };
  }
}

ipcMain.handle('pdf:open', async (_e, p) => {
  const file = String(p || '');
  if (!file) return { ok: false, error: '没有 PDF 路径' };
  if (path.extname(file).toLowerCase() !== '.pdf') return { ok: false, error: '不是 PDF 文件' };
  try {
    const st0 = await fsp.stat(file);
    if (!st0.isFile()) return { ok: false, error: '不是文件' };
    return await openPdfViewer(file);
  } catch (err) {
    return { ok: false, error: friendlyErr(err) };
  }
});

/* ---------------- 读取图片尺寸：只解析文件头，不解码像素 ----------------
   网格里鼠标一悬停就要显示「分辨率 + 体积」，用 nativeImage 整张解码对大图太贵
   （48MP 要 200ms+），这里直接读文件头，几乎零成本。 */
// HEIF/ISO-BMFF 里可能还要往里钻的容器
const BOX_CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'meta', 'iprp', 'ipco', 'dinf', 'edts']);

function parseHeadSize(buf) {
  if (!buf || buf.length < 16) return null;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
  }
  // BMP
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return { w: Math.abs(buf.readInt32LE(18)), h: Math.abs(buf.readInt32LE(22)) };
  }
  // JPEG：顺着 marker 找 SOFn
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      if (m === 0xd9 || m === 0xda) break;
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
      }
      i += 2 + len;
    }
    return null;
  }
  // WebP
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf.toString('ascii', 8, 12) === 'WEBP') {
    const kind = buf.toString('ascii', 12, 16);
    if (kind === 'VP8X') return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
    if (kind === 'VP8 ') return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
    if (kind === 'VP8L') {
      const b = buf.readUInt32LE(21);
      return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 };
    }
    return null;
  }
  // ICO
  if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00 && buf.length > 8) {
    return { w: buf[6] || 256, h: buf[7] || 256 };
  }
  // TIFF：IFD0 里的 256(宽) / 257(高)。在这里解析是为了网格悬停不要每次去解全图
  if ((buf[0] === 0x49 && buf[1] === 0x49) || (buf[0] === 0x4d && buf[1] === 0x4d)) {
    const le = buf[0] === 0x49;
    const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
    const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
    if (u16(2) === 42) {
      const ifd = u32(4);
      if (ifd >= 8 && ifd + 2 < buf.length) {
        const n = u16(ifd);
        if (n > 0 && n < 4096) {
          let w = 0, h = 0;
          for (let i = 0; i < n; i++) {
            const e = ifd + 2 + i * 12;
            if (e + 12 > buf.length) break;
            const tag = u16(e), type = u16(e + 2);
            const val = type === 3 ? u16(e + 8) : (type === 4 ? u32(e + 8) : -1);
            if (tag === 256) w = val;
            else if (tag === 257) h = val;
          }
          if (w > 0 && h > 0) return { w, h };
        }
      }
    }
  }
  // HEIF / HEIC：顺着 box 树找 ispe。文件里可能既有主图也有缩略图的 ispe，取面积最大的
  if (buf.length > 16 && buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, Math.min(buf.length, 32));
    if (/heic|heix|hevc|hevx|heif|mif1|msf1|avif/i.test(brand)) {
      const best = { w: 0, h: 0 };
      const walk = (start, end, depth) => {
        let p = start;
        while (p + 8 <= end && depth < 8) {
          let size = buf.readUInt32BE(p);
          const type = buf.toString('ascii', p + 4, p + 8);
          let head = 8;
          if (size === 1) {
            if (p + 16 > end) break;
            size = Number(buf.readBigUInt64BE(p + 8));
            head = 16;
          }
          if (size < head || p + size > end) break;
          if (type === 'ispe') {
            const q = p + head + 4;   // 跳过 FullBox 的 version + flags
            if (q + 8 <= end) {
              const w = buf.readUInt32BE(q), h = buf.readUInt32BE(q + 4);
              if (w * h > best.w * best.h) { best.w = w; best.h = h; }
            }
          } else if (BOX_CONTAINERS.has(type)) {
            walk(p + head + (type === 'meta' ? 4 : 0), p + size, depth + 1);
          }
          p += size;
        }
      };
      walk(0, buf.length, 0);
      if (best.w && best.h) return best;
    }
  }
  return null;
}

/**
 * 读 JPEG 的 EXIF Orientation（1..8），非 JPEG 或无 EXIF 返回 1。
 *
 * 为什么预览要用它：浏览器解码时会按 EXIF 自动转正，于是 4000×6000 的图
 * 可能以 6000×4000 呈现。若按文件头的裸宽高算缩放比例，比例就对不上，
 * 长边预算会算错（这正是竖图被拉成 2742 长边的原因之一）。
 * 5/6/7/8 表示「转了 90°，宽高互换」。
 */
function parseJpegOrientation(buf) {
  if (!buf || buf.length < 32) return 1;
  if (!(buf[0] === 0xff && buf[1] === 0xd8)) return 1;
  let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    if (m === 0xd9 || m === 0xda) return 1;              // 到图像数据了还没 EXIF
    const len = buf.readUInt16BE(i + 2);
    if (len < 2) return 1;
    // APP1 且以 "Exif\0\0" 开头
    if (m === 0xe1 && buf.length >= i + 10 &&
      buf.toString('latin1', i + 4, i + 10) === 'Exif\0\0') {
      const t = i + 10;                                   // TIFF 头起点
      const le = buf[t] === 0x49;
      const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
      const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
      if (u16(t + 2) !== 42) return 1;
      const ifd = t + u32(t + 4);
      if (ifd + 2 > buf.length) return 1;
      const n = u16(ifd);
      if (!n || n > 512) return 1;
      for (let k = 0; k < n; k++) {
        const e = ifd + 2 + k * 12;
        if (e + 12 > buf.length) break;
        if (u16(e) === 0x0112) {
          const v = u16(e + 8);                           // SHORT，值内联在偏移 8
          return v >= 1 && v <= 8 ? v : 1;
        }
      }
      return 1;
    }
    i += 2 + len;
  }
  return 1;
}

const sizeCache = new Map();

/* 放大后的轻锐化：半径随倍率 + 运行时守卫（P1-79，2026-12-03）。
 *
 * 为什么半径要随倍率：lanczos3 放大 s 倍会把 1px 的台阶铺成 ~s px 的坡。
 * 锐化半径小于坡宽时只磨到坡顶几个像素，所以 4× 下 sigma 0.8 只拿到 +4.8%
 * （docs/p1-77-real-photo-2026-12-03.md）。半径按坡宽走，效果才不随倍率塌陷。
 *
 * 为什么是 `0.4 × 倍率`（不是 sqrt）：
 *   用户 12-03 给的是 `0.8 × sqrt(倍率)`，并明说这条 6/10、要先测。实测（2× 输出 540²，
 *   三张真实手写，`tools/sharpen-r2-probe.cjs` → docs/p1-79-r2-probe.json）：
 *     2× / sigma 0.8 → +15.7%（中位），已达到 4× 的目标 +12.5%；
 *     2× / sigma 1.13（sqrt 公式值）→ **+37%**，是目标的 3 倍。
 *   也就是说 2× 根本不需要加半径，sqrt 在那里是过头的。而坡宽 ∝ 倍率，
 *   过 (2×, 0.8) 这个实测点、按倍率线性外推，就是 sigma = 0.4 × 倍率：
 *     1× → 0.8（不变）｜2× → 0.8（实测点）｜3× → 1.2｜4× → 1.6 → 封顶 1.25
 *   封顶取 1.25 是因为 1.5 在真实白纸上烧了 714 个像素、1.25 是 P1-78 量到的最后一档。
 *   ⚠ 要换回 sqrt：把下面 `scale / ANCHOR` 改成 `Math.sqrt(scale)` 即可（一行）。
 *
 * 为什么还要守卫：1.25 在**白纸黑字**上会把 lanczos 的振铃顶成纯白（P1-78：148/486 像素）。
 *   sharpen() 是整图调用，做不到按区域改半径，只能整块判一次、越线就整块回落。
 *   判据用 R2（只数「本来有层次、被推成纯白」的像素），不用 clipHi 总数 ——
 *   后者是绝对像素数，同一张合同两个窗在**同一个 0.8** 下就是 12 与 140（P1-79 §1）。
 *   阈值按面积归一化（8.6e-5 = 1080² 上 100 像素），否则同一参数在 1080² 判越线、
 *   在 2160² 判通过（实测 109 → 0），等于让输出尺寸决定合不合格。
 */
const SHARPEN_GUARD = {
  base: 0.8,        // 1× 的核，也是回落值
  anchor: 2,        // 实测点：2× 用 0.8 已达标
  cap: 1.25,        // 上界（1.5 会烧白底）
  m1: 1.0,
  burnRate: 8.6e-5  // 允许被推成纯白的中调像素占比
};

function sharpenSigmaFor(scale) {
  const s = Number(scale) || 1;
  const raw = SHARPEN_GUARD.base * (s / SHARPEN_GUARD.anchor);
  return Math.min(SHARPEN_GUARD.cap, Math.max(SHARPEN_GUARD.base, raw));
}

/** 数「原本有层次（<250）、锐化后变纯白」的像素 —— R2 口径。 */
function countBurnMid(out, base, info) {
  const { width: w, height: h, channels: ch } = info;
  let n = 0;
  for (let px = 0, i = 0; px < w * h; px++, i += ch) {
    if (ch < 3) {
      if (out[i] === 255 && base[i] < 250) n++;
      continue;
    }
    if (Math.round(0.299 * out[i] + 0.587 * out[i + 1] + 0.114 * out[i + 2]) !== 255) continue;
    if (Math.round(0.299 * base[i] + 0.587 * base[i + 1] + 0.114 * base[i + 2]) < 250) n++;
  }
  return n;
}

/**
 * 用户设置：是否按 EXIF 摆正（P1-12）。
 *
 * **这是全文唯一一处读它**，四条解码路径都从这里取：
 *   ① 浏览/编辑的源位图（file:read → 渲染层解码）
 *   ② 预览档（preview-sharp 的 .rotate()）
 *   ③ 导出（.autoOrient()）
 *   ④ 缩略图（.rotate()）
 *
 * 为什么不四处各写 `settings.exifOrient !== false`：那样迟早有一处写成 `=== false`，
 * 于是「关掉摆正」的图上导出却是转正的 —— 画面在两个窗口里方向不同，用户会以为图坏了。
 * 四条路取同一个值，是这一条能成立的前提。
 *
 * 关掉时的第二个后果容易被漏：**宽高不再互换**。方向 5~8 的文件若还按「转正后」算
 * srcW/srcH，调用方拿到的宽高与真实像素差一个交换 —— 缩放比例、裁切坐标、
 * 透视四角全部错位。所以 orient 报 1（= 有效方向就是「不转」），
 * 而不是报文件里写的 6。
 */
function exifOrientOn() {
  return settings.exifOrient !== false;
}

/* 界面缩放（P1-59）：四档白名单由 shared/settings 的 ZOOM_STEPS 定，
   这里只做「是不是那四档之一」的判定。不自己再写一遍数字 —— 写两遍早晚会分叉。 */
function ZOOM_OK(v) {
  return ZOOM_STEPS.includes(Number(v));
}

/** 把缩放应用到窗口。为什么要单独一个函数：
 *  1) 建窗口时要应用一次（否则每次启动都回到 100%，用户以为设置丢了）；
 *  2) 改设置时也要应用（否则要重启才生效）；
 *  3) 两处用同一份实现，避免「启动按 A 逻辑、切换按 B 逻辑」。
 *  zoomFactor 是 webContents 级的，刷新/导航都不会丢，只有换 webContents 才要重设。 */
function applyZoom(win) {
  try {
    const f = ZOOM_OK(settings.zoom) ? Number(settings.zoom) : 1;
    if (win && !win.isDestroyed() && win.webContents) win.webContents.setZoomFactor(f);
  } catch { /* 窗口正在销毁时 setZoomFactor 会抛，忽略即可 */ }
}

ipcMain.handle('image:size', async (_e, p) => {
  let st;
  try { st = await fsp.stat(p); } catch { return { ok: false, error: '读不到文件' }; }
  const key = String(p).toLowerCase() + '|' + st.size + '|' + Math.round(st.mtimeMs);
  const hit = sizeCache.get(key);
  if (hit) return { ok: true, w: hit.w, h: hit.h, size: st.size, mtime: st.mtimeMs, cached: true };

  let sz = null;
  try {
    const fh = await fsp.open(p, 'r');
    try {
      const len = Math.min(st.size, 512 * 1024);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, 0);
      sz = parseHeadSize(buf);
    } finally { await fh.close(); }
  } catch { sz = null; }

  if (!sz || !sz.w || !sz.h) {
    // AVIF / 少见编码：文件头解析不了就退回原生解码（慢一点，只在悬停时发生一次）
    try {
      const img = nativeImage.createFromPath(p);
      if (img && !img.isEmpty()) { const s = img.getSize(); sz = { w: s.width, h: s.height }; }
    } catch { /* 忽略 */ }
  }
  if (!sz || !sz.w || !sz.h) return { ok: false, error: '无法读取尺寸', size: st.size, mtime: st.mtimeMs };

  if (sizeCache.size > 4000) sizeCache.clear();
  sizeCache.set(key, sz);
  return { ok: true, w: sz.w, h: sz.h, size: st.size, mtime: st.mtimeMs };
});

/* ---------------- IPC：工作台的文件操作 ---------------- */
const BAD_NAME = /[\\/:*?"<>|]/;

/** 目标目录里不重名的路径：同名时自动加 (2)(3)… */
function uniqueTarget(dir, base, ext) {
  let p = path.join(dir, base + ext);
  if (!fs.existsSync(p)) return p;
  for (let i = 2; i < 10000; i++) {
    p = path.join(dir, base + ' (' + i + ')' + ext);
    if (!fs.existsSync(p)) return p;
  }
  return path.join(dir, base + '-' + Date.now() + ext);
}

function checkName(name) {
  const n = String(name || '').trim();
  if (!n) return { ok: false, error: '名称不能为空' };
  if (BAD_NAME.test(n)) return { ok: false, error: '名称里不能包含 \\ / : * ? " < > |' };
  if (n === '.' || n === '..') return { ok: false, error: '名称不合法' };
  return { ok: true, name: n };
}

ipcMain.handle('dir:mkdir', async (_e, { parent, name }) => {
  const c = checkName(name);
  if (!c.ok) return c;
  try {
    const target = path.join(parent, c.name);
    if (fs.existsSync(target)) return { ok: false, error: '同名文件夹已存在' };
    await fsp.mkdir(target, { recursive: false });
    return { ok: true, path: target };
  } catch (err) {
    return { ok: false, error: friendlyErr(err) };
  }
});

/* 文件夹改名（2026-12-05 用户要求「可对文件夹改名」）。
   校验与新建共用 checkName：同一套非法字符规则，两处各写一份迟早不一样。
   只改大小写的改名要分两跳 —— Windows 大小写不敏感，直接 rename 到同名不同 case
   在部分文件系统/网络盘上会被当成 no-op（文件改名那条路径同一个坑，见 file:rename）。 */
ipcMain.handle('dir:rename', async (_e, { path: dir, name }) => {
  const c = checkName(name);
  if (!c.ok) return c;
  try {
    const parent = path.dirname(dir);
    const self = path.basename(dir);
    if (c.name === self) return { ok: true, path: dir, unchanged: true };
    const target = path.join(parent, c.name);
    if (fs.existsSync(target)) return { ok: false, error: '同名文件夹已存在' };
    if (c.name.toLowerCase() === self.toLowerCase()) {
      const tmp = path.join(parent, '.pvdir-' + Date.now() + '-' + c.name);
      await fsp.rename(dir, tmp);
      try {
        await fsp.rename(tmp, target);
      } catch (err) {
        await fsp.rename(tmp, dir).catch(() => { });
        throw err;
      }
      return { ok: true, path: target, caseOnly: true };
    }
    await fsp.rename(dir, target);
    return { ok: true, path: target };
  } catch (err) {
    return { ok: false, error: friendlyErr(err) };
  }
});

/* 改名：**校验走 shared/names.ts 的 validateName**，主进程与渲染层同一把尺子。
   之前这里自带一套 checkName（只挡 5 个字符），于是「CON.txt」「结尾的点」
   「只有扩展名」这类只在渲染层被拦，走 IPC 直调就穿透了 —— 20 条边界判的是
   同一份实现，才谈得上「测过的就是跑着的」。 */
ipcMain.handle('file:rename', async (_e, { from, name, actualExt }) => {
  try {
    const dir = path.dirname(from);
    const self = path.basename(from);
    /* 用户没写扩展名就保留原扩展名：把 .jpg 改成无后缀会让文件打不开。
       这一步在校验之前做 —— 否则「改名后为空名」的判据会误伤。 */
    let next = String(name == null ? '' : name).trim();
    if (!path.extname(next) && path.extname(self)) next += path.extname(self);

    const v = validateName(next, {
      dir,
      self,
      actualExt: actualExt || undefined,
      exists: (p) => { try { return fs.existsSync(p); } catch { return false; } }
    });
    if (!v.ok) {
      return { ok: false, code: v.code, error: v.msg, suggestion: v.suggestion || '' };
    }
    if (v.code === 'noop') return { ok: true, code: 'noop', path: from, unchanged: true };

    const target = path.join(dir, v.normalized);
    /* 只改大小写（a.png → A.PNG）：Windows 大小写不敏感，existsSync 会把文件
       自己判成「已存在」，所以校验阶段靠 self 放行；落盘这步必须**分两跳**，
       直接 rename 到同名不同 case 在部分 FS/网络盘上会被当成 no-op。 */
    if (v.needTwoStep) {
      const tmp = path.join(dir, '.pvrnm-' + Date.now() + '-' + v.normalized);
      await fsp.rename(from, tmp);
      try {
        await fsp.rename(tmp, target);
      } catch (err) {
        await fsp.rename(tmp, from).catch(() => { });
        throw err;
      }
      return { ok: true, code: 'ok', path: target, caseOnly: true };
    }
    await fsp.rename(from, target);
    return { ok: true, code: 'ok', path: target };
  } catch (err) {
    return { ok: false, code: 'io', error: String((err && err.message) || err) };
  }
});

/**
 * 批量改名。两段式（先全部改成临时名，再改成目标名），
 * 这样 a→b、b→a 这种互换不会互相踩到“同名已存在”。
 */
ipcMain.handle('file:rename-many', async (_e, list) => {
  const items = (list || []).filter((x) => x && x.from && x.to);
  if (!items.length) return { ok: false, done: [], failed: [], error: '没有要改的文件' };
  const failed = [];
  const stage = [];
  const lower = (p) => path.resolve(p).toLowerCase();

  // 目标名去重 + 不能和“不参与改名的文件”撞名
  const seen = new Set();
  for (const it of items) {
    const c = checkName(path.basename(it.to));
    if (!c.ok) { failed.push({ path: it.from, error: c.error }); continue; }
    const k = lower(it.to);
    if (seen.has(k)) { failed.push({ path: it.from, error: '目标名重复' }); continue; }
    seen.add(k);
    stage.push(it);
  }
  const srcSet = new Set(items.map((x) => lower(x.from)));
  for (const it of stage) {
    if (lower(it.from) === lower(it.to)) continue;
    if (fs.existsSync(it.to) && !srcSet.has(lower(it.to))) {
      failed.push({ path: it.from, error: '目标名已被别的文件占用' });
    }
  }
  const blocked = new Set(failed.map((f) => lower(f.path)));
  const todo = stage.filter((x) => !blocked.has(lower(x.from)) && lower(x.from) !== lower(x.to));

  const tmpOf = (p, i) => path.join(path.dirname(p), '.pvrnm-' + i + '-' + path.basename(p));
  const done = [];
  const temp = [];
  try {
    for (let i = 0; i < todo.length; i++) {
      const it = todo[i];
      const t = tmpOf(it.from, i);
      await fsp.rename(it.from, t);
      temp.push({ from: t, to: it.to });
    }
    for (const it of temp) {
      await fsp.rename(it.from, it.to);
      done.push(it.to);
    }
  } catch (err) {
    // 中途失败：把还没落地的临时文件尽量还原，别把名字停在 .pvrnm- 上
    for (const it of temp) {
      try { await fsp.rename(it.from, it.to); done.push(it.to); } catch { failed.push({ path: it.from, error: '恢复失败' }); }
    }
    if (!done.length) failed.push({ path: '', error: String((err && err.message) || err) });
  }
  return { ok: failed.length === 0, done, failed };
});

ipcMain.handle('file:copy', async (_e, { src, destDir }) => {  const done = [];
  const failed = [];
  for (const s of src || []) {
    try {
      const ext = path.extname(s);
      const base = path.basename(s, ext);
      const target = uniqueTarget(destDir, base, ext);
      await fsp.copyFile(s, target);
      done.push(target);
    } catch (err) {
      failed.push({ path: s, error: String((err && err.message) || err) });
    }
  }
  return { ok: failed.length === 0, done, failed };
});

ipcMain.handle('file:move', async (_e, { src, destDir }) => {
  const done = [];
  const failed = [];
  for (const s of src || []) {
    try {
      if (path.resolve(path.dirname(s)) === path.resolve(destDir)) { done.push(s); continue; }
      const ext = path.extname(s);
      const base = path.basename(s, ext);
      const target = uniqueTarget(destDir, base, ext);
      try {
        await fsp.rename(s, target);
      } catch (err) {
        // 跨盘符时 rename 会失败，退化成复制后删除
        if (err && err.code === 'EXDEV') {
          await fsp.copyFile(s, target);
          await fsp.unlink(s);
        } else throw err;
      }
      done.push(target);
    } catch (err) {
      failed.push({ path: s, error: String((err && err.message) || err) });
    }
  }
  return { ok: failed.length === 0, done, failed };
});

/* ---------------- 删到回收站：遇到 abort 时先关掉 libvips 缓存再重试 ----------------
 *
 * P0「删当前图报 Operation was aborted」的根因与解药（2026-11-29 夜，tools/probe-trash2..6.js）：
 *   - fs.open(p,'r+') 成功、fs.unlink(p) 成功，只有 shell.trashItem 失败 → **不是独占锁**；
 *   - 子进程解码完退出、本进程删同一个文件 → 成功；反过来在解码进程里删 → 失败
 *     → 残留状态在**解码进程**里，不在文件上；
 *   - sequentialRead、改 Buffer 输入都不是解药（probe2 里都试过，照样失败）；
 *   - 清 files 缓存无效，清 items（vips 操作缓存）后 4/4 成功；「先失败 → 关缓存 → 重试」
 *     probe6 3/3 成功。
 * 所以不是「文件被占用」，是 libvips 把解码过的 VipsImage 留在进程级操作缓存里，
 * shell 的 IFileOperation 对它报 abort，而 Win32 DeleteFile 不受影响。
 *
 * 缩略图有两条通道（worker 池 / 主进程），128px 小图的预览走 nativeImage、不碰 sharp，
 * 但胶片条缩略图一定走 sharp —— 这就是「小图也会中招」的原因。
 * 实现采取**懒处理**：先按原样删，只有真的 abort 才关缓存并重试一次。
 * 正常删除不碰任何缓存设置，也就不会改到预览已经关掉的缓存（9MB 那条账）。 */
let vipsCacheOff = false;
/**
 * 关掉本进程的 libvips 缓存。
 *
 * 动作与 preview-sharp 的 disableCache() 相同：预览本来就把缓存关了（省 9MB），
 * 这里沿用同一个决定，**不恢复** —— 恢复会把预览关掉的缓存又打开，
 * 那是拿一个没量过的内存变化去换一个没必要的缓存命中。
 * 只在第一次删除真的失败时才调用一次，正常删除不碰任何缓存设置。
 */
function releaseVipsCache() {
  if (vipsCacheOff) return false;
  try {
    const m = sharpLocate.loadSharp();
    if (!m) return false;
    m.sharp.cache(false);
    vipsCacheOff = true;
    return true;
  } catch { return false; }
}

/**
 * 删一个文件到回收站，带退避重试。
 *
 * 第 7 条（用户：粘贴出来的图删不掉，报「文件被占用」）。
 * 现场只有这一条会说出「文件被占用」（见下面 failed.push），所以用户撞上的就是
 * 「abort 之后重试**一次**仍然 abort」。为什么一次不够：
 *   · 这条 abort 的根因是 libvips 把解码过的 VipsImage 留在进程级操作缓存里
 *     （见上一段注释与 P0 那次的探针记录），`cache(false)` 只是**停止继续缓存**，
 *     它不会打断**正在进行**的那次解码；
 *   · 「刚粘贴完就删」恰好是这个状态：新文件一落地就被铺进网格、排进缩略图队列，
 *     一次 24MP 解码要 100–300ms，删的那一下很可能正撞在窗口里。
 * 所以改成：先关缓存，再按 40/90/150/220/300ms 退避重试，总计约 0.8s。
 * 0.8s 是「用户感觉不到」的上限：再长就该告诉他了，而不是让界面僵在那儿。
 * 只对 abort 重试 —— 权限不足、文件真的被别的程序独占，重试只是拖时间。
 */
async function trashWithRetry(p) {
  /* R57 第 6 条：工作台删文件夹时报「被占用 / 要管理员权限」。
     加固三处（只影响回收站删除，不做永久删除）：
       1) 文件夹：先让主进程与缩略图 worker 都松开 libvips 缓存，再开始删；
       2) 文件夹：占用/拒绝访问类错误延长退避重试到约 4 秒（原来只重试 6 次共 ~0.8 秒，
          且非 abort 错误一次就放弃）；
       3) 文件夹：首轮遇到权限类错误时用 attrib 清掉待删目录里的只读/隐藏/系统属性再试。 */
  let isDir = false;
  try { isDir = fs.statSync(p).isDirectory(); } catch { isDir = false; }
  if (isDir) {
    try { thumbPool.flushCaches(); } catch { /* 忽略 */ }
    releaseVipsCache();
  }
  let last = '';
  let attrsCleared = false;
  const tries = isDir ? 10 : 6;
  const delays = isDir
    ? [60, 100, 180, 280, 380, 480, 580, 680, 760, 760]
    : [40, 90, 150, 220, 300, 340];
  const lockRe = /aborted|being used by another process|used by another process|sharing violation|EBUSY|EPERM|EACCES|access is denied|access denied|permission denied|占用|拒绝访问/i;
  for (let i = 0; i < tries; i++) {
    try {
      await shell.trashItem(p);
      return { ok: true };
    } catch (err) {
      const msg = String((err && err.message) || err);
      const retryable = isDir ? lockRe.test(msg) : /aborted/i.test(msg);
      if (!retryable) return { ok: false, error: msg, code: msg };
      last = msg;
      /* 第一次失败才关缓存：正常删除不碰任何缓存设置（9MB 那条账，见 releaseVipsCache） */
      if (i === 0) {
        releaseVipsCache();
        if (isDir) { try { thumbPool.flushCaches(); } catch { /* 忽略 */ } }
      }
      if (isDir && !attrsCleared && i >= 1 && /EPERM|EACCES|denied|permission|拒绝/i.test(msg)) {
        attrsCleared = true;
        await clearDeleteAttrs(p);
      }
      await new Promise((r) => setTimeout(r, delays[i]));
    }
  }
  return {
    ok: false,
    error: isDir ? '文件夹仍被占用或权限不足（已自动等待约 4 秒），请关闭正在使用它的程序后再试' : '文件被占用，请稍后再试',
    code: last
  };
}

/** 清掉待删目录（含子孙）的只读/隐藏/系统属性，避免 attrib 拦住回收站移动。
 *  只在回收站删除已因权限类错误失败后调用，只动即将被删除的那棵树。 */
function clearDeleteAttrs(p) {
  const run = (args) => new Promise((res) => {
    try {
      const c = spawn('attrib', args, { windowsHide: true });
      c.on('close', () => res());
      c.on('error', () => res());
    } catch { res(); }
  });
  const norm = String(p || '').replace(/[\\/]+$/, '');
  return (async () => {
    await run(['-R', '-H', '-S', norm, '/D']);
    await run(['-R', '-H', '-S', norm + '\\*', '/S', '/D']);
  })();
}

/** 交给系统回收站，不做永久删除 */
ipcMain.handle('file:trash', async (_e, paths) => {
  const done = [];
  const failed = [];
  for (const p of paths || []) {
    const r = await trashWithRetry(p);
    if (r.ok) done.push(p);
    else failed.push({ path: p, error: r.error, code: r.code });
  }
  return { ok: failed.length === 0, done, failed };
});

ipcMain.handle('app:pending', async () => {
  /* 等窗口显示完再交付路径：预览长边跟着视口走，窗口还没 show 时 cv 是构造尺寸（实测偏大 6px）。
     超时兜底 1.5s —— 窗口真起不来时也不能让 boot 永远挂在这里。 */
  await Promise.race([winShown, new Promise((r) => setTimeout(r, 1500))]);
  const p = pendingOpen;
  pendingOpen = null;
  return p;
});

/* ---------------- OCR：调用 Windows 自带识别引擎 ----------------
   脚本常驻一个 PowerShell 进程，用 stdin/stdout 的行协议收发请求。
   冷启动（Add-Type + WinRT 类型装配）只付一次，之后每次识别省掉 800~1700ms。 */
let ocrScriptPath = null;
function ocrScript() {
  if (ocrScriptPath && fs.existsSync(ocrScriptPath)) return ocrScriptPath;
  // 安装包里取不到就直接用程序目录下的原件
  const cands = [
    path.join(__dirname, 'assets', 'ocr-server.ps1'),
    path.join(process.resourcesPath || __dirname, 'assets', 'ocr-server.ps1')
  ];
  let src = null;
  for (const c of cands) {
    try { if (fs.existsSync(c)) { src = fs.readFileSync(c, 'utf8'); break; } } catch { /* 忽略 */ }
  }
  if (src == null) throw new Error('缺少 ocr-server.ps1');
  const p = path.join(app.getPath('temp'), 'pv-ocr-server.ps1');
  // 带 BOM 写出，PowerShell 才会按 UTF-8 解析
  fs.writeFileSync(p, '\ufeff' + src, 'utf8');
  ocrScriptPath = p;
  return p;
}

/**
 * 找 PowerShell 可执行文件。
 * 不少机器（本机就是）PATH 里没有 WindowsPowerShell 目录，直接 spawn('powershell') 会 ENOENT，
 * 但文件其实一直在 System32 下，所以先按绝对路径找，最后才退回 PATH。
 */
let psExeCache = null;
function powershellExe() {
  if (psExeCache) return psExeCache;
  const cands = [];
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  cands.push(path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
  if (process.env.ProgramFiles) cands.push(path.join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe'));
  for (const c of cands) {
    try { if (fs.existsSync(c)) { psExeCache = c; return c; } } catch { /* 忽略 */ }
  }
  psExeCache = 'powershell'; // 交给 PATH
  return psExeCache;
}

function runPs(args, cb) {
  execFile(powershellExe(), args,
    { maxBuffer: 16 << 20, windowsHide: true, timeout: 40000, encoding: 'utf8' }, cb);
}

/* ---------------- 常驻 OCR 服务 ---------------- */
let ocrProc = null;
let ocrSeq = 0;
const ocrWaiters = new Map();
let ocrBuf = '';

function ocrFailAll(reason) {
  for (const [, w] of ocrWaiters) {
    clearTimeout(w.timer);
    w.reject(new Error(reason));
  }
  ocrWaiters.clear();
}

function killOcrServer() {
  const p = ocrProc;
  ocrProc = null;
  ocrBuf = '';
  ocrFailAll('ocr-server-closed');
  if (!p) return;
  try { p.stdin.end(); } catch { /* 忽略 */ }
  try { p.kill(); } catch { /* 忽略 */ }
}

function ocrOnLine(raw) {
  const line = raw.replace(/^\uFEFF/, '').replace(/\r$/, '');
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const w = ocrWaiters.get(msg.id);
  if (!w) return;
  ocrWaiters.delete(msg.id);
  clearTimeout(w.timer);
  w.resolve(msg);
}

function startOcrServer() {
  if (ocrProc && ocrProc.exitCode == null) return ocrProc;
  const script = ocrScript();
  const p = spawn(powershellExe(),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (chunk) => {
    ocrBuf += chunk;
    let i;
    while ((i = ocrBuf.indexOf('\n')) >= 0) {
      const line = ocrBuf.slice(0, i);
      ocrBuf = ocrBuf.slice(i + 1);
      ocrOnLine(line);
    }
    // 没有换行但已经是一整段 JSON 的兜底（PowerShell 偶尔不补换行）
    if (ocrBuf.length > 2 && ocrBuf.trim().startsWith('{') && ocrBuf.trim().endsWith('}')) {
      const rest = ocrBuf;
      ocrBuf = '';
      ocrOnLine(rest);
    }
  });
  p.stderr.on('data', () => { /* 引擎的噪音丢掉 */ });
  p.on('exit', () => {
    if (ocrProc === p) ocrProc = null;
    ocrFailAll('ocr-server-exit');
  });
  p.on('error', () => {
    if (ocrProc === p) ocrProc = null;
    ocrFailAll('ocr-server-error');
  });
  ocrProc = p;
  return p;
}

function ocrServerCall(req, timeoutMs) {
  return new Promise((resolve, reject) => {
    let p;
    try { p = startOcrServer(); } catch (e) { reject(e); return; }
    const id = ++ocrSeq;
    const timer = setTimeout(() => {
      ocrWaiters.delete(id);
      reject(new Error('ocr-timeout'));
      // 卡住的进程留着也没用，直接换一个
      killOcrServer();
    }, timeoutMs || 45000);
    ocrWaiters.set(id, { resolve, reject, timer });
    try {
      p.stdin.write(JSON.stringify({ id, ...req }) + '\n', 'utf8');
    } catch (e) {
      clearTimeout(timer);
      ocrWaiters.delete(id);
      reject(e);
    }
  });
}

/** 一次性兜底：常驻进程起不来时还能识别 */
function runOcrFile(file, lang) {
  return new Promise((resolve) => {
    let script;
    try { script = ocrScript(); } catch (e) { resolve({ ok: false, error: '缺少 OCR 脚本' }); return; }
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-OneShot', '-Path', file];
    if (lang && lang !== 'auto') args.push('-Lang', lang);
    runPs(args, (err, stdout) => {
      if (err && !stdout) {
        const enoent = err.code === 'ENOENT' || /ENOENT/.test(String(err.message));
        resolve({
          ok: false,
          error: enoent ? 'no-powershell' : String((err && err.message) || err)
        });
        return;
      }
      try {
        const j = JSON.parse(String(stdout || '').trim().replace(/^\uFEFF/, ''));
        if (j.ok) resolve({ ok: true, lang: j.lang, text: j.text || '', lines: j.lines || [], words: j.words || [] });
        else resolve({ ok: false, error: j.error || 'no-engine', langs: j.langs || '' });
      } catch (e) {
        resolve({ ok: false, error: '识别结果解析失败' });
      }
    });
  });
}

function shapeOcrResult(j) {
  if (!j) return { ok: false, error: 'no-result' };
  if (j.ok) return { ok: true, lang: j.lang, text: j.text || '', lines: j.lines || [], words: j.words || [] };
  return { ok: false, error: j.error || 'no-engine', langs: j.langs || '' };
}

/** 启动后探一次：没有 PowerShell / 没有语言包就提前告诉界面，别等用户点了才报错 */
let ocrProbe = null;
async function probeOcr() {
  /* 本地组件就绪时，系统 OCR 只是回退，不要为了“探一下”拉起
     PowerShell 常驻进程。主进程这里也守一道，防止任何渲染层路径误探。 */
  if (ocrModels) {
    try {
      const st = await ocrModels.checkAll(ocrModelDir());
      if (st && st.ready) {
        ocrProbe = { ok: true, langs: 'local' };
        /* 本地已就绪，系统 OCR 的常驻进程没有存在价值；探针如果已经被
           别的旧路径拉起，这里顺手收掉（有正在跑的请求就等它跑完）。 */
        if (ocrProc && ocrWaiters.size === 0) killOcrServer();
        return ocrProbe;
      }
    } catch { /* 组件目录读不了就按系统 OCR 继续探 */ }
  }
  if (ocrProbe) return Promise.resolve(ocrProbe);
  const oneShot = () => new Promise((resolve) => {
    let script;
    try { script = ocrScript(); } catch (e) {
      ocrProbe = { ok: false, error: 'missing-script' };
      resolve(ocrProbe);
      return;
    }
    runPs(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-OneShot', '-Probe'], (err, stdout) => {
      if (err && !stdout) {
        const enoent = err.code === 'ENOENT' || /ENOENT/.test(String(err.message));
        ocrProbe = { ok: false, error: enoent ? 'no-powershell' : String((err && err.message) || err) };
      } else {
        try {
          const j = JSON.parse(String(stdout || '').trim().replace(/^\uFEFF/, ''));
          ocrProbe = { ok: !!j.ok, langs: j.langs || '', error: j.ok ? '' : (j.error || 'no-engine') };
        } catch {
          ocrProbe = { ok: false, error: 'probe-parse' };
        }
      }
      resolve(ocrProbe);
    });
  });
  // 走常驻通道探测：第一次就把引擎装配好，用户点「识别」时不用再等冷启动
  return ocrServerCall({ probe: true }, 25000)
    .then((j) => {
      ocrProbe = { ok: !!j.ok, langs: j.langs || '', error: j.ok ? '' : (j.error || 'no-engine') };
      return ocrProbe;
    })
    .catch(() => oneShot());
}

/* ---------------- 剪贴板 ---------------- */
ipcMain.handle('clip:text', async (_e, text) => {
  try {
    clipboard.writeText(String(text == null ? '' : text));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

/**
 * 打开 Windows 的「语言和区域」设置（OCR 语言包在这里加）。
 *
 * 为什么要开这个口：原来的提示只写「到设置里添加光学字符识别」，
 * 用户要自己翻四层菜单，而且不知道要加的是**某个语言下的可选功能**。
 * 现在面板里同时给路径 + 这个按钮。
 *
 * 只允许这一个 URI（白名单式）：shell.openExternal 接过任意 protocol 是条危险的路。
 */
ipcMain.handle('ocr:lang-help', async () => {
  const tries = ['ms-settings:regionlanguage'];
  for (const u of tries) {
    try { await shell.openExternal(u); return { ok: true, uri: u }; } catch { /* 试下一个 */ }
  }
  return { ok: false };
});

ipcMain.handle('ocr:probe', () => probeOcr());

ipcMain.handle('ocr:run', async (_e, payload) => {
  const data = payload && payload.data ? Buffer.from(payload.data) : null;
  if (!data || !data.length) return { ok: false, error: '没有图像数据' };
  const lang = (payload && payload.lang) || 'auto';
  const tmp = path.join(app.getPath('temp'), 'pv-ocr-' + Date.now() + '-' + Math.floor(Math.random() * 1e6) + '.png');
  try {
    await fsp.writeFile(tmp, data);
    // 先走常驻进程；起不来（没有 PowerShell / 脚本缺失）再退回一次性调用
    let r = null;
    try {
      r = shapeOcrResult(await ocrServerCall({ path: tmp, lang }, 45000));
    } catch { r = null; }
    if (r && r.ok) return r;
    if (r && (r.error === 'no-engine' || r.error === 'no-lang' || r.error === 'no-powershell' || r.error === 'missing-script')) return r;
    return await runOcrFile(tmp, lang);
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  } finally {
    fsp.unlink(tmp).catch(() => { });
  }
});

/* 便携模式转换（P1-38 ②，2026-12-02）。
 *
 * 之前「便携模式」只有一个被动判定：exe 旁边有 data\ 就用它。用户要转过去只能
 * 自己建目录、自己搬文件 —— 而搬错的表现是「设置全没了」，很难自己救回来。
 *
 * 三段式（计划 → 临时目录 → rename）的理由：
 *   · 先在 exe 旁边建 `.data-tmp-<pid>`，全部复制完再 rename 成 data ——
 *     rename 是原子的，用户不会看到「半个 data」；
 *   · 任何一步失败就删掉临时目录，原数据目录**一个字节都没动**（不需要「回滚」，
 *     因为根本没改源）；
 *   · 不覆盖已存在的 data：那可能是上次的产物，也可能是用户自己的备份。
 */
ipcMain.handle('portable:convert', async () => {
  const from = dataDir();
  const exeDir = app.isPackaged ? path.dirname(app.getPath('exe')) : '';
  const plan = PORTABLE.planConvert({
    packaged: app.isPackaged, exeDir, from,
    exists: (p) => fs.existsSync(p)
  });
  if (!plan.ok) return plan;
  if (!plan.items.length) {
    return { ok: false, error: '没有可搬的数据（设置与缩略图还没生成过），先正常用一会儿再转' };
  }
  const tmp = path.join(exeDir, plan.tmpPrefix + process.pid);
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    for (const n of plan.items) {
      await fsp.cp(path.join(from, n), path.join(tmp, n), { recursive: true });
    }
    await fsp.rename(tmp, plan.target);
    /* 缓存清掉：下一次 dataDir() 才会重新判定（否则本次运行仍写旧目录，
       用户看到「转过去了但设置还在老地方」，而下次启动又变了 —— 最迷惑的一种）。 */
    dataDirCache = '';
    return { ok: true, from, to: plan.target, items: plan.items };
  } catch (e) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 删不掉也只能留着 */ }
    return {
      ok: false,
      error: `搬到 ${plan.target} 失败：${(e && e.message) || e}。`
        + '原数据没动，程序仍从原目录读 —— 多半是程序放在 Program Files 这类不可写的位置，'
        + '把整个文件夹拷到可写目录（比如 D://工具//）再转'
    };
  }
});

/* ---------------- AI 组件 IPC（P1-30②） ----------------
 * 四验在 ai-models.cjs 里（可脱离窗口跑，门禁拿它判红绿），这里只做「谁调、怎么报进度」。
 * 一条规矩：**没验过就不给用**。status.ready 为假时渲染层不显示 AI 入口，
 * 而不是显示了再报错 —— 一个永远失败的按钮比没有按钮更伤（见 p1-30-ai-runtime §2-3）。
 */
let aiDlAbort = null;
let ocrDlAbort = null;
ipcMain.handle('ai:status', async () => {
  if (!aiModels) return { ready: false, why: 'module-missing', dir: '', files: [], totalBytes: 0 };
  const st = await aiModels.checkAll(aiModelDir());
  return { ...st, manifest: { version: aiModels.VERSION, totalBytes: aiModels.TOTAL_BYTES },
    names: aiModels.FILES.map((f) => f.name), proc: aiWorker ? aiWorker.stats() : null };
});
ipcMain.handle('ai:download', async (e) => {
  if (!aiModels) return { ok: false, kind: 'module-missing', err: '组件模块缺失' };
  if (aiDlAbort) return { ok: false, kind: 'busy', err: '已经在下载了' };
  aiDlAbort = new AbortController();
  /* 下载日志（2026-12-16 用户第 4 条）。
     背景：模型卡在 2.6MB 那次，应用的日志里只有「启动」「打开图片」两行 ——
     是哪个源、下到多少、为什么停，全都没有，只能靠翻 .part 的字节数猜。
     这里按「源切换 / 每 10% / 收口」记三档，粒度和排查成本对齐：
     一个文件最多十来行，不会把日志刷满，但足够回答「卡在哪、换没换源」。 */
  const dlT0 = Date.now();
  const dlMark = new Map();
  const dlLog = (level, msg, extra) => { try { pvLog(level, msg, extra); } catch { /* 记日志失败不影响下载 */ } };
  dlLog('info', 'AI 组件下载开始', { dir: aiModelDir() });
  try {
    const r = await aiModels.download(aiModelDir(), {
      signal: aiDlAbort.signal,
      onProgress: (p) => {
        try { e.sender.send('ai:progress', p); } catch { /* 窗口关了 */ }
        try {
          if (p.phase === 'start' || p.phase === 'resume') {
            dlLog('info', 'AI 组件下载取源', {
              file: p.name, idx: `${p.idx + 1}/${p.count}`, src: p.src,
              has: p.got, total: p.total, resume: p.phase === 'resume'
            });
          } else if (p.phase === 'retry') {
            dlLog('warn', 'AI 组件下载这一源没成', {
              file: p.name, src: p.src, has: p.got, total: p.total, err: p.err
            });
          } else if (p.phase === 'bytes') {
            /* 每 10% 记一次：够看出「还活着但极慢」与「彻底不动」的区别 */
            const pct = Math.floor((p.got / Math.max(1, p.total)) * 10) * 10;
            const key = `${p.name}:${p.src}`;
            if (dlMark.get(key) !== pct) {
              dlMark.set(key, pct);
              dlLog('info', 'AI 组件下载进度', { file: p.name, pct, has: p.got, total: p.total, src: p.src });
            }
          }
        } catch { /* 日志自己的异常不许影响下载 */ }
      }
    });
    const sec = Math.round((Date.now() - dlT0) / 1000);
    if (r && r.ok) dlLog('info', 'AI 组件下载完成', { sec, skipped: !!r.skipped, tries: r.tries, resumed: r.resumed });
    else dlLog('error', 'AI 组件下载失败', { sec, kind: r && r.kind, err: r && r.err, tries: r && r.tries });
    return r;
  } catch (err) {
    dlLog('error', 'AI 组件下载抛出', { sec: Math.round((Date.now() - dlT0) / 1000), err: String((err && err.message) || err) });
    return { ok: false, kind: 'net', err: String((err && err.message) || err) };
  } finally {
    aiDlAbort = null;
  }
});
ipcMain.handle('ai:cancel', () => { if (aiDlAbort) aiDlAbort.abort(); return { ok: true }; });

/* ---------------- 自动更新（2026-12-16 用户第 5 条） ----------------
 * 主进程只做「查 / 下 / 起安装包」三件事，文案与按钮全在渲染层。
 * 下到 userData/updates，不动安装目录 —— 安装目录可能有写保护（装到 Program Files 时）。
 */
let upAbort = null;
function updDir() {
  /* 2026-12-16（R56-2）：放数据目录（安装时选的 E 盘 huancun），不放 app.getPath('userData')。
     userData 永远在 C:\Users\…\AppData\Roaming\阅图 —— 实测下载 91MB 安装包落到了 C 盘，
     违背「数据不要固定在 C 盘」；数据目录由 dataDir() 统一解析（程序里选的 > 安装时选的 > 默认）。 */
  const d = path.join(dataDir(), 'updates');
  try { fs.mkdirSync(d, { recursive: true }); } catch { /* 建不了就等下载时报错 */ }
  return d;
}
ipcMain.handle('update:check', async () => {
  if (!UPD) return { ok: false, err: '更新模块缺失' };
  try {
    const j = await UPD.latest();
    const cur = app.getVersion();
    const diff = UPD.compare(j.ver, cur);
    pvLog('info', '检查更新', { current: cur, latest: j.ver, newer: diff > 0 });
    return { ok: true, current: cur, ...j, newer: diff > 0 };
  } catch (err) {
    /* 查不到（断网、GitHub 不通、被墙）不是错误事件：不写 error 级，免得日志里全是噪声 */
    pvLog('warn', '检查更新失败', { err: String((err && err.message) || err) });
    return { ok: false, err: String((err && err.message) || err) };
  }
});
ipcMain.handle('update:download', async (e) => {
  if (!UPD) return { ok: false, err: '更新模块缺失' };
  if (upAbort) return { ok: false, err: '已经在下载了' };
  upAbort = new AbortController();
  try {
    const j = await UPD.latest();
    const cur = app.getVersion();
    if (UPD.compare(j.ver, cur) <= 0) return { ok: false, err: '已经是最新版本' };
    const dest = path.join(updDir(), j.name);
    pvLog('info', '开始下载更新', { ver: j.ver, name: j.name, size: j.size, sha256: j.sha256 || '' });
    let lastPct = -1;
    let lastSrc = '';
    await UPD.download(j.url, dest, {
      total: j.size,
      sha256: j.sha256 || '',
      signal: upAbort.signal,
      onSource: (u) => {
        if (u === lastSrc) return;
        lastSrc = u;
        pvLog('info', '更新下载源', { src: u });
      },
      onProgress: (p) => {
        const pct = p.total ? Math.floor((p.got / p.total) * 100) : 0;
        try { e.sender.send('update:progress', { got: p.got, total: p.total, pct }); } catch { /* 窗口关了 */ }
        if (pct !== lastPct && pct % 10 === 0) {
          lastPct = pct;
          pvLog('info', '更新下载进度', { pct, got: p.got, total: p.total });
        }
      }
    });
    pvLog('info', '更新下载完成', { ver: j.ver, dest });
    return { ok: true, ver: j.ver, path: dest };
  } catch (err) {
    pvLog('error', '更新下载失败', { err: String((err && err.message) || err) });
    return { ok: false, err: String((err && err.message) || err) };
  } finally {
    upAbort = null;
  }
});
ipcMain.handle('update:install', async (_e, p) => {
  const file = String(p || '');
  if (!file || !fs.existsSync(file)) return { ok: false, err: '安装包不在了，请重新下载' };
  try {
    /* detached + unref：壳退出时不能把安装包一起带走。
       NSIS 安装器会自己等旧进程退出（它按 exe 名判断），这里先 spawn 再 quit。 */
    const child = spawn(file, [], { detached: true, stdio: 'ignore' });
    child.unref();
    pvLog('info', '启动更新安装包', { file });
    setTimeout(() => { app.quit(); }, 800);
    return { ok: true };
  } catch (err) {
    return { ok: false, err: String((err && err.message) || err) };
  }
});
ipcMain.handle('update:open', async (_e, url) => {
  try { await shell.openExternal(String(url || 'https://github.com/wangyuewuque/yuetu/releases/latest')); return { ok: true }; }
  catch (err) { return { ok: false, err: String((err && err.message) || err) }; }
});
/* Real-ESRGAN 组件（增强档专用）。与 AI 抠图同一个规矩：没四验通过不给用。 */
let upDlAbort = null;
ipcMain.handle('upscale:status', async () => {
  const up = upscaleMod();
  const dir = up ? up.dirOf(dataDir()) : '';
  if (!up) return { ready: false, totalBytes: 0, dir, missing: ['组件模块'], broken: [], error: 'module-missing' };
  const st = await up.checkAll(dir).catch((e) => ({
    ready: false, totalBytes: up.TOTAL_BYTES, missing: [], broken: [], error: String((e && e.message) || e)
  }));
  return {
    ready: !!st.ready,
    totalBytes: st.totalBytes || up.TOTAL_BYTES,
    dir,
    missing: st.missing || [],
    broken: st.broken || [],
    error: st.error || ''
  };
});
ipcMain.handle('upscale:folder', async () => {
  const up = upscaleMod();
  if (!up) return { ok: false, err: '组件模块缺失', dir: '' };
  const dir = up.dirOf(dataDir());
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 建不出来就让 openPath 报 */ }
  const r = await shell.openPath(dir);
  return { ok: !r, err: r || '', dir };
});
ipcMain.handle('upscale:download', async (e) => {
  const up = upscaleMod();
  if (!up) return { ok: false, error: '组件模块缺失' };
  if (upDlAbort) return { ok: false, error: '已经在下载了' };
  upDlAbort = new AbortController();
  const send = (p) => { try { e.sender.send('upscale:progress', p); } catch { /* 窗口关了 */ } };
  try {
    const r = await up.download(dataDir(), { signal: upDlAbort.signal, onProgress: send });
    /* 收口事件：download() 自己只在过程中推 start/bytes/retry/extract/verify，
       结束这件事由这里补一条 —— 渲染层即使不 await 这个 invoke 也能复位状态。
       （旧版没有这两条，面板就会永远停在「正在下载…」，2026-12-15 实机撞到。） */
    if (r && r.ok) send({ phase: 'done' });
    else send({ phase: 'error', err: (r && (r.err || r.error)) || '下载失败' });
    return { ok: !!(r && r.ok), error: (r && (r.err || r.error)) || '' };
  } catch (err) {
    send({ phase: 'error', err: String((err && err.message) || err) });
    return { ok: false, error: String((err && err.message) || err) };
  } finally {
    upDlAbort = null;
  }
});
ipcMain.handle('upscale:cancel', () => { if (upDlAbort) upDlAbort.abort(); return { ok: true }; });
ipcMain.handle('ai:folder', async () => {
  const dir = aiModelDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 建不出来就让 openPath 报 */ }
  const r = await shell.openPath(dir);
  return { ok: !r, err: r || '', dir };
});
ipcMain.handle('ai:clear', async () => {
  if (!aiModels) return { ok: false, err: '组件模块缺失' };
  return aiModels.clearAll(aiModelDir());
});
/* 只收 512×512 RGBA。路径、模型名、wasm 目录都不从这里进，
   页面就算被改坏也拿不到任意文件读取或任意模型加载的能力。 */
ipcMain.handle('ai:infer', async (_e, payload) => {
  const w = aiWorkerInst();
  if (!w) return { ok: false, err: 'module-missing' };
  const px = payload && payload.px;
  if (!px || px.byteLength !== 512 * 512 * 4) return { ok: false, err: 'bad-input' };
  return w.infer(px);
});
ipcMain.handle('ai:release', async () => {
  if (!aiWorker) return { ok: true, already: true };
  return aiWorker.release('page');
});

/* ---- 本地离线 OCR 组件 ----
 * 和 AI 组件一样的规矩：没验过就不给用。渲染层拿 status.ready 决定「识别」按钮
 * 是否可用；缺组件时只显示「下载」，不显示一个点了永远失败的「识别」。 */
ipcMain.handle('ocr:model-status', async () => {
  if (!ocrModels) return { ready: false, why: 'module-missing', version: 0, dir: '', totalBytes: 0, files: [], missing: [], broken: [] };
  const st = await ocrModels.checkAll(ocrModelDir());
  if (st.ready && ocrProc && ocrWaiters.size === 0) killOcrServer();
  return st;
});
ipcMain.handle('ocr:model-download', async (e) => {
  if (!ocrModels) return { ok: false, kind: 'module-missing', err: '组件模块缺失' };
  if (ocrDlAbort) return { ok: false, kind: 'busy', err: '已经在下载了' };
  ocrDlAbort = new AbortController();
  try {
    const r = await ocrModels.download(ocrModelDir(), {
      signal: ocrDlAbort.signal,
      onProgress: (p) => { try { e.sender.send('ocr:model-progress', p); } catch { /* 窗口关了 */ } }
    });
    return r;
  } catch (err) {
    return { ok: false, kind: 'net', err: String((err && err.message) || err) };
  } finally {
    ocrDlAbort = null;
  }
});
ipcMain.handle('ocr:model-cancel', () => { if (ocrDlAbort) ocrDlAbort.abort(); return { ok: true }; });
ipcMain.handle('ocr:model-clear', async () => {
  if (!ocrModels) return { ok: false, err: '组件模块缺失' };
  return ocrModels.clearAll(ocrModelDir());
});

ipcMain.handle('app:info', () => ({
  version: app.getVersion(),
  /** AI 组件目录（诊断与门禁用）：`ai/path` 判据拿它跟 userData/models 对账 */
  modelsDir: aiModelDir(),
  /** 构建通道：next-alpha（旧壳已删）。PV_CHANNEL 可覆盖 */
  channel: buildChannel(),
  platform: process.platform,
  lastDir: settings.lastDir || app.getPath('pictures'),
  folders: settings.folders || [],
  gridSize: settings.gridSize,
  /** 主题：渲染层拿它做二次确认（bootTheme 来自命令行，这里来自磁盘，两者应一致） */
  theme: themeOf(),
  themes: THEME_NAMES,
  /* 后台服务健康快照（P1-45）：判据读它确认「崩了之后状态真的变了」，
     排障时也能一眼看到「哪个服务今天崩过几次」。 */
  services: HEALTH.snapshot(),
  tmp: app.getPath('temp')
}));

/* 服务健康单独一条 IPC：info 只在开局取一次，而服务状态是随时变的。 */
ipcMain.handle('app:services', () => HEALTH.snapshot());

/* 主题只暴露「读当前 / 设当前」两件事，不开一个通用的 setSettings：
   next 壳的能力面按需给，通用写接口等于把整个 settings 的写权限交给页面。 */
/* 设置快照。渲染层开局取一次，之后靠各自的操作回读（改键、改预览档）。
   为什么把 shortcuts / portable / notes 一起返回：
   面板要显示「当前键位」「是不是便携模式」「迁移动了什么」—— 三样都在主进程手里，
   让渲染层分三次 IPC 去要，就会出现「面板已经画出来了、其中一行永远是空的」。 */
function settingsSnapshot() {
  return {
    theme: themeOf(),
    previewEdge: settings.previewEdge,
    gridSize: settings.gridSize,
    /* 派生成值：settings 里可能是 undefined（全新安装 / 老文件），
       页面拿到的是**生效值**，不是「盘上写了什么」—— 面板据此画按钮。 */
    exifOrient: exifOrientOn(),
    /* 界面缩放（P1-59）：同样是**生效值**。给 1 兜底而不是 undefined ——
       渲染层面板要按它画「哪一档亮着」，undefined 会让四档全灭。 */
    zoom: ZOOM_OK(settings.zoom) ? Number(settings.zoom) : 1,
    shortcuts: settings.shortcuts || SET.defaultShortcuts(),
    actions: SET.SHORTCUT_ACTIONS,
    /* 调色预设（P1-26 A4）：只给**用户存的**，内置 9 条在渲染层的 tone.PRESETS 里。
       面板开局只需要一次往返，分两次就会出现「预设按钮已经画出来了、我的那一排还是空的」。 */
    tonePresets: Array.isArray(settings.tonePresets) ? settings.tonePresets : [],
    /* 数据与缓存放在哪（2026-12-05）。给的是**生效目录**，不是盘上那个可能为空的键 ——
       设置面板要显示「现在实际在哪」，用户改到 D 盘之后必须一眼看到 D 盘那条路径。 */
    dataDir: dataDir(),
    dataDirCustom: typeof settings.dataDir === 'string' ? settings.dataDir : '',
    libState: settings.libState || { sel: '', expanded: [], hidden: [] },
    cropShapes: Array.isArray(settings.cropShapes) ? settings.cropShapes : [],
    portable: {
      on: SET.isPortableDir(dataDir(), app.isPackaged ? path.dirname(app.getPath('exe')) : ''),
      dir: dataDir()
    },
    schemaVersion: SET.SCHEMA_VERSION,
    notes: settingsNotes
  };
}
ipcMain.handle('settings:get', () => settingsSnapshot());
/**
 * preload 在页面脚本执行前同步取一次主题（sendSync）。
 *
 * 为什么不用 webPreferences.additionalArguments：那是**建窗口时**定死的，
 * 用户切了主题之后页面一刷新（Ctrl+R / 崩溃恢复）就会拿回旧值，
 * 浅色主题会先闪一帧深灰再跳回来。sendSync 每次加载都重新问，永远是最新的。
 * 代价是一次同步 IPC（本机 ~0.2ms），只在 preload 里调一次。
 */
ipcMain.on('settings:theme-sync', (e) => { e.returnValue = themeOf(); });
ipcMain.handle('theme:set', (_e, name) => {
  const t = pickTheme(name);
  if (settings.theme !== t) {
    settings.theme = t;
    writeSettings();
  }
  applyWindowTheme(t);
  return { theme: t };
});

/** 模态弹窗开合时把系统标题栏一起压暗/还原（2026-12-05 R2 通用 15）。
 *  用户报：「重命名文件夹弹窗右上角的最小化/适应/关闭显示白色，其他地方都是灰色」——
 *  页面被遮罩压暗了，标题栏是系统画的、不参与合成，所以只有它还是亮的。 */
ipcMain.handle('theme:dim', (_e, on) => {
  applyWindowTheme(settings.theme, !!on);
  return { dim: !!on };
});

/** 当前渲染壳：'next'（旧壳已删）。测试与调试用 */
ipcMain.handle('shell:info', () => {
  let url = '';
  try { url = win && !win.isDestroyed() ? win.webContents.getURL() : ''; } catch { /* 忽略 */ }
  /* theme / bgColor 是给门禁对账用的：窗口真实底色必须等于 CSS 的 --bg，
     否则浅色主题启动会闪一帧深灰。lastReveal 记「最近一次要求在资源管理器里显示哪个文件」——
     打开资源管理器这件事没法从渲染层断言，但「主进程确实收到了哪个路径」可以。 */
  let bgColor = '';
  try { bgColor = win && !win.isDestroyed() ? win.getBackgroundColor() : ''; } catch { /* 忽略 */ }
  // shell 是「最后真的挂上了哪个」，want 是「本来要哪个」——两件事，别混着看。
  // 加 want 是为了让「默认启动」可断言：门禁不给 --shell 时，want 必须是 next，
  // 否则说明被环境变量或别的东西改写了，而界面看起来照样正常。
  return {
    shell: currentShell, want: pickShell(), mode: shellMode, error: shellError,
    appProtocol: appProtocolReady, url, theme: themeOf(), bgColor, lastReveal
  };
});

/**
 * 随包 native 能力自检：sharp（libvips）能不能在**打包态**真的加载并编解码。
 *
 * 为什么需要这条：G0 要求「sharp / jpegtran / app:// 打包后均可用」，
 * 但「node_modules 目录存在」完全不能证明「asar 里 require 得到、.node 解包后 dlopen 成功、
 * libvips-42.dll 在旁边找得到」。这三件事每一件都能单独失败，而且只在打包后才失败。
 *
 * 不读用户文件：全部在内存里造一张 4000×3000 的噪声图再编码/解码，
 * 这样这个诊断接口没有任何文件系统攻击面。
 */
ipcMain.handle('native:sharp-selftest', async () => {
  const t0 = Date.now();
  let loadMs = -1;
  let from = '';
  try {
    // 打包态用 resources/node_modules 里的真实路径（libvips 的 LoadLibrary 只认真路径），
    // 开发态退回根目录的 node_modules
    const packed = path.join(process.resourcesPath || '', 'node_modules', 'sharp');
    const usePacked = !!process.resourcesPath && fs.existsSync(packed);
    from = usePacked ? packed : 'node_modules/sharp';
    const sharp = usePacked ? require(packed) : require('sharp');
    loadMs = Date.now() - t0;
    const w = 4000, h = 3000;
    const raw = Buffer.allocUnsafe(w * h * 3);
    // 纯色会被 libvips 走捷径，用一段伪随机噪声保证真的过一遍编码器
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) & 255;
    const src = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 80 }).toBuffer();
    const tDec = Date.now();
    const meta = await sharp(src).metadata();
    const out = await sharp(src).resize({ width: 1600 }).jpeg({ quality: 80 }).toBuffer();
    const tAvif = Date.now();
    const avif = await sharp(src).resize({ width: 256 }).avif({ quality: 50 }).toBuffer();
    return {
      ok: meta.width === w && meta.height === h,
      sharp: sharp.versions.sharp,
      vips: sharp.versions.vips,
      from,
      loadMs,
      decodeMs: tAvif - tDec,
      avifMs: Date.now() - tAvif,
      srcBytes: src.length,
      outBytes: out.length,
      avifBytes: avif.length,
      w: meta.width, h: meta.height
    };
  } catch (e) {
    return { ok: false, from, loadMs, error: String((e && e.message) || e) };
  }
});

/* ---------------- IPC：编辑档像素进程 ----------------
 * 只暴露「开 / 取瓦片 / 关 / 杀」四件事。整图永远不过 IPC：
 * spike 实测 144MB 克隆 202–241ms，而 512² 瓦片 2.5ms。
 */
ipcMain.handle('pixel:open', async (_e, file) => {
  if (!pixelWorker) return { error: 'no-manager' };
  return await pixelWorker.open(file);
});

ipcMain.handle('pixel:tile', async (_e, req) => {
  if (!pixelWorker) return { error: 'no-manager' };
  const q = req || {};
  const r = await pixelWorker.tile(q.x || 0, q.y || 0, q.w || 512, q.h || 512);
  if (r.error) return r;
  // Buffer 过 IPC 会变成 Uint8Array（结构化克隆），渲染层直接包 ImageData 即可
  return { x: r.x, y: r.y, w: r.w, h: r.h, ch: r.ch, ms: r.ms, buf: r.buf };
});

ipcMain.handle('pixel:close', async () => {
  if (!pixelWorker) return { ok: true, noop: true };
  return await pixelWorker.close();
});

/** 销毁进程（关文档时用）：不发这个，进程会一直挂着，内存等于没归还 */
ipcMain.handle('pixel:shutdown', async () => {
  if (!pixelWorker) return { ok: true, already: true };
  return await pixelWorker.shutdown('ipc');
});

ipcMain.handle('pixel:stat', () => (pixelWorker ? pixelWorker.stats() : { alive: false }));

/* 界面缩放单独一个窄接口（P1-59）。只收四档之一，别的一律拒绝并说明原因。
   为什么不让渲染层直接 setZoomFactor：那是渲染进程说了算，刷一下页面就丢；
   落在 settings 里 + 主进程应用，才能「重启还是这个大小」。 */
ipcMain.handle('settings:zoom', (e, v) => {
  const n = Number(v);
  if (!ZOOM_OK(n)) {
    return { ok: false, error: `界面缩放只能是 ${ZOOM_STEPS.map((x) => Math.round(x * 100) + '%').join(' / ')}`, value: settingsSnapshot() };
  }
  settings.zoom = n;
  writeSettings();
  /* 应用到所有窗口（正常只有一个；将来多窗口时也不用再改这里） */
  for (const w of BrowserWindow.getAllWindows()) applyZoom(w);
  pvLog('info', '界面缩放已改', { factor: n });      // 无障碍设置变更留痕：便于排查「我什么时候放大过」
  return { ok: true, value: settingsSnapshot() };
});

/* 预览长边单独一个窄接口：只收三档之一。
   为什么不给通用写接口：那等于把整个 settings 交给页面。
   这里也只接受白名单里的值，别的一律拒绝并说明 —— 拒绝比「悄悄改成默认」好，
   因为后者会让用户以为设置生效了。 */
ipcMain.handle('settings:preview-edge', (_e, edge) => {
  const n = Number(edge);
  if (!SET.PREVIEW_EDGES.includes(n)) {
    return { ok: false, error: `预览长边只能是 ${SET.PREVIEW_EDGES.join(' / ')}`, value: settingsSnapshot() };
  }
  settings.previewEdge = n;
  writeSettings();
  return { ok: true, value: settingsSnapshot() };
});

/* 摆正开关单独一个窄接口（P1-12）。只收布尔。
   写盘 + **清缩略图缓存**：缩略图是按旧方向做的，不清的话网格里躺着的还是转正的那张，
   点开却是原始方向 —— 用户会以为开关没生效（或者图坏了）。返回 removed 让界面能说清。 */
ipcMain.handle('settings:exif-orient', async (_e, on) => {
  if (typeof on !== 'boolean') {
    return { ok: false, error: 'EXIF 摆正只接受 true / false', value: settingsSnapshot() };
  }
  const prev = exifOrientOn();
  settings.exifOrient = on;
  writeSettings();
  let removed = 0;
  if (prev !== on) removed = await clearThumbs();
  return { ok: true, removed, value: settingsSnapshot() };
});

/* 改一个键位。冲突**不写入**并把占用者报回去 —— 由界面提示用户先改那个。
   为什么不在这里自动解绑：见 src/shared/settings.ts 的 setShortcut 注释。 */
ipcMain.handle('settings:shortcut-set', (_e, id, spec) => {
  const cur = settings.shortcuts || SET.defaultShortcuts();
  const r = SET.setShortcut(cur, String(id || ''), String(spec || ''));
  if (r.error) return { ok: false, error: r.error, conflict: r.conflict, value: settingsSnapshot() };
  settings.shortcuts = r.map;
  writeSettings();
  return { ok: true, conflict: null, value: settingsSnapshot() };
});
ipcMain.handle('settings:shortcut-reset', () => {
  settings.shortcuts = SET.defaultShortcuts();
  writeSettings();
  return { ok: true, value: settingsSnapshot() };
});

/* 调色预设写盘（P1-26 A4）。页面送来的东西不可信，整份过 normalizeMyPresets（它会验 id、名字、并把参数
   过一遍 sanitizeTone —— 曲线点数、色阶组合都在那里判），洗不干净的丢掉并报回条数。
   不新增"通用 settings 写"口子：那等于把整个配置文件的写权限交给页面。 */
ipcMain.handle('settings:tone-presets', (_e, list) => {
  const r = normalizeMyPresets(list);
  settings.tonePresets = r.list;
  writeSettings();
  return { ok: true, dropped: r.dropped, list: r.list, value: settingsSnapshot() };
});

/* 文件夹工作台（2026-12-04 回归旧版能力）：同时打开多个根目录，根路径存在
   `settings.folders` —— 这个键是 2.1.0 的 library.js 就在用的，两套界面共用一份，
   所以从旧壳切过来时用户的工作台不会空掉。

   写入口只这一条窄接口，不走 settings:set：那个口子等于把整份配置的写权限交给页面
   （见 preload-next.js 的说明）。这里整份过 migrate，夹取规则仍然只有 SET 一份。 */
ipcMain.handle('settings:lib-folders', (_e, list) => {
  const m = SET.migrate({ ...settings, folders: Array.isArray(list) ? list : [] });
  settings = m.value;
  writeSettings();
  return { ok: true, list: settings.folders || [], value: settingsSnapshot() };
});

/* 工作台视图状态（2026-12-05）：选中节点 / 展开的节点 / 从树里隐藏的子树。
   为什么要持久化：用户要求「关掉软件再打开，工作台还是上次的样子」。
   单独一条窄接口，理由同 lib-folders —— 不给通用 settings 写入口。 */
ipcMain.handle('settings:lib-state', (_e, s) => {
  const m = SET.migrate({ ...settings, libState: s });
  settings = m.value;
  writeSettings();
  return { ok: true, state: settings.libState, value: settingsSnapshot() };
});

/* 保存的裁剪形状（2026-12-05，最多 3 个）。洗法在 SET.migrate 里，这里只写。
   为什么也走 migrate：形状顶点是数组，手改文件写坏一个坐标就能让导出蒙版跑到图外，
   夹取规则只该有一份。 */
ipcMain.handle('settings:crop-shapes', (_e, list) => {
  const m = SET.migrate({ ...settings, cropShapes: Array.isArray(list) ? list : [] });
  settings = m.value;
  writeSettings();
  return { ok: true, list: settings.cropShapes, value: settingsSnapshot() };
});

/* 数据与缓存位置（2026-12-05 用户要求：不要固定在 C 盘，卸载时全部删掉）。
   只收一个绝对路径；搬家 = 把旧目录里的 settings.json 与 thumbs 复制过去。
   复制而不是移动：中途失败时用户原来那份设置还在，程序不会变成「全新安装」。 */
ipcMain.handle('settings:data-dir', async (_e, dirIn) => {
  const want = String(dirIn || '').trim();
  if (want && !/^[A-Za-z]:[\\/]|^\\\\/.test(want)) return { ok: false, error: '请选择一个绝对路径' };
  const old = dataDir();
  if (want && path.resolve(want).toLowerCase() === path.resolve(old).toLowerCase()) {
    return { ok: true, dir: old, value: settingsSnapshot() };
  }
  if (want) {
    try { await fsp.mkdir(want, { recursive: true }); } catch (e) { return { ok: false, error: friendlyErr(e) }; }
    /* 搬设置：新目录里已经有 settings.json 时不覆盖 —— 那多半是用户把两台机器的数据指到同一处。 */
    const srcS = path.join(old, 'settings.json');
    const dstS = path.join(want, 'settings.json');
    try {
      if (fs.existsSync(srcS) && !fs.existsSync(dstS)) await fsp.copyFile(srcS, dstS);
    } catch { /* 复制失败不挡切换：新目录会用默认设置，旧的原样留着 */ }
    /* 搬缩略图：几百上千个小文件，尽力而为；失败的下一张会重建。 */
    try {
      const srcT = path.join(old, 'thumbs');
      const dstT = path.join(want, 'thumbs');
      await fsp.mkdir(dstT, { recursive: true });
      const names = await fsp.readdir(srcT);
      for (const n of names) {
        const to = path.join(dstT, n);
        if (fs.existsSync(to)) continue;
        await fsp.copyFile(path.join(srcT, n), to).catch(() => { });
      }
    } catch { /* 没有旧缓存目录，正常 */ }
  }
  settings.dataDir = want;
  dataDirCache = '';
  thumbDirReady = false;
  writeSettings();
  /* 卸载时要删的是**这个**目录，所以让安装器也知道它（NSIS 自定义卸载读这条注册表）。 */
  rememberDataDirForUninstall(dataDir());
  return { ok: true, dir: dataDir(), value: settingsSnapshot() };
});

/** 把当前数据目录写进注册表：卸载器不读 settings.json（那时程序已经删了），
 *  只认这一条值。写失败不报错 —— 卸载时最多是留下一个目录，比程序起不来好。 */
function rememberDataDirForUninstall(dir) {
  try {
    const { execFile } = require('node:child_process');
    execFile('reg', ['add', 'HKCU\\Software\\阅图', '/v', 'DataDir', '/t', 'REG_SZ', '/d', dir, '/f'],
      { windowsHide: true }, () => { });
  } catch { /* 忽略 */ }
}

/* 批量命名模板要「输出尺寸」才能算出 {w}x{h}。渲染层手里只有路径（网格清单不带尺寸），
   而输出尺寸 = 源尺寸按 EXIF 转正后再过 resolveSize —— 这套规则只在主进程有一份
   （导出时用的就是下面这几行）。所以做成一条窄接口，别在渲染层再写一遍。

   为什么不直接复用 image:size：它读文件头就返回，**不认 EXIF 方向**，
   竖拍照片会给出横的宽高（4032×3024 而不是 3024×4032），模板算出来的名字
   与真正写出的像素差一次交换 —— 那种错用户拿到文件才会发现。
   这里用 sharp 的 metadata 拿 orientation，与导出端同源。

   返回值里 srcW/srcH 是「转正后的源尺寸」，w/h 是「按当前输出设置会写出多大」。 */
ipcMain.handle('image:out-dims', async (_e, req) => {
  const p = String((req && req.path) || '');
  if (!p) return { ok: false, error: '没有路径' };
  const sizeMode = (req && req.size) || 'keep';
  try {
    const lib = sharpLocate.loadSharp();
    if (!lib || !lib.sharp) return { ok: false, error: '本机没有可用的 sharp' };
    const md = await lib.sharp(p, { failOn: 'none', limitInputPixels: false }).metadata();
    const o = exifOrientOn() ? (Number(md.orientation) || 1) : 1;
    const swap = o >= 5 && o <= 8;
    const sw = (swap ? md.height : md.width) || 0;
    const sh = (swap ? md.width : md.height) || 0;
    if (!sw || !sh) return { ok: false, error: '读不到尺寸' };
    const t = OUTPUT.resolveSize(sw, sh, sizeMode, { allowUpscale: !!(req && req.allowUpscale) });
    return { ok: true, srcW: sw, srcH: sh, w: t.w, h: t.h, orient: o };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

/* 缩略图缓存：查大小 / 清空。
   为什么给「清空」而不是「自动淘汰」：现在只有一个 8000 文件的安全阀，
   它不是策略是兜底。用户要的是「我知道它在占地方，我要能清掉」。
   清空只删缩略图，不动原图 —— 丢了下次打开时重建（24MP 一批约 200ms）。 */
async function cacheStat() {
  const d = path.join(dataDir(), 'thumbs');
  let files = 0;
  let bytes = 0;
  try {
    const names = await fsp.readdir(d);
    for (const n of names) {
      try { const st = await fsp.stat(path.join(d, n)); if (st.isFile()) { files++; bytes += st.size; } } catch { /* 并发删掉了 */ }
    }
  } catch { /* 目录还不存在 = 0 */ }
  return { dir: d, files, bytes };
}
ipcMain.handle('cache:stat', () => cacheStat());
/* 编辑内容恢复：三条窄接口，没有「通用写文件」那种口子。
   save 收的是渲染层组装的快照对象（形状由 REC.check 把关），不是任意 JSON。 */
ipcMain.handle('recover:save', (_e, snap) => saveRecover(snap));
ipcMain.handle('recover:peek', () => peekRecover());
ipcMain.handle('recover:drop', () => dropRecover());
/** 清空缩略图缓存目录。返回真的删掉几个。
 *  两处调用：用户点「清空缓存」；切换 EXIF 摆正开关（旧缩略图方向已经不对了）。 */
async function clearThumbs() {
  const d = path.join(dataDir(), 'thumbs');
  let removed = 0;
  try {
    const names = await fsp.readdir(d);
    for (const n of names) {
      try { await fsp.unlink(path.join(d, n)); removed++; } catch { /* 被占用就跳过，不整体失败 */ }
    }
  } catch { /* 目录不存在，等于已经是空的 */ }
  return removed;
}

ipcMain.handle('cache:clear', async () => {
  const removed = await clearThumbs();
  return { ok: true, removed, ...(await cacheStat()) };
});

ipcMain.handle('win:fullscreen', () => {
  if (!win) return false;
  const on = !win.isFullScreen();
  win.setFullScreen(on);
  return on;
});
ipcMain.on('window:control', (_e, action) => {
  if (!win) return;
  if (action === 'min') win.minimize();
  else if (action === 'max') win.isMaximized() ? win.unmaximize() : win.maximize();
  else if (action === 'close') win.close();
});

/** 渲染进程确认可以关了 */
ipcMain.on('app:close-now', () => {
  allowClose = true;
  closeAsking = false;
  if (win && !win.isDestroyed()) win.close();
});

/** 渲染进程放弃了这次关闭（用户点了取消），下次点 × 还要再问 */
ipcMain.on('app:close-cancel', () => { closeAsking = false; });
