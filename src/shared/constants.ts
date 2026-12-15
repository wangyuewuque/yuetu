/**
 * 常量与阈值（单一来源）
 *
 * 这里的每个数字都必须有出处：要么来自 docs/spike-log.md 实测，
 * 要么来自方案文档的明确约定。禁止随手写一个「看起来合理」的数字。
 */

/** 支持的输入扩展名（与 2.1.0 的 main.js IMG_EXT 保持一致） */
export const IMG_EXT = [
  '.jpg', '.jpeg', '.jfif', '.png', '.webp', '.bmp', '.gif', '.ico', '.avif',
  '.tif', '.tiff', '.heic', '.heif'
] as const;

/**
 * 预览解码的目标长边上限。
 * 出处：S4 实测（docs/spike-log.md）——48MP 时目标 1200/1600/2000 的端到端耗时
 * 几乎相同（316~322ms），瓶颈在解码不在缩放，所以取「视口×dpr，上限 2000」。
 */
export const PREVIEW_MAX_EDGE = 2000;

/**
 * 必须显式用 'low'。
 * 出处：S4——medium/high 在预览阶段多花 65~75ms，肉眼无差别，纯浪费。
 */
export const PREVIEW_RESIZE_QUALITY = 'low' as const;

/* 这里原来有 TILE_SIZE 与 TEXTURE_BUDGET（瓦片边长、显存预算三档）。
 * 2026-12-02 删掉：新渲染层是**一张 ImageBitmap**，不是瓦片，两个常量全项目零引用
 * （方案 §13 曾要求把预算做成设置项 —— 那个设置项从来没存在过，做了也是给一个
 * 不存在的机制加开关）。等真做瓦片渲染时再引入，且要带判据一起进来。
 *
 * 留这段注释而不是一声不响地删：下一次有人翻方案 §13 找不到这两个常量时，
 * 不该以为是误删。 */

/** app:// 协议的两个入口（回退机制的物理基础，方案 3.4） */
export const SCHEME = 'app';
/** app:// 协议的主机名：新架构渲染层 */
export const HOST_NEXT = 'next';

/**
 * CSP 基线（S6 已验证 Svelte 5 在其下 0 违规）。
 * style-src 只有 'self'：构建必须把 CSS 抽成独立文件（css:'external'），
 * 否则得开 'unsafe-inline'。
 *
 * pv-model: 是 AI 组件的协议（P1-30②）。它必须出现在 script-src 与 connect-src 里：
 *   · script-src —— ort 的 UMD 与它动态 import 的 .mjs 胶水都从那里来；
 *   · connect-src —— fetch 那个 14.2MB 的 .wasm 与 4.4MB 的 .onnx。
 * 只放行**一个 scheme**（不是 'unsafe-inline'、不是 *），且那个 scheme 只服务
 * 清单里四个经过 sha256 校验的文件名 —— 放宽的部分有确定的边界。
 *
 * 'wasm-unsafe-eval' 是**编译 WebAssembly 必需**的（2026-12-03 实测，不加就报
 * "Compiling or instantiating WebAssembly module violates … script-src"）。
 * 它比 'unsafe-eval' 窄得多：只允许把字节编译成 wasm，不允许 eval 字符串。
 *
 * 2026-12-12：本地 OCR 的 OpenCV.js 在初始化时有两处 `new Function`
 * （Emscripten 的 createNamedFunction / dynCall 函数表包装），只有 wasm-unsafe-eval
 * 会被拦成 "Evaluating a string as JavaScript violates…"，OCR 只能退回系统引擎。
 * 因此这里加 'unsafe-eval'。代价要写清楚：页面从此允许字符串求值；边界是
 * **页面不加载远程脚本**（script-src 只有 self/pv-model），pv-model 只服务四个
 * 经过 sha256 校验的组件文件。不是“随便 eval 网上来的代码”。
 *
 * 2026-12-12：BiRefNet 用 4 线程 wasm 时，ORT 会把 worker 胶水做成 blob: URL
 * 再动态 import；只放 worker-src 不够，必须让 script-src 也放行 blob:，否则报
 * "Failed to fetch dynamically imported module: blob:app://next/..."，AI 直接起不来。
 * blob: 只用于 ORT 自己生成的胶水，页面仍不加载远程脚本。
 */
export const CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval' blob: pv-model:",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self' pv-model: data: blob:",
  "worker-src 'self' blob:",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'"
].join('; ');
