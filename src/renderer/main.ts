/**
 * next 壳 · D2 版本（P0 收口）
 *
 * 相对 D1 的变化，全部来自两份 P0 报告的实测：
 *  1. 预览按**长边**缩放，且不放大。D1 只给 resizeWidth，竖图会变成 2742 长边、
 *     1000×6000 的长图会变成 1828×10968（RGBA ≈ 80MB），小图还被放大 18 倍。
 *  2. 源图尺寸与预览尺寸彻底分开。D1 用 bmp.width 兜底，于是 8000×6000 显示成 1828×1371。
 *  3. 加最小 pan/zoom（滚轮缩放、拖拽、双击 fit/1:1），让「100% 平移」这条门禁
 *     真的有产品代码可测，而不是拿 spike 页的数字冒充。
 *  4. 被顶掉的请求返回 superseded，不再把上一次的错误当成这次的错误。
 *
 * 仍然刻意不做：面板、Svelte、WebGL 瓦片。那些是 F1 的事。
 */
import { PREVIEW_MAX_EDGE, PREVIEW_RESIZE_QUALITY } from '../shared/constants';
import { canonicalKey, keyLabel, SHORTCUT_ACTIONS, ZOOM_STEPS } from '../shared/settings';
import { createGrid, TILE_SIZES, TILE_DEFAULT } from './grid';
import { installCursorVars, installHandCursor, matteCursor, matteRingCursor } from './cursors';
import type { Grid, GridFile, GridStat } from './grid';
import { createLibrary } from './library';
import type { LibFile, LibNode, LibRawNode, Library } from './library';
import { createCrop } from './crop';
import type { CropState } from './crop';
import { shapeSvgPath } from '../shared/shape';
import { pathOf as polyPathOf } from '../shared/poly';
import type { CropShape } from '../shared/shape';
import { createRotate, paintInto, renderToCanvas } from './rotate';
import type { RotateState } from './rotate';
import { createPersp } from './persp';
import type { PerspState } from './persp';
/* 恢复（F11 第三轮）要在没有面板的情况下重放一步透视：与点「完成」同一段几何 */
import { warpPreview } from './persp';
import { createAnnot, FONT_STACK } from './annot';
import type { AnnotState } from './annot';
import type { AnnoItem, AnnoKind, AnnoStyle, BoxItem, HiItem, MosaicItem, PenItem, TextItem, TextSeg } from '../shared/annot';
import { applyDocXform, frameBoxOf, handlesOf, resizeTo, resizePen, scaleAll, setEndpoint, toSvg, translateAll, segAt, setSegAttr, reconcileSegs, editDisplayPx } from '../shared/annot';
import { measureAnnoText } from './annot';
import { createToneGl } from './tone-gl';
import { applyConv, sanitizeConv, isConvNeutral, cloneConv, CONV0 } from '../shared/conv';
import type { ConvParams } from '../shared/conv';
import { createScan } from './scan';
import type { ScanCtl } from './scan';
import { createMatteCtl } from './matte';
import { aiStatus, aiDownload, aiFolder, aiMask, aiForget } from './ai-matte';
import type { AiStatus, AiProgress } from './ai-matte';
import { createAnimPlayer } from './anim-play';
import type { AnimInfoRes, AnimLoadRes, AnimState } from './anim-play';
import { createExportCtl } from './export';
import type { ExportCtl, OutSet, OutScope } from './export';
import {
  extToFmt, fmtToExt, planExports, pathKey, FMT_INFO,
  isPrint, mmDpi
} from '../shared/output';
import { exportEstimateSec } from '../shared/output';
import type { ExportPlan, Fmt, SizeMode } from '../shared/output';
import type { Watermark } from '../shared/watermark';
import { WM_FONT, watermarkLayout } from '../shared/watermark';
import type { MatteAct, MatteCtl, MatteSel, MatteTool } from './matte';
import {
  TONE0, TONE_KEYS, PRESETS, matchPreset, toneTables, sanitizeTone,
  isNeutral, applyTone, histogramOf, autoTone, whiteBalanceFrom, sameTone,
  cloneTone, LEVELS0, CURVE_CH, CURVE_MAX, curveEval,
  normalizeMyPresets, nextMyPresetId, MY_PRESET_MAX, MY_PRESET_NAME_MAX
} from '../shared/tone';
import type { ToneParams, ToneTables, HistStats, ToneNumKey, Levels, CurveCh, MyTonePreset } from '../shared/tone';
/* 3D LUT 导出（A4）：与预览/导出**同一张表**在 33³ 个点上取样，不是第三份实现 ——
   理由写在 shared/cube.ts 的文件头（色阶曲线可抄，高光阴影与饱和度抄不了）。 */
import { cubeText, CUBE_SIZE, cubeLineCount } from '../shared/cube';
/* 扫描（F8）：内核在 shared/scan.ts，预览在 worker 里跑**同一个函数**。
   面板只持参数；像素永远从 cur 重新算（不在上一次的结果上叠）。 */
import { sanitizeScan, matchScanPreset } from '../shared/scan';
import type { ScanParams, ScanStats } from '../shared/scan';
import { fitView, fmtAngle, isRight, normAngle, outRect, outSize, quad } from '../shared/rotate';
import type { CropMode, Mirror, Transform } from '../shared/rotate';
import type { ImageMeta, Rect, Size } from '../shared/geo';
import type { BitmapSrc } from '../shared/types';
import type { SelKey, SelState } from '../shared/selection';
import { planBatch, validateName } from '../shared/names';
import type { BatchOp, NameVerdict } from '../shared/names';

interface ReadResult {
  ok: boolean;
  data?: Uint8Array | ArrayBuffer;
  size?: number;
  error?: string;
  foreign?: boolean;
  /** 多页 TIFF 的说明（如「共 3 页，已显示第 1 页」） */
  note?: string;
  format?: string;
  /** 源图显示尺寸（已按 EXIF 方向转正） */
  srcW?: number;
  srcH?: number;
  /** 已经应用到位图上的方向（关掉摆正时恒为 1） */
  orient?: number;
  /** 文件里写的 EXIF 方向（1..8）。关掉摆正时渲染层按它把像素逆变换回去 */
  exifOrientation?: number;
  /**
   * 「读」这一段在主进程侧的拆分（2026-11-30）：
   *   queue = 进 handler 时 - 渲染层发起的墙钟时刻（主进程有多久没空理这条消息）
   *   stat  = fsp.stat
   *   read  = fsp.readFile
   * 冷启动首帧的 1.2s 到底是在排队还是在读盘，只有这组数能回答。
   */
  io?: { queue: number | null; stat: number; read: number; foreign: number; total: number };
}

/** 主进程 sharp 预览的结果。off=true 表示这条路没启用或不适用（非 JPEG / 未装 sharp） */
interface PreviewResult {
  ok: boolean;
  off?: boolean;
  skip?: string;
  data?: Uint8Array | ArrayBuffer;
  /** 源文件字节数 */
  size?: number;
  w?: number;
  h?: number;
  srcW?: number;
  srcH?: number;
  orient?: number;
  /** 文件里写的 EXIF 方向（与 ReadResult.exifOrientation 同义） */
  exifOrientation?: number;
  format?: string;
  /** 主进程实际采用的长边（>32MP 时会被封到 1600 的便宜档） */
  edge?: number;
  ms?: number;
  lagMax?: number;
  error?: string;
}

/** 改名的结构化结果：code 来自 shared/names.ts 的 NameCode（另加 'io'） */
export type FsRename = {
  ok: boolean;
  code?: string;
  path?: string;
  error?: string;
  msg?: string;
  suggestion?: string;
  caseOnly?: boolean;
  unchanged?: boolean;
};
/**
 * 一条几何 op。只用于导出（F10 最小版），不用于撤销/重做 —— 撤销仍是单步位图槽。
 *
 * rect 是**该步文档坐标**里已经算好的区域（内接裁边 / 裁剪框），out 是该步之后的文档尺寸。
 * 带着它们走，主进程就不用复制一份 shared/rotate.ts 的几何：
 * 「预览说 3000×4000、存下来 3001×4001」那类错只会有一个来源。
 */
export type DocOp =
  /** mode/ratio/bg **导出用不到**（导出只认 rect 与 out），但恢复要用：
   *  重放一步旋转要重新走一遍 renderToCanvas，而它按 mode/ratio 决定裁边。
   *  不记它们，恢复时只能靠「反推哪个 mode 能算出这个 rect」—— 那是一次猜测。 */
  | { kind: 'rotate'; angle: number; mirror: Mirror; rect: Rect | null; out: Size; mode?: CropMode; ratio?: number | null; bg?: string }
  | { kind: 'crop'; rect: Rect; out: Size; shape?: CropShape; sharpen?: boolean;
    /** 任意形状：0..1 归一化顶点（相对 rect）。有它就忽略 shape */
    poly?: Array<[number, number]> }
  /** 透视：`m` 是**源→输出**的 3×3（行优先 9 元）。主进程求逆后逐像素反采样。
   *  为什么带矩阵而不是四个角：8 个自由度的投影变换，让主进程从 quad 再算一遍
   *  就是第二份几何实现（rotate 那段注释里的老毛病）。quad 只作诊断与撤销用。 */
  | { kind: 'persp'; quad: Array<{ x: number; y: number }>; m: number[]; out: Size }
  /**
   * 调色：**参数**，不是像素。排在几何之后、马赛克与标注之前。
   *
   * 为什么不传图：参数只有 11 个数，几十字节；而 24MP 的 RGBA 是 96MB ——
   * 走 IPC 是拿内存换一个主进程本来就有的能力（它能自己读一次 raw）。
   * 更重要的是：主进程拿到参数后用 shared/tone.tonTables 算**同一张表**，
   * 这是 B10（预览与输出差 17/255）唯一的根治办法 —— 传图就只能传渲染层的结果，
   * 而那个结果在预览分辨率上算过一遍，两张分辨率之间的差异会以「量子化不一致」的形式回来。
   *
   * `out` 是**可选的**：单张导出给（恢复/判据要用），批量套用时渲染层手里没有源尺寸
   * （清单只有路径），而 tone op 本身不需要它 —— 主进程从 raw 读 W/H。
   */
  | { kind: 'tone'; p: ToneParams; out?: Size }
  /** 标注：矢量场景图 + 该步的文档尺寸。**排在链尾** —— 标注画在成品画面上，
   *  几何变换之后才轮到它。主进程用 shared/annot.toSvg 拼一段 SVG 交给 librsvg 栅格化，
   *  不接收像素（48MP 的 RGBA 是 192MB，走 IPC 是拿内存换一个已经有的能力）。
   *  out 是这一步的文档尺寸：SVG 的 viewBox 靠它，少一个像素 imageMagick 风格的裁边就出来了。 */
  | { kind: 'annot'; items: AnnoItem[]; out: Size }
  /**
   * 马赛克：像素化若干矩形区域。**排在 annot 之前**（遮的是照片，不是箭头）。
   *
   * 为什么不能塞进 annot 那段 SVG：librsvg 没有像素化原语，而且像素化必须读
   * **当前已经重放好的底图** —— SVG 里拿不到这幅图。主进程收到这条后：
   * 把当前像素读成 raw → 每个区域做块平均 → 重建管线。
   */
  | { kind: 'mosaic'; items: MosaicItem[]; out: Size }
  /**
   * 混合层：半透明颜色的 multiply（高亮）。
   *
   * 为什么必须单独一条、而且排在 annot **之后**：
   *   SVG 里的 `mix-blend-mode` 只与**同一个 SVG 文档内**的元素混合 ——
   *   我们的标注 SVG 里只有高亮自己、没有 backdrop，于是 librsvg 把它当隔离组，
   *   直接退化成普通 alpha（实测：期望 51,102,127，实得 153,178,126）。
   *   在 SVG 里垫一块同色矩形能把数值凑对，但那块假底会盖住照片。
   *   sharp 的 `blend: 'multiply'` 对半透明 overlay 走预乘（实测 38,76,126），
   *   也不是 CSS 语义。所以只能按公式自己算：
   *     `out = base × ((1 − a) + overlay/255 × a)`
   *
   * 位置在 annot 之后：荧光笔压在一切之上（包括已有标注），
   * 「高亮」这个名字本身就是这个意思。
   */
  | { kind: 'blend'; items: HiItem[]; out: Size }
  /**
   * 扫描增强（F8）：去底色 / 对比 / 二值。
   *
   * 为什么它必须是 op 而不是「烘一次像素了事」：本架构里导出**永远从源文件重放**，
   * 烘进 cur 的像素不会进 op 链，保存下来就是一张没扫过的图 —— 而用户看到的是扫过的。
   * 所以扫描和调色一样是参数；「应用」= 参数进链，真正的全图计算发生在导出时。
   *
   * 位置：几何之后、调色之前（扫描件生成好了再去调亮度/对比才是语序）。
   */
  /**
   * 细节层：清晰度 / 锐化（P1-26 第三轮）。
   *
   * 位置：几何之后、**调色之前**（与 scan 同层）。它必须真的逐像素扫 ——
   * 卷积看邻域，折不进 lut。预览与导出调的是同一个 `applyConv`（shared/conv），
   * 所以两边是同一幅画；预览分辨率更低，只是采样密度不同。
   */
  | { kind: 'conv'; p: ConvParams; out: Size }
  | { kind: 'scan'; p: ScanParams; out: Size }
  /**
   * 抠图（F9）：蒙版 + 羽化 + 背景。**排在 mosaic 之后、annot 之前**。
   *
   * 与 scan/tone 不同，这条 op 的输入是**像素级产物**（一张 w*h 的字节蒙版）而不是参数：
   * 蒙版是用户用笔刷/魔棒/套索画出来的，主进程没有「用户画了什么」，只有渲染层有。
   * 参数化的代价在这里换不来任何东西 —— 重放需要重放的全部输入，而那个输入就是蒙版。
   *
   * mask 是**编辑分辨率**（长边 ≤2400）的，主进程负责：
   *   ① 羽化（半径按 mw/输出宽 换算，先在小图上做）；
   *   ② scaleMask 双线性放大到原图尺寸；
   *   ③ compositeBackground 合成（透明写 alpha，纯色铺底）。
   * 这是与 F8「预览 = 导出逐位相同」的**有意偏离**：抠图的编辑分辨率低于输出，
   * 轮廓注定有 1/ratio 个源像素的过渡 —— 代价写在面板提示里，判据按「缩放后对得上」写。
   */
  | { kind: 'matte'; mask: { w: number; h: number; data: Uint8ClampedArray }; p: { feather: number; bg: { kind: string; color?: number[] } }; out: Size };

export interface ExportReq {
  src: string;
  dest: string;
  ops: DocOp[];
  /** 渲染层认为的最终尺寸；主进程写盘前与实际输出比一次，不一致就不写 */
  /** 渲染层认为的最终尺寸；给不出（批量、纯转格式）时可以不给，给了就一定要对上 */
  expect?: Size;
  bg?: string;
  quality?: number;
  /** 取消令牌（F8）。与 api.exportCancel(token) 成对使用 */
  token?: string;
  /** .pdf 的纸张方向；不给就是「跟着图片长宽比」 */
  pdfOrient?: 'auto' | 'portrait' | 'landscape';
  pdfMargin?: number;
  /** F10：输出尺寸（'keep' | '2k' | '4k' | '8k' | {longEdge} | {w,h} | {mm,dpi}），不给 = 保持 */
  size?: SizeMode;
  /** F10：允许放大（默认不放大） */
  allowUpscale?: boolean;
  /** F10：目标体积上限（KB）。给了就有损格式会迭代质量直到落进 ±5% */
  targetKB?: number;
  /**
   * P1-14：保留拍摄信息（EXIF/XMP/IPTC）。**不给 = 保留**（与面板默认一致，
   * 也让老调用方不需要改）。显式 false 才剥离。
   * 注意它不影响 ICC：那是色彩正确性，永远保留（P1-34）。
   */
  keepMeta?: boolean;
  /** F10：源图的显示尺寸（autoOrient 之后）。不给则主进程读元数据 */
  srcSize?: Size;
  /** F10：允许覆盖源文件（只有显式勾选「覆盖原文件」时才为 true） */
  allowOverwrite?: boolean;
  /** 导出档位。普通/压缩/增强；只在主进程做兜底判断（渲染层已经清零隐藏项） */
  mode?: 'normal' | 'compress' | 'enhance';
  /** 增强档是否走 Real-ESRGAN（主进程仍会判「目标是否大于源图」） */
  aiUpscale?: boolean;
  /** 文字水印（导出层最后一步） */
  watermark?: Watermark;
  /** 水印文字在 100px 字号下的宽度；主进程用它生成同宽 SVG，避免字体度量差异 */
  wmTextRatio?: number;
}

/** OCR 一行/一段的结果见 shared/types.OcrResult（主进程、preload、面板三边共用） */
export type { OcrResult } from '../shared/types';
import type { OcrResult, OcrModelStatus, OcrModelProgress } from '../shared/types';

export interface ExportResult {
  ok: boolean;
  path?: string;
  size?: number;
  ms?: number;
  width?: number;
  height?: number;
  format?: string;
  /** 实际执行的步骤（人读，用于门禁与 toast） */
  applied?: string[];
  /** 需要**告诉用户**的事实（P1-79：锐化回落）。与 applied 分开：那是诊断，这是话 */
  notes?: string[];
  error?: string;
  expect?: Size;
  actual?: Size;
  /** 用户在导出过程中按了取消（F8）。有它就不弹红条，只提示「已取消」 */
  canceled?: boolean;
}

/** 复制/剪切/删除的统一返回：部分成功也要能说清哪几个失败 */
export type FsResult = { ok: boolean; done: string[]; failed: Array<{ path: string; error: string }> };

/** 一个可改的快捷键动作（主进程下发，渲染层只负责画与收集键位） */
export type ShortcutAction = { id: string; label: string; def: string; group: string };

/** 后台服务健康（P1-45）。形状与 src/main/health.cjs 的 snapshotOne 一一对应。
 *  state：ok 正常 / recovered 出过事但已经交代过（已重启或已退回兼容模式）/ degraded 反复失败。
 *  message 是给用户看的那一句，由主进程出（文案只有一份，不在这边拼）。 */
export type ServiceInfo = {
  name: string;
  label: string;
  state: 'ok' | 'recovered' | 'degraded';
  crashes: number;
  total: number;
  lastAt: number;
  lastReason: string;
  message: string;
};

/** 保存的裁剪形状（2026-12-05，最多 3 个）。pts 是相对外接框的 0..1 顶点；
 *  w/h 是保存时的框大小（文档像素）—— 换图套用时不至于被拉满。 */
export type CropShapeSaved = { name: string; shape: string; w?: number; h?: number; pts: Array<[number, number]> };

/** 设置快照。字段与 main.js 的 settingsSnapshot() 一一对应 —— 少一个就会在面板上留个空位 */
export type SettingsSnap = {
  theme: string;
  previewEdge: number;
  gridSize: number;
  /** 是否按 EXIF 摆正（P1-12）。主进程给的是**生效值**，不是盘上的原始值 */
  exifOrient: boolean;
  /** 界面缩放因子（P1-59）：1 / 1.15 / 1.3 / 1.5，主进程已验证在白名单里 */
  zoom: number;
  shortcuts: Record<string, string>;
  actions: ShortcutAction[];
  /** 用户存的调色预设（P1-26 A4）。**只含用户存的**，内置 9 条在 tone.PRESETS 里 */
  tonePresets?: Array<Record<string, unknown>>;
  /** 数据与缓存的实际目录（2026-12-05） */
  dataDir?: string;
  /** 用户指定的数据目录（空 = 默认位置） */
  dataDirCustom?: string;
  /** 工作台视图状态（选中 / 展开 / 隐藏的子树） */
  libState?: { sel?: string; expanded?: string[]; hidden?: string[] };
  /** 保存的裁剪形状（最多 3 个） */
  cropShapes?: CropShapeSaved[];
  portable: { on: boolean; dir: string };
  schemaVersion: number;
  notes: string[];
};

/** 设置写入的统一返回：ok=false 时 error 是给人看的原因（冲突会带 conflict 动作 id） */
export type SetRes = { ok: boolean; error?: string; conflict?: string | null; notes?: string[]; value?: SettingsSnap };

/**
 * 恢复快照（`.pvrecover` 的内存形状）。
 *
 * 为什么分成 geo 与 tool 两段，而不是把 opsForExport() 的整条链存下来：
 * 导出链里几何（裁剪/旋转/透视）已经在预览位图上**烘过了**，而调色/扫描/标注/蒙版
 * 仍然由各自的面板持有活状态。恢复时两段要走不同的路 ——
 * 几何要**重放**（重新烘一遍位图），工具要**灌状态**（面板读到的数字要跟着对）。
 * 存成一条链再拆，等于在恢复时重新猜哪一段属于谁。
 */
export type RecoverSnap = {
  v: number;
  at: number;
  src: string;
  docW: number;
  docH: number;
  geo: DocOp[];
  tool: {
    tone?: Record<string, number> | null;
    scan?: Record<string, unknown> | null;
    /** 细节层（清晰度/锐化）：两个数字，与 tone 一样是"参数不是像素" */
    conv?: ConvParams | null;
    /** 待烘的旋转（F10 之后它只是状态，不进 docOps —— 不存它就等于丢了这块编辑） */
    rotate?: { angle: number; mirror: string; mode: string; ratio: number | null; bg: string } | null;
    scene?: unknown[] | null;
    /** 蒙版按字节数组过 IPC（不走 base64：IPC 本来就能传二进制） */
    matte?: { w: number; h: number; data: Uint8ClampedArray; p: { feather: number; bg: unknown } } | null;
  };
};

interface PvApi {
  /** t0：墙钟发起时刻，只用于让主进程算「排队」；其余调用不用传 */
  readFile(p: string, opts?: { maxEdge?: number; t0?: number } | null): Promise<ReadResult>;
  preview?(p: string, opts?: { maxEdge?: number } | null): Promise<PreviewResult>;
  /** 启动主题（主进程 --pv-theme 同步传入，避免第一帧按深色画再跳） */
  bootTheme?: string;
  /** 在资源管理器中定位文件 */
  reveal?(p: string): Promise<{ ok: boolean; path?: string; error?: string } | null>;
  /** 在资源管理器里**打开这个目录**（不是定位文件）。缓存目录可能还没生成，
   *  主进程会先建再打开 —— 2026-12-05「打开目录点击打不开」的修法。 */
  openDirPath?(p: string): Promise<{ ok: boolean; dir?: string; error?: string } | null>;
  /** 应用内 PDF 查看窗口（Electron 自带 PDF 阅读器） */
  openPdf?(p: string): Promise<{ ok: boolean; path?: string; error?: string } | null>;
  copyText?(t: string): Promise<{ ok?: boolean; error?: string } | null>;
  /** 读设置快照：主题、预览长边、键位表、便携模式、迁移说明（F11） */
  getSettings?(): Promise<SettingsSnap | null>;
  /** 工作台视图状态（2026-12-05） */
  getLibState?(): Promise<{ sel?: string; expanded?: string[]; hidden?: string[] } | null>;
  setLibState?(s: { sel: string; expanded: string[]; hidden: string[] }): Promise<unknown>;
  /** 数据/缓存目录：传空串 = 回到默认位置 */
  setDataDir?(dir: string): Promise<SetRes | null>;
  /** 保存的裁剪形状 */
  getCropShapes?(): Promise<CropShapeSaved[]>;
  setCropShapes?(list: CropShapeSaved[]): Promise<SetRes | null>;
  /** 写主题并让窗口底色/标题栏跟着换 */
  setTheme?(name: string): Promise<{ theme?: string } | null>;
  /** 模态弹窗开合：系统标题栏跟着压暗/还原（R2 通用 15） */
  setOverlayDim?(on: boolean): Promise<unknown>;
  /* ---- 设置（F11）：三条窄接口 ----
     刻意没有通用的 setSettings：那等于把整个 settings 的形状交给页面，
     而夹取规则在主进程的 shared/settings 里。每条只改一个键，主进程仍过一遍 migrate。 */
  setPreviewEdge?(edge: number): Promise<SetRes | null>;
  /** EXIF 摆正开关（P1-12）。主进程会顺手清缩略图缓存，返回值里的 removed 就是删了几张 */
  setExifOrient?(on: boolean): Promise<(SetRes & { removed?: number }) | null>;
  /** 界面缩放（P1-59）：四档白名单由主进程再验一遍 */
  setZoom?(v: number): Promise<SetRes | null>;
  setShortcut?(id: string, spec: string): Promise<SetRes | null>;
  resetShortcuts?(): Promise<SetRes | null>;
  /* ---- 调色预设（P1-26 A4）：只碰 tonePresets 这一个键 ----
     形状仍然是 Record，不是 MyTonePreset：IPC 边界上的东西一律当**不可信输入**，
     回来之后过一遍 normalizeMyPresets 才进内存（curve 数组不能指望对面一定给对）。 */
  getTonePresets?(): Promise<Array<Record<string, unknown>> | null>;
  setTonePresets?(list: Array<Record<string, unknown>>): Promise<(SetRes & { list?: Array<Record<string, unknown>>; dropped?: number }) | null>;
  /** 输出尺寸：源尺寸按 EXIF 转正 → resolveSize（规则只在主进程一份） */
  outDims?(p: string, size: unknown, opts?: { allowUpscale?: boolean }): Promise<{ ok?: boolean; srcW?: number; srcH?: number; w?: number; h?: number; orient?: number; error?: string } | null>;
  /** 缩略图缓存：大小与条数 */
  cacheStat?(): Promise<{ dir: string; files: number; bytes: number } | null>;
  cacheClear?(): Promise<{ ok: boolean; removed: number; dir: string; files: number; bytes: number } | null>;
  /* ---- 编辑内容恢复（F11 第三轮）----
     快照里只有「源路径 + op 链 + 工具参数」，没有像素：主进程拿源文件重放。
     save 的形状由主进程 recover.cjs 校验（认不出的 op 整份拒绝）。 */
  recoverSave?(snap: RecoverSnap): Promise<{ ok: boolean; bytes?: number; why?: string } | null>;
  recoverPeek?(): Promise<{ ok: boolean; snap?: RecoverSnap; why?: string; bad?: boolean; dropped?: boolean } | null>;
  recoverDrop?(): Promise<{ ok: boolean; noop?: boolean } | null>;
  /* ---- 导出（F10 最小版）----
     传「源 + 几何 op 链」，主进程用 sharp 从源文件重放；不是把画布字节交出去。 */
  exportImage?(req: ExportReq): Promise<ExportResult>;
  /** 多页 PDF（F10）：一批源文件 → 一个 PDF。与 exportImage 分开是因为多页没有 op 链 */
  /** 转为便携模式（P1-38）：只复制，不删原目录；失败会回滚临时目录 */
  portableConvert?(): Promise<{ ok: boolean; from?: string; to?: string; items?: string[]; error?: string } | null>;
  pdfMulti?(req: {
    files: string[]; dest: string; quality?: number; orient?: 'auto' | 'portrait' | 'landscape'; margin?: number;
    /** false = 文件已经是渲染好的 JPEG，只读尺寸不再二次编码（多页 PDF 继承导出设置时用） */
    reencode?: boolean;
    /** 合成结束（成功或失败）后删除 files；只删文件名以 .pvpdf- 开头的临时图 */
    cleanup?: boolean;
  }): Promise<{
    ok: boolean; pages?: number; bytes?: number; ms?: number;
    failed?: Array<{ path: string; error: string }>; error?: string;
  } | null>;
  /** 清理多页 PDF 的临时 JPEG（渲染中途失败时调用；只认 .pvpdf- 前缀） */
  pdfCleanup?(files: string[]): Promise<{ ok: boolean; removed?: string[]; error?: string } | null>;
  /** 批量旋转（P1-12）：原地改写，整批原子。不支持的格式在计划阶段整批拒 */
  rotateMany?(req: { paths: string[]; angle: number; bg?: string; quality?: number }): Promise<{
    ok?: boolean; rotated?: string[]; angle?: number; ms?: number; nothing?: boolean;
    failed?: Array<{ path: string; error: string }>; error?: string;
  } | null>;
  /** 另存为对话框：只返回路径（取消为 null），写盘仍走 exportImage */
  saveDialog?(opt: { title?: string; defaultPath?: string; filters?: Array<{ name: string; extensions: string[] }> }): Promise<string | null>;
  /** 存文本（OCR 结果 / 3D LUT）。主进程侧只许 .txt/.md/.csv/.cube，且有 8MB 上限。
   *  opts.bom=false 关掉 BOM —— .cube 前面多三个字节就整份读不进去 */
  saveText?(dest: string, text: string, opts?: { bom?: boolean }): Promise<{ ok: boolean; path?: string; size?: number; bom?: boolean; error?: string } | null>;
  /** 读文本（工程文件，P1-22 第三轮）：白名单 .json/.txt/.md + 8MB 上限 */
  readText?(p: string): Promise<{ ok: boolean; path?: string; size?: number; text?: string; error?: string } | null>;
  /** 选文本文件（工程文件）对话框，只返回路径 */
  openTextFile?(opt?: { title?: string; filters?: Array<{ name: string; extensions: string[] }> }): Promise<string | null>;
  /** 取消一次导出（F8）：token 与 ExportReq.token 一致 */
  exportCancel?(token: string): Promise<{ ok: boolean; n?: number } | null>;
  /** 导出进度（F8）。返回取消订阅函数 */
  onExportProgress?(cb: (e: { token: string; frac: number; stage: string }) => void): () => void;
  /* ---- Real-ESRGAN：组件四验/下载/进度 ---- */
  upscaleStatus?(): Promise<{ ready: boolean; totalBytes?: number; dir?: string; missing?: string[]; broken?: string[]; error?: string } | null>;
  upscaleFolder?(): Promise<{ ok: boolean; dir?: string; err?: string } | null>;
  upscaleDownload?(): Promise<{ ok: boolean; error?: string } | null>;
  upscaleCancel?(): Promise<{ ok: boolean } | null>;
  onUpscaleProgress?(cb: (p: { phase: string; got?: number; total?: number; err?: string }) => void): () => void;
  /* ---- OCR（F8）：只收 PNG 字节，只回文字与行框 ---- */
  ocrProbe?(): Promise<{ ok: boolean; langs?: string; error?: string } | null>;
  /** 打开「语言和区域」设置（OCR 语言包在那里加）。只认这一个 URI */
  openOcrLangSettings?(): Promise<{ ok: boolean; uri?: string } | null>;
  ocrRun?(data: Uint8Array, lang?: string): Promise<OcrResult | null>;
  /** 本地离线 OCR 组件：四验状态；ready 才允许点「识别」 */
  ocrModelStatus?(): Promise<OcrModelStatus>;
  ocrModelDownload?(): Promise<{ ok: boolean; kind?: string; err?: string; done?: string[] }>;
  ocrModelCancel?(): Promise<{ ok: boolean }>;
  ocrModelClear?(): Promise<{ ok?: boolean; removed?: string[] }>;
  onOcrModelProgress?(cb: (p: OcrModelProgress) => void): () => void;
  /* ---- AI 组件（P1-30②）：只回状态与进度，不给文件内容、不给目录树 ---- */
  aiStatus?(): Promise<AiStatus>;
  aiDownload?(): Promise<{ ok: boolean; kind?: string; err?: string; done?: string[] }>;
  aiCancel?(): Promise<{ ok: boolean }>;
  aiFolder?(): Promise<{ ok: boolean; err?: string; dir?: string }>;
  aiClear?(): Promise<{ ok?: boolean; removed?: string[] }>;
  onAiProgress?(cb: (p: AiProgress) => void): () => void;
  /* ---- 自动更新（2026-12-16 用户第 5 条）：查 / 下 / 起安装包，地址由主进程自己读 Releases ---- */
  updateCheck?(): Promise<{ ok: boolean; current?: string; ver?: string; tag?: string; size?: number; name?: string; page?: string; notes?: string; newer?: boolean; err?: string }>;
  updateDownload?(): Promise<{ ok: boolean; ver?: string; path?: string; err?: string }>;
  updateInstall?(p: string): Promise<{ ok: boolean; err?: string }>;
  updateOpen?(url: string): Promise<{ ok: boolean; err?: string }>;
  onUpdateAvailable?(cb: (i: { ver: string; size: number; name: string; page?: string; notes?: string }) => void): () => void;
  onUpdateProgress?(cb: (p: { got: number; total: number; pct: number }) => void): () => void;
  /* ---- 文件操作（F2 ⑤）。全部返回结构化结果，不用抛异常表达「名字不合法」 ---- */
  rename?(from: string, name: string, opts?: { actualExt?: string }): Promise<FsRename>;
  renameMany?(list: Array<{ from: string; to: string }>): Promise<{ ok: boolean; done: string[]; failed: Array<{ path: string; error: string }> }>;
  trash?(paths: string[]): Promise<FsResult>;
  copyFiles?(src: string[], destDir: string): Promise<FsResult>;
  moveFiles?(src: string[], destDir: string): Promise<FsResult>;
  shellInfo?(): Promise<Record<string, unknown>>;
  /** 读文件头拿尺寸（属性弹窗与网格悬停共用） */
  imgSize?(p: string): Promise<{ ok?: boolean; w?: number; h?: number; size?: number; mtime?: number } | null>;
  openImages(opts?: unknown): Promise<string[] | { canceled?: boolean; paths?: string[] } | null>;
  /** 系统选目录对话框；取消返回 null */
  openFolder?(opts?: unknown): Promise<string | null>;
  /** 多选目录（工作台）：取消返回空数组 */
  openFolders?(opts?: unknown): Promise<string[]>;
  /** 递归目录树（keepEmpty=true 时连没有图片的子目录也列出来） */
  dirTree?(p: string, opt?: { maxDepth?: number; budget?: number; keepEmpty?: boolean }): Promise<
    { ok: boolean; node?: LibRawNode; nodes?: number; error?: string } | null
  >;
  /** 新建文件夹（名字校验在主进程） */
  mkdir?(parent: string, name: string): Promise<{ ok: boolean; path?: string; error?: string } | null>;
  /** 文件夹改名（2026-12-05） */
  renameDir?(p: string, name: string): Promise<{ ok: boolean; path?: string; error?: string } | null>;
  /** 工作台根目录（settings.folders，与 2.1.0 共用） */
  getLibFolders?(): Promise<string[]>;
  setLibFolders?(list: string[]): Promise<{ ok: boolean } | null>;
  /** 工作台视图状态（选中 / 展开 / 从树里隐藏的子目录） */
  getLibState?(): Promise<{ sel?: string; expanded?: string[]; hidden?: string[] } | null>;
  setLibState?(s: { sel: string; expanded: string[]; hidden: string[] }): Promise<unknown>;
  /** 切换全屏，返回切换后的状态 */
  toggleFullscreen?(): Promise<boolean>;
  /** 全屏状态变化（Esc / 系统触发也走这里） */
  onFullscreen?(cb: (on: boolean) => void): () => void;
  /** 拖进来的 File 取真实路径（Electron 29+ 必须走 webUtils，File.path 已移除） */
  pathForFile?(file: File): string;
  pending(): Promise<string | null>;
  onOpenPath(cb: (p: string) => void): () => void;
  /** 外部增删改：主进程 watch 到当前目录变化后推过来（F2 ⑥） */
  onDirChanged?(cb: (e: { dir: string; added: string[]; removed: string[]; changed: string[] }) => void): () => void;
  /** 后台服务（像素进程 / 缩略图池 / 目录监视）异常或降级（P1-45） */
  onService?(cb: (info: ServiceInfo) => void): () => void;
  /** 服务健康快照（判据与排障用） */
  services?(): Promise<Record<string, ServiceInfo>>;
  info(): Promise<Record<string, unknown>>;
  onRequestClose?(cb: () => void): () => void;
  closeNow?(): void;
  /** 回答「先不关」：复位主进程的 closeAsking，否则再点 × 会被当成重复请求丢掉 */
  cancelClose?(): void;
  /** 同目录图片清单（已按名称自然序）。fil 为 false 的项也返回，翻页时再跳过 */
  scanDir?(dir: string): Promise<{ dir: string; files: FilmFile[] } | null>;
  /** 第一帧已上屏：主进程据此把缩略图预热排到首帧之后（不再和首帧抢 CPU/IO） */
  firstFrame?(): void;
  /** 260px 缩略图 dataURL；失败返回 null */
  thumbGet?(p: string): Promise<string | null>;
  statPath?(p: string): Promise<{ ok?: boolean; size?: number; mtime?: number; dir?: boolean; name?: string; ext?: string; list?: unknown[] } | null>;
  /** 编辑档像素进程：解码在 utility 里，渲染层只拿瓦片 */
  pixelOpen?(file: string): Promise<{ w: number; h: number; ch: number; bytes: number; ms: number; cached?: boolean; error?: string; pid?: number }>;
  pixelTile?(req: { x: number; y: number; w: number; h: number }): Promise<{ x: number; y: number; w: number; h: number; ch: number; ms: number; buf: Uint8Array; error?: string }>;
  pixelClose?(): Promise<{ ok?: boolean; freed?: number; error?: string }>;
  pixelShutdown?(): Promise<{ ok?: boolean; ms?: number; killed?: boolean; error?: string }>;
  pixelStat?(): Promise<Record<string, unknown>>;
  /* 动图（P1-01）。两条分开是贵贱差三个数量级：info 只读文件头（几毫秒），
     load 才逐帧解码（几十到几百毫秒）。不播就不该付解码成本。 */
  animInfo?(p: string): Promise<AnimInfoRes>;
  animLoad?(p: string, opts?: { maxEdge?: number }): Promise<AnimLoadRes>;
}

declare global {
  interface Window {
    api: PvApi;
    __pv: PvHooks;
  }
}

export interface Timings {
  path: string;
  bytes: number;
  /** 源图真实尺寸（EXIF 转正后） */
  srcW: number;
  srcH: number;
  orient: number;
  /** 本次实际使用的长边目标 */
  maxEdge: number;
  /** 预览档位是否被放大（1=未放大） */
  zoomOut: number;
  firstFrame: number;
  /**
   * 分段：请主进程出预览（sharp 路径才有，chromium 下是 1ms 的「没开」应答）
   *      / 读文件 / 组装 Blob / 解码 / 上屏。
   * 2026-11-29 修标签：之前 read 的右端点落在 api.preview() 之后，导致「读 11 / 装 601」
   * 其实说的是「预览 IPC 11 / 读文件+组装 601」。用户看到会以为是 Blob 分配慢。
   */
  preview: number;
  read: number;
  blob: number;
  decode: number;
  present: number;
  /** 位图实际尺寸（预览降采样后） */
  bmpW: number;
  bmpH: number;
  /**
   * 这一帧的像素是谁解的。
   * sharp    = 主进程解出 <=2000px JPEG，渲染层只解小图（绕开 192MB arena）
   * chromium = 老路径，原文件交给 createImageBitmap 全解再缩
   * 门禁必须断言它：不然「sharp 没生效、悄悄回退」也会被算成通过。
   */
  via: 'sharp' | 'chromium';
  /**
   * 这一帧是否来自预取（翻页命中）。
   * 门禁必须断言它：不然「预取没工作、走的是普通路径」也会被算成翻页达标。
   */
  cached?: boolean;
  /** 主进程 sharp 那段耗时（via=chromium 时为 0） */
  sharpMs: number;
  /** sharp 失败原因（回退时留痕，成功后为空） */
  sharpErr: string;
  /**
   * 这一帧的像素是否由主进程的 worker 解码（TIFF/HEIC 转 PNG）。
   *
   * 之前接口里没有这个字段，实现也没赋值，于是报告里永远是 false ——
   * 「tiff 走了外来解码」这件事在任何证据里都看不出来。
   * Chromium 本身不认 TIFF/HEIC，所以这条同时是「外来路径真的生效」的证明。
   */
  foreign?: boolean;
  /** 多页 TIFF 的页数说明（如「共 3 页，已显示第 1 页」）；单页/普通图无此字段 */
  note?: string;
  /** 主进程侧的读取拆分（chromium 路径才有；预取命中时为 undefined） */
  io?: { queue: number | null; stat: number; read: number; foreign: number; total: number };
  error?: string;
  /**
   * 被顶掉时的调用链（最近 3 次 open 的时间/路径/来源）。
   *
   * 只写 `error:'superseded'` 的时候，看到红的人只能猜「谁又开了一张」——
   * d66 猜过一次（onDirChanged 的目录比较），d70 又红在同一个位置。
   * 带着这个字段，下次红能直接读出「顶掉 tiff 的是哪个路径、隔了多少毫秒」。
   */
  trace?: Array<{ at: number; path: string; why: string; dt: number }>;
}

/** 调色的对外状态。判据读它，面板也从同一份数据渲染 */
export interface ToneState {
  /** 面板开着 */
  active: boolean;
  /** 参数非全 0（关掉面板也照样为 true —— 它是文档属性，不是界面状态） */
  on: boolean;
  preset: string;
  p: ToneParams;
  /** 'gl' = WebGL 预览；'cpu' = 拿不到浮点纹理，走逐像素兜底 */
  backend: string;
  canUndo: boolean;
  /** 预览画布是否就绪（GL 失败且 CPU 也失败时为 false） */
  hasCv: boolean;
  peek: boolean;
  /** 白平衡吸管正等着用户点画布 */
  picking: boolean;
  /** 上次吸管的取样与解算（null = 还没取过）。用来在红的时候直接看出
   *  「取到了什么颜色 / 解出什么数」，而不是只看到一句「不中性」 */
  pick: { at: [number, number]; src: [number, number, number]; solved: { temperature: number; tint: number; clamped: boolean } | null } | null;
}

/** 抠图面板的对外读数（门禁/探针用）。坐标一律**图像像素** */
export type MatteState = {
  /** 面板开着（界面状态） */
  on: boolean;
  /** 这份文档有抠图（蒙版属于当前画面），**面板收起后仍为 true** */
  held: boolean;
  /** 兼容读数 = sel || act */
  tool: string;
  /** 选区工具（null = 自由涂抹）与动作 —— R2 抠图 3/4 的两组状态 */
  sel: string | null;
  act: string;
  radius: number;
  tol: number;
  feather: number;
  /** 'transparent' | 'solid:R,G,B' */
  bg: string;
  cover: number;
  sizes: { mw: number; mh: number; w: number; h: number } | null;
  transparent: boolean;
  /** 撤销 / 重做各几步（P1-30）。门禁判断「按了几次」用它，不读按钮的 disabled */
  undo: number;
  redo: number;
  /** 历史栈实际占用的字节数：判「一笔只存改动区域」有没有真的做到 */
  histBytes: number;
};

/** 导出面板的对外读数。bytes < 0 = 估不了（ICO / 没有画面） */
export type OutState = {
  on: boolean;
  fmt: string;
  /** 'keep' | '2k' | '4k' | '8k' | 'custom:<n>' */
  size: string;
  quality: number;
  targetKB: number;
  bg: string;
  w: number;
  h: number;
  bytes: number;
  note: string;
  /* ---- 印刷规格（P1-53）---- */
  /** 有效 dpi：两轴较小者（满页等效）；像素模式为 null */
  dpi: number | null;
  /** 目标 dpi（A4@300dpi 的 300）；像素模式为 null */
  wantDpi: number | null;
  /** 原图有一轴不足目标框（= 报出的 dpi 低于 wantDpi 的那个原因之一） */
  short: boolean;
  /** 面板「一行 mm」的原文；空串 = 当前不是印刷规格 */
  mm: string;
  /** 是否勾了「允许插值放大」（P1-57）；像素尺寸下恒为 false */
  allowUp: boolean;
  /** 是否保留拍摄信息（P1-14）。默认 true；关掉 = 剥离 EXIF/XMP/IPTC */
  keepMeta: boolean;
  /** 当前档位（普通 / 压缩 / 增强） */
  mode: 'normal' | 'compress' | 'enhance';
  /** 增强档是否选了 AI 超分 */
  aiUpscale: boolean;
  /** 水印是否打开、文字与几何参数（门禁读这一份，不读 DOM） */
  watermark: Watermark;
};

interface PvHooks {
  /** 滚轮缩放开关（R3）：get 读当前值，set 直接设定（不走 click 取反）。
   *  判据要的是绝对状态，取反会读到上一轮持久化留下的值。 */
  wheel: { get(): boolean; set(on: boolean): boolean; mode(): 'zoom' | 'flip' };
  /** 自动更新（2026-12-16）：判据只验「有新版时那条小条画成什么样」，不真的下 91MB */
  update: {
    show(i: { ver: string; size: number }): boolean;
    state(): { hidden: boolean | 'until-found' | null; text: string; path: string; busy: boolean; btn: string };
    hide(): boolean;
  };
  open(path: string, opts?: { maxEdge?: number }): Promise<Timings>;
  /** 三个打开入口在「对话框回来之后」的真实落点（探针走同一条产品函数） */
  openImageAt(path: string): Promise<boolean>;
  openFolderAt(path: string): Promise<boolean>;
  openPaths(paths: string[], from?: 'drop' | 'open'): Promise<boolean>;
  last(): Timings | null;
  /** 累计调用 open 的次数（判「单张翻页是否 no-op」用） */
  openCount(): number;
  /** 预取诊断（门禁判首尾回绕时用：分清「没排预取」和「排了还没解完」） */
  pre(): { keys: string[]; size: number; running: boolean; gen: number; wantNext: string; wantPrev: string; lastOpenMsAgo: number };
  /** 缩略图缓存诊断（P1-60 判据②）：size 必须 ≤ max，浏览上千张后不再增长 */
  thumbStats: {
    cache(): { size: number; max: number };
    times(): Array<{ ms: number; hit: boolean }>;
  };
  /** F11 设置：面板开合、当前生效的预览档与键位表。
   *  门禁要验的是「面板与运行态一起变了」，所以这里给的是**生效值**（edge/keymap），
   *  不是设置文件里的值。 */
  prefs: {
    open(): Promise<void>;
    close(): void;
    shown(): boolean;
    snap(): SettingsSnap | null;
    edge(): number;
    keys(): Record<string, string>;
    label(id: string): string;
    capture(id: string, spec: string): Promise<SetRes | null>;
    cache(): Promise<{ dir: string; files: number; bytes: number } | null>;
    clearCache(): Promise<{ ok: boolean; removed: number; dir: string; files: number; bytes: number } | null>;
    setEdge(n: number): Promise<SetRes | null>;
    /** 是否按 EXIF 摆正（生效值：解码时真的会用的那个） */
    exifOrient(): boolean;
    setExifOrient(on: boolean): Promise<boolean>;
    reset(): Promise<SetRes | null>;
  };
  ready: boolean;
  bootedAt: number;
  /** 后台服务健康（P1-45）。判据读这里，不解析 toast 文案：
   *  last 是最近一条推送（证明渲染层真的收到了），snap 是主进程当前记账。 */
  service: {
    last(): (ServiceInfo & { at: number }) | null;
    snap(): Promise<Record<string, ServiceInfo>>;
  };
  /** 当前视图状态（fit/actual/free、缩放、预览与源尺寸） */
  state(): ViewState | null;
  /** 视图的平移与缩放（设备像素）。探针判「这一下有没有把画面拖走」要用 */
  viewPos(): { tx: number; ty: number; scale: number } | null;
  /** 缩略图 dataURL（门禁判方向用；走产品的 thumb:get 通道） */
  thumb(p: string): Promise<string | null>;
  /** F3 裁剪驱动。返回值都是「面板此刻的读数」，不是内部状态；
   *  走这里而不是造鼠标事件，是因为造事件要先把设备坐标算对 —— 那是第二份几何。 */
  crop: {
    /** 打开裁剪。有未导出的旋转时先烘一次预览，所以是 async */
    open(): Promise<CropState | null>;
    close(): boolean;
    state(): CropState | null;
    ratio(v: number): CropState | null;
    preset(id: string): CropState | null;
    /** 裁剪形状：rect / circle / ellipse / triangle / pentagon / diamond */
    shape(id: string): CropState | null;
    dblclick(x: number, y: number): boolean;
    /** 设备像素级的指针三件套：给任意形状的手柄拖动做判据用（不造鼠标事件） */
    handles(): { v: Array<{ x: number; y: number }>; r: Array<{ x: number; y: number }> } | null;
    down(x: number, y: number): boolean;
    move(x: number, y: number): boolean;
    up(): void;
    /** P1-50：允许插值放大（默认关）/ 放大后轻锐化（默认关） */
    upscale(on: boolean): CropState | null;
    sharpen(on: boolean): CropState | null;
    size(text: string): { ok: boolean; code?: string; why?: string; state: CropState | null };
    reset(): CropState | null;
    nudge(key: string, shift?: boolean): CropState | null;
    box(): { x: number; y: number; w: number; h: number; k: number } | null;
    apply(): Promise<{
      ok: boolean; geometryMs: number; wallMs: number;
      doc: Size; bmp: { w: number; h: number } | null; state: CropState | null;
    }>;
    undo(): { ok: boolean; doc: Size };
  };
  /** F4 旋转驱动。与 crop 同一套原则：只读面板读数，不造鼠标事件。
   *  input() 走的是「数字框失焦提交」那条真路径（含 parseAngle 的拒绝逻辑），
   *  不是直接 setAngle —— 否则「负角度输不进去」这类回归测不出来。 */
  rotate: {
    /** 2026-12-05：open 改成异步 —— 从裁剪切过来时可能要问一句「保存并切换」（R2 通用 23） */
    open(): Promise<RotateState | null>;
    close(): boolean;
    state(): RotateState | null;
    angle(a: number): RotateState | null;
    input(text: string): { state: RotateState | null; toast: string };
    mirror(axis: 'h' | 'v'): RotateState | null;
    auto(on: boolean): RotateState | null;
    /** 输出三档：out / inset / ratio（ratio 省略或 null = 原比例） */
    crop(mode: 'out' | 'inset' | 'ratio', ratio?: number | null): RotateState | null;
    bg(v: string): RotateState | null;
    nudge(key: string, shift?: boolean): RotateState | null;
    reset(): RotateState | null;
    /** 当前建议输出与外接尺寸（不改变状态）：门禁核公式用 */
    sizes(): { out: Size; final: Size; rect: Rect | null };
    apply(): Promise<{
      ok: boolean; ms: number; wallMs: number;
      doc: Size; bmp: { w: number; h: number } | null; state: RotateState | null;
    }>;
    undo(): { ok: boolean; doc: Size };
    /** 辅助线（三分线 + 中心十字）。不传 = 切换 */
    guide(on?: boolean): RotateState | null;
    /** 「拉线」开关（R2 旋转 3/4）。不传 = 切换 */
    lineOn(on?: boolean): RotateState | null;
    /** 把待烘的角度直接落地（= 导出前那一步）：压一条 rotate op、清 pending。
        门禁要「两次 90° 各自落地」，而真裁剪会改像素、整幅裁又会被拒、进裁剪再取消是回滚，
        所以需要这条最短路径。 */
    bake(): Promise<boolean>;
    /** 拖一条线拉直：参数是画布设备像素，与真实指针同一条路径 */
    dragStart(sx: number, sy: number): boolean;
    dragMove(sx: number, sy: number): void;
    dragEnd(): RotateState | null;
    /** 直接给一条线（不造鼠标事件），门禁算角度用 */
    straighten(x1: number, y1: number, x2: number, y2: number): RotateState | null;
    /** 当前位图的像素指纹（64×64 重采样后 FNV）：证「转四次回到原样」用 */
    pixels(): { w: number; h: number; hash: string } | null;
    /** 拖角度的帧率：真 rAF 循环里每帧改角度并重绘 */
    fps(ms?: number): Promise<{ frames: number; ms: number; fps: number } | null>;
  };
  /** 拉直的兼容入口（原 F5 拉平）。2026-12-04 拉平并进旋转后，
   *  这些方法全部转发到 rot —— 返回值类型也从 LevelState 换成了 RotateState。
   *  `axis()` / `auto()` 已无对应能力，保留成空操作只为不炸老调用。 */
  level: {
    /** 转发到 rotate.open，同样是异步（R2 通用 23 的拦截要等用户回答） */
    open(): Promise<RotateState | null>;
    close(): boolean;
    state(): RotateState | null;
    axis(): RotateState | null;
    grid(on?: boolean): RotateState | null;
    dragStart(sx: number, sy: number): boolean;
    dragMove(sx: number, sy: number): void;
    dragEnd(): RotateState | null;
    angle(a: number): RotateState | null;
    input(text: string): { state: RotateState | null; toast: string };
    line(x1: number, y1: number, x2: number, y2: number): RotateState | null;
    nudge(key: string, shift?: boolean): RotateState | null;
    reset(): RotateState | null;
    auto(): Promise<RotateState | null>;
    crop(mode: 'out' | 'inset' | 'ratio', ratio?: number | null): RotateState | null;
    apply(): { ok: boolean; doc: Size; rot: RotateState | null };
    cancel(): RotateState | null;
    fps(ms?: number): Promise<{ frames: number; ms: number; fps: number } | null>;
  };
  /** F5.5 透视：全程用**文档坐标**（不是屏幕），门禁不用自己算 view。
   *  需要模拟真实指针时才用 screen() 换一次。 */
  persp: {
    open(): Promise<PerspState | null>;
    close(): PerspState | null;
    state(): PerspState | null;
    /** 把第 i 个角（0=左上 1=右上 2=右下 3=左下）挪到文档坐标 (x,y) */
    corner(i: number, x: number, y: number): PerspState | null;
    quad(pts: Array<[number, number]>): PerspState | null;
    /** 指针三件套，参数是**画布设备像素**（和 pointerdown 同口径） */
    dragStart(sx: number, sy: number): boolean;
    dragMove(sx: number, sy: number): void;
    dragEnd(): PerspState | null;
    nudge(key: string, shift?: boolean): PerspState | null;
    reset(): PerspState | null;
    guide(on: boolean): PerspState | null;
    /** 完成：返回结果尺寸与 push 之后的 op 链 */
    apply(): Promise<{ ok: boolean; doc: Size; ops: DocOp[] }>;
    cancel(): PerspState | null;
    fps(ms?: number): Promise<{ frames: number; ms: number; fps: number } | null>;
    /** GL 档位（'webgl2' / 'webgl' / 空 = 拿不到，走近似预览） */
    gl(): { ok: boolean; kind: string; reason: string };
    /** 文档坐标 → 画布设备像素，门禁模拟指针用 */
    screen(x: number, y: number): { x: number; y: number };
  };
  /** 工程文件（P1-22 第三轮）。`save` 走对话框之后那一段（判据不点原生对话框）。 */
  proj: {
    /** 当前编辑状态 → 工程 JSON 文本（不含画面像素） */
    text(): string;
    /** 存盘；给了 dest 就不弹对话框 */
    save(dest?: string): Promise<{ ok: boolean; path?: string; error?: string }>;
    /** 打开工程；给了路径就不弹对话框 */
    open(path?: string): Promise<{ ok: boolean; error?: string; lost?: string[] }>;
    /** 洗一份任意 JSON（判据用：坏工程必须被拒，而不是"读一半"） */
    parse(raw: unknown): { ok: boolean; error?: string };
  };
  /** F6 标注：全程用**文档坐标**（全分辨率像素）。
   *  场景是常驻的（关面板不清空），所以 state().count 在工具关上之后仍然有效。 */
  annot: {
    open(): Promise<AnnotState>;
    close(): AnnotState;
    state(): AnnotState;
    tool(k: string): AnnotState;
    /** 改样式：选中了就作用在选中对象上（并进历史），没选中只改默认值（不进历史） */
    style(patch: { color?: string; width?: number; alpha?: number; fill?: boolean }): AnnotState;
    /** 按指定类型批量改样式（探针走与面板同一个 setStyle(patch, kind)） */
    styleKind(patch: { color?: string; width?: number; alpha?: number; fill?: boolean }, kind: string): AnnotState;
    /** 全选标注 */
    selectAll(): { ok: boolean; state: AnnotState };
    /** 按指定类型批量改文字对象级属性 */
    textStyleKind(patch: { px?: number; align?: 'left' | 'center' | 'right'; maxW?: number; bg?: string; stroke?: string; strokeW?: number; font?: string; lhMul?: number; ls?: number }, kind: string): AnnotState;
    /** 新建图元，返回下标 */
    add(kind: string, x1: number, y1: number, x2: number, y2: number): number;
    select(i: number): AnnotState;
    move(dx: number, dy: number): boolean;
    resize(h: string, x: number, y: number): boolean;
    rotate(deg: number): boolean;
    del(): boolean;
    clear(): boolean;
    undo(): boolean;
    redo(): boolean;
    items(): AnnoItem[];
    svg(): string;
    hit(x: number, y: number): number;
    handles(): Array<{ id: string; x: number; y: number }>;
    screen(x: number, y: number): { x: number; y: number };
    /** 强迫重画一帧并返回耗时（ms）。门禁量「100 个图元一帧多久」用，
     *  量的是真实的 draw() 路径（含底图与标注层），不是单独跑一遍几何。 */
    redrawMs(): number;
    /* ---- 第二轮：画笔 / 文字 / 马赛克 / 高亮 ---- */
    /** 造一条文字并加进场景（走产品同一条排版路径），返回下标 */
    text(text: string, x: number, y: number, opts?: {
      px?: number; align?: string; maxW?: number; bg?: string; stroke?: string; strokeW?: number;
      /** 富文本分段（P1-22 第三轮）：拼起来必须等于 text，否则按纯文本处理 */
      seg?: TextSeg[];
    }): number;
    textStyle(patch: {
      px?: number; align?: string; maxW?: number; bg?: string; stroke?: string; strokeW?: number;
    }): AnnotState;
    /** 改一条已有文字的内容（走提交路径：重排 + 入历史） */
    textCommit(i: number, text: string, seg?: TextSeg[]): boolean;
    /** 读一条文字的分段与每行分段（富文本判据用） */
    textSeg(i: number): {
      seg: TextSeg[] | null;
      spans: Array<Array<{ t: string; x: number; b: boolean; c: string }>> | null;
      lines: string[]; lineW: number[]; lw: number;
    } | null;
    /** 读断行结果。判据用它验「折行发生在指定宽度处」与「预览/导出行数一致」 */
    textLines(i: number): string[] | null;
    /** 造一条画笔（点集，文档坐标），返回下标 */
    pen(pts: Array<[number, number]>): number;
    /* ---- 第三轮：层级 / 复制（P1-22） ---- */
    z(op: 'front' | 'back' | 'up' | 'down'): boolean;
    /** 文档坐标 → 视口 CSS 坐标（给 dispatchMouseEvent 用） */
    screenCss(x: number, y: number): { x: number; y: number };
    /** 成组：把当前选中的 ≥2 个图元绑成一个隐式组 */
    group(): boolean;
    /** 解组 */
    ungroup(): boolean;
    /** 对齐辅助线诊断（R2-D7 取代吸附）：上一次拖动时亮起的线（文档坐标）与阈值。
     *  位置不会被改 —— 判据判「线亮没亮」，不判「吸住没有」 */
    guides(): { tol: number; x: number[]; y: number[] } | null;
    /** 实际选中的下标（含整组） */
    selIdx(): number[];
    order(): string[];
    copy(): boolean;
    cut(): boolean;
    paste(x?: number, y?: number): boolean;
    dup(): boolean;
    hasClip(): boolean;
  };
  /** F7 调色。判据要能「设参数 → 读预览像素 → 与导出比」这条路全走通，
   *  所以这里给的是产品用的同一批函数，不是另写一份测试路径。 */
  tone: {
    open(): Promise<ToneState>;
    close(): void;
    state(): ToneState;
    /** 设参数（补丁）。返回改完之后的状态 */
    set(p: Partial<ToneParams>): ToneState;
    /** 色阶（P1-26 A1）：给部分对象，返回**生效后**的那一份（不合法 → 默认值） */
    levels(p: Partial<Levels>): Levels;
    /** 曲线：给 ch 与点数组（不给点 = 只读），返回生效后的点 */
    curve(ch: CurveCh, pts?: Array<{ x: number; y: number }>): Array<{ x: number; y: number }>;
    /** 当前 lut（768 项，0..255）。判据判「某个输入值映射到哪」时直接读它 */
    table(): number[];
    /** 某通道曲线在 x 处的值（与 UI 上画的是同一条） */
    curveAt(ch: CurveCh, x: number): number;
    /** 第 i 个控制点在**画布内的 CSS 坐标**（相对 #tnCv 左上角）。
     *  判据发真鼠标时要这个：把 pad 与 dpr 的换算写在产品里，
     *  门禁就不必抄一份「应该是多少」——抄的那份会漂。 */
    curvePx(ch: CurveCh, i: number): { x: number; y: number } | null;
    /** 当前页签；给参数则切换 */
    pane(name?: 'basic' | 'levels' | 'curve' | 'detail'): string;
    preset(id: string): ToneState;
    reset(): ToneState;
    undo(): boolean;
    /* ---- 我的预设 / LUT（P1-26 A4）---- */
    /** 用户存的预设（深拷贝：判据会改它，不能让它顺手改到产品内存里的那一份） */
    myPresets(): { list: Array<{ id: string; name: string; p: ToneParams }>; naming: boolean; max: number; nameMax: number };
    savePreset(name?: string): Promise<MyTonePreset | null>;
    applyMy(id: string): ToneState;
    delMy(id: string): Promise<boolean>;
    /** `.cube` 文本 + 行数。判据解析它逐格对账（理由见实现处） */
    lut(size?: number): { size: number; text: string; lines: number };
    /** 写到指定路径（对话框之后的那一段）。返回主进程的结果 */
    saveLut(dest: string, size?: number): Promise<{ ok: boolean; size?: number; error?: string }>;
    exportLut(size?: number): Promise<boolean>;
    /** 批量会附带的那条 op（null = 不带）。批量套用调色的接线判据读它 */
    batchOp(): { kind: 'tone'; p: ToneParams } | null;
    /** 勾/取消「带上当前调色」；不给参数 = 只读 */
    batchWant(on?: boolean): { want: boolean; checked: boolean; rowShown: boolean; on: boolean };
    /** 真跑一遍批量导出（与按钮同一个函数），返回上一次批量的计数 */
    batchRun(): Promise<{ ok: number; fail: number; total: number } | null>;
    /** 调色**之后**的直方图摘要（面板上画的那三条的来源） */
    hist(): { n: number; mean: number; clipHigh: number; clipLow: number; p1: number; p99: number };
    /** 当前画面上看到的像素，编成 data URL；没有图返回 null。
     *  用 PNG 而不是数字数组：256×192 的 RGBA 是 196k 个数，走 CDP 要几百毫秒，
     *  而 PNG 只有几十 KB，判据那边一条 sharp 就解回来了。 */
    pixels(): string | null;
    /** 连续改 n 次参数并重画的总耗时 / n（ms）。量「拖动滑杆一帧多久」 */
    frameMs(n: number): number;
    /** 当前预览走的是 GL 还是 CPU 兜底 */
    backend(): string;
    /** 按 `\` 看原图的开关（判据验「按住真的回到原图」） */
    peek(on: boolean): void;
    /** 白平衡吸管（P1-26）：进/出取色态。点画布那一下由**真鼠标**给（判据不调这个），
     *  这里只提供「怎么进去」，因为真实入口是面板上的按钮 —— 判据点按钮也行，
     *  但按钮被挪走时判据不该跟着瞎；两种入口都留着。 */
    pick(): { picking: boolean };
    unpick(): { picking: boolean };
    /** 在**位图像素**坐标上取一次样并落参数（等价于用户在图里点一下）。
     *  给「不想发鼠标事件」的判据用；真鼠标走的是同一个 onTonePickDown。 */
    pickAt(x: number, y: number): ToneState;
    /** 位图像素 → 画布设备像素（判据算点击位置用） */
    screen(x: number, y: number): { x: number; y: number };
  };
  /** 细节层（P1-26 第三轮）：清晰度 / 锐化。
   *  与 tone 同一套原则 —— 调的是面板滑杆调的那几个函数，不是另开一条测试路径。 */
  conv: {
    state(): {
      on: boolean; p: ConvParams; ms: number; size: { w: number; h: number } | null;
      pane: string; panel: boolean; canUndo: boolean;
    };
    set(p: Partial<ConvParams>): {
      on: boolean; p: ConvParams; ms: number; size: { w: number; h: number } | null;
      pane: string; panel: boolean; canUndo: boolean;
    };
    reset(): {
      on: boolean; p: ConvParams; ms: number; size: { w: number; h: number } | null;
      pane: string; panel: boolean; canUndo: boolean;
    };
    open(): Promise<{
      on: boolean; p: ConvParams; ms: number; size: { w: number; h: number } | null;
      pane: string; panel: boolean; canUndo: boolean;
    }>;
    /** 导出链里会带的那条 op（中性 → null）。判「中性时不进链」用 */
    op(): { kind: 'conv'; p: ConvParams } | null;
    /** 纯函数出口：拿自带的小图跑一遍 applyConv（与产品同一个函数） */
    probe(rgba: number[], w: number, h: number, p: Partial<ConvParams>): { data: number[]; passes: string[] };
  };
  /** F8 扫描驱动。与 tone 同一套原则：只读面板读数，不造鼠标事件；
   *  但预览要等 worker 回来，所以 set() 之后是**同步 flush**（不等 120ms 去抖）。 */
  scan: {
    open(): Promise<{ active: boolean; on: boolean; p: ScanParams | null; preset: string; stats: ScanStats | null; preview: Size | null }>;
    close(): unknown;
    active(): boolean;
    state(): { active: boolean; on: boolean; p: ScanParams | null; preset: string; stats: ScanStats | null; preview: Size | null };
    set(p: Partial<ScanParams> | null): Promise<{ active: boolean; on: boolean; p: ScanParams | null; preset: string; stats: ScanStats | null; preview: Size | null }>;
    preset(id: string): Promise<{ active: boolean; on: boolean; p: ScanParams | null; preset: string; stats: ScanStats | null; preview: Size | null }>;
    reset(): Promise<{ active: boolean; on: boolean; p: ScanParams | null; preset: string; stats: ScanStats | null; preview: Size | null }>;
    settle(): Promise<boolean>;
    cancel(): unknown;
    pixels(): string | null;
    refreshMs(): Promise<number>;
    exportTo(dest: string, kind: 'image' | 'pdf'): Promise<ExportResult | null>;
    cancelExport(): boolean;
    ocr(): Promise<OcrResult | null>;
    /** 面板上「缺语言包怎么办」那条提示的真实现状（读 DOM） */
    ocrHelp(): { shown: boolean; text: string; btn: string };
    /** 重探 OCR 引擎并刷面板（门禁用：换掉 api.ocrProbe 再让面板重认） */
    reprobe(): Promise<void>;
    /** 仅测试：假装引擎不可用（null = 回到真实探测） */
    fakeAvail(v: { ok: boolean; langs?: string; error?: string } | null): void;
    ocrState(): {
      busy: boolean; lines: number; lang: string; text: string;
      avail: { ok: boolean; langs?: string; error?: string } | null;
      local: OcrModelStatus | null; localDl: boolean;
    } | null;
    textBack(): number;
    textBackWith(lines: Array<{ t: string; x: number; y: number; w: number; h: number }>, scale: number): number;
    ops(): string[];
  };
  /** 抠图（F9）驱动：坐标是图像像素，不换算 view —— 少一份几何就少一类错 */
  matte: {
    open(): Promise<MatteState | null>;
    close(): MatteState | null;
    state(): MatteState | null;
    set(o: {
      tool?: string;
      /** 选区工具：'wand'/'lasso'/'none'（R2 抠图 3/4）。与 tool 并存是为了让老脚本还能跑 */
      sel?: string | null;
      /** 动作：'brush'/'erase' */
      act?: string;
      radius?: number; tol?: number; feather?: number; bg?: string;
    }): MatteState | null;
    stroke(pts: Array<[number, number]>, mode?: 'add' | 'erase'): MatteState | null;
    /** 走**面板那条路**（down → move×N → up）的一次拖动，坐标是图像像素。
        专为「一笔拖动在撤销栈里只该是 1 步」这条判据 —— stroke() 是一次调用，
        它天生就只压 1 步，证明不了拖动路径没按 move 记账。 */
    drag(pts: Array<[number, number]>): MatteState | null;
    wand(x: number, y: number, invert?: boolean): MatteState | null;
    lasso(pts: Array<[number, number]>, mode?: 'add' | 'erase'): MatteState | null;
    /** 点选套索：已经点了几个点（0 = 没有进行中的多边形） */
    lassoPending(): number;
    /** 闭合当前多边形（等价于点回起点 / 双击 / Enter） */
    lassoClose(): boolean;
    invert(): MatteState | null;
    reset(): MatteState | null;
    /** 撤销 / 重做一步。返回**操作后**的读数（含 undo/redo 步数），栈空时原样返回 */
    undo(): MatteState | null;
    redo(): MatteState | null;
    /** 「取消」：把蒙版整份丢掉（与「完成」相对） */
    cancel(): MatteState | null;
    /** 预览画布的 PNG dataURL（门禁比「导出 vs 预览」用；尺寸是编辑分辨率） */
    preview(): string | null;
    save(dest: string): Promise<ExportResult | null>;
    ops(): string[];
  };
  /** AI 抠图（P1-30②）：门禁读它，不读 DOM。
   *  status —— 四验结果（主进程算的，不是页面猜的）；
   *  ui —— 三个按钮的可见性（「没验过不许显示 AI 入口」这条只能这么判）；
   *  download / run —— 走产品同一条路（同一个 IPC、同一个 adopt）。 */
  ai: {
    status(): Promise<AiStatus>;
    ui(): { ai: boolean; download: boolean; open: boolean; msg: string; msgWarn: boolean };
    download(): Promise<{ ok: boolean; kind?: string; err?: string; done?: string[] }>;
    cancel(): Promise<{ ok: boolean }>;
    /** 算一张并把蒙版装进文档；返回耗时与覆盖率。失败时 err 是给判据看的原因 */
    run(): Promise<{ ok: boolean; ms?: number; coverage?: number; err?: string; mask?: { w: number; h: number }; ridge?: { med: number; frac: number } }>;
  };
  /** 动图（P1-01）：门禁读它，不读 DOM。全部走产品同一条路 ——
   *  open 就是真的打开一张图，toggle 就是按 K 键调的那个函数。 */
  anim: {
    state(): AnimState;
    /** 打开并等解码落地（动图整包解码是异步的，盲等固定毫秒会随机器快慢漂） */
    open(p: string, ms?: number): Promise<AnimState>;
    toggle(): boolean;
    seek(i: number): AnimState;
    /** 画面当前是否由动图帧占着（编辑态会退回首帧 → false） */
    onAir(): boolean;
    /** 动图帧自身某个点（相对中心，位图像素）的 RGBA，含 alpha；没有在播返回 null */
    alphaAt(dx?: number, dy?: number): number[] | null;
    /** 画布上某个点（相对中心，设备像素）的 RGBA。验「这一帧真的画上去了」 */
    pixel(dx?: number, dy?: number): number[] | null;
  };
  /** 导出面板（F10）的对外读数：门禁读它，不读 DOM */
  exportD: {
    open(): Promise<OutState | null>;
    /** 走**用户那条路**打开面板（打开那一刻定对象、单张也给输出目录）；only 可指定这一批 */
    openFor(only?: string[]): OutState | null;
    /** 指定输出目录（探针不弹系统目录框） */
    setDest(d: string): string;
    /** 切通用/微调（探针用，与面板按钮同一条路） */
    setScope(s: OutScope): OutState | null;
    scope(): OutScope | null;
    /** 按每张快照分好的组（探针核对「微调只影响勾选的那几张」） */
    groups(): Array<{ set: OutSet; paths: string[] }>;
    /** 这次导出的名字计划（stem；null = 按原名） */
    stems(): Array<string | undefined>;
    /** 这一批是否全部最终为 PDF（>=2 张），页序/名称行是否出现 */
    pdfBatch(): boolean;
    /** 多页 PDF 是否成立（>=2 张且都选 PDF，且页序不是每张） */
    multiPdf(): boolean;
    /** 这一批里最终是 PDF 的张数 */
    pdfCount(): number;
    /** 读/写 PDF 页序（workbench / name / each） */
    pdfOrder(o?: 'workbench' | 'name' | 'each'): 'workbench' | 'name' | 'each' | null;
    /** 读/写合并 PDF 的名称（不含 .pdf；空串 = 默认第一张） */
    pdfName(v?: string): string;
    close(): OutState | null;
    state(): OutState | null;
    /** 改设置并**立刻**重算一次估算（不等去抖），返回读数 */
    set(p: Partial<OutSet>): Promise<OutState | null>;
    /** 直接写到 dest（跳过系统对话框）。格式由扩展名决定 */
    save(dest: string): Promise<ExportResult | null>;
    /** 按当前设置批量导出（与按钮同一条路），返回计数；选印刷规格时另带 dpi 汇总 */
    batch(): Promise<{ ok: number; fail: number; total: number; mm?: BatchMm } | null>;
    /** 上次批量的并发读数：并发度 / 同时在飞的最大张数 / 逐张耗时 / 进度序列 */
    info(): { conc: number; maxInFlight: number; perMs: number[]; totalMs: number; plans: number; progress: number[] };
    /** 改并发度（0 = 回到默认 2）。只给探针量「串行 vs 2 路」 */
    conc(n: number): number;
    ops(): string[];
  };
  /** F10 导出（最小版）：把「源 + 几何链」交给主进程用 sharp 重放后写盘。
   *  dest 省略 = 真保存（覆盖源文件并清链）；给 dest = 只写那个文件，不动状态 */
  save(dest?: string): Promise<ExportResult | null>;
  /** 当前几何链（导出要重放的东西）。空数组 = 没有改动可存 */
  ops(): DocOp[];
  /** 切到 fit（只缩小）/ fill（可放大）/ width（按宽度铺满）/ 1:1 */
  setZoom(mode: 'fit' | 'fill' | 'width' | 'actual'): ViewState | null;
  /** 设工具档（F2 之前只记状态，用于验「换图重置工具」） */
  setTool(t: string): string;
  /** 翻页。首尾相接（到边界回绕）；只有一张时 no-op；目标被删会沿同方向跳过 */
  next(): Promise<Timings | null>;
  prev(): Promise<Timings | null>;
  goTo(i: number): Promise<Timings | null>;
  /** 展开/收起胶片条 */
  setFilm(on: boolean): { hidden: boolean; count: number; idx: number };
  /** 翻页是否保持缩放 */
  setLock(on: boolean): boolean;
  /** 100% 平移压测：返回每帧的绘制耗时、帧间隔、真实可移动距离 */
  pan(steps?: number, opts?: { zoom?: number }): Promise<PanResult>;
  /** 把视图钉在指定缩放/位置（门禁做「只差平移」的截图对比） */
  setView(opts: { zoom?: number; tx?: number; ty?: number }): ViewState | null;
  /** 从编辑档读回像素，证明全分辨率像素真的可读（而不是只有 WorkingSet 增量）。
   *  worker 档是异步的（要跨进程取瓦片），所以统一返回 Promise。 */
  editProbe(): Promise<{
    ok: boolean; w: number; h: number; kind: string; error?: string;
    samples: Array<{ x: number; y: number; r: number; g: number; b: number; alpha: number }>;
  }>;
  /** 同窗口空转的 rAF 间隔（判断「帧慢」是绘制还是刷新率） */
  rAFProbe(n?: number): Promise<number[]>;
  /** 诊断用：指定缩放与重采样质量做一轮扫描绘制 */
  drawProbe(scale: number, quality: 'low' | 'high', n?: number, smoothing?: boolean): Promise<PanResult>;
  /** 进编辑档。
   *  worker：全分辨率像素放像素进程（默认，退出即归还内存）
   *  bitmap/canvas：渲染进程内驻留位图，仅用于对照实验（F1 前形态）
   */
  enterEdit(kind?: 'worker' | 'bitmap' | 'canvas'): Promise<{ ok: boolean; w: number; h: number; ms: number; kind: string; cached?: boolean; error?: string }>;
  /** 退出编辑档，释放全分辨率资源 */
  exitEdit(): void;
  /** 关闭当前文档（放掉预览位图） */
  close(): void;
  /** 切换全屏（F11 / Esc）；返回切换后的状态 */
  toggleFs(): Promise<boolean>;
  /** 全屏状态：on 是真实窗口状态，bodyClass 是界面是否已收起工具栏 */
  fsState(): { on: boolean; bodyClass: boolean };
  /* ---- 右键菜单（F1 / A3）。门禁不用派发鼠标事件：右键菜单的位置/内容/勾选
     都可以直接读，点到哪一项也不必靠坐标去猜。---- */
  /** 在 (x,y) 弹出当前图的菜单；给 path 则按那个文件（胶片格右键） */
  menu(x?: number, y?: number, path?: string): MenuState;
  /** 菜单当前状态：是否打开、位置、各项标签与可用性 */
  menuState(): MenuState;
  /** 按标签点一项（标签是前缀匹配，例如「在文件夹中显示」）。返回是否点到 */
  menuPick(label: string): boolean;
  closeMenu(): void;
  /** 属性弹窗：open / 标题 / 行（键值对，全部来自主进程） */
  props(): { open: boolean; title: string; rows: Array<[string, string]> } | null;
  /** 切换主题（写设置 + 换窗口底色）。返回生效后的主题名 */
  setTheme(name: string): Promise<string>;
  theme(): string;
  /** 打开一个目录并显示第一张（拖入文件夹 / 选文件夹走同一条路） */
  openDirAt(dir: string): Promise<boolean>;
  /** 拖放落点的统一入口（真实 drop 与门禁共用；返回是否真的打开了东西） */
  dropPaths(paths: string[]): Promise<boolean>;
  /** 提示条当前文案与可见性（不支持格式的告知是否真的出现了） */
  toast(): { text: string; shown: boolean } | null;
  /** 取图像矩形四角的颜色（格式覆盖 / EXIF 八向的像素级判据） */
  cornerProbe(inset?: number): {
    srcW: number; srcH: number; bmpW: number; bmpH: number;
    dw: number; dh: number; inset: number;
    TL: number[]; TR: number[]; BL: number[]; BR: number[];
  } | null;
  /** 画布上任意一点的像素。主题验收用它：图像矩形外的底色必须等于 --stage-a，
   *  只对 CSS 变量做断言证明不了「画布真的换了色」（底色曾经写死在 JS 里）。 */
  canvasPixel(x: number, y: number): number[] | null;
  /** 预取池状态（门禁断言翻页命中用） */
  preStat(): { n: number; paths: string[]; running: boolean };
  /** 胶片条状态（门禁断言虚拟滚动用） */
  /** 文件操作（F2 ⑤）：改名/删除/复制/剪切/粘贴，与菜单走同一条路径 */
  files: {
    rename(from: string, name: string): Promise<FsRename>;
    trash(paths: string[]): Promise<void>;
    copy(paths: string[], destDir: string): Promise<{ paths: string[]; destDir: string }>;
    cut(paths: string[], destDir: string): Promise<{ paths: string[]; destDir: string }>;
    paste(destDir: string): Promise<void>;
    clip(): { paths: string[]; cut: boolean };
    movePick(paths: string[]): Promise<void>;
    setOpenFolder(fn: ((opts: unknown) => Promise<string | null>) | null): void;
    openRename(path: string): boolean;
    input(v: string): void;
    commit(): Promise<boolean>;
    error(): string;
    menu(path?: string): string[];
    /** 批量重命名（F2 补）：模板预览与提交都走面板同一份实现 */
    batchRename: {
      open(paths?: string[]): { ok: boolean; count: number; shown: boolean };
      close(): boolean;
      shown(): boolean;
      tpl(v?: string): string;
      nums(start?: number, pad?: number): { start: number; pad: number };
      plan(): { blocked: boolean; ops: BatchOp[] };
      rows(): { total: number; bad: number; err: string; okDisabled: boolean; okLabel: string };
      /** 按格填：读写第 i 格（写走真实 input 事件，测得到「事件接没接上」） */
      cell(i: number, v?: string): string;
      /** 手改过的行数 */
      pinned(): number;
      /** 这一行「最终会叫什么」：输入框空着就用 placeholder（模板算出的名字） */
      cellShown(i: number): string;
      commit(): Promise<boolean>;
      /** 主进程回执（P1-75 的诊断口）：改了几张、失败原因。只在门禁/调试里读 */
      last(): { pairs: number; done: number; failed: string[]; at: number } | null;
    };
    rotateMany: {
      open(paths?: string[]): { ok: boolean; count: number; shown: boolean };
      close(): boolean;
      shown(): boolean;
      angle(v?: number): number;
      bg(v?: string): string;
      rows(): { total: number; skip: number; err: string; okDisabled: boolean; okLabel: string };
      commit(): Promise<boolean>;
    };
  };
  /** 多页 PDF（F10 补）：显式 dest，不弹系统对话框 */
  pdf: {
    multi(paths: string[], dest: string, quality?: number): Promise<{
      ok: boolean; pages?: number; bytes?: number; canceled?: boolean;
      failed?: Array<{ path: string; error: string }>; error?: string;
    }>;
  };
  filmStat(): {
    n: number; idx: number; start: number; end: number;
    nodes: number; hidden: boolean; imgs: number; bad: number; visible: number;
    scanAt: number; buildAt: number; thumbAt: number; firstThumbAt: number;
    thumbTimes: Array<{ ms: number; hit: boolean }>;
  };  /** 空态/刷新之后的自查：清单、位图、两个视图的目录各是什么（见 diag 实现处的注释） */
  diag(): { gridMode: boolean; dir: string; gridDir: string; files: string[]; idx: number; cur: string; lastPath: string; stateNull: boolean };
  /* ---- 网格与选择（F2 ③④）。两件事分开挂：
     grid 只管「布局与 DOM」，sel 只管「模型与动作」——
     合在一起的话，S25「DOM 与模型一致」就只能自己跟自己比。 ---- */
  grid: {
    open(dir: string): Promise<GridStat>;
    close(): boolean;
    stat(): GridStat;
    /** DOM 里 .sel 的序号（升序）；模型见 sel.state() */
    selDom(): number[];
    /** 滚到第 i 项（门禁验「滚动后仍然只渲染可视行」） */
    scroll(i: number): void;
    /** 重扫当前目录（门禁验「外部增删改后自己刷新」；也可手动触发） */
    refresh(opts?: { changed?: string[]; selectPath?: string }): Promise<GridStat>;
    /** 第 i 项（门禁量缩略图往返用；没有就是 null） */
    file(i: number): { path: string; name: string } | null;
    /** 第 i 项（门禁量缩略图往返用；没有就是 null） */
    file(i: number): { path: string; name: string } | null;
    /** 磁贴尺寸档（104/132/168/208）：验「切档之后 DOM 也真的变了」 */
    tile(px: number): number;
    /** 摆到某个滚动位置，返回实际落到的像素（R2 通用 6 位置记忆） */
    setScrollTop(top: number): number;
    /** 走真实的 Enter 键那条路打开当前选中项（= 双击打开） */
    openLead(): boolean;
  };
  /** 工作台（F9）：合并之后它就是「树 + 网格」，开/关一律走 setLibOpen */
  lib: {
    open(): Promise<{ roots: number; files: number; selected: string }>;
    close(): Promise<{ roots: number; files: number; selected: string }>;
    pick(path: string): Promise<{ grid: boolean; n: number }>;
    /** 走「添加文件夹」那条真实路径（对话框 → addFolders）：空目录只有这条路能进树 */
    add(paths: string[]): Promise<number>;
    /** 走「添加文件夹」按钮对话框回来之后的同一段（传 paths 跳过系统对话框）。 */
    addKeep(paths: string[]): Promise<{ roots: number; files: number; selected: string }>;
    /** 当前上下文（folder=文件夹图片 / image=图片）与左栏总标题 */
    mode(): 'folder' | 'image';
    label(): string;
    /** 整体替换工作台（打开图片/打开文件夹的语义） */
    replace(paths: string[], mode: 'folder' | 'image'): Promise<number>;
    /** 按 settings.folders 重读根列表（判据清理用：refresh 只重扫已加载的根） */
    reload(): Promise<{ roots: number; files: number; selected: string }>;
    refresh(): Promise<{ roots: number; files: number; selected: string }>;
    stat(): { roots: number; files: number; selected: string };
    /** 当前蓝标的源文件 / 手动重算一次 */
    active(): string[];
    syncCurrent(): string[];
    files(path?: string): number;
    /** 树里有没有这个节点（R2 通用 12：重新打开父文件夹之后子目录要回来） */
    has(path: string): boolean;
    /** 从工作台移除一个节点（子目录 = 进 hidden 集合） */
    drop(path: string): Promise<{ roots: number; files: number; selected: string }>;
    /** 搜索（2026-12-06）：把关键词交给网格，返回过滤后的统计。
     *  n = 命中数、total = 过滤前、folders = 命中项涉及几个文件夹。 */
    search(q: string): Promise<{ n: number; total: number; folders: number; query: string; dir: string }>;
  };
  sel: {
    state(): SelState;
    clear(): SelState;
    click(i: number, mod?: { ctrl?: boolean; shift?: boolean }): SelState;
    key(k: SelKey, mod?: { shift?: boolean; cols?: number }): SelState;
    box(from: number, to: number, mod?: { ctrl?: boolean }): SelState;
    context(i: number): SelState;
    all(): SelState;
    invert(): SelState;
  };
  /* ---- 切工具 / 关窗的拦截（R2 通用 23 / 9 / 25）----
     openRaw 不带 bypass：用户点按钮进的就是这几个函数，所以它验的是
     「用户会不会被问」，不是「另写一个函数能不能问」。 */
  guard: {
    /** 当前哪个工具压着没落地（null = 没有） */
    dirty(): 'crop' | 'ps' | null;
    /** 调真实入口；返回「那个工具最后有没有开起来」（用户选取消时为 false） */
    openRaw(id: 'crop' | 'rot' | 'persp' | 'annot' | 'tone' | 'scan' | 'matte'): Promise<boolean>;
    /** 弹窗现场：显示没显示、三颗按钮各写什么 */
    dialog(): { shown: boolean; title: string; save: string; discard: string; cancel: string };
    /** 点弹窗上的一颗按钮（真点击） */
    answer(which: 'save' | 'discard' | 'cancel'): boolean;
    /** 关窗决策（跑完不关窗）：'clean' | 'save' | 'discard' | 'cancel' */
    closeAsk(): Promise<'clean' | 'save' | 'discard' | 'cancel'>;
  };
  /* ---- 编辑内容恢复（F11 第三轮）----
     门禁与探针要能：造一份「有编辑的文档」→ 立刻写一份快照（不等 3 分钟）→
     读回快照核对内容 → 模拟重启（重新 peek）→ 恢复 → 核对状态回来了。
     全部走产品自己的函数，不另写一份序列化。 */
  recover: {
    /** 当前有没有未进文件的编辑（与定时器同一个判断） */
    dirty(): boolean;
    /** 当前编辑状态的摘要（与快照字段一一对应）。判据拿它比「恢复前后是否一致」，
     *  不读 DOM：DOM 只能证明面板画出来了，证明不了状态真的回来了 */
    state(): { src: string; docW: number; docH: number; geo: number; tone: boolean; scan: boolean; scene: number; matte: boolean; rotate: number; rotateMode: string };
    /** 组装一份快照（不写盘） */
    build(): RecoverSnap | null;
    /** 立刻写一份（绕过 3 分钟定时器；写的是产品自己那份路径） */
    write(): Promise<{ ok: boolean; bytes?: number; why?: string } | null>;
    /** 读盘上的快照（与启动时同一个入口，含「源文件不在就作废」） */
    peek(): Promise<{ ok: boolean; snap?: RecoverSnap; why?: string; bad?: boolean; dropped?: boolean } | null>;
    /** 提示条：有没有显示、写的什么 */
    bar(): { shown: boolean; text: string };
    /** 走「启动时问一句」那条路（把盘上的快照读成待恢复），返回提示条状态 */
    arm(): Promise<{ shown: boolean; text: string }>;
    /** 走按钮那条路（不造假点击，直接调同一个处理函数） */
    restore(): Promise<boolean>;
    discard(): Promise<void>;
    /** 定时器间隔（毫秒）。判据要能确认它真是 3 分钟，而不是「看起来像」 */
    interval(): number;
    timerOn(): boolean;
  };
}

export interface ViewState {
  srcW: number;
  srcH: number;
  bmpW: number;
  bmpH: number;
  /** 设备像素 / 位图像素 */
  scale: number;
  fitScale: number;
  /**
   * fit  = 适应窗口（只缩小，不放大，默认）
   * fill = 填满窗口（显式动作，可放大）
   * actual = 位图 1:1（预览档的 100%，不是源图 100%）
   * free = 滚轮/拖拽后的自由态
   */
  mode: 'fit' | 'fill' | 'width' | 'actual' | 'free';
  /** 相对源图：100% 表示 1 源像素 = 1 设备像素 */
  percent: number;
  /**
   * actual 档到底踩在什么上：
   *  src     = 真的 1 源像素对 1 设备像素（位图已是全分辨率）
   *  preview = 只是位图 1:1，位图被降采样过，percent 必然 < 100
   * 有了这个字段，「100%」就无法靠改 applyActual() 伪装：percent 100 必须伴随 'src'。
   */
  oneToOne: 'src' | 'preview';
  /** 同目录是否扫到了图片列表（胶片条据此显示/隐藏） */
  hasList: boolean;
  /** 胶片条里的位置（0 基）与总数；没有列表时 index = -1 */
  index: number;
  count: number;
  /** 当前工具（浏览档恒为 'browse'；F2 接工具后由 setTool 改） */
  tool: string;
  /** 翻页时是否保持缩放（「锁定」模式） */
  lock: boolean;
}

/** 同目录扫描出来的一条：字段与主进程 listImages 一致 */
export interface FilmFile {
  path: string;
  name: string;
  size: number;
  mtime: number;
  ext: string;
}

export interface PanResult {
  steps: number;
  /** 每帧 drawImage 的耗时（ms） */
  draw: number[];
  /** 相邻 rAF 的间隔（ms） */
  frame: number[];
  /** 本次实际可移动的设备像素；任一维为 0 就说明那一维动不了 */
  spanX: number;
  spanY: number;
  /** span 是否 >0。为 false 时 draw/frame 数字没有平移意义，调用方必须判红 */
  moved: boolean;
  /** 每帧的 tx，用来证明每帧画的不是同一块区域 */
  txs: number[];
  error?: string;
}

export interface MenuState {
  open: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
  /** 整块是否都在视口内。贴右下角弹出时不该有一半在窗外 */
  inside: boolean;
  /** 菜单针对哪个文件（空字符串 = 没有可操作的对象） */
  path: string;
  theme: string;
  /** row = 属于横排图标组（R9 第 17 条）。顺序与屏幕一致：横排成员按左→右排在最前 */
  items: Array<{ label: string; disabled: boolean; checked: boolean; sep: boolean; head: boolean; row?: boolean }>;
}

const api = window.api;
const $ = (id: string) => document.getElementById(id) as HTMLElement;
const cv = $('cv') as HTMLCanvasElement;
const ctx = cv.getContext('2d', { alpha: false })!;

/* ---------------- 虚拟网格（F2 ③） ----------------
 * 网格与单张浏览共用同一个窗口、同一份清单（打开网格时切 #stage ↔ #grid），
 * 所以「选中 3 张 → 双击其中一张」之后，胶片条里的位置就是同一份索引。
 */
let gridMode = false;
let gridView!: Grid;

/* 工作台位置记忆（2026-12-05 R2 通用 6）。
 *
 * 用户报的是「在工作台往下翻到第 200 张，点开看完全屏，返回工作台又回到第一行」。
 * 只存内存，关掉软件就忘 —— 与通用 8「不记忆工作台」不冲突：
 * 8 说的是跨进程别记着上次的树，这里说的是同一次会话里「出去一趟再回来」。
 *
 * 记的是「目录 + 滚动位置 + 选择」。目录对不上就不用（用户从别的入口进了工作台）。
 */
let wbMemo: { dir: string; top: number; sel: SelState; q: string } | null = null;
/* 收起工作台时要落到的图。离开网格那一帧从网格选中项取，
   不能等 gridView.close() 之后 —— 那时清单与选择都被清了。 */
let pendingGridLead = '';

/* （2026-12-05）胶片条下线后「进网格前是否展开」这件事不再需要记录，变量已删。 */

/** 把多选开关状态同步到按钮和网格（R57 第 8 条）。 */
function syncGridMultiUi(): void {
  const b = document.getElementById('gMulti') as HTMLButtonElement | null;
  if (b) b.setAttribute('aria-pressed', gridMultiOn ? 'true' : 'false');
  gridView.setMultiSelect(gridMultiOn);
}
/** 离开网格/工作台时把多选开关复位，避免下次进来还误带着 Ctrl 状态。 */
function resetGridMulti(): void {
  if (!gridMultiOn) return;
  gridMultiOn = false;
  syncGridMultiUi();
}

function setGridMode(on: boolean): void {
  if (on === gridMode) return;
  /* 离开网格之前记下选中项，收起工作台时单张要落到同一张。 */
  if (!on) {
    resetGridMulti();
    const st = gridView.sel.state();
    const lead = st.lead;
    const f = st.set.length && lead !== null && lead >= 0 ? gridView.file(lead) : null;
    pendingGridLead = f ? f.path : '';
  } else {
    pendingGridLead = '';
  }
  gridMode = on;
  $('grid').hidden = !on;
  $('stage').hidden = on;
  document.body.classList.toggle('gridmode', on);
  /* P1-04：把「单张里正在看的那张」告诉网格。网格只认路径 —— 下标会随筛选/
     排序变，而用户认的是「我刚刚看的那张」。退出时不传 null：留着，
     下次进来重新喂一次（清单可能已经换过）。 */
  if (on) gridView.setCurrent(currentPath());
  /* 离开单张浏览（进工作台）时把胶片条收起，且不留「下次自动展开」的偏好。
     编辑态的临时开关也一并清掉，回来时按默认关闭。 */
  if (on) filmPref = false;
  /* 胶片条（P1-03，2026-12-06 重新上线）：工作台里**永远不出现** —— 它自己就是
     缩略图墙，底下再挂一条同样的带子只是重复。退出网格时按偏好还原（单张默认开）。 */
  applyFilm();
  /* 回单张浏览时把网格状态放掉：不释放的话，下次开另一个目录，
     selDom() 还能读到上一个目录的格子（DOM 里没清干净的那种「幽灵选中」）。 */
  if (!on) {
    gridView.close();
    hideGridEmpty();
    /* 退出工作台连搜索词一起清：下一次进来应该看到整个文件夹，
       而不是上次留在框里的关键词把新清单筛成空 —— openList/close 只清网格内部那份，
       输入框归这里管。 */
    gQuery = '';
    syncFindUi();
  }
  updateGridStatus();
  /* 两个方向的切换都要把状态栏另一套口径补回来：进网格时 updateGridStatus 清掉了
     尺寸/体积/路径，回单张时只有 updateStatus 会重新写它们（否则底栏空一片，
     要等下一次换图才恢复）。 */
  updateStatus();
  updateEmpty();
  /* 网格与画布互斥：画布隐藏再回来时尺寸可能变过，fit 要重算 */
  if (!on) fitCanvas();
  updateZoomLabel();
}

/** 网格操作条的空白态：一个没有图的目录，图片区要说出「为什么这里是空的」。
 *  三种空法，文案必须分开：还没加文件夹 / 这个目录没有图 / 扫描失败。
 *  同一句「没有图片」会让第一种人去找「添加」按钮，第三种人以为目录真的是空的。 */
function showGridEmpty(node: LibNode | null, why?: string, hintText?: string): void {
  const box = $('gridEmpty');
  const t = $('gridEmptyTitle');
  if (!box || !t) return;
  const hint = box.querySelector('.ge-h') as HTMLElement | null;
  if (!libView.roots().length) {
    t.textContent = '还没有打开文件夹';
    if (hint) hint.innerHTML = '点左栏标题栏的 <b>+</b> 添加一个文件夹，或者按 Ctrl+Shift+O 打开目录。';
  } else if (why) {
    t.textContent = why;
    if (hint) hint.textContent = hintText || '换个文件夹，或者点 ⟳ 重新扫描。';
  } else {
    t.textContent = node ? `「${node.name}」里没有图片` : '工作台里还没有图片';
    if (hint) hint.textContent = hintText || '子文件夹里也没有图片。换个文件夹，或者把图片拖进来。';
  }
  box.hidden = false;
}

function hideGridEmpty(): void {
  const box = $('gridEmpty');
  if (box) box.hidden = true;
}

/* ---------------- 工作台搜索（2026-12-06） ----------------
 *
 * 用户的原话是「直接把搜索实现，排序就定个规则：按照文件夹的顺序显示，
 * 文件夹和文件夹里的图片不要混了」。所以：
 *   · 搜索 = 一个框，筛「当前这批图」（树上选中的节点，含子文件夹），不提供排序菜单；
 *   · 排序 = 一条写死的规则，在 shared/order.ts 的 groupByFolder 里，
 *     网格自己不排（它按收到的顺序铺）。
 *
 * 为什么搜的是「已经铺进网格的那份清单」而不是磁盘：
 *   工作台的清单是 dirTree 一次扫出来的，重扫一个 2000 张的目录要 90ms 起，
 *   而用户是逐字母输入的。代价是范围 = 当前节点 —— 这条边界必须写在占位文案里
 *   （「在『XX』中搜索」），否则用户会以为 Ctrl+F 搜的是整个硬盘。
 */
let gQuery = '';
let gFindTimer = 0;

const gSearchEl = (): HTMLInputElement | null => $('gSearch') as HTMLInputElement | null;

/** 输入框、清除按钮、占位文案与状态对齐。**不**触发过滤（那是 setFind 的事） */
function syncFindUi(): void {
  const inp = gSearchEl();
  if (inp) {
    if (inp.value !== gQuery) inp.value = gQuery;
    const node = libView.nodeAt(libView.selected());
    /* 没有选中节点时，占位文案跟着「怎么打开的」走 —— 图片 / 文件夹图片 */
    inp.placeholder = node ? `在「${node.name}」中搜索` : `在「${libView.label()}」中搜索`;
  }
  const clr = $('gSearchClear') as HTMLButtonElement | null;
  if (clr) clr.hidden = !gQuery;
}

/**
 * 应用搜索词。`q` 是输入框里的原文；网格内部会归一（小写 + 空格断词）。
 *
 * 空结果**不关网格**：关掉会把用户弹回一张不相干的大图，而他正在找东西。
 * 改成在工作区里给一句「没有找到「xxx」」+ 怎么退出（Esc 清空）。
 */
async function setFind(q: string): Promise<void> {
  gQuery = q;
  syncFindUi();
  if (!gridMode) return;
  await gridView.setQuery(q);
  updateGridStatus();
  syncFindPanel();
}

/** 搜索结果为空时的那块提示。搜索、刷新、回到工作台三条路都会经过它，
 *  否则「筛成 0 张」这个状态在刷新之后就变成一片纯底色了。
 *  注意 total === 0 时**什么都不做**：那是「这个文件夹本来就没图」，
 *  提示由 showLibraryFiles 写成「『X』里没有图片」，这里 hide 掉它就成了纯底色。 */
function syncFindPanel(): void {
  if (!gridMode) return;
  const st = gridView.stat();
  if (st.total <= 0) return;
  const w = gQuery.trim();
  if (st.n === 0) {
    showGridEmpty(null, w ? `没有找到「${w}」` : '没有可显示的图片',
      w ? '换个关键词；按 Esc 清空搜索。' : '清空搜索看看。');
  } else {
    hideGridEmpty();
  }
}

/**
 * P2-16：`#stIndex` 只留一个写入口。
 *
 * 以前 `updateStatus()` 写「第 N / M 张」、`updateGridStatus()` 写「已选 N」，
 * 两个函数在切视图的那一帧都会跑（setGridMode 先调后者再调前者），
 * DOM 里最终显示哪句取决于执行顺序 —— 表现是切过去偶尔闪一下错的文案。
 * 现在按 gridMode 在这个函数里分派，两处都只调它。
 *
 * P2-15 顺手并进来：`#stMode` 只在工作台显示。单张时的「预览」两个字
 * 没有任何信息量（不是工作台就是预览），却一直占着状态栏最左边。
 */
function syncIndexLabel(): void {
  const el = $('stIndex');
  const mode = $('stMode');
  if (gridMode) {
    const k = gridView.sel.state().set.length;
    if (el) el.textContent = k ? `已选 ${k}` : '';
    if (mode) { mode.hidden = false; mode.textContent = '工作台'; }
  } else {
    if (el) el.textContent = files.length && idx >= 0 && !failName ? `第 ${idx + 1} / ${files.length} 张` : '';
    if (mode) mode.hidden = true;
  }
}

/** 状态栏 + 网格操作条。两处读的是同一份状态：
 *  顶栏右侧「12 张 · 目录名」告诉用户「我在哪」，操作条告诉用户「能对这批做什么」。 */
function updateGridStatus(): void {
  if (!gridMode) {
    syncIndexLabel();
    const gi = $('gridInfo');
    if (gi) gi.hidden = true;
    /* 「已选 N 张」跟着工作台走：回到单张浏览时它必须消失，
       否则顶栏会留着一个「已选 3 张」而用户眼前只有一张图。 */
    const bs = $('barSel');
    if (bs) { bs.hidden = true; bs.textContent = ''; }
    return;
  }
  const st = gridView.stat();
  /* 搜索时这一格是「匹配 3 张 / 共 56 张」：只说「匹配 3 张」的话，
     用户不知道是库里就 3 张，还是筛掉了 53 张 —— 这正是「明明有图却看不到」的误会。 */
  $('phase').textContent = st.query
    ? `匹配 ${st.n} 张 / 共 ${st.total} 张`
    : (st.n ? `全部 ${st.n} 张` : '网格');
  syncIndexLabel();
  /* 工作台只有「库 / 张数 / 已选」三件事（R3）：尺寸、体积、路径都属于某一张具体的图，
     而这里没有「当前这一张」。翻页胶囊在工作台不成立（网格没有「上一张」）。 */
  $('stSize').textContent = '';
  $('stWin').textContent = '';
  $('stBytes').textContent = '';
  $('stPath').textContent = '';
  $('stPage').textContent = '';
  const pg = $('pager');
  if (pg) pg.hidden = true;

  /* 操作条左段「图片库 · N 张」已删（2026-12-05 用户反馈）：
     张数在状态栏的 #phase 里已经有，节点名在左侧的模式标签里 ——
     同一行之隔重复两遍，还把中间六颗按钮挤成竖排。 */
  const selEl = $('gSel');
  const k = gridView.sel.state().set.length;
  const note = k && gridOpNote ? `（${gridOpNote}）` : '';
  /* 「已选 N 张」现在显示在顶栏（R9 用户要求），紧挨「打开 / 工作台」。
     #gSel 留在原处只为兼容旧脚本，文本照写、不显示。
     R57 第 4 条：操作状态跟在张数后的括号里（已复制 / 已剪切 / 已粘贴）。 */
  if (selEl) selEl.textContent = k ? `已选 ${k} 张${note}` : '';
  const barSel = $('barSel');
  if (barSel) {
    barSel.textContent = k ? `已选 ${k} 张${note}` : '';
    barSel.hidden = !k;
    barSel.title = k ? `已选中 ${k} 张图片${note}` : '';
  }

  /* 按钮可用性：没有选中项时「重命名/删除/复制/剪切」点下去只能弹一句提示，
     灰掉更省事；「粘贴」看剪贴板。和右键菜单的 disabled 判据保持一致。 */
  const has = k > 0;
  const set = (id: string, on: boolean): void => {
    const b = document.getElementById(id) as HTMLButtonElement | null;
    if (b) b.disabled = !on;
  };
  set('gCopy', has); set('gCut', has); set('gDel', has);
  /* 第 2 条：重命名多选时也要能用 —— 入口早就打通了（`gRen` 的 click 里
     k>1 走 openBatchRename），卡住的是这条可用性规则写成了 `one`，
     按钮是灰的，用户根本点不到那条已经写好的分支。 */
  set('gRen', has);
  set('gAll', st.n > 0);
  set('gPaste', !!clip.paths.length && !!gridPasteDir());

  /* 顶栏右侧「12 张 · 目录名」不再显形（R3）：张数在状态栏、目录在左树选中行。
     文案照旧写 —— 「我在哪」的另一个出口（读屏、排障脚本、门禁 ui/lib-grid-info）
     都在读它；删掉这行写入会连带把那些断言弄红。 */
  const gi = $('gridInfo');
  if (gi) {
    const base = (st.dir || '').replace(/^.*[\\/]/, '');
    gi.textContent = st.n ? `${st.n} 张${base ? ' · ' + base : ''}` : (base || '网格');
    gi.title = st.dir || '';
  }
}

/* ---------------- 缩略图尺寸档（R9 折叠成一颗按钮） ---------------- */

/** 四档的中文名。数组顺序与 grid.ts 的 TILE_SIZES 一一对应 */
const TILE_NAMES = ['小', '中', '大', '超大'];
/** 当前档位。grid 内部也有一份，但它没有对外暴露 getter；
 *  这里记一份只为「按钮上显示当前是哪一档」，两处都只在 applyTile 里改。 */
let tilePx: number = TILE_DEFAULT;

/** 改档位的唯一入口：网格、隐藏的四颗按钮、下拉菜单都走它。
 *  分三处各写一遍的话，迟早出现「按钮写着重、网格已经改了大」。 */
function applyTile(px: number): void {
  tilePx = px;
  gridView.setTile(px);
  const i = TILE_SIZES.indexOf(px as (typeof TILE_SIZES)[number]);
  const lbl = $('gSizeLbl');
  if (lbl) lbl.textContent = TILE_NAMES[i] || String(px);
  for (const x of Array.from(document.querySelectorAll('#gSizes button'))) {
    const on = Number((x as HTMLElement).dataset.tile) === px;
    x.classList.toggle('on', on);
    x.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  updateGridStatus();
}

/** 「中 ▾」的下拉：四选一，当前档带 ✓。位置贴着按钮正下方、右对齐 ——
 *  它离窗口右边只有几十像素，左对齐会伸出去。 */
function openSizeMenu(): MenuState {
  const btn = $('gSizeBtn');
  const r = btn.getBoundingClientRect();
  const st = renderMenu(TILE_SIZES.map((px, i) => ({
    label: `${TILE_NAMES[i]}（${px}px）`,
    radio: true,
    checked: px === tilePx,
    act: () => { applyTile(px); }
  })), Math.max(8, Math.round(r.right - 168)), Math.round(r.bottom + 4));
  menuAnchor = () => {
    const b = btn.getBoundingClientRect();
    return { x: Math.max(8, Math.round(b.right - 168)), y: Math.round(b.bottom + 4) };
  };
  menuOpener = btn;
  btn.setAttribute('aria-expanded', 'true');
  return st;
}

/** 网格里「粘贴」的目标目录：只认左栏当前选中的真实节点。
 *  口径修正：没有选中节点时不再退回第一个根，菜单与工具栏都不提供粘贴。 */
function gridPasteDir(): string {
  return libView.selected();
}

/* ---------------- 聚焦（R9 第 8 条） ---------------- */

/** 这张图在网格当前清单里的第几格；不在就是 -1 */
function findInGrid(p: string): number {
  const n = gridView.stat().n;
  for (let i = 0; i < n; i += 1) {
    const f = gridView.file(i);
    if (f && samePath(f.path, p)) return i;
  }
  return -1;
}

/** 等网格里出现 p（换节点是异步的：openList 要等一帧才铺完 DOM） */
async function waitInGrid(p: string, ms = 800): Promise<number> {
  const t0 = performance.now();
  for (;;) {
    const at = findInGrid(p);
    if (at >= 0) return at;
    if (performance.now() - t0 > ms) return -1;
    await new Promise<void>((r) => { setTimeout(r, 40); });
  }
}

/**
 * 「聚焦」：把正在单张浏览的那张，在工作台里滚到眼前并选中。
 *
 * 用户的原话是「在 2000 张里找刚才看的那张，太费眼」。所以这里要做三件事，
 * 少一件这个按钮就白给：
 *   1. 滚到它（scrollTo 会把它摆进视口）；
 *   2. 选中它（否则用户看到一片缩略图，不知道哪张是他要找的）；
 *   3. 闪一下（选中框和隔壁的「当前」标记在一屏五十格里都不够醒目）。
 *
 * 当前节点里没有它时（工作台停在别的文件夹），先切到「全部文件夹」再找 ——
 * 用户点这个按钮的意思是「帮我找到」，不是「告诉我它不在这个文件夹」。
 */
async function focusCurrentInGrid(): Promise<void> {
  const p = currentPath();
  if (!p) { showToast('先在单张里打开一张图，再点聚焦', 2400); return; }
  let at = findInGrid(p);
  if (at < 0) {
    /* 全员清单里有没有它？有就换到「全部文件夹」——libView.select('') 会走
       onPick → showLibraryFiles → gridView.openList，所以之后要等它铺完。 */
    const all = libView.filesFor('');
    if (all.some((f) => samePath(f.path, p))) {
      libView.select('');
      at = await waitInGrid(p);
    }
  }
  if (at < 0) {
    showToast('这张图不在工作台里：先把「' + baseOf(p) + '」所在的文件夹加进来', 3000);
    return;
  }
  gridView.scrollTo(at);
  gridView.sel.click(at);
  gridView.setCurrent(p);
  gridView.flash(at);
  updateGridStatus();
}

/**
 * 进网格（仍然是「看某个目录的全部图片」这条底层通路）。
 *
 * 2026-12-04 合并之后它只给一处用：`__pv.grid.open`（门禁与探针的接缝）。
 * 面向用户的入口是 `setLibOpen(true)`，它进来之后自动落到网格。**顶栏已经没有
 * 单独的网格按钮** ——
 * 用户要求「网格和工作台合并，取消单独的网格选项，选择工作台后自动进入网格」，
 * 所以面向用户的那一条是 `setLibOpen(true)`，它进来之后自动落到网格。
 */
async function openGridAt(dir: string): Promise<GridStat | null> {
  if (!dir) return null;
  setGridMode(true);
  const st = await gridView.open(dir);
  updateGridStatus();
  if (st.error) showToast(`网格打不开：${st.error}`);
  return st;
}

gridView = createGrid({
  scroll: $('gridScroll'),
  space: $('gridSpace'),
  rows: $('gridRows'),
  marquee: $('gridBox'),
  api: {
    scanDir: (d) => (api.scanDir ? api.scanDir(d) : Promise.resolve(null)),
    thumbGet: (p) => (api.thumbGet ? api.thumbGet(p) : Promise.resolve(null))
  },
  hooks: {
    /* 双击/Enter：回到单张浏览，并把**网格这份清单**交给胶片条与翻页。
       不重新扫目录：重扫会让刚选中的位置漂（文件没动，但排序可能因为
       mtime 精度或外部写入变了），用户双击第 87 张却打开第 86 张。 */
    onOpen: (i) => {
      const f = gridView.file(i);
      if (!f) return;
      const list = gridView.all();
      const d = gridView.stat().dir;
      /* 走之前把「滚到哪、选了谁」记下来（通用 6）：必须在 setGridMode(false) 之前读，
         那之后 gridView.close() 会把清单与选择一起清掉。 */
      wbMemo = { dir: d, top: gridView.scrollTop(), sel: gridView.sel.state(), q: gQuery };
      setGridMode(false);
      /* 打开单张 = 离开工作台（用户要求）。放在 setGridMode(false) 之后：
         它已经把网格关掉了，这里只收左栏，不再触发第二次退网格。 */
      leaveWorkbenchForSingle();
      files = list;
      scanDirPath = d;
      idx = i;
      void open(f.path, { why: 'grid' }).then(updateZoomLabel);
    },
    onContext: (i, x, y) => {
      /* P2-08 的真正堵点在这里（2026-12-07 复核）：以前无论有没有点中缩略图都传 `''`，
         而 openMenuAt 判 explicit 用的是 `path !== undefined` —— `''` 也算「有目标」，
         于是「工作台空白处」永远走文件菜单，menuEntries 里那段工作台菜单是死代码。
         现在空白处传 undefined：刷新 / 添加文件夹 / 从工作台移除 / 全选 / 反选。 */
      const f = i >= 0 ? gridView.file(i) : null;
      /* 第 5 条：空白处右键要先**清掉选择**，再弹空白菜单 —— 资源管理器同款。
         以前不清：右键点空白，那张仍亮着蓝框，菜单里却只有「粘贴/刷新/全选」，
         用户会以为选择还生效（接着按 Delete，删掉的是看不出被选中的那几张）。 */
      if (!f && gridView.sel.state().set.length) {
        gridView.sel.clear();
        updateGridStatus();
        syncLibCurrent();
      }
      openMenuAt(x, y, f ? f.path : undefined);
    },
    onSelect: () => {
      /* 选中项一变，上一次复制/剪切/粘贴的状态就不再对应这批图，先清掉；
         操作函数自己会在选完新一批后写入「已粘贴」等状态。 */
      gridOpNote = '';
      updateGridStatus();
      syncLibCurrent();
    }
  }
});

const dpr = () => Math.min(window.devicePixelRatio || 1, 2);

/* ---------------- 文件夹工作台（F9，2026-12-04） ----------------
 *
 * 3.0 换壳时丢掉的一整块能力：同时打开多个文件夹、父文件夹连子文件夹一起列出来、
 * 按文件夹看、新建/删除文件夹。旧壳（`app/js/library.js` + 主进程的 dir:tree/dir:mkdir）
 * 一直活着，这里把它接回新界面 —— 树的状态与 DOM 在 library.ts，这里只负责
 * 「选中之后把清单交给谁」以及入口按钮。
 *
 * 一条边界：**树里选中什么，看的就只是那棵子树里的图**。
 * 不做「菜单里勾选文件夹当过滤器」那一套 —— 那会变成两套可见状态（树里高亮一个、
 * 清单里混着别的），用户永远对不上自己到底在过滤什么。
 */
let libOpen = false;
let libLoaded = false;

let libView: Library;
libView = createLibrary({
  list: $('libList'),
  empty: $('libEmpty'),
  api: {
    dirTree: (p, opt) => (api.dirTree ? api.dirTree(p, opt) : Promise.resolve(null)),
    mkdir: (parent, name) => (api.mkdir ? api.mkdir(parent, name) : Promise.resolve(null)),
    renameDir: (p, name) => (api.renameDir ? api.renameDir(p, name) : Promise.resolve(null)),
    trash: (paths) => (api.trash ? api.trash(paths) : Promise.resolve(null)),
    moveFiles: (src, dest) => (api.moveFiles ? api.moveFiles(src, dest) : Promise.resolve(null)),
    getLibFolders: () => (api.getLibFolders ? api.getLibFolders() : Promise.resolve([])),
    setLibFolders: (list) => (api.setLibFolders ? api.setLibFolders(list) : Promise.resolve(null)),
    getLibState: () => (api.getLibState ? api.getLibState() : Promise.resolve(null)),
    setLibState: (s) => (api.setLibState ? api.setLibState(s) : Promise.resolve(null))
  },
  hooks: {
    onPick: (list, node) => { void showLibraryFiles(list, node); },
    onNotice: (msg, kind) => showToast(msg, kind === 'err' ? 4200 : 2400),
    onMenu: (node, x, y) => { openLibMenu(node, x, y); },
    /* 底部两个按钮的可用性跟着树的状态走：没有根目录时「新建文件夹」没有落点、
       「在资源管理器」没有目标，点下去只能弹一句「先添加一个文件夹」——
       能置灰的按钮就不该让用户点了才知道。 */
    onState: (s) => {
      const nb = $('libNew') as HTMLButtonElement | null;
      const rb = $('libReveal') as HTMLButtonElement | null;
      if (nb) nb.disabled = s.roots === 0;
      if (rb) rb.disabled = s.roots === 0;
    }
  }
});

/** 把「当前看图」告诉左栏。
 *  工作台里有选中图 → 以选中为准（多选就每个都算）；没有选中 → 回到画面当前那张。
 *  只喂文件路径，文件夹由树自己按「能看见的最底层」反查。 */
function syncLibCurrent(): void {
  if (!libView || !libOpen) return;
  const out: string[] = [];
  if (libOpen && gridMode && gridView) {
    const set = gridView.sel.state().set;
    const all = gridView.all();
    if (set.length) {
      for (const i of set) {
        const f = all[i];
        if (f && f.path) out.push(f.path);
      }
    }
  }
  if (!out.length) {
    const p = currentPath();
    if (p) out.push(p);
  }
  libView.setActiveFiles(out);
}

/* 收起工作台之后，单张必须显示「工作台这份清单里的当前项」。
   当前图已经被移除/改名/移动时，按网格里选中的那张落位；没有选中就第一张；
   清单空了就连画面一起收掉，不能留一张磁盘上已经不在的图。 */
async function syncSingleAfterWorkbench(): Promise<void> {
  if (gridMode) return;
  const pending = pendingGridLead;
  pendingGridLead = '';
  /* 用「屏幕上真正显示的那张」（last），不能用 currentPath()：
     后者在 applySingleListFromLib 之后已经指向新清单里的目标了，会把「还没换图」误判成「已经是它」。 */
  const shown = last ? last.path : '';
  let at = pending ? files.findIndex((f) => samePath(f.path, pending)) : -1;
  if (at < 0 && shown) at = files.findIndex((f) => samePath(f.path, shown));
  if (!files.length) {
    idx = -1;
    if (cur) closeEmpty('工作台里还没有图片');
    updateStatus();
    updateZoomLabel();
    return;
  }
  if (at < 0) at = idx >= 0 && files[idx] ? idx : 0;
  idx = at;
  const target = files[at].path;
  if (!cur || !samePath(shown, target)) {
    const t = await open(target, { why: 'lib-exit' });
    updateZoomLabel();
    if (t.error) closeEmpty('工作台里这张图打不开');
    return;
  }
  updateStatus();
  updateZoomLabel();
}

/** 左栏开合。宽度靠 body.libopen 驱动 CSS 变量（--libly），
 *  和右侧工具面板的 --dock 同一套做法：开一个就必然让位，不靠每个入口记得改宽度。 */
async function setLibOpen(on: boolean): Promise<void> {
  if (on === libOpen) return;
  libOpen = on;
  const box = $('lib');
  box.hidden = !on;
  document.body.classList.toggle('libopen', on);
  const btn = $('libBtn') as HTMLButtonElement;
  btn.classList.toggle('on', on);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  if (on) {
    if (!libLoaded) {
      libLoaded = true;
      /* 2026-12-05 R2 通用 8：**不读盘**，从空态开始。
         紧接着下面的兜底会把「当前正在看的目录」加进来 —— 用户点工作台的意图是
         「把刚才这些图按文件夹摆出来」，而不是恢复上一次的树。 */
      libView.reset();
    }
    /* 2026-12-05 用户报：「双击打开一张图，点工作台是空的；往里拖图也一直空」。
       根因是工作台只认 settings.folders，而「打开一张图」从来没往里记过。
       这里兜底：一个根都没有时，把当前正在看的目录加进去 —— 用户点工作台的意图
       就是「把刚才那些图按文件夹摆出来」，不是看一块空面板。 */
    if (!libView.stat().roots) {
      const dir = scanDirPath || (last && last.path ? dirOfPath(last.path) : '');
      if (dir) await libView.addFolders([dir]);
    }
  }
  /* 收起工作台 = 离开网格，**同步**做：双击一张图时，画布必须当场拿回来。
     放到下面 raf 之后的话，开图的 decode 与 fit 都发生在 `#stage[hidden]` 期间，
     用户在那一帧里看到的是「网格突然消失、图片晚一拍才出现」。 */
  if (!on) setGridMode(false);
  /* 画布与网格的宽度都变了：等一帧让 CSS 生效再重算，否则拿到的是旧宽度 */
  await new Promise<void>((r) => requestAnimationFrame(() => r()));
  if (on) {
    /* 2026-12-04 合并：工作台就是网格。进工作台 → 立刻铺上当前节点（默认「全部图片」）
       的图，不再有「先看到一张大图、再点网格」这一步 —— 用户那句话是
       「选择工作台后自动进入网格」。 */
    setGridMode(true);
    await showLibraryFiles(libView.filesFor(libView.selected()), libView.nodeAt(libView.selected()));
    /* 回到工作台（通用 6）：如果这一趟是「从工作台点开一张、又返回」，
       把走之前的滚动位置与选中项摆回去。openList 一定会把 scrollTop 归零、选择清空，
       所以只能在它之后恢复；目录对不上（用户从别处进了工作台）就不动。 */
    if (wbMemo && gridMode && gridView.stat().dir === wbMemo.dir) {
      /* 搜索词先摆回去，再摆 scroll/选择：setFind 会重新过滤、把 scrollTop 归零并清选择，
         顺序反过来的话，恢复完的位置立刻被它抹掉 —— 用户回到工作台发现自己站在顶部、
         什么都没选中，而他刚才明明是从搜索结果第 3 行点开的。 */
      if (wbMemo.q) await setFind(wbMemo.q);
      gridView.setScrollTop(wbMemo.top);
      gridView.restoreSel(wbMemo.sel);
    }
    syncLibCurrent();
  }
  fitCanvas();
  if (gridMode) gridView.relayout();
  /* 收起工作台后，单张按工作台清单/选中项落位（openBusy 时 onOpen 自己会开）。 */
  if (!on && openBusy === 0) await syncSingleAfterWorkbench();
  updateZoomLabel();
}

/** 打开图片 = 工作台整体换成「这张图所在的文件夹」，且只要这一层。
 *
 *  为什么先置 libLoaded：用户可能还没点过工作台。setLibOpen 第一次打开时会
 *  reset() 把树清空再兜底加「当前目录」—— 那一下会把刚换好的上下文抹掉，
 *  标签也会退回「文件夹图片」。置位等于告诉它「树已经由打开动作准备好了」。
 */
async function primeLibraryImage(file: string): Promise<void> {
  const dir = dirOfPath(file);
  if (!dir) return;
  libLoaded = true;
  await libView.replacePaths([dir], 'image');
  syncFindUi();
}

/** 打开文件夹 = 工作台整体换成这一棵（顶掉旧根）。
 *  raw 是 scanTreeRaw 刚扫好的那棵树，直接装进来，不再扫第二遍。 */
async function primeLibraryFolder(dir: string, raw?: LibRawNode | null): Promise<void> {
  if (!dir) return;
  libLoaded = true;
  const ok = await libView.replaceTree(raw || null, 'folder');
  if (!ok) await libView.replacePaths([dir], 'folder');
  syncFindUi();
}

/** 单张浏览时退出工作台（用户要求「工作台只有网格形式，单张浏览时会退出工作台」）。
 *  幂等：已经收起时什么都不做。**同步部分**（DOM + 退网格）立刻生效，
 *  所以调用方可以紧接着 open()，不用担心画布还在隐藏。 */
function leaveWorkbenchForSingle(): void {
  if (!libOpen) return;
  void setLibOpen(false);
}

/**
 * （2026-12-11 用户）：工作台和单张的清单必须同源。
 *
 * 以前网格分支只把 list 交给 gridView，单张的 `files/idx/scanDirPath` 还停在进工作台之前；
 * 用户在工作台「移除」一个目录后切回单张，画面里仍留着已经不存在的图 —— 正是这条不同步。
 * 这里只改单张的清单与索引，不动画面；真正落位在收起工作台时按当前清单补一次 open()。
 */
function applySingleListFromLib(list: LibFile[], path: string, keep?: string): number {
  files = list as unknown as FilmFile[];
  scanDirPath = path;
  const target = keep || currentPath();
  idx = target ? files.findIndex((f) => samePath(f.path, target)) : -1;
  return idx;
}

/**
 * 树里选中了节点 / 「全部」：把这份清单交给当前视图。
 *
 * 网格态直接换清单（openList），单张态换 files 并开第一张 —— 两条路都必须走，
 * 否则「在网格里点了文件夹」会退化成「什么都没发生」。
 */
async function showLibraryFiles(list: LibFile[], node: LibNode | null): Promise<void> {
  const label = node ? node.path : '全部文件夹';
  const path = node ? node.path : '';
  /* 工作台的清单来自树，不是目录扫描 —— 把「递归清单根」清掉（R9 第 2 条）。
     不清的话，open() 里的 scanAround 会以为手上这份是 openDirAt 扫出来的目录树清单，
     于是在里面就地短路，idx 指向一个和画面无关的位置。 */
  listRoot = '';

  /* 换节点 = 换一批图，搜索词必须清掉：留着的话，新文件夹里一张都不显示，
     而状态栏写着「匹配 0 张 / 共 12 张」—— 用户第一反应是「这个文件夹是空的」。
     网格那边的 tokens 由 openList/close 自己清（见 grid.ts 的 close）。 */
  gQuery = '';
  syncFindUi();

  if (!list.length) {
    files = [];
    idx = -1;
    scanDirPath = path;
    if (gridMode) {
      /* 网格里空清单**不退出网格**：退出会把用户弹回一张不相干的大图，
         而他刚点的那个文件夹正是他想看的（哪怕是空的）。改成在图片区给提示。 */
      gridView.close();
      showGridEmpty(node);
      updateGridStatus();
    } else {
      closeEmpty(node ? `「${node.name}」里没有图片` : '工作台里还没有图片');
    }
    updateEmpty();
    libView.setActiveFiles([]);
    return;
  }
  hideGridEmpty();

  if (gridMode) {
    /* 先把单张的清单对齐，再铺网格；收起工作台时才知道该落在哪张。 */
    applySingleListFromLib(list, path);
    await gridView.openList(
      list as unknown as GridFile[],
      label,
      /* refresh 用：外部变化或手动刷新时按同一个节点重取，不落回「目录」那套 */
      async () => libView.filesFor(path) as unknown as GridFile[]
    );
    updateGridStatus();
    syncLibCurrent();
    return;
  }

  files = list as unknown as FilmFile[];
  scanDirPath = path;
  idx = -1;
  renderFilm();
  await open(list[0].path, { why: 'lib' });
  updateZoomLabel();
  updateEmpty();
}

/** 树节点的右键菜单。和文件菜单同一个渲染器（主题/键盘/门禁都一致） */
/** 清空工作台 —— 移除所有根，并让网格/单张都回到空态。 */
async function clearWorkbench(): Promise<void> {
  const roots = libView.roots().slice();
  if (!roots.length) return;
  for (const r of roots) await libView.removeRoot(r.path);
  if (libOpen) await showLibraryFiles([], null);
  showToast('工作台已清空', 1800);
}

function openLibMenu(node: LibNode | null, x: number, y: number): void {
  if (!node) {
    /* 左栏空白：先刷新/添加，再收起，最后清空。 */
    renderMenu([
      { label: '刷新', hint: 'F5', act: () => { void libRefreshAllNow(); } },
      { label: '添加文件夹…', act: () => { void libAddFolders(); } },
      { label: '', sep: true },
      { label: '收起工作台', hint: 'F9', act: () => { void setLibOpen(false); } },
      { label: '', sep: true },
      { label: '清空工作台', act: () => { void clearWorkbench(); } }
    ], x, y);
    return;
  }
  const open = libView.isExpanded(node.path);
  const clipN = clip.paths.length;
  const kids = node.children.length;
  renderMenu([
    { label: '只看这个文件夹', act: () => { libView.select(node.path); } },
    /* 只有「父文件夹」才给展开/折叠（2026-12-05 用户要求）：叶子节点上没有子项，
       这一项点下去什么都不会发生，留着只会让人以为树坏了。 */
    ...(kids ? [{ label: open ? '折叠子文件夹' : '展开子文件夹', act: () => { libView.toggle(node.path, !open); } }] : []),
    { label: '', sep: true },
    { label: '重命名文件夹…', act: () => { void libRenameFolder(node.path); } },
    { label: '在资源管理器中打开', act: () => { void openInExplorer(node.path); } },
    { label: '新建子文件夹…', act: () => { void libNewFolder(node.path); } },
    {
      label: '刷新',
      act: () => { void libRefreshAllNow(); }
    },
    /* 粘贴只在剪贴板有东西时**出现**（R9 用户第 18a 条：「参考 Windows 的右键」）。
       以前是常驻 + disabled：菜单里永远挂一条灰的，用户会以为「我的复制没成功」。 */
    ...(clipN ? [{
      label: `粘贴 ${clipN} 张到这里`,
      act: () => { void doPaste(node.path); }
    }] as MenuEntry[] : []),
    { label: '', sep: true },
    /* 「从工作台移除」对所有文件夹都有（2026-12-05 用户要求）：
       根目录是整棵树拿掉；子目录是「以后别再显示这一支」——
       不这么做，用户清完一个子目录只能连父目录一起移除，代价太大。 */
    {
      label: '从工作台移除',
      act: () => {
        void libView.removeNode(node.path).then(() => {
          showToast(`已从工作台移除「${node.name}」`, 2000);
        });
      }
    },
    {
      label: '删除到回收站…',
      act: () => { void libTrashFolder(node.path); }
    }
  ], x, y);
}

/** 文件夹改名（2026-12-05）：复用 #ask 这个单行输入框，失败留在框里改。 */
function libRenameFolder(path: string): void {
  askText({
    title: '重命名文件夹',
    value: baseName(path),
    okText: '重命名',
    submit: async (v) => {
      const r = await libView.renameFolder(path, v);
      if (!r.ok) return r.error || '改名失败';
      /* 选中的路径已经换名：重铺一次清单，否则图片区还按旧路径去取 */
      await showLibraryFiles(libView.filesFor(libView.selected()), libView.nodeAt(libView.selected()));
      return null;
    }
  });
}

/** 在资源管理器中打开一个**目录**（不是「在父目录里选中它」） */
async function openInExplorer(dir: string): Promise<void> {
  const fn = api.openDirPath || api.reveal;
  if (!fn) return;
  const r = await fn(dir).catch(() => null);
  if (r && r.ok === false) showToast(r.error || '打不开这个目录', 2600);
}

/** 添加文件夹（多选）。取消返回空数组，不算失败。
 *  `paths` 只给判据用：传了就跳过系统对话框，走对话框回来之后的同一段代码。 */
async function libAddFolders(paths?: string[]): Promise<void> {
  let got: string[];
  if (paths) got = paths;
  else {
    if (!api.openFolders) { showToast('这个壳没有多选目录的能力'); return; }
    got = await api.openFolders().catch(() => [] as string[]);
  }
  if (!got.length) return;
  /* 空工作台是「保留视角」的唯一例外。
     空态没有视角可保留；加完必须把第一个新增根选中并铺出来，
     否则树里长出了文件夹、右边却仍然是 0 张（用户 2026-12-11 报的正是这个）。 */
  const wasEmpty = libView.stat().roots === 0;
  const n = await libView.addFolders(got);
  if (n) {
    if (wasEmpty && libOpen) {
      const first = libView.roots()[0];
      if (first) {
        libView.select(first.path);
        await showLibraryFiles(libView.filesFor(first.path), libView.nodeAt(first.path));
      }
    }
    /* （2026-12-11 用户）：非空时添加文件夹**保持当前观看视角**。
       以前加完自动选中新根，正在看 A 的人会被拽到 B；现在只长树，不换选中。 */
    showToast(`已添加 ${n} 个文件夹`);
  }
}

const ASK_ERR = 'askErr';
function setAskError(msg: string): void {
  const el = $(ASK_ERR);
  if (!el) return;
  el.textContent = msg;
  el.hidden = !msg;
}

/**
 * 单行输入（新建文件夹）。用 submit 回调而不是返回 Promise<string>：
 * 名字冲突要**留在框里改**，而不是关掉再开一次 —— 用户刚打完的名字会丢。
 */
/** 让一个模态盒可以「按住空白处拖走」（2026-12-05 R2 通用 3 / 17）。
 *  用户原话：「弹窗无法拖动，有时角度不对，使用起来很难受」「可以点击弹窗空白处进行拖动」。
 *
 *  为什么用 transform 而不是 left/top：盒子原本靠 flex 居中，改 left 会把居中算坏，
 *  拖一次之后窗口变小它就跑到屏幕外。transform 只是视觉位移，布局不动。
 *  只认非控件区域 —— 输入框里按下仍是选字，按钮上按下仍是点击。
 *  reset() 在每次打开时调：上一次拖到角落，下一次弹窗还开在那里就找不着了。 */
/** 模态弹窗计数（2026-12-05 R2 通用 15）：同时开两个（例如批量重命名里再弹命名框）时，
 *  关掉一个不能立刻把标题栏还原。计数归零才还原。 */
let overlayDim = 0;
function dimOverlay(on: boolean): void {
  overlayDim = Math.max(0, overlayDim + (on ? 1 : -1));
  if (api.setOverlayDim) void api.setOverlayDim(overlayDim > 0).catch(() => null);
}

/* 一个盒子只绑一次：弹窗会反复打开，每开一次就 addEventListener 一次，
   拖一下会按「打开次数」倍速移动。WeakMap 让实例跟着元素走，元素没了自动回收。 */
const dragRegistry = new WeakMap<HTMLElement, { reset: () => void }>();

function attachDrag(dialog: Element | null, handleSel = ''): { reset: () => void } {
  const el = dialog as HTMLElement | null;
  if (!el) return { reset() { /* 没有盒可拖 */ } };
  const existed = dragRegistry.get(el);
  if (existed) return existed;
  let ox = 0;
  let oy = 0;
  let px = 0;
  let py = 0;
  let on = false;
  /* #1（用户 2026-12-08）：拖动必须夹在软件窗口内。
     以前按  的要求可以拖出去，但拖出去之后标题栏在窗口外，用户点不到也拖不回来。
     这里记下按下瞬间盒子在窗口里的位置，位移只允许落在「左/上 ≥ 0、右/下 ≤ 窗口」的范围。 */
  let lim = { minX: 0, maxX: 0, minY: 0, maxY: 0 };
  const isCtl = (t: EventTarget | null): boolean => !!(t instanceof Element
    && t.closest('input, textarea, button, select, a, summary, [contenteditable="true"], .ex-thumb, .ex-big'));
  /* move/up 挂在 window 上，不挂在弹窗自己身上 —— 也**不依赖 setPointerCapture**。
     两条原因都是实测出来的：
       · 拖动时弹窗跟着指针走，指针一旦离开弹窗矩形，元素级的 pointermove 就断了
         （第5条要的正是「拖到窗口外」，必须让位移继续累）；
       · 合成指针（门禁/探针的 sendInputEvent）下 setPointerCapture 会抛，
         我们吞了异常就等于没有捕获 —— 表现为「拖一下就不动了」。
     捕获仍然试一次：真实鼠标在把它拖出窗口时更稳。 */
  const onMove = (e: PointerEvent): void => {
    if (!on) return;
    ox += e.clientX - px;
    oy += e.clientY - py;
    px = e.clientX;
    py = e.clientY;
    /* 夹在窗口内：盒子比窗口还宽/高时（小窗 + 长面板）优先保住左上角，
       否则 minX > maxX 会把面板推到右边、连标题都看不到。 */
    ox = lim.maxX >= lim.minX ? Math.min(lim.maxX, Math.max(lim.minX, ox)) : lim.minX;
    oy = lim.maxY >= lim.minY ? Math.min(lim.maxY, Math.max(lim.minY, oy)) : lim.minY;
    el.style.transform = `translate(${ox}px, ${oy}px)`;
  };
  const onUp = (e: PointerEvent): void => {
    if (!on) return;
    on = false;
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onUp, true);
    try { el.releasePointerCapture(e.pointerId); } catch { /* 已经释放过 */ }
    el.classList.remove('dragging');
  };
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || isCtl(e.target)) return;
    if (handleSel && !(e.target as Element).closest(handleSel)) return;
    /* 第 6 条（用户）：按住弹窗拖，鼠标一滑就把面板上的字**选中**了，
       下一次按下拖的是那段选中的文字（浏览器原生的「拖放选区」），弹窗反而不动。
       取消 pointerdown 的默认行为 = 不进入文本选择，也不进入原生拖放。
       控件（输入框/按钮）在上面已经排除，它们自己的选择与点击不受影响。 */
    e.preventDefault();
    on = true;
    px = e.clientX;
    py = e.clientY;
    const r0 = el.getBoundingClientRect();
    /* r0 含当前 transform；把布局位（不含 transform）还原出来，再换算**绝对**位移范围。
       直接用 r0 算会得到相对当前位移的范围，而 ox/oy 是绝对值，越拖越偏。 */
    const left0 = r0.left - ox;
    const top0 = r0.top - oy;
    lim = {
      minX: -left0,
      maxX: window.innerWidth - left0 - r0.width,
      minY: -top0,
      maxY: window.innerHeight - top0 - r0.height
    };
    el.classList.add('dragging');
    try { el.setPointerCapture(e.pointerId); } catch { /* 某些合成指针没有 id */ }
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
  });
  const api = {
    reset(): void {
      ox = 0;
      oy = 0;
      el.style.transform = '';
    }
  };
  /* 双击面板标题栏 = 回到默认位置（P2 第 11 条）。 */
  el.addEventListener('dblclick', (e) => {
    if (isCtl(e.target)) return;
    if (handleSel && !(e.target as Element).closest(handleSel)) return;
    if (!(e.target as Element).closest('.cph')) return;
    api.reset();
  });
  dragRegistry.set(el, api);
  return api;
}

function askText(o: {
  title: string; value?: string; okText?: string;
  /** 命名框里就把「保存」置灰（例如形状已满），并在悬停时说明原因 */
  okDisabled?: boolean; okDisabledHint?: string;
  submit: (v: string) => Promise<string | null>;
}): void {
  const box = $('ask');
  const inp = $('askInput') as HTMLInputElement;
  const ok = $('askOk') as HTMLButtonElement;
  const cancel = $('askCancel') as HTMLButtonElement;
  const prev = document.activeElement as HTMLElement | null;

  $('askTitle').textContent = o.title;
  ok.textContent = o.okText || '确定';
  ok.disabled = !!o.okDisabled;
  ok.title = o.okDisabled ? (o.okDisabledHint || '') : '';
  inp.value = o.value || '';
  setAskError('');
  box.hidden = false;
  dimOverlay(true);
  inp.focus();
  inp.setSelectionRange(0, inp.value.length);

  let done = false;
  const finish = (): void => {
    if (done) return;
    done = true;
    box.hidden = true;
    dimOverlay(false);
    document.removeEventListener('keydown', onKey, true);
    ok.removeEventListener('click', onOk);
    cancel.removeEventListener('click', onCancel);
    if (prev && prev.focus) prev.focus();
  };
  const onOk = (): void => { void commit(); };
  const onCancel = (): void => { finish(); };
  const commit = async (): Promise<void> => {
    if (ok.disabled) return;
    const v = inp.value.trim();
    if (!v) { setAskError('名字不能为空'); inp.focus(); return; }
    ok.disabled = true;
    const err = await o.submit(v).catch((e) => String(e));
    if (!o.okDisabled) ok.disabled = false;
    if (err) { setAskError(err); inp.focus(); return; }
    finish();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(); return; }
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); void commit(); return; }
    e.stopPropagation();
  };
  /* 点遮罩**不再关闭**（2026-12-05 R2 通用 16）：用户报「点任意位置都会关闭」，
     改到一半的一个名字就这么没了。现在只有「取消」「确定」两颗按钮能关。
     腾出来的按下事件用来拖动盒子（17）。 */
  const drag = attachDrag(box.querySelector('.rnbox'));

  ok.addEventListener('click', onOk);
  cancel.addEventListener('click', onCancel);
  document.addEventListener('keydown', onKey, true);
  drag.reset();
}

async function libNewFolder(parent?: string): Promise<void> {
  const base = parent || libView.selected() || libView.roots()[0]?.path || '';
  if (!base) { showToast('先添加一个文件夹'); return; }
  askText({
    title: `在「${base.split(/[\\/]/).pop() || base}」里新建文件夹`,
    value: '新建文件夹',
    okText: '新建',
    submit: async (v) => {
      const r = await libView.newFolder(base, v);
      if (!r.ok) return r.error || '新建失败';
      showToast(`已新建「${v}」`, 2000);
      return null;
    }
  });
}

async function libTrashFolder(path: string): Promise<void> {
  const name = path.split(/[\\/]/).pop() || path;
  const ok = await askConfirm({
    title: '删除文件夹',
    msg: `把「${name}」整个移到回收站？里面的图片也会一起进去。`,
    hint: '回收站里可以还原。这一步不会删掉其他文件夹。',
    okText: '移到回收站'
  });
  if (!ok) return;
  /* R57 第 6 条：删之前先让当前正在看的图和网格缩略图队列停下来：
     Windows 上正在被打开的文件/正在读的图会让 shell.trashItem 报占用或拒绝访问。
     主进程那边还会清 libvips 缓存、清只读属性并做更长退避重试（见 trashWithRetry）。 */
  const cur = currentPath();
  if (cur && pathInDir(cur, path)) { try { close(); } catch { /* 忽略 */ } }
  if (gridMode) {
    gridView.close();
    updateGridStatus();
  }
  const r = await libView.trashFolder(path);
  if (!r.ok) {
    /* 失败时把网格按当前树重新铺回来，不能让用户看到一片空白。 */
    if (gridMode) await refreshLibraryView().catch(() => undefined);
    showToast('删除失败：' + (r.error || ''), 4200);
    return;
  }
  showToast(`已把「${name}」移到回收站`, 2600);
}


/* ---------------- 主题（F1 / A6） ----------------
 * 四套预设，颜色全部在 shell.css 的 [data-theme=...] 里，这里只负责「套上去 + 让缓存失效」。
 * 颜色不在 JS 里存第二份：存了就会有两份漂移，浅色主题下画布还是深灰那种 bug 就是这么来的。
 *
 * 为什么模块顶层就要设一次 data-theme：CSS 一解析完就可能画第一帧，
 * 等 boot() 里异步问主进程要主题已经晚了 —— 浅色主题会先闪一下深灰。
 * 所以 preload 在页面脚本之前用一次同步 IPC 把主题取好（api.bootTheme），这条路是同步的。
 */
const THEME_NAMES = ['dark', 'midnight', 'warm', 'light'] as const;
type ThemeName = typeof THEME_NAMES[number];
function normTheme(v: unknown): ThemeName {
  const s = String(v || '');
  return (THEME_NAMES as readonly string[]).includes(s) ? (s as ThemeName) : 'dark';
}
document.documentElement.dataset.theme = normTheme(api.bootTheme);

let last: Timings | null = null;
let cur: ImageBitmap | null = null;
/** 源图显示尺寸（EXIF 转正后） */
let srcW = 0;
let srcH = 0;
let reqSeq = 0;
/** 上一次「打开失败」的文件名。非空时状态栏只报这个失败，不报上一张的尺寸/体积/序号。
 *  画面此时还停在上一张（N4 的语义：失败不动现有文档），所以每一格数字都必须由它来清 ——
 *  否则出现「解码失败 6000 × 4000」，用户会以为坏图是 6000×4000。 */
let failName = '';

/* ---------------- 预取（翻页命中） ----------------
 * F1 验收里「翻页 ≤120ms」指的是预取命中：没有预取时翻一张 = 读盘 + 全解 + 上屏，
 * 24MP 实测 ~125ms，刚好压在预算线上，读盘一抖就超。
 *
 * 做法：当前图显示完成后，空闲解好前后各一张（预览尺寸，不碰全分辨率），
 * 命中时跳过 read 与 decode，只剩一次 drawImage。
 *
 * 三条边界：
 *  1. 只留 2 张（PRE_KEEP），再往外翻一次就过期；
 *  2. 打开新图 250ms 内不启动预取 —— 连翻/连开时让路，别抢解码；
 *  3. 换图后丢掉不再相邻的项，否则连翻 20 张会留 20 张位图。
 */
interface PreItem {
  bmp: ImageBitmap;
  bytes: number;
  srcW: number;
  srcH: number;
  orient: number;
  /** 文件里写的 EXIF 方向（关掉摆正时位图已经逆变换过，翻页复用不必再变） */
  exifRaw: number;
  fmt: string;
  note: string;
}
const PRE_KEEP = 2;
/* 超过这个体积的邻居不预取。一张 93MB / 116MP 的图，预取要付：读 93MB（IPC 再拷 260ms）
   + 解 900ms + 一份 2000px 位图常驻，换来的只是「下一张快 1 秒」——而那一秒本来
   在翻页时才付。目录里全是这种图时，预取等于让内存和 CPU 一直满载，翻页反而更慢。 */
const PRE_MAX_BYTES = 24 * 1024 * 1024;
const pre = new Map<string, PreItem>();
let preTimer = 0;
let preGen = 0;
let preRunning = false;
/** 最近一次 open 开始的时间，用来让预取给翻页让路 */
let lastOpenAt = 0;

/* ---------------- 同目录列表（胶片条 / 翻页） ---------------- */

/** 同目录图片清单。空数组 = 还没扫到或目录里只有一张，两种都不显示胶片条 */
let files: FilmFile[] = [];
/** 当前文件在 files 里的下标；-1 表示不在列表里（单文件打开、或扫描未完成） */
let idx = -1;
/** 当前工具。换图必须回 browse：旧壳的框/遮罩会带到下一张（B4 换图残留） */
let tool = 'browse';
/**
 * 「锁定」：翻页时保持缩放与位置。
 *
 * 旧壳没有这个开关，它是靠 zoomMode 被持久化 + step() 不重算 fit 偶然而成的，
 * 删一张再翻页就会退回 fit。这里做成显式状态：用户停在 1:1 审图时翻下一张，
 * 仍停在 1:1，而不是每翻一张都要重新点一次。
 *
 * 默认开：翻页保持档位是与旧壳一致的行为（qa-browse 的 lock-keeps-view 就是钉这个）。
 * 关掉时每翻一张都回到「适应窗口」，适合快速通览。
 */
let lock = true;

/** 空格按住 = 临时平移。所有编辑工具一致认这个手势（面板开着时画布被工具占满，
 *  没有它就没法挪动放大后的画面）。浏览态的空格仍然是「下一张」。 */
let spaceDown = false;

/** 视图：scale = 设备像素 / 位图像素；tx/ty = 位图左上角在画布中的设备像素坐标 */
const view = { scale: 1, tx: 0, ty: 0, mode: 'fit' as 'fit' | 'fill' | 'width' | 'actual' | 'free' };

/* ---------------- 画布尺寸 ---------------- */

/** 第 3 条：进入任一编辑面板后，图片上下各留的空白（CSS px）。
 *  只在「适应窗口」时参与算 scale：用户显式点填满/宽度/100% 时仍按原样铺；
 *  这样六个编辑页进入时都不会再出现图贴着顶栏/状态栏、上边缘的手柄不好抓。 */
const EDIT_VPAD = 22;
function editPadDev(): number {
  return document.body.classList.contains('editing') ? Math.round(EDIT_VPAD * dpr()) : 0;
}
let fitEditPadOn = false;

function fitCanvas(opts?: { animate?: boolean }): void {
  const d = dpr();
  const r = cv.parentElement!.getBoundingClientRect();
  const w = Math.max(1, Math.round(r.width * d));
  const h = Math.max(1, Math.round(r.height * d));
  if (cv.width !== w || cv.height !== h) {
    /* 改画布尺寸之前，先记住「此刻画布中心对着文档的哪一点」。
       尺寸变了（开关右侧面板 = --dock 变化）之后把这一点摆回新的中心 ——
       这才是「画面不跳」。以前自由档只按半个盒差平移再夹一遍边界，
       夹取一出手就贴着左上，用户进透视/旋转时看到的就是「画面偏到左上角」。 */
    const docCx = cur ? (cv.width / 2 - view.tx) / view.scale : 0;
    const docCy = cur ? (cv.height / 2 - view.ty) / view.scale : 0;
    const dw = w - cv.width;
    const dh = h - cv.height;
    cv.width = w;
    cv.height = h;
    // 尺寸变了，fit/fill 都要重算：否则改窗口大小后画面还按旧比例铺着
    if (cur && view.mode === 'fit') {
      if (opts?.animate) {
        /* 面板开合导致画布突变：直接赋值会让画面一帧内平移 ~200px、缩放 ~2%，
           用户看到的就是「进透视时图跳走了」。这里改成 170ms 的平滑过渡 ——
           终点仍然是 applyFit 的那组值（居中 + 完整可见），只是走过去而不是瞬移。 */
        const s = fitScale();
        easeViewTo((w - cur.width * s) / 2, (h - cur.height * s) / 2, s);
      } else applyFit();
    }
    else if (cur && view.mode === 'fill') applyFill();
    else if (cur && view.mode === 'width') applyWidth();
    else if (cur && (dw !== 0 || dh !== 0)) {
      view.tx = w / 2 - docCx * view.scale;
      view.ty = h / 2 - docCy * view.scale;
      /* 只收缩放：位置不再硬夹 —— 夹取会把「用户自己挪过去的位置」改掉，
         而这一步的职责只是让盒子变了之后画面别跳。越界的收敛留给松手时的
         settleView()，编辑态更是完全不收敛。 */
      clampScale();
    }
  }
  /* 进/出编辑态本身不一定改 #stage 的宽高（例如面板早已打开），
     但「上下留白」会改 fit 的计算基准 —— 单独补一次重排。 */
  const editOn = document.body.classList.contains('editing');
  if (editOn !== fitEditPadOn) {
    fitEditPadOn = editOn;
    if (cur && view.mode === 'fit') applyFit();
  }
  if (cur) draw();
}

/* ---------------- 视图 ---------------- */

/**
 * 当前这张图有没有「全分辨率源」可用。
 *
 * 这是「100% 到底可不可信」的唯一判据，也是这个文件里最重要的一条边界：
 * 预览位图是降采样的（48MP → 1600px）。拿它算 scaleAtActual() 得到 5，
 * 把位图放大 5 倍，标签会变成漂亮的 100%，画面却还是糊的 —— 那是假 100%，
 * 比老老实实显示 23% 更糟，因为它让用户以为看到了像素级细节。
 *
 * 所以：什么时候用 scaleAtActual()，由这个函数决定，**不由 UI 想要好看的标签决定**。
 * 现状恒为「位图 >= 源」（只有不降采样的小图才为真）；F1 接上瓦片/全分辨率源后，
 * 改这里一处即可，applyActual 那一行不用动 —— 这条分界就是为了防止那个改动被顺手做掉。
 */
function hasFullResSource(): boolean {
  return !!cur && srcW > 0 && cur.width >= srcW;
}

/**
 * 「源图 100%」对应的 view.scale（设备像素/位图像素）。
 *
 * 只在 hasFullResSource() 为真时才有意义。预览位图上调用它只会得到一个放大倍数，
 * 不是分辨率 —— 调用点必须先确认来源，见 applyActual()。
 */
function scaleAtActual(): number {
  if (!cur || !srcW) return 1;
  return srcW / cur.width;
}

/**
 * 适应窗口：只缩小，不放大。
 *
 * 为什么必须封顶：128px 的小图在 900 宽的窗口里按 min(W/w, H/h) 算出来是 7.3 倍，
 * 打开就糊成一团马赛克，而且用户第一眼看到的是「放大」，不是「适应」。
 * 旧壳的 stage.fit() 没有这个上限（实测 128px → 362%），
 * 但它默认走的是 zoomMode='actual'，所以「看起来 100%」是模式造成的，不是 fit 的上限 —— 别照抄。
 * 需要放大时用户显式点「填满」（applyFill）；滚轮放大仍然允许，那是交互意图。
 *
 * 封顶用 1 而不是 scaleAtActual()：fit 的语义是「不放大这张位图」。
 * 预览档里 scaleAtActual() 会 >1，拿它当上限等于允许把降采样位图放大回源尺寸 ——
 * 那就是把「源 100%」偷偷带进预览路径，和把 applyActual 改成 scaleAtActual 是同一个错。
 */
function fitScale(): number {
  if (!cur) return 1;
  /* 第 3 条：编辑态上下各让出 EDIT_VPAD，图片不再贴着软件上下栏。
     用 device px 与 cv.height 同口径；宽度方向不加，竖图仍按高度留白。 */
  const pad = editPadDev();
  const s = Math.min(cv.width / cur.width, Math.max(1, cv.height - pad * 2) / cur.height);
  return Math.min(s, 1);   // 不放大位图；小图（位图=源）这里自然就是 100%
}

/** 填满窗口：不受 100% 限制，可能放大。上限交给 clampView（16×）兜底 */
function fillScale(): number {
  if (!cur) return 1;
  return Math.min(cv.width / cur.width, cv.height / cur.height);
}

/**
 * 按宽度铺满（旧壳的 'width' 档）。
 *
 * 语义是「横向铺满、纵向自由」：竖图会上下溢出，这是它和 fill 的区别，
 * 也是旧壳 width 档的原意。qa-browse 的三档用例要能对上这一档。
 */
function applyWidth(): void {
  if (!cur) return;
  view.scale = cv.width / cur.width;
  view.tx = 0;
  view.ty = (cv.height - cur.height * view.scale) / 2;
  view.mode = 'width';
  clampView();
}

function applyFit(): void {
  if (!cur) return;
  view.scale = fitScale();
  view.tx = (cv.width - cur.width * view.scale) / 2;
  view.ty = (cv.height - cur.height * view.scale) / 2;
  view.mode = 'fit';
}

/**
 * 视图过渡：在 ms 毫秒内把 tx/ty/scale 从当前值推到目标值（ease-out-cubic）。
 *
 * 为什么需要它：面板开合让画布宽度从 1400 变 1080，fit 的终点跟着变 ——
 * 直接赋值是「一帧瞬移」，用户感知成「图跳走了/贴到左边了」，而实际上终点是
 * 数学上正确的居中（横向图在窄画布里占满宽度，tx 恰好为 0）。
 * 走一段 170ms 的插值，同样的终点就变成「面板滑进来，画面跟着收一下」。
 *
 * 只给 syncDock（面板开合）用；窗口拖拽 resize 必须跟手，走 applyFit 原路。
 */
let viewAnimRaf = 0;
let viewAnimT = 0;
function easeViewTo(tx: number, ty: number, scale: number, ms = 170): void {
  if (!cur) return;
  const f = { tx: view.tx, ty: view.ty, scale: view.scale };
  if (Math.abs(f.tx - tx) < 0.5 && Math.abs(f.ty - ty) < 0.5 && Math.abs(f.scale - scale) < 1e-4) return;
  /* 窗口没有焦点（后台/门禁）时直接到位：用户看不见那段插值，而判据会把它
     读成「画布在动」（lvlx/guide-removed 就是拿两帧像素差判「按了三分线画面没变」，
     动画正好落在采样窗口里）。 */
  if (!document.hasFocus()) {
    view.tx = tx; view.ty = ty; view.scale = scale;
    draw();
    return;
  }
  const t0 = performance.now();
  cancelAnimationFrame(viewAnimRaf);
  window.clearTimeout(viewAnimT);
  /* rAF 在「窗口没有焦点 / 被系统判为不可见」时不产帧（这个程序已经在这上面栽过一次，
     见 syncDock 的注释）。所以除了 rAF，再挂一个定时器兜底：到点直接把视图放到终点。
     用户看不见的那 170ms 本来就无感；但如果只靠 rAF，画面会停在中途的错位置。 */
  viewAnimT = window.setTimeout(() => {
    view.tx = tx; view.ty = ty; view.scale = scale;
    if (cur) draw();
  }, ms + 60);
  const tick = (): void => {
    const k = Math.min(1, (performance.now() - t0) / ms);
    const e = 1 - Math.pow(1 - k, 3);
    view.tx = f.tx + (tx - f.tx) * e;
    view.ty = f.ty + (ty - f.ty) * e;
    view.scale = f.scale + (scale - f.scale) * e;
    draw();
    if (k < 1) viewAnimRaf = requestAnimationFrame(tick);
    else window.clearTimeout(viewAnimT);
  };
  viewAnimRaf = requestAnimationFrame(tick);
}

/** 显式「填满窗口」：唯一会自动把图放大的入口 */
function applyFill(): void {
  if (!cur) return;
  view.scale = fillScale();
  view.tx = (cv.width - cur.width * view.scale) / 2;
  view.ty = (cv.height - cur.height * view.scale) / 2;
  view.mode = 'fill';
  clampView();     // 放大后若超出画布，收回到居中/贴边规则
}

function applyActual(): void {
  if (!cur) return;
  /*
   * 两条分支必须分开：
   *  - 有全分辨率源：scale = srcW/位图宽，这才是真的 1 源像素 : 1 设备像素
   *  - 只有预览位图：scale = 1，即「位图 1:1」，标签会诚实地显示 23%
   *
   * 千万不要为了把标签凑成 100% 而把下面这行统一改成 scaleAtActual()。
   * 那只是把 1600px 的位图拉成 8000px 显示：标签好看了，像素是插值出来的，
   * 和「点 100% 时升采样到 srcW」是同一种假 100%，只是更隐蔽。
   */
  view.scale = hasFullResSource() ? scaleAtActual() : 1;
  const w = cur.width * view.scale;
  const h = cur.height * view.scale;
  view.tx = (cv.width - w) / 2;
  view.ty = (cv.height - h) / 2;
  view.mode = 'actual';
}

/** 只收缩放范围，不动位置（面板开合重排时用：位置由「中心不动」单独算） */
function clampScale(): void {
  const min = Math.min(fitScale(), 1) / 4;
  view.scale = Math.max(min, Math.min(16, view.scale));
}

/** 缩放范围：最小到 fit 的 1/4，最大 16 倍（再大就是马赛克，没意义） */
/* centerSmall：图比画布小时是否强制居中。
 * 平时（换图、改窗口、适应窗口）要居中 —— 一张小图歪在左上角看着像 bug。
 * 但**滚轮缩放时不能居中**：clampView 在缩放中间被调一次，居中的位移会被
 * 下一步当成锚点基准，指针下的那个点就跳了（用户 2026-12-10 T01）。 */
function clampView(centerSmall = true): void {
  if (!cur) return;
  const min = Math.min(fitScale(), 1) / 4;
  view.scale = Math.max(min, Math.min(16, view.scale));
  const w = cur.width * view.scale;
  const h = cur.height * view.scale;
  /* 小图：居中。滚轮缩放时不能居中，只保证至少留 PAD 一截可见，让锚点连续。
   * （用户第 1 条）：大图在**缩放**时也不再「贴边」——
   * 以前大图被夹在 [cv.width-w, 0]，在角点滚轮时为了「一边贴住画布」
   * 会把锚点算出来的 tx 从 304 一把拽到 0（实测），画面跳一大截。
   * 现在非居中分支统一只做「至少 PAD 可见」的软夹；真正的「不许整张跑丢」
   * 交给松手时的 settleView，那条只挡「拖到只剩一角」。 */
  const PAD = 24;
  if (centerSmall) {
    view.tx = w <= cv.width ? (cv.width - w) / 2 : Math.min(0, Math.max(cv.width - w, view.tx));
    view.ty = h <= cv.height ? (cv.height - h) / 2 : Math.min(0, Math.max(cv.height - h, view.ty));
  } else {
    view.tx = Math.min(cv.width - PAD, Math.max(PAD - w, view.tx));
    view.ty = Math.min(cv.height - PAD, Math.max(PAD - h, view.ty));
  }
  // 贴近适应档时把模式改回 'fit'，但 fill / width 不能这么改：大图上 fill 与 fit 数值相同，
  // 一旦被改判成 fit，改窗口大小就会把用户显式选的「填满」降级成「只缩小」。
  if (view.mode !== 'fill' && view.mode !== 'width' && Math.abs(view.scale - fitScale()) < 0.5) view.mode = 'fit';
}

/**
 * 松手时的软收敛（B2/B3）。
 *
 * 拖动过程中位置完全跟手、一步都不夹 —— 用户要的是「把图拖到任何地方去找视野」，
 * 而硬边界会在半路把画面拽住（实测 1:1 拖 900px 只走了 146px），小图更惨：
 * `clampView()` 里 `w <= cv.width` 那条会直接把它按回居中，位移恒为 0。
 *
 * 松手时只做一件事：如果整张图**完全移出**视口，回弹到至少露出 20% 宽/高。
 * 不是不让出界，是不让「一松手图就没了」。
 *
 * 编辑态连这一步都不做：裁剪/透视时要能把画面挪到只剩一个角来对准参照，
 * 自动回弹会把这种用法直接掐死。
 */
function settleView(): void {
  if (!cur) return;
  if (editingLocked()) return;
  const w = cur.width * view.scale;
  const h = cur.height * view.scale;
  /* （用户第 1 条）：回弹只拦「拖到只剩一角」。
   * 以前的门槛是「至少 20% 图宽/高可见」，16 倍下等于图边缘离画布边还有 5840px
   * 就开始拽回来 —— 用户往画布中心拖一点就被弹，感觉像「贴边回弹」。
   * 现在只要求 24 CSS px 见方还露在视口里：把图拖到只剩一角会回弹，正常构图不回弹。 */
  const need = 24 * dpr();
  const needW = Math.min(w, need);
  const needH = Math.min(h, need);
  if (view.tx + w < needW) view.tx = needW - w;
  else if (view.tx > cv.width - needW) view.tx = cv.width - needW;
  if (view.ty + h < needH) view.ty = needH - h;
  else if (view.ty > cv.height - needH) view.ty = cv.height - needH;
}

function state(): ViewState | null {
  if (!cur) return null;
  return {
    srcW, srcH,
    bmpW: cur.width, bmpH: cur.height,
    scale: round2(view.scale),
    fitScale: round2(fitScale()),
    mode: view.mode,
    /**
     * 相对源图：100% = 1 源像素占 1 设备像素。
     * view.scale 是「设备像素/位图像素」，所以「设备像素/源像素」= scale × 位图宽 / 源宽。
     * 之前写成 scale / dpr × (源宽/位图宽)，方向反了：48MP 的 1:1 会显示 400%（实际 20%）。
     */
    percent: srcW ? Math.round((view.scale * cur.width / srcW) * 100) : 0,
    oneToOne: hasFullResSource() ? 'src' : 'preview',
    hasList: files.length > 0,
    index: idx,
    count: files.length,
    tool,
    lock
  };
}

/* ---------------- 调色（F7） ----------------
 *
 * 状态只有一个：`toneP`（参数）。像素永远**从当前预览位图重新算**，
 * 不在上一次的结果上继续调 —— 那不是洁癖，「连续调整不累积误差」是验收项：
 * 在已经调过的图上再调一次，来回拖两秒滑杆就能把图推到全白。
 *
 * 四样东西各管一件事：
 *   toneT   参数 → 表（shared/tone.toneTables）。曲线与增益的非线性部分**只有这一份**，
 *           预览把它传成纹理、导出把它当查表 —— B10 的根因（两套系数）在这里被掐掉。
 *   toneCv  调过色的预览画布（WebGL 一次 draw）。拿不到浮点纹理时退回 CPU 版
 *           applyTone，慢一点但**逐字节等于导出**，不做「近似预览」。
 *   histSrc 256×256 的降采样原图。直方图与「自动」都从它算（65k 像素，1ms），
 *           不从 toneCv 上 getImageData —— 那是 2.2MP，滑杆一动就读一次，拖动成幻灯片。
 *   toneUndoStack 参数级历史（20 步），与几何的单步位图槽、标注的对象级历史分开。
 *
 * 非破坏：参数进导出 op 链（geo → **tone** → mosaic → annot → blend），
 * 像素不动。所以「完成」只是收起面板，「取消」才是把参数退回到打开面板那一刻。
 */
let toneP: ToneParams = cloneTone(TONE0);
/** 当前亮着的预设按钮。手动改滑杆后变成 ''（一个都不亮） */
let tonePreset = 'none';
/** 参数 → 表。滑杆每动一次重算（768 次算术，微秒级） */
let toneT: ToneTables = toneTables(TONE0);
/** 调过色的预览画布；与 cur 同尺寸。null = 没调色 / 拿不到画布 */
let toneCv: HTMLCanvasElement | null = null;
/** toneCv 是基于哪张位图算的。cur 换了（裁剪/旋转/透视/换图）就作废重算 */
let toneFor: BitmapSrc | null = null;
/** 按住 `\` 看原图（P1 的前后对比）。松手就回来，不改参数 */
let tonePeek = false;
/** 打开面板那一刻的参数快照，「取消」退回到它 */
let toneEnter: ToneParams = cloneTone(TONE0);
/** 细节层的同款快照（同一个「取消」也要退它） */
let convEnter: ConvParams = cloneConv(CONV0);
const toneUndoStack: ToneStep[] = [];
const TONE_UNDO_MAX = 20;
/** 直方图源（降采样原图，未调色） */
let histSrc: Uint8ClampedArray | null = null;
let histFor: BitmapSrc | null = null;
let histStatsSrc: HistStats | null = null;
const toneGl = createToneGl();

const toneOn = (): boolean => !isNeutral(toneP);

/**
 * 扫描（F8）：参数 + 预览画布由 renderer/scan.ts 管，这里只决定「画面上该看哪一张」。
 * 声明成 let 是因为它在 an（标注）之后才建 —— 与 shown() 有循环引用：
 * shown() 要读扫描预览，扫描预览要从 cur 算，而 cur 又由标注/几何层维护。
 * 扫描预览**永远从 cur 算**，所以这个环在数据上是断开的（不会自我迭代）。
 */
let scanCtl: ScanCtl | null = null;
/** 抠图（F9）：蒙版 + 参数 + 预览画布。声明在这里的理由与 scanCtl 相同（与 shown() 循环引用） */
let matteCtl: MatteCtl | null = null;
/** 导出（F10）：输出设置 + 体积估算。设置只有这一份，另存为与批量都读它 */
let exportCtl: ExportCtl | null = null;
/** 批量导出正在跑：再点一次「批量」= 取消（Esc 同效） */
let batchRunning = false;
let batchCancel = false;
/** 上一次批量的计数（门禁读它，不解析 toast 文案） */
/**
 * 上一次批量的结果。mm 那一段只在「选了印刷规格」时有 ——
 * 它回答的是「这 100 张里几张真的到了 300dpi」，而不是「都写成功了」。
 */
export type BatchMm = {
  wantDpi: number;
  /** 本批最低的有效 dpi（一张都没成功时为 0） */
  min: number;
  /** 没到 wantDpi 的张数 */
  below: number;
  /** 没到线的那几张（最多留 200 条，够进控制台） */
  files: Array<{ name: string; w: number; h: number; dpi: number }>;
};
let lastBatch: { ok: number; fail: number; total: number; mm?: BatchMm } = { ok: 0, fail: 0, total: 0 };

/**
 * 批量导出的并发度（P1-32 落地）。**2** 是量出来的甜点，不是拍的：
 * `docs/p1-32-concurrency.json`（100 张 24MP、同一份源缓冲、编码路径与主进程一致）
 *   串行 19041ms / p95 197ms / 峰值 319MB
 *   2 路 10223ms / p95 +6.1% / 峰值 492MB   ← 总耗时腰斩，单张等待几乎不变
 *   4 路  6931ms / p95 +50.3% / 峰值 864MB  ← 单张等待翻倍，明确不做
 * 判据（gate `batch/*` + `npm run probe:batch`）：p95 相对串行 ≤+10%、峰值 ≤+200MB、
 * 取消后不留半张文件、进度逐张前进。
 *
 * 为什么并发不改语义：plans 在开跑前就算完了（含重名避让、源文件保护），
 * worker 只消费不生产 —— 所以「撞名仍 (2)」这条承诺与并发度无关。
 */
const BATCH_CONC = 2;
/**
 * 只有**够多张**才开并发（2026-12-03 用户裁决）。
 *
 * 为什么不是一律 2 路：并发的代价是**单张延迟**（实测 p50 230→264ms、p95 255→305ms），
 * 收益是**总耗时**（11.5s→6.5s）。3 张的批量里，用户既看不出总耗时变短（省 0.4s），
 * 又让每一张都慢一点 —— 两头都不占。20 张是分界：这时串行要 4.6s、并发 2.6s，
 * 「省下来的 2 秒」才开始是用户能感觉到的东西。
 *
 * 20 不是拍的：100 张 24MP 串行 19s / 2 路 11.5s（差 7.5s），20 张按同一比例差 1.5s，
 * 而单张延迟代价与张数无关 —— 张数越多，并发的账越划算。取 20 是「已经划算」的下界。
 */
const BATCH_CONC_MIN_COUNT = 20;
/** 上次批量跑成什么样（门禁/探针读它，不解析 toast 文案） */
let batchStat: { conc: number; maxInFlight: number; perMs: number[]; totalMs: number; plans: number; progress: number[] } = {
  conc: 0, maxInFlight: 0, perMs: [], totalMs: 0, plans: 0, progress: []
};
/** 探针/门禁专用：改并发度用来量「串行 vs 2 路」。产品 UI 不调它 */
let batchConcOverride = 0;

/** 抠图预览的「上次合成用的那张画面」：变了才重新合成 */
let matteViewMemo: BitmapSrc | null = null;

/* ---------------- 细节层：清晰度 / 锐化（P1-26 第三轮） ----------------
 *
 * 它在 `base()` 里，也就是**扫描之后、调色之前**那一层：预览看到的是
 * 「细节层 → 调色 → 标注」，导出链里 conv op 也排在 tone 之前，两边同一个顺序。
 *
 * 为什么参数一动就整幅重算（而不是像调色那样每帧重算 GL）：卷积是 O(n·r) 的邻域运算，
 * 1825×1369 上一次 100–175ms（实测），放不进一帧。所以面板上的滑杆只在**松手**
 * （change）时算一次，算完再重画 —— 用户看到的是"松手后画面变锐"，不是"拖着不跟手"。
 * 这个取舍写在面板提示里，不藏着。
 */
let convP: ConvParams = { ...CONV0 };
/** 算好的预览（canvas）与它对应的是哪一张底图；换了底图或参数就作废 */
let convOut: HTMLCanvasElement | null = null;
let convFor: BitmapSrc | null = null;
/** 上一次算完的耗时（ms），面板上显示，判据也会读它 */
let convMs = 0;

function convOn(): boolean {
    return !isConvNeutral(convP);
}

/** 细节层的**输入**：扫描预览（如果在用）或原始位图 —— 与旧 base() 同一份来源 */
function convRaw(): BitmapSrc | null {
    if (!cur) return null;
    const pv = scanCtl && scanCtl.previewFor() === cur ? scanCtl.preview() : null;
    return pv || cur;
}

/** 细节层的结果；没开或还没算出来就返回输入（绝不返回空 —— 空会让画面消失） */
function convLayer(raw: BitmapSrc | null): BitmapSrc | null {
    if (!raw || !convOn()) return raw;
    return convFor === raw && convOut ? convOut : raw;
}

/**
 * 现在算一遍细节层。
 *
 * 为什么允许它被 draw() 触发（而不是只在滑杆回调里）：换图、裁剪、旋转之后
 * 底图变了，`convFor !== raw`，此时**必须**重算，否则画面会退回未处理的底图，
 * 看起来像"锐化自己失效了"。算一次 100–175ms，只在换底图那一下付。
 */
function refreshConv(): void {
    const raw = convRaw();
    if (!raw || !convOn()) {
        convOut = null;
        convFor = raw;
        convMs = 0;
        return;
    }
    if (convFor === raw && convOut) return;
    const c = document.createElement('canvas');
    c.width = raw.width;
    c.height = raw.height;
    const g = c.getContext('2d', { willReadFrequently: true });
    if (!g) {
        convOut = null;
        convFor = raw;
        return;
    }
    g.drawImage(raw, 0, 0);
    const im = g.getImageData(0, 0, c.width, c.height);
    const t0 = performance.now();
    const r = applyConv(im.data, c.width, c.height, 4, convP);
    convMs = Math.round(performance.now() - t0);
    /* applyConv 返回新 buffer；写回去之后 canvas 就是细节层的成品。
       直接改 im.data 再 put：new ImageData(…) 在 TS 里要求 ArrayBuffer（不能是
       SharedArrayBuffer），而 applyConv 的签名是 Uint8ClampedArray —— 拷一次更省事，
       也避免"两个 buffer 同时存在"的内存峰值。 */
    im.data.set(r.data);
    g.putImageData(im, 0, 0);
    convOut = c;
    convFor = raw;
}

/**
 * 改参数并立刻重算。
 *
 * 为什么必须在这里显式作废缓存：`convLayer` 只比「底图换没换」，不比「参数变没变」。
 * 直接写 `convP = next` 的话 `convFor === raw && convOut` 仍然成立，画面会**保持旧参数**
 * ——滑杆动了、数字变了、图没变，是最难查的一类"没反应"。
 */
function setConv(p: Partial<ConvParams>): void {
    convP = sanitizeConv({ ...convP, ...p });
    convFor = null;
    convOut = null;
    refreshConv();
}

/** 细节页签的两条滑杆。顺序就是执行顺序（先锐化再清晰度），见 shared/conv 的注释 */
const CV_SLIDERS: Array<{ k: keyof ConvParams; id: string; val: string }> = [
    { k: 'clarity', id: 'cvClarity', val: 'cvClarityVal' },
    { k: 'sharpen', id: 'cvSharpen', val: 'cvSharpenVal' }
];

/**
 * 细节页签与参数对齐。
 *
 * 耗时那一格是**必须**的：一次 175ms 的停顿如果不说，用户只会觉得"刚才卡了一下"。
 * 顺带报出预览的实际尺寸 —— 预览是降采样的位图，24MP 的原图导出会慢好几倍，
 * 不写出来用户没法预期导出要多久。
 */
function syncConvPanel(): void {
    const tn = $('tn') as HTMLElement | null;
    if (!tn || tn.hidden) return;
    for (const s of CV_SLIDERS) {
        const el = $(s.id) as HTMLInputElement | null;
        if (el && Number(el.value) !== convP[s.k]) el.value = String(convP[s.k]);
        const lab = $(s.val);
        if (lab) lab.textContent = String(convP[s.k]);
    }
    const ms = $('cvMs');
    if (ms) {
        if (!convOn()) ms.textContent = '未启用';
        else if (convMs > 0) {
            ms.textContent = convFor ? `${convMs} ms · 预览 ${convFor.width}×${convFor.height}` : `${convMs} ms`;
        } else ms.textContent = '—';
    }
}

/**
 * 细节滑杆的绑定。
 *
 * 为什么走 `change` 而不是 `input`：一次卷积 100–175ms（预览位图），
 * 拖着滑杆每帧算一次就是每秒 6 张的幻灯片。`input` 只更新数字与提示，
 * 松手（change）才算 —— 用户在拖动过程中就看到"数字在变、松手才变锐"。
 * 与调色滑杆（input 实时）刻意不同，这个差别写在面板提示里。
 *
 * 键盘方向键每按一次会发一对 input+change，也就是一次 100ms 的重算：
 * 这是可接受的（用户按方向键本来就是"一格一格地看"），但连按会排成队列，
 * 所以不做防抖 —— 防抖会让"按住方向键"看起来像没反应。
 */
function bindConvPanel(): void {
    for (const s of CV_SLIDERS) {
        const el = $(s.id) as HTMLInputElement | null;
        if (!el) continue;
        el.addEventListener('input', () => {
            const lab = $(s.val);
            if (lab) lab.textContent = el.value;
            const ms = $('cvMs');
            if (ms) ms.textContent = '松手后重算…';
        });
        el.addEventListener('change', () => {
            const v = Math.max(0, Math.min(100, Math.round(parseFloat(el.value) || 0)));
            /* 值没变就不记撤销步、不重算：滑杆拖出去再拖回原位会发两次 change，
               每次都记一步的话撤销栈会被"原地来回"占满。 */
            if (v === convP[s.k]) return;
            pushToneUndo();
            setConv({ [s.k]: v } as Partial<ConvParams>);
            afterToneChange();
        });
    }
    const rs = $('cvReset');
    if (rs) {
        rs.addEventListener('click', () => {
            if (isConvNeutral(convP)) return;
            pushToneUndo();
            setConv(CONV0);
            afterToneChange();
        });
    }
}

/**
 * 「扫描之后、调色之前」的那一层。永远从 cur 出发，不看 shown()：
 * 从 shown() 取就是「扫描的输入包含扫描结果」，参数一动就自己吃自己。
 */
function base(): BitmapSrc | null {
    /* 顺序：扫描 → **细节层** → 调色。细节层读 convRaw()（= 扫描后的位图），
       调色在它之上（见 shown()）。 */
    return convLayer(convRaw());
}

/**
 * 文档换了就让扫描/OCR 的旧结果作废。
 *
 * 为什么放在 draw() 里而不是每个改 cur 的地方各加一句：改 cur 的有五处
 * （开图、裁剪、旋转、透视、拉平，撤销还会再改回来），逐个加必然漏一个 ——
 * 第一版就是这样，`scanCtl.invalidate()` 一次都没被调用过：换图后面板上
 * 还写着上一张的「底色 160 · 阈值 121」，画面上却是没扫的图，两边对不上；
 * 而且新图永远不会被重算一次预览。门禁 scan/switch-image 抓到的就是这个。
 *
 * 用「记住上一次见到的 cur」做去重：draw() 一帧好多次，不能每次都开销。
 */
let scanSrcMemo: BitmapSrc | null = null;
function syncScanSource(): void {
    if (scanSrcMemo === cur) return;
    scanSrcMemo = cur;
    scanCtl?.invalidate();
    /* 底图换了：细节层的缓存也必须作废（不然锐化结果会"贴在旧图上"）。
       这里只是把 convFor 打掉，真正的计算在下面的 refreshConv()（同一帧内，一次）。 */
    convFor = null;
    convOut = null;
    /* 抠图的蒙版同样只属于那张图：换图/裁剪/旋转之后旧蒙版画在旧尺寸上 */
    matteCtl?.invalidate();
}

/**
 * 画面上「现在看到的」位图。
 *
 * 所有**画**的地方都走它：上屏、旋转/拉平/透视的预览、马赛克的取样。
 * 而所有**烘像素**的地方（bakeRotate / bakeCrop / bakePersp / 导出）仍用 `cur` ——
 * 用错一边的后果是「调完色转一下，颜色被烘进像素，导出时又调一遍」，
 * 那种错误在单步操作里看不出来，只有连起来做才显形。
 */
function shown(): BitmapSrc | null {
    if (!cur) return null;
    if (tonePeek || isNeutral(toneP)) return base();
    if (toneFor !== base() || !toneCv) refreshTone();
    return toneCv || base();
}

/** 重算表 + 重画预览画布。**每次从 base() 出发**（扫描之后、调色之前那一层） */
function refreshTone(): void {
    toneT = toneTables(toneP);
    const src = base();
    if (!src || isNeutral(toneP)) { toneCv = null; toneFor = src; return; }
    if (toneGl.ok) {
        const c = toneGl.render(src, src.width, src.height, toneT);
        if (c) { toneCv = c; toneFor = src; return; }
    }
    /* CPU 兜底：与导出走同一个 applyTone。2.2MP 上约 60–90ms —— 拖动会顿，
       但画出来的每一个字节都与导出相同。宁可慢，不可错（见 tone-gl.ts 文件头）。 */
    const c = document.createElement('canvas');
    c.width = src.width;
    c.height = src.height;
    const g = c.getContext('2d', { willReadFrequently: true });
    if (!g) { toneCv = null; toneFor = src; return; }
    g.drawImage(src, 0, 0);
    const im = g.getImageData(0, 0, c.width, c.height);
    applyTone(im.data, im.data.length, toneT);
    g.putImageData(im, 0, 0);
    toneCv = c;
    toneFor = src;
}

const HIST_EDGE = 256;

/** 降采样一份原图当直方图/自动的输入。位图换了才重算 */
function ensureHistSrc(): void {
    const src = base();
    if (histFor === src && histSrc) return;
    histFor = src;
    histSrc = null;
    histStatsSrc = null;
    if (!src) return;
    const s = Math.min(1, HIST_EDGE / Math.max(1, src.width, src.height));
    const w = Math.max(1, Math.round(src.width * s));
    const h = Math.max(1, Math.round(src.height * s));
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const g = c.getContext('2d', { willReadFrequently: true });
    if (!g) return;
    g.drawImage(src, 0, 0, w, h);
    histSrc = g.getImageData(0, 0, w, h).data;
    histStatsSrc = histogramOf(histSrc, histSrc.length);
}

/** 调色**之后**的直方图（面板上画的那三条）。在 65k 像素上跑同一条 applyTone */
function histOfToned(): HistStats {
    ensureHistSrc();
    if (!histSrc) return histogramOf(new Uint8ClampedArray(4), 4);
    if (isNeutral(toneP)) return histStatsSrc || histogramOf(histSrc, histSrc.length);
    const buf = new Uint8ClampedArray(histSrc);
    applyTone(buf, buf.length, toneT);
    return histogramOf(buf, buf.length);
}

/** 「自动」：读**原图**的统计（不是当前结果，否则连点两次会越调越偏） */
function toneAutoParams(): ToneParams {
    ensureHistSrc();
    return autoTone(histStatsSrc, TONE0);
}

/* 撤销栈里的一步 = 参数 + 细节层。
 *
 * 为什么把 conv 并进同一个栈、而不是给它单开一条：面板底部的「撤销」只有一颗，
 * 用户按到的是「退回上一步」而不是「退回上一步调色/上一步锐化」。两条栈会出现
 * 「先调色再锐化，撤销一次退掉调色、锐化还在」——那是错的。
 * 但两者仍然分开存：conv 不进 lut，也不参与 tonePreset 反查。 */
type ToneStep = { t: ToneParams; c: ConvParams };

function pushToneUndo(): void {
    toneUndoStack.push({ t: cloneTone(toneP), c: cloneConv(convP) });
    if (toneUndoStack.length > TONE_UNDO_MAX) toneUndoStack.shift();
}

function undoTone(): boolean {
    const prev = toneUndoStack.pop();
    if (!prev) return false;
    toneP = prev.t;
    tonePreset = matchPreset(toneP);
    /* 细节层先落地再 refreshTone：refreshTone 读 base()，而 base() 会取细节层的结果 */
    convP = cloneConv(prev.c);
    convFor = null;
    convOut = null;
    refreshConv();
    afterToneChange();
    return true;
}

/** 参数变了之后的三件事：重算像素、同步面板、重画。顺序不能反 ——
 *  面板要读 toneT 之后的实际值（比如预设反查），画要读新的 toneCv。 */
function afterToneChange(): void {
    refreshTone();
    syncTonePanel();
    draw(false);
    updateStatus();
}

/* ---------------- 白平衡吸管（P1-26） ----------------
 *
 * 色温/色调两个滑杆是「凭眼睛猜」的典型：用户看着一面应该是白的墙，把它推到
 * 「看着像白」为止 —— 推出来的数其实取决于房间的灯和屏幕的亮度。点一下那面墙，
 * 让程序算。三件事必须同时成立，缺一件用户就会觉得「吸管不准」：
 *
 *   1. 取**源像素**（base()），不取屏幕像素。屏幕上那张已经按当前参数算过，
 *      从它解出来的是「在当前参数之上还要再修多少」—— 用户接着动一下亮度，这个
 *      增量就失效了。见 shared/tone.whiteBalanceFrom 的推导注释。
 *   2. 坐标从**设备像素**折回位图像素（view.tx/ty/scale 都是设备像素尺度），
 *      不能拿 CSS px 当图坐标 —— 2 倍屏上会差一半。
 *   3. 取 5×5 的平均，不取单点。JPEG 的块边界、传感器噪点、画布缩放的重采样都能
 *      让单点偏十几级；而在纯色块中心，那 25 个像素本来就是同一个颜色。
 */
let tonePicking = false;
/** 上一次取样的诊断（门禁读它，不解析 toast 文案） */
let tonePickLast: {
    at: [number, number];
    src: [number, number, number];
    solved: { temperature: number; tint: number; clamped: boolean } | null;
} | null = null;

/** 取样的临时画布。模块级而不是每次点击新建：一次点击建一块 canvas 是白送的抖动 */
const PICK_CV = document.createElement('canvas');
PICK_CV.width = 5;
PICK_CV.height = 5;
const pickCtx = PICK_CV.getContext('2d', { willReadFrequently: true });

/** 在源位图上取 (ix,iy) 周围 5×5 的平均色（0..255） */
function sampleSource(src: BitmapSrc, ix: number, iy: number): [number, number, number] | null {
    if (!pickCtx) return null;
    pickCtx.clearRect(0, 0, 5, 5);
    /* 用**整数**偏移把源图 (ix-2, iy-2) 那一格对准临时画布左上角。非整数偏移会触发
       双线性重采样，取到的就不是「那 25 个像素」。源图比目标大得多，超出部分由
       浏览器裁掉 —— 代价按目标尺寸算（25 像素），与图多大无关。 */
    pickCtx.drawImage(src as CanvasImageSource, -(ix - 2), -(iy - 2));
    const d = pickCtx.getImageData(0, 0, 5, 5).data;
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 8) continue;         // 全透明的地方没有颜色可取
        r += d[i]; g += d[i + 1]; b += d[i + 2]; n++;
    }
    return n ? [r / n, g / n, b / n] : null;
}

function stopTonePick(): void {
    if (!tonePicking) return;
    tonePicking = false;
    $('tnPick')?.classList.remove('on');
    $('tnPick')?.setAttribute('aria-pressed', 'false');
    document.body.classList.remove('tnpicking');
    window.removeEventListener('pointerdown', onTonePickDown, true);
    window.removeEventListener('keydown', onTonePickKey, true);
}

function onTonePickKey(e: KeyboardEvent): void {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    stopTonePick();
    showToast('取消取色', 1600);
}

function startTonePick(): void {
    if (($('tn') as HTMLElement).hidden) return;
    if (!cur) { showToast('先打开一张图片再取色', 2000); return; }
    stopTonePick();
    tonePicking = true;
    $('tnPick')?.classList.add('on');
    $('tnPick')?.setAttribute('aria-pressed', 'true');
    document.body.classList.add('tnpicking');
    window.addEventListener('pointerdown', onTonePickDown, true);
    window.addEventListener('keydown', onTonePickKey, true);
    showToast('在画面上点一处应该是白或灰的地方（Esc 取消）', 3000);
}

/** 位图像素坐标上取一次样并落到参数。返回 false = 这次没拿到结果（太暗/透明/越界）。
 *  与鼠标点击共用这一段：判据的 pickAt() 走的也是它，所以「判据绿」与「用户点对了」是同一件事。 */
function tonePickAt(ix: number, iy: number): boolean {
    const src = base();
    /* 取样失败时把上一次的记录一起清掉（2026-12-06）：这个字段唯一的读者是
       `__pv.tone.state().pick`，它被自动化判据当成「这次点在哪里」的证据。
       留着上一条的话，点在一张全透明的图上，判据读到的仍是上一张图某个点的颜色，
       于是「取色失败」这件事在读数里看不出来 —— 判据据此写结论就是错的。
       参数本来就不会被写坏（失败时直接返回），坏的是这块状态。 */
    if (!src) { tonePickLast = null; return false; }
    if (ix < 0 || iy < 0 || ix >= src.width || iy >= src.height) { tonePickLast = null; return false; }
    const c = sampleSource(src, ix, iy);
    if (!c) { tonePickLast = null; showToast('这一点取不到颜色（透明或读不出来），换一处再点', 2600); return false; }
    /* 曝光在链上排在白平衡**之前**（shared/tone.curveAt：先 ×ev 再加 wb），
       所以解 wb 要用「曝光之后」的值。用原值解，曝光不为 0 时解出的色温会差
       同一个倍数 —— 判据 tonepick/exposure 专门钉这一条。 */
    const ev = Math.pow(2, toneP.exposure);
    const solved = whiteBalanceFrom(c[0] * ev, c[1] * ev, c[2] * ev);
    tonePickLast = {
        at: [ix, iy],
        src: [Math.round(c[0]), Math.round(c[1]), Math.round(c[2])],
        solved
    };
    if (!solved) {
        showToast('这一点太暗（不到 6% 亮度），色温解不准：换一处亮一点的地方', 3000);
        return false;
    }
    stopTonePick();
    /* 滑杆是 step=1 的整数档。写成 39.2 的后果是「滑杆显示 39、像素按 39.2 算」——
       看到的数和生效的数不是同一个，用户下次拖一下就会跳。四舍五入到 1°
       对结果的影响 < 0.2/255（色温满量程才 0.15），换来两边一致。 */
    const t = Math.round(solved.temperature);
    const g = Math.round(solved.tint);
    /* 解出来的数和现有的一模一样（点在自己刚取过的那块上、或本来就是中性）：
       不推进历史。推进去的结果是撤销栈里多一格「按了没反应」的记录。 */
    if (t === toneP.temperature && g === toneP.tint) {
        showToast(t === 0 && g === 0 ? '这一点本来就是中性' : `已经是色温 ${t} · 色调 ${g}`, 2400);
        return true;
    }
    pushToneUndo();
    toneP = { ...toneP, temperature: t, tint: g };
    tonePreset = matchPreset(toneP);
    afterToneChange();
    showToast(
        t === 0 && g === 0
            ? '这一点本来就是中性：色温/色调归零'
            : `色温 ${t} · 色调 ${g}${solved.clamped ? '（已到 ±100 上限，这点偏色超出可修范围）' : ''}`,
        3200);
    return true;
}

function onTonePickDown(e: PointerEvent): void {
    if (!tonePicking || !cur) return;
    const r = cv.getBoundingClientRect();
    const x = (e.clientX - r.left) * dpr();
    const y = (e.clientY - r.top) * dpr();
    /* 只吃画布上的按下：点面板/顶栏等于「我不取了」，与背景吸管同一个约定 */
    if (x < 0 || y < 0 || x >= cv.width || y >= cv.height) { stopTonePick(); return; }
    e.preventDefault();
    e.stopPropagation();
    /* 设备像素 → 位图像素。view.tx/ty 是设备像素的平移，scale 是设备像素/位图像素，
       两者同一尺度，所以先减后除就够；这里不要把 dpr 再乘一次（多乘一次的结果
       在 2 倍屏上是「点哪儿都取到左上角那块」）。 */
    tonePickAt(Math.round((x - view.tx) / view.scale), Math.round((y - view.ty) / view.scale));
}

/** 面板上「调色」那一行字：让用户不打开面板也知道这张图调过色 */
function toneSummary(): string {
    if (!toneOn()) return '';
    const on = TONE_KEYS.filter((k) => toneP[k] !== 0);
    return tonePreset && tonePreset !== 'none'
        ? (PRESETS.find((x) => x.id === tonePreset)?.name || '自定义')
        : `自定义 ${on.length} 项`;
}

function drawToneHist(): void {
    const cv = $('tnHistCv') as HTMLCanvasElement | null;
    if (!cv) return;
    const st = histOfToned();
    const dpr = window.devicePixelRatio || 1;
    /* 用 clientWidth 而不是固定宽：面板在窄窗口里会被挤，硬编码会画到外面去 */
    const cw = Math.max(80, Math.round((cv.clientWidth || 224) * dpr));
    const chh = Math.max(40, Math.round((cv.clientHeight || 64) * dpr));
    if (cv.width !== cw || cv.height !== chh) { cv.width = cw; cv.height = chh; }
    const g = cv.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, cw, chh);
    /* 峰值归一化用**对数**：一张大片纯色的图（白底商品图）线性归一化之后
       其余 255 格全部贴地，看起来像「直方图坏了」。log1p 能让两头的细节都露出来。 */
    let peak = 1;
    for (let i = 0; i < 256; i++) {
        peak = Math.max(peak, st.r[i], st.g[i], st.b[i]);
    }
    const hOf = (n: number): number => Math.log1p(n) / Math.log1p(peak);
    const chans: Array<[Uint32Array, string]> = [
        [st.r, 'rgba(255,82,82,0.72)'],
        [st.g, 'rgba(76,217,100,0.72)'],
        [st.b, 'rgba(64,156,255,0.72)']
    ];
    /* 三通道用 additive（lighter）叠：重叠处发白，这正是「三色对齐 = 灰」的直觉。
       分开画三张并排的小图会让「这张图偏黄还是偏蓝」需要心算。 */
    g.globalCompositeOperation = 'lighter';
    for (const [arr, col] of chans) {
        g.beginPath();
        g.moveTo(0, chh);
        for (let i = 0; i < 256; i++) {
            const x = (i / 255) * cw;
            const y = chh - hOf(arr[i]) * (chh - 2) - 0.5;
            g.lineTo(x, y);
        }
        g.lineTo(cw, chh);
        g.closePath();
        g.fillStyle = col;
        g.fill();
    }
    g.globalCompositeOperation = 'source-over';
    const clip = $('tnClip');
    if (clip) {
        clip.textContent = st.n
            ? `过曝 ${(st.clipHigh * 100).toFixed(1)}% · 欠曝 ${(st.clipLow * 100).toFixed(1)}%`
            : '没有可统计的像素';
        clip.classList.toggle('warn', st.n > 0 && (st.clipHigh > 0.02 || st.clipLow > 0.02));
    }
}

/** 参数 → 滑杆。表驱动，加一个新参数只要往这张表里加一行 */
const TONE_SLIDERS: Array<{ k: ToneNumKey; id: string; val: string; fmt: (v: number) => string }> = [
    { k: 'brightness', id: 'tnBright', val: 'tnBrightVal', fmt: (v) => String(v) },
    { k: 'contrast', id: 'tnContrast', val: 'tnContrastVal', fmt: (v) => String(v) },
    { k: 'saturation', id: 'tnSat', val: 'tnSatVal', fmt: (v) => String(v) },
    { k: 'temperature', id: 'tnTemp', val: 'tnTempVal', fmt: (v) => String(v) },
    { k: 'tint', id: 'tnTint', val: 'tnTintVal', fmt: (v) => String(v) },
    { k: 'highlights', id: 'tnHigh', val: 'tnHighVal', fmt: (v) => String(v) },
    { k: 'shadows', id: 'tnShadow', val: 'tnShadowVal', fmt: (v) => String(v) },
    { k: 'exposure', id: 'tnExpo', val: 'tnExpoVal', fmt: (v) => `${v > 0 ? '+' : ''}${v.toFixed(2)}EV` },
    { k: 'black', id: 'tnBlack', val: 'tnBlackVal', fmt: (v) => String(v) },
    { k: 'white', id: 'tnWhite', val: 'tnWhiteVal', fmt: (v) => String(v) },
    { k: 'vibrance', id: 'tnVib', val: 'tnVibVal', fmt: (v) => String(v) }
];

/** 色阶 5 个滑杆。<br> 现在有 11 + 5 = 16 条 range，门禁 tone/panel 里那个数字要跟着走。 */
const LV_SLIDERS: Array<{ k: keyof Levels; id: string; val: string; fmt: (v: number) => string }> = [
    { k: 'inB', id: 'lvInB', val: 'lvInBVal', fmt: (v) => String(v) },
    { k: 'inW', id: 'lvInW', val: 'lvInWVal', fmt: (v) => String(v) },
    { k: 'gamma', id: 'lvGamma', val: 'lvGammaVal', fmt: (v) => v.toFixed(2) },
    { k: 'outB', id: 'lvOutB', val: 'lvOutBVal', fmt: (v) => String(v) },
    { k: 'outW', id: 'lvOutW', val: 'lvOutWVal', fmt: (v) => String(v) }
];

function syncTonePanel(): void {
    const open = !($('tn') as HTMLElement).hidden;
    if (!open) return;
    for (const s of TONE_SLIDERS) {
        const el = $(s.id) as HTMLInputElement | null;
        if (el) {
            const v = toneP[s.k];
            if (Number(el.value) !== v) el.value = String(v);
        }
        const lab = $(s.val);
        if (lab) lab.textContent = s.fmt(toneP[s.k]);
    }
    for (const s of LV_SLIDERS) {
        const el = $(s.id) as HTMLInputElement | null;
        if (el) {
            const v = toneP.levels[s.k];
            if (Number(el.value) !== v) el.value = String(v);
        }
        const lab = $(s.val);
        if (lab) lab.textContent = s.fmt(toneP.levels[s.k]);
    }
    setTonePane(tonePane);
    /* 色阶端点改成**推挤**，不再「把对方的 min/max 绑死」。
       以前拖入黑到入白前一格就停住，想再往右必须先拖入白；出黑/出白同理。
       现在滑杆本身保持全量程，拖过邻居时由 input 处理把邻居推着走：
         · 入黑推到 ≥入白 → 入白 = 入黑+1（最多 255）
         · 入白拉到 ≤入黑 → 入黑 = 入白-1（最少 0）
         · 出黑推过出白 → 出白 = 出黑（允许相等）
         · 出白拉到出黑之下 → 出黑 = 出白
       这样组合始终合法（sanitizeLevels 不会整组退回默认），手感又是连续的。
       区间在这里复位成固定全量程，清掉旧版本动态绑定时留下的 max/min。 */
    {
        const inBEl = $('lvInB') as HTMLInputElement | null;
        const inWEl = $('lvInW') as HTMLInputElement | null;
        const outBEl = $('lvOutB') as HTMLInputElement | null;
        const outWEl = $('lvOutW') as HTMLInputElement | null;
        if (inBEl) inBEl.max = '254';
        if (inWEl) inWEl.min = '1';
        if (outBEl) outBEl.max = '255';
        if (outWEl) outWEl.min = '0';
    }
    syncConvPanel();
    for (const b of document.querySelectorAll<HTMLButtonElement>('#tnPresets button')) {
        b.classList.toggle('on', b.dataset.preset === tonePreset);
    }
    /* 我的预设：只切高亮（不重建 DOM），见 syncMyActive 的注释 */
    syncMyActive();
    /* 批量那一行跟着调色状态显隐（「有没有调过色」决定这一行该不该出现） */
    syncBatchTone();
    const hint = $('tnHint');
    if (hint) {
        /* 第 5 条：底部只保留「按住 \ 看原图」和按住时的状态。
           其余「拖滑杆实时预览 / 参数不烘进像素 / op 链合成」全部去掉。 */
        hint.textContent = tonePeek
            ? '正在看原图，松开\\回到调色结果'
            : '按住\\看原图';
    }
    const undo = $('tnUndo') as HTMLButtonElement | null;
    if (undo) undo.disabled = toneUndoStack.length === 0;
    const sum = $('tnState');
    if (sum) sum.textContent = toneOn() ? toneSummary() : '未调色';
    drawToneHist();
}

/* ---------------- 面板互斥（2026-12-04，P1） ----------------
 *
 * 现场：先开「调色」再开「裁剪」，两块面板同时挂在右侧 —— DOM 里两个 aside 都可见，
 * 用户看到的是两块叠在一起，不知道当前在改什么；点下面那块还会点穿。
 *
 * 为什么不在每个 open 里各写一遍「关掉别人」：十个面板 = 四十五对关系，
 * 写一遍就漏一遍（openTone 里漏了 scan/matte，openExport 里漏了 crop/rot/lvl/ps/pref）。
 * 这里只维护一张「谁开着」的判断表，开任何一个之前统一收掉其余的。
 *
 * 为什么不直接 cancel 掉别的：每个工具的「收」语义不一样 ——
 * 标注/标注场景要保留（flushAnnot 提交文字），拉平/透视要**完成**（角度/四角是用户已做的决定），
 * 裁剪/调色/扫描/抠图只是收面板（参数已经在文档里）。所以按工具调它自己的 exit。
 */
function closePanelById(id: string): void {
  switch (id) {
    /* 合并之后 'crop' 是整块面板：旋转段也可能开着，一起收掉。
       顺序是先旋转后裁剪：裁剪段开着时旋转段必然是收着的，反过来则不成立。 */
    case 'crop': if (rot.active()) exitRotate(); if (crop.state()) exitCrop(); break;
    /* 'rot' 只收旋转这一段：裁剪段若开着，它自己的坐标系还在用，不能顺手关掉 */
    case 'rot': if (rot.active()) exitRotate(); break;
    case 'ps': if (ps.active()) exitPersp(); break;
    case 'an': if (an.active()) exitAnnot(); break;
    case 'tn': if (!isHidden($('tn'))) exitTone(); break;
    case 'sc': if (scanCtl?.active()) exitScan(); break;
    /* AI 在算的时候不许收面板（用户第 3 条）：收了结果照样回来，
       于是「人在浏览态，图已经被抠了」。 */
    case 'mt':
      if (aiComputing) { showToast('AI 还在算（几秒），算完再关', 2400); break; }
      if (matteCtl?.active()) exitMatte();
      break;
    case 'ex': if (exportCtl?.active()) exitExport(); break;
    case 'pref': if (prefShown()) closePrefs(); break;
    default: break;
  }
}

/**
 * 「取消」的唯一入口（2026-12-04）。
 *
 * 用户的原话：所有编辑功能里不要右下角的取消按钮，取消用右上角的 × 代替。
 * 于是取消按钮从界面上撤掉，但**逻辑不搬家** —— 各模块的「退回到打开面板那一刻」
 * 写在它自己的取消按钮上（调色要退回参数、抠图要丢掉蒙版、扫描要撤回预览），
 * 这里只负责替用户点它一下，再收面板。搬家会把同一份语义复制八遍。
 *
 * 对没有取消按钮的面板（标注是常驻场景、设置、批处理）就是「收起」。
 */
function cancelTool(id: string): void {
  /* 合并面板：'crop' 这个 × 关的是**当前页签**。旋转段开着时要点旋转的取消
     （回到进面板那一刻的角度），点裁剪的取消会去动一条根本没打开的状态。 */
  if (id === 'crop' && ctRotOn()) {
    const rb = document.getElementById('rotCancel') as HTMLButtonElement | null;
    if (rb) rb.click();
    exitRotate();
    return;
  }
  const btn = document.getElementById(id + 'Cancel') as HTMLButtonElement | null;
  if (btn) btn.click();
  closePanelById(id);
}

/* ---------------- 编辑会话：完成 / 保存 / 退出（2026-12-08） ----------------
 *
 * 用户这一轮把「应用」「完成」「保存」「退出编辑」四件事分清了：
 *   底部「应用」  只确认当前这一步，不关面板、不写盘；
 *   顶部「完成」  先落当前步，再把文档写回原文件，面板留着（还能继续改）；
 *   完成 ▾       保存 / 另存为 / 放弃更改；
 *   ×            退出编辑；有未保存改动时问「保存并退出 / 放弃 / 取消」。
 *
 * 以前 × 等于「取消当前工具」，而「应用并收起」会直接退到浏览态 ——
 * 用户点完保存，界面已经不在编辑里了，只能从编辑菜单重新进。这里把两条路拆开。
 */

/** 面板 id → 「完成」按钮要落的那一步 */
const EDIT_PANEL_IDS = ['crop', 'ps', 'an', 'tn', 'sc', 'mt'] as const;
type EditPanelId = typeof EDIT_PANEL_IDS[number];

function editPanelOfTarget(target: string): EditPanelId | '' {
  if (target === 'ctApply') return 'crop';
  if (target === 'psApply') return 'ps';
  if (target === 'anApply') return 'an';
  if (target === 'tnDone') return 'tn';
  if (target === 'scDone') return 'sc';
  if (target === 'mtDone') return 'mt';
  return '';
}

/** 收起所有编辑面板（不动导出/设置） */
function closeEditPanels(): void {
  for (const id of EDIT_PANEL_IDS) closePanelById(id);
}

/**
 * 顶部「完成」与它的下拉。
 * 返回 true 表示已经走到写盘完成（或用户取消了另存为对话框）；false 表示失败/取消。
 */
let panelCompleting = false;
async function completePanel(target: string, mode: 'save' | 'as' | 'discard'): Promise<boolean> {
  const panel = editPanelOfTarget(target);
  if (!panel) return false;
  /* AI 正在算：这时候落步/保存/放弃都会让结果落进一个已经不成立的上下文
     （用户第 3 条：算的中途关掉编辑，回来时图已经被抠了）。 */
  if (aiComputing && panel === 'mt') {
    showToast('AI 还在算（几秒），算完再保存或退出', 2600);
    return false;
  }
  if (mode === 'discard') { cancelTool(panel); return true; }
  if (panelCompleting) return false;
  panelCompleting = true;
  /* 完成 = 落步 + 保存，但不退出编辑。旋转/persp 的保存路径会顺手收面板，
     保存成功后按原来的工具重新打开，保持“编辑还在”的语义。 */
  const wasRot = panel === 'crop' && ctRotOn();
  const wasPs = panel === 'ps';
  try {
    /* 先落当前这一步；不关面板。 */
    if (target === 'ctApply') {
      if (ctRotOn()) { if (rot.active()) rot.apply(true); }
      else await applyCropStay();
    } else if (target === 'psApply') {
      if (ps.active()) await ps.commit();
    } else if (target === 'mtDone') {
      if (matteCtl?.active()) syncMattePanel();
    } else if (target === 'anApply') {
      /* 标注没有「应用」按钮：正在打字的文字框先提交，图元本来就在场景里 */
      if (editTarget) closeTextEditor(true);
      syncAnnotPanel();
    }
    /* tn/sc 的参数本来就在状态里，保存时由 opsForExport 读取，不需要额外提交 */
    /* 另存为 = 导出。所有「另存为」都走导出面板，不再弹系统对话框；
       面板开着、编辑面板也不收，用户还能继续改。 */
    if (mode === 'as') {
      openExportFor();
      return true;
    }
    const r = await saveDoc(false);
    if (r && !r.canceled) {
      showToast('已保存', 1600);
      if (wasRot && !rot.active()) openRotate();
      if (wasPs && !ps.active()) togglePersp();
    }
    return !!r && !r.canceled;
  } catch (err) {
    console.error('[completePanel]', err);
    showToast('保存失败：' + ((err as Error)?.message || err), 3600);
    return false;
  } finally {
    panelCompleting = false;
  }
}

/**
 * 退出编辑的公共判断。
 *
 * 返回 'ok' = 可以走（保存过了，或本来就没改）；'discard' = 用户选了放弃；'cancel' = 留在编辑里。
 * **只问不关面板**：调用方决定是「就地退出」（exitEditing）还是「换图前先清场」（handlePaths）。
 */
async function leaveEditAsk(): Promise<'ok' | 'discard' | 'cancel'> {
  if (!editingLocked()) return 'ok';
  if (hasUnsavedChanges()) {
    const r = await askChoice({
      title: '退出编辑',
      msg: '这张图还有未保存的修改。要保存后再退出吗？',
      hint: '保存 = 写回原文件；放弃 = 丢掉这次编辑并重新载入原图。',
      saveText: '保存并退出',
      discardText: '放弃修改'
    });
    if (r === 'cancel') return 'cancel';
    if (r === 'save') {
      const ok = await saveDoc(false);
      return ok && !ok.canceled ? 'ok' : 'cancel';
    }
    return 'discard';
  }
  /* 没有未保存的修改也要问一句：从资源管理器双击/拖进来一张图，用户可能只是手滑，
     编辑面板一收，正在调的裁剪角度、标注全没了。 */
  const ok = await askConfirm({
    title: '退出编辑',
    msg: '这张图还在编辑，要退出编辑并打开新的图片吗？',
    hint: '编辑面板会一起收起来；还没应用的调整不会保留。',
    okText: '退出编辑'
  });
  return ok ? 'ok' : 'cancel';
}

/**
 * × / 编辑菜单取消勾选：退出编辑。
 * 有未保存改动才问，没改动直接收面板；放弃则从磁盘重载当前图。
 */
async function exitEditing(): Promise<void> {
  /* 抠图面板正在算 AI：退出编辑等于把面板拆掉，结果回来会落进浏览态（用户第 3 条）。 */
  if (aiComputing) { showToast('AI 还在算（几秒），算完再退出编辑', 2600); return; }
  const r = await leaveEditAsk();
  if (r === 'cancel') return;
  const p = last?.path || '';
  closeEditPanels();
  /* 只有「放弃」需要回到磁盘版本；保存后/未应用任何操作时直接收面板，避免再解码一次。 */
  if (r === 'discard' && p) await open(p, { keepView: true });
  updateStatus();
}

/**
 * 给 ps/an/tn/sc/mt 的标题栏补「完成 ▾」。
 *
 * 不直接改 index.html 的十处结构：这些面板的标题栏是各自模块画的/各自维护的，
 * 在运行时套一层和 crop 一样的结构，样式与事件都复用；漏一个也不会出现
 * 「这个面板没有完成」。
 */
function installDoneMenus(): void {
  for (const id of ['ps', 'an', 'tn', 'sc', 'mt'] as const) {
    const aside = document.getElementById(id);
    const head = aside?.querySelector('.cph') as HTMLElement | null;
    const done = head?.querySelector('.cpdone') as HTMLButtonElement | null;
    if (!head || !done || done.closest('.cpdw')) continue;
    done.textContent = '完成';
    done.title = '完成：应用当前步并保存（写回原文件），面板留着；右边 ▾ 可另存为';
    const wrap = document.createElement('span');
    wrap.className = 'cpdw';
    done.replaceWith(wrap);
    wrap.appendChild(done);
    const dd = document.createElement('button');
    dd.type = 'button';
    dd.className = 'cpdd';
    dd.dataset.drop = '1';
    dd.title = '保存 / 另存为 / 放弃更改';
    dd.setAttribute('aria-label', '保存方式');
    dd.setAttribute('aria-haspopup', 'true');
    dd.setAttribute('aria-expanded', 'false');
    dd.textContent = '▾';
    wrap.appendChild(dd);
    const menu = document.createElement('div');
    menu.className = 'cpdm';
    menu.hidden = true;
    menu.setAttribute('role', 'menu');
    menu.innerHTML =
      '<button type="button" role="menuitem" data-save="save">保存</button>' +
      '<button type="button" role="menuitem" data-save="as">另存为</button>' +
      '<button type="button" role="menuitem" data-save="discard">放弃更改</button>';
    wrap.appendChild(menu);
  }
  /* crop 的标题栏在 HTML 里已经写好了，只需把旧文案换掉 */
  const cropDone = document.querySelector('#crop .cpdw .cpdone') as HTMLButtonElement | null;
  if (cropDone) {
    cropDone.textContent = '完成';
    cropDone.title = '完成：应用当前步并保存（写回原文件），面板留着；右边 ▾ 可另存为';
  }
}

/** 关闭所有「完成 ▾」下拉 */
function closeDoneMenus(): void {
  document.querySelectorAll<HTMLElement>('.cpdm').forEach((m) => { m.hidden = true; });
  document.querySelectorAll<HTMLElement>('[data-drop]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
}

/**
 * Esc 走的取消（H6）。
 *
 * 「取消」按钮和 Esc 是**同一条路**：都丢弃未应用的部分，回到进入面板那一刻。
 * 之前两条路的差别不在语义，而在**信息**：点按钮的人刚看了按钮上的字，
 * 知道自己在放弃；按 Esc 的人只看到框没了，会以为「框还在、只是收起来了」。
 *
 * 所以这里只补一句话，不改行为 —— 有未应用的裁剪/透视时才提示，
 * 什么都没改时按 Esc 依旧安安静静地收面板。
 */
function escCancelTool(id: 'crop' | 'ps' | 'rot'): void {
  const dirty = dirtyTool();
  cancelTool(id);
  if (dirty === 'crop') showToast('已放弃未应用的裁剪（原图未改动）', 1800);
  else if (dirty === 'ps') showToast('已放弃未应用的透视（原图未改动）', 1800);
}

/** 除了 keep 之外，把其它工具面板都收掉 */function closeOtherTools(keep: string): void {
  for (const id of ['crop', 'rot', 'ps', 'an', 'tn', 'sc', 'mt', 'ex', 'pref']) {
    if (id !== keep) closePanelById(id);
  }
}

/**
 * 现在是不是「某个编辑工具正占着画布」。
 *
 * 只用来决定空格键归谁：编辑态给按住平移，浏览态给翻页。
 * 判断口径跟 anim.live() 一样是「有一层编辑在生效」，不是「面板可见」——
 * 面板收起了但角度/蒙版还在的情况，空格也该是平移。
 */
function editToolOpen(): boolean {
  return !!crop.state() || an.active() || ps.active() || !!rot.state()
    || !!matteCtl?.active() || !!scanCtl?.active() || !isHidden($('tn'));
}

/* ---------------- 离开编辑工具时的拦截（2026-12-05 R2 通用 23） ----------------
 *
 * 只有两个工具会**真的丢东西**：
 *   · 裁剪：`crop.close()` 把 `st` 置空，框与输出像素一起没了；
 *   · 透视：`ps.close()` 之后 `state()` 返回 null，四个角白拉了。
 * 其余工具都留着或已经落地，不在这里拦：
 *   · 旋转：切走前 `flushRotate()` 把角度烘进文档（不是丢，是落地）；
 *   · 标注：`an.close()` 只关掉交互层，场景还在（导出时才合成）；
 *   · 调色/抠图/扫描：各有自己的「应用」，切走时状态不清。
 * 把「没损失」的也弹一遍，用户会学会闭眼点「不保存」—— 那拦截就失效了。
 *
 * `guardBypass` 是给程序接口（门禁、批量、恢复重放）的：那些调用不带用户意图，
 * 弹窗只会把脚本挂死。
 */
let guardBypass = false;

/** 程序接口（门禁 / 探针 / 批量 / 恢复重放）调 open 时把拦截关掉：那些调用不带用户意图，
 *  弹一个「保存并切换」只会把脚本挂死。用户自己点按钮的路径照常问。 */
async function pvOpen<T>(fn: () => Promise<T> | T): Promise<T> {
  const prev = guardBypass;
  guardBypass = true;
  try { return await fn(); } finally { guardBypass = prev; }
}

/** 同步版：有些入口（`__pv.rotate.open()`）必须是同步生效的，见 openRotateAsk 的注释 */
function pvOpenSync<T>(fn: () => T): T {
  const prev = guardBypass;
  guardBypass = true;
  try { return fn(); } finally { guardBypass = prev; }
}

/** 当前压着没落地的几何工具（null = 没有） */
function dirtyTool(): 'crop' | 'ps' | null {
  /* #8（用户 2026-12-08）：只画了裁剪框、没点「应用」的不算修改。
     裁剪的应用会进 docOps，退出/切工具时由 docDirty 统一判断；
     这里再拦一次只会出现「我只画了个框，切个工具也问我保不保存」。 */
  const p = ps.state();
  if (p && !p.identity) return 'ps';
  return null;
}

/**
 * 「保存并切换」里等应用落地的上限。
 *
 * 正常一张 8000×6000 的裁剪应用不到 1.5 秒；但内存吃紧、磁盘 IO 卡住、
 * 或像素服务重启时，`cropApplying` 可能永远不 resolve。原来这里是无上限 await，
 * 界面就停在「点了一下保存并切换，什么都没发生」—— 既没进度也没退路（H5）。
 *
 * 超时后的口径：**这一趟切换作废**（返回 false，调用方原路返回），
 * 而不是「先切过去、后台慢慢应用」—— 后者会让下一个工具在当前坐标系上开始画，
 * 应用一落地坐标系又变，框整个错位。
 */
const COMMIT_WAIT_MS = 8000;

/** 把当前那个工具「保存」掉（= 点它自己的主按钮，与用户按同一个入口）。
 *  返回 false = 超时没落地，调用方应放弃这次切换。 */
async function commitDirtyTool(id: 'crop' | 'ps'): Promise<boolean> {
  const wait = <T,>(p: Promise<T>): Promise<T | 'timeout'> => Promise.race([
    p,
    new Promise<'timeout'>((r) => { setTimeout(() => r('timeout'), COMMIT_WAIT_MS); })
  ]);
  const timeout = (): false => {
    showToast(`应用这步超过 ${COMMIT_WAIT_MS / 1000} 秒还没完成，这次切换已取消（原图未改动）`, 4200);
    return false;
  };
  if (id === 'crop') {
    const b = document.getElementById('cropApply') as HTMLButtonElement | null;
    if (b && !b.disabled) b.click();
    if (cropApplying) {
      const r = await wait(cropApplying.catch(() => null));
      if (r === 'timeout') return timeout();
    }
    return true;
  }
  const b = document.getElementById('psApply') as HTMLButtonElement | null;
  if (b && !b.disabled) b.click();
  /* 透视的 commit 是同步发起、异步落地的：轮询到 state 变空为止，
     最多等 1.2 秒（失败时不要把整个切换卡死）。 */
  for (let i = 0; i < 12; i += 1) {
    if (!ps.state()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}

/**
 * 打开另一个工具之前问一句。返回 false = 用户选了「取消」，调用方应原路返回。
 *
 * `to` 是即将打开的工具：从裁剪切到裁剪（比如只是重开面板）不该问自己。
 */
async function guardLeavingTool(to: string): Promise<boolean> {
  if (guardBypass) return true;
  const id = dirtyTool();
  if (!id || id === to) return true;
  /* 2026-12-09（用户第 2 条）：透视的四角调整不算「要保存的操作」——
     切工具、关面板都直接丢，不问、不提示。裁剪仍然问（框有像素范围含义）。 */
  if (id === 'ps') return true;
  const name = id === 'crop' ? '裁剪' : '透视矫正';
  const what = id === 'crop' ? '裁剪框里的范围还没写进文档' : '透视拉好的四个角还没应用';
  const r = await askChoice({
    title: `还有没应用的${name}`,
    msg: `${what}，切到别的工具就会丢掉。`,
    hint: '「保存并切换」会先应用它，再打开下一个工具。',
    saveText: '保存并切换',
    discardText: '放弃修改',
    cancelText: '取消'
  });
  if (r === 'cancel') return false;
  if (r === 'save' && !(await commitDirtyTool(id))) return false;
  /* 'discard' 什么都不用做：调用方紧接着的 exitCrop / flushPersp 就是「清零」 */
  return true;
}

async function openTone(): Promise<void> {
    if (gridMode) { showToast('网格里没有「正在看的这一张」：先点开一张图，再调色', 2600); return; }
    /* R2 通用 23：切走之前先问一句（只对「真的会丢」的裁剪/透视） */
    if (!(await guardLeavingTool('tn'))) return;
    /* 与标注同一个理由：调色排在几何之后，未落地的旋转/拉平/透视必须先完成，
       否则「预览按旧坐标系、导出按新坐标系」—— 两边都觉得自己对。 */
      flushPersp();
    if (!(await flushRotate())) return;
    if (crop.state()) exitCrop();
    if (!cur) { showToast('先打开一张图片再调色', 2000); return; }
    if (an.active()) exitAnnot();
    closeOtherTools('tn');
    toneEnter = cloneTone(toneP);
    convEnter = cloneConv(convP);
    ($('tn') as HTMLElement).hidden = false;
    ensureHistSrc();
    syncTonePanel();
    updateStatus();
}

function exitTone(): void {
    if (($('tn') as HTMLElement).hidden) return;
    /* 取色态必须跟着面板一起退：面板藏了、取色还挂着的话，用户下一次点画布
       会莫名其妙地改掉色温（而且看不见是哪来的）。 */
    stopTonePick();
    ($('tn') as HTMLElement).hidden = true;
    tonePeek = false;
    draw(false);
    updateStatus();
}

function toggleTone(): void {
    if (!($('tn') as HTMLElement).hidden) exitTone();
    else void openTone();
}

function resetTone(): void {
    pushToneUndo();
    toneP = cloneTone(TONE0);
    tonePreset = 'none';
    /* 「所有参数归零」包括细节层 —— 只退调色的话用户看到的是「按了重置画面还锐着」 */
    setConv(CONV0);
    afterToneChange();
    showToast('已重置调色与细节', 1400);
}

function bindTonePanel(): void {
    const box = $('tnPresets');
    if (box) {
        box.textContent = '';
        for (const p of PRESETS) {
            const b = document.createElement('button');
            b.type = 'button';
            b.dataset.preset = p.id;
            b.textContent = p.name;
            if (p.id === 'none') b.classList.add('on');
            b.title = p.id === 'auto' ? '自动：按这张图的直方图定亮度与对比' : (p.id === 'none' ? '回到没有调色的状态' : `预设：${p.name}`);
            b.addEventListener('click', () => {
                pushToneUndo();
                toneP = p.id === 'auto' ? toneAutoParams() : cloneTone(p.p || TONE0);
                tonePreset = p.id;
                afterToneChange();
            });
            box.appendChild(b);
        }
    }
    for (const s of TONE_SLIDERS) {
        const el = $(s.id) as HTMLInputElement | null;
        if (!el) continue;
        /* 快照取在**动作开始**：滑杆一次拖动会发几十个 input，
           每个都 push 就等于把 20 步历史全用在这一次拖动上，撤销一次只退一格。
           指针按下 / 键盘按下时各记一次，拖动过程中的连续变化合成一步。 */
        el.addEventListener('pointerdown', () => pushToneUndo());
        el.addEventListener('keydown', () => pushToneUndo());
        el.addEventListener('input', () => {
            if (toneUndoStack.length === 0) pushToneUndo();
            toneP = { ...toneP, [s.k]: parseFloat(el.value) };
            tonePreset = matchPreset(toneP);
            afterToneChange();
        });
    }
    for (const s of LV_SLIDERS) {
        const el = $(s.id) as HTMLInputElement | null;
        if (!el) continue;
        el.addEventListener('pointerdown', () => pushToneUndo());
        el.addEventListener('keydown', () => pushToneUndo());
        el.addEventListener('input', () => {
            if (toneUndoStack.length === 0) pushToneUndo();
            const next = cloneTone(toneP);
            const lv = { ...next.levels, [s.k]: parseFloat(el.value) };
            /* （用户改口）：端点碰到邻居就**卡住不动**，不推着邻居走。
               入黑/入白始终保持至少 1 级间隔；出黑/出白允许相等（全黑/全白是合法输出）。 */
            if (s.k === 'inB') {
                lv.inB = Math.max(0, Math.min(254, lv.inB));
                if (lv.inB >= lv.inW) lv.inB = Math.max(0, lv.inW - 1);
            } else if (s.k === 'inW') {
                lv.inW = Math.max(1, Math.min(255, lv.inW));
                if (lv.inW <= lv.inB) lv.inW = Math.min(255, lv.inB + 1);
            } else if (s.k === 'outB') {
                lv.outB = Math.max(0, Math.min(255, lv.outB));
                if (lv.outB > lv.outW) lv.outB = lv.outW;
            } else if (s.k === 'outW') {
                lv.outW = Math.max(0, Math.min(255, lv.outW));
                if (lv.outW < lv.outB) lv.outW = lv.outB;
            }
            next.levels = lv;
            /* 走 sanitizeTone 而不是直接赋值：程序路径/旧工程文件递进来的非法值仍要被拒；
               但 UI 这条路经过上面的夹取后一定合法，不会整组退回默认。 */
            toneP = sanitizeTone(next);
            tonePreset = matchPreset(toneP);
            afterToneChange();
        });
    }
    bindToneCurve();
    bindConvPanel();
    /* 我的预设 / LUT（A4）。绑定在这里而不是启动时一次性绑：bindTonePanel 是
       「面板 DOM 建好」的那一处，绑定漏掉时的表现是「按钮点了没反应」，
       放在别处就得靠记住「还有一处也要绑」。 */
    {
        const sv = $('tnPreSave');
        if (sv) sv.addEventListener('click', () => { if (preNaming) closePreNaming(); else openPreNaming(); });
        const ad = $('tnPreAdd');
        if (ad) {
            ad.addEventListener('click', () => {
                const inp = $('tnPreName') as HTMLInputElement | null;
                void addMyPreset(inp ? inp.value : '').then((it) => { if (it) { closePreNaming(); } });
            });
        }
        const cn = $('tnPreCancel');
        if (cn) cn.addEventListener('click', () => closePreNaming());
        const nm = $('tnPreName') as HTMLInputElement | null;
        if (nm) {
            nm.addEventListener('keydown', (e) => {
                /* 回车保存、Esc 取消。必须 stopPropagation：主键盘处理器把 Esc 当
                   「退出当前工具」，不拦的话用户按 Esc 取消命名会顺手退出调色面板。 */
                if (e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    void addMyPreset(nm.value).then((it) => { if (it) closePreNaming(); });
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    closePreNaming();
                }
            });
        }
        const lut = $('tnLut');
        if (lut) lut.addEventListener('click', () => { void exportToneLut(); });
        /* 批量套用的开关（在导出面板里）。默认勾上，用户取消就记住这次会话的选择 ——
           不写盘：它跟着「当前这套调色」走，而调色本身都不落盘。 */
        const bt = $('exTone') as HTMLInputElement | null;
        if (bt) {
            bt.checked = batchToneWant;
            bt.addEventListener('change', () => { batchToneWant = bt.checked; });
        }
    }
    const undo = $('tnUndo');
    if (undo) undo.addEventListener('click', () => { undoTone(); });
    /* 吸管（P1-26）：再点一次同一个按钮 = 取消，不用去别处找「取消」 */
    const pick = $('tnPick');
    if (pick) {
        pick.addEventListener('click', () => {
            if (tonePicking) stopTonePick();
            else startTonePick();
        });
    }
    const reset = $('tnReset');
    if (reset) reset.addEventListener('click', () => resetTone());    /* 「取消」= 退回打开面板那一刻。和「完成」的区别要说清楚：
       完成是收起面板、参数留着；取消是连参数一起退掉。 */
    const cancel = $('tnCancel');
    if (cancel) {
        cancel.addEventListener('click', () => {
            if (toneOn() || !isNeutral(toneEnter)) {
                toneP = cloneTone(toneEnter);
                tonePreset = matchPreset(toneP);
                refreshTone();
            }
            /* 细节层同一个口径：退到打开面板那一刻。先作废缓存再算一次，
               否则 convFor 仍等于底图，convLayer 会把旧结果继续拿出来用。 */
            if (convOn() || !isConvNeutral(convEnter)) setConv(convEnter);
            exitTone();
        });
    }
    const done = $('tnDone');
    if (done) {
      /* 用户第 13 条：底部这颗只「确认这一步」，不关面板、不保存。
         调色参数本来就是实时的，所以确认动作只是重算一遍并给个反馈。 */
      done.textContent = '应用';
      done.title = '应用当前调色（面板留着；保存/导出时才写成像素）';
      done.addEventListener('click', () => {
        refreshTone();
        showToast('已应用调色', 1200);
      });
    }
}

/* ---------------- 色阶 + 曲线（P1-26 A1） ----------------
 *
 * 两件东西共用一条规矩：**只改参数，不碰像素**。它们折进 toneTables 的同一张 lut，
 * 所以预览（GL 查表）与导出（main.js 查同一张表）自动一致，不需要各写一遍。
 *
 * 交互上刻意与 PS 对齐（用户的手是照着 PS 练出来的）：
 *   拖点           → 改一个控制点
 *   双击空白       → 加点；双击已有的点 → 删点（端点不能删）
 *   右键           → 复位当前通道
 *   端点只能上下拖 → x 锁在 0/1。允许端点往里拖会做出「输入 0.2 以下全黑」的
 *                    效果，那与色阶的「输入黑场」是同一件事，两处都能做会让用户
 *                    不知道关掉哪一个才能恢复。
 */
/** 当前在编辑哪条曲线。不动参数，所以不进撤销栈也不进快照 */
let toneCvCh: CurveCh = 'rgb';

/** 曲线画布的内边距（CSS px）：端点落在 (0,0)/(1,1) 时也要看得见、抓得住 */
const CVC_PAD = 7;
/** 抓点的容差（CSS px）。9 是「手指/鼠标都不用瞄」的下限；再大就会抓到隔壁点 */
const CVC_HIT = 9;

const CV_COL: Record<CurveCh, string> = {
    rgb: '#e8e8e8', r: '#ff7a6e', g: '#5fd07f', b: '#6fa8ff'
};

/** 曲线点 → 画布 CSS 坐标（(0,0) 在左下） */
function cvToPx(w: number, h: number, p: { x: number; y: number }): [number, number] {
    return [CVC_PAD + p.x * (w - 2 * CVC_PAD), h - CVC_PAD - p.y * (h - 2 * CVC_PAD)];
}

function drawToneCurve(): void {
    const c = $('tnCv') as HTMLCanvasElement | null;
    if (!c) return;
    const ratio = dpr();
    const w = Math.max(80, Math.round((c.clientWidth || 224)));
    const h = Math.max(60, Math.round((c.clientHeight || 132)));
    const bw = Math.round(w * ratio), bh = Math.round(h * ratio);
    if (c.width !== bw || c.height !== bh) { c.width = bw; c.height = bh; }
    const g = c.getContext('2d');
    if (!g) return;
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, w, h);
    /* 网格 4×4 + 对角线：对角线的意义是「这条线以下就是压暗」。没有它，
       用户看不出自己拉的形状到底让画面变亮还是变暗。 */
    g.strokeStyle = 'rgba(255,255,255,0.10)';
    g.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
        const x = CVC_PAD + (i / 4) * (w - 2 * CVC_PAD);
        const y = CVC_PAD + (i / 4) * (h - 2 * CVC_PAD);
        g.beginPath(); g.moveTo(x, CVC_PAD); g.lineTo(x, h - CVC_PAD); g.stroke();
        g.beginPath(); g.moveTo(CVC_PAD, y); g.lineTo(w - CVC_PAD, y); g.stroke();
    }
    g.strokeStyle = 'rgba(255,255,255,0.22)';
    g.setLineDash([3, 3]);
    g.beginPath();
    g.moveTo(...(cvToPx(w, h, { x: 0, y: 0 }) as [number, number]));
    g.lineTo(...(cvToPx(w, h, { x: 1, y: 1 }) as [number, number]));
    g.stroke();
    g.setLineDash([]);
    /* 先画其它三条（暗），再画当前这条（亮）：单通道曲线是一次「偏色」，
       而偏色是在看别的通道时形成的，四条都亮着反而分不清谁是谁。 */
    for (const ch of CURVE_CH) {
        const pts = toneP.curves[ch];
        const on = ch === toneCvCh;
        g.strokeStyle = CV_COL[ch];
        g.globalAlpha = on ? 1 : 0.30;
        g.lineWidth = on ? 2 : 1;
        g.beginPath();
        for (let i = 0; i <= 96; i++) {
            const x = i / 96;
            const [px, py] = cvToPx(w, h, { x, y: curveEval(pts, x) });
            if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
        }
        g.stroke();
        if (!on) continue;
        for (const p of pts) {
            const [px, py] = cvToPx(w, h, p);
            g.beginPath();
            g.arc(px, py, 3.6, 0, Math.PI * 2);
            g.fillStyle = 'rgba(16,16,18,0.9)';
            g.fill();
            g.lineWidth = 1.6;
            g.strokeStyle = CV_COL[ch];
            g.stroke();
        }
    }
    g.globalAlpha = 1;
    const info = $('tnCvInfo');
    if (info) {
        const pts = toneP.curves[toneCvCh];
        const id = curveEval(pts, 0.5);
        info.textContent = `${toneCvCh.toUpperCase()} · ${pts.length} 点 · 中间 0.5 → ${Math.round(id * 255)}`;
    }
}

/** 当前通道第 i 个点 → 参数（克隆整份，别原地改：撤销栈里存的是深拷贝，
 *  但 `toneP` 自己的数组会被 `cloneTone` 之外的地方共享 —— 只有一处写法最安全） */
function setCurvePts(ch: CurveCh, pts: Array<{ x: number; y: number }>): void {
    const next = cloneTone(toneP);
    next.curves[ch] = pts.map((q) => ({ x: q.x, y: q.y }));
    toneP = sanitizeTone(next);
    tonePreset = matchPreset(toneP);
}

/** 抓到哪个点。返回 -1 = 没抓到 */
function cvHitPoint(w: number, h: number, cx: number, cy: number): number {
    const pts = toneP.curves[toneCvCh];
    let best = -1, bestD = CVC_HIT;
    for (let i = 0; i < pts.length; i++) {
        const [px, py] = cvToPx(w, h, pts[i]);
        const d = Math.hypot(px - cx, py - cy);
        if (d <= bestD) { bestD = d; best = i; }
    }
    return best;
}

/** 画布坐标 → 曲线坐标（夹到 0..1） */
function cvFromPx(w: number, h: number, cx: number, cy: number): { x: number; y: number } {
    const x = (cx - CVC_PAD) / Math.max(1, w - 2 * CVC_PAD);
    const y = (h - CVC_PAD - cy) / Math.max(1, h - 2 * CVC_PAD);
    return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
}

let cvDrag = -1;

type TonePane = 'basic' | 'levels' | 'curve' | 'detail';
/** 当前页签。不动参数，也不进快照 —— 它只是「面板显示哪一栏」 */
let tonePane: TonePane = 'basic';

function setTonePane(name: TonePane): void {
    tonePane = name;
    for (const b of document.querySelectorAll<HTMLButtonElement>('#tnTabs button')) {
        const on = b.dataset.tab === name;
        b.classList.toggle('on', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    const map: Array<[TonePane, string]> = [['basic', 'tnPaneBasic'], ['levels', 'tnPaneLevels'], ['curve', 'tnPaneCurve'], ['detail', 'tnPaneDetail']];
    for (const [k, id] of map) {
        const el = $(id);
        if (el) el.hidden = k !== name;
    }
    /* 画布在 display:none 里 clientWidth 是 0，那时画出来的是 224×132 的「假尺寸」，
       切回来时尺寸对不上（线条被拉伸）。所以只在可见时画。 */
    if (name === 'curve') drawToneCurve();
}

function bindToneCurve(): void {
    const c = $('tnCv') as HTMLCanvasElement | null;
    if (!c) return;
    const size = (): [number, number] => [c.clientWidth || 224, c.clientHeight || 132];
    const local = (e: PointerEvent | MouseEvent): { x: number; y: number } => {
        const r = c.getBoundingClientRect();
        return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    for (const b of document.querySelectorAll<HTMLButtonElement>('#tnTabs button')) {
        b.addEventListener('click', () => setTonePane((b.dataset.tab as TonePane) || 'basic'));
    }
    for (const b of document.querySelectorAll<HTMLButtonElement>('#tnCvCh button')) {
        b.addEventListener('click', () => {
            toneCvCh = (b.dataset.ch as CurveCh) || 'rgb';
            for (const o of document.querySelectorAll<HTMLButtonElement>('#tnCvCh button')) {
                o.classList.toggle('on', o === b);
            }
            drawToneCurve();
        });
    }
    c.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        const [w, h] = size();
        const p = local(e);
        const i = cvHitPoint(w, h, p.x, p.y);
        if (i < 0) return;      // 空白处单击不加点：多点和少点都是它（双击才加）
        e.preventDefault();
        cvDrag = i;
        pushToneUndo();
        c.setPointerCapture(e.pointerId);
    });
    c.addEventListener('pointermove', (e) => {
        if (cvDrag < 0) return;
        const [w, h] = size();
        const q = cvFromPx(w, h, local(e).x, local(e).y);
        const pts = toneP.curves[toneCvCh].map((o) => ({ x: o.x, y: o.y }));
        const i = cvDrag;
        /* 端点锁 x（见上面的注释），中间点不许跨过邻居 —— 跨过去会让曲线自交，
           而自交的曲线在 curveEval 里是「按 x 找段」找不到段，画面上表现为一段平线。 */
        if (i === 0) q.x = 0;
        else if (i === pts.length - 1) q.x = 1;
        else {
            const lo = pts[i - 1].x + 1 / 255;
            const hi = pts[i + 1].x - 1 / 255;
            q.x = Math.max(lo, Math.min(hi, q.x));
        }
        pts[i] = q;
        setCurvePts(toneCvCh, pts);
        afterToneChange();
    });
    const end = (e: PointerEvent): void => {
        if (cvDrag < 0) return;
        cvDrag = -1;
        try { c.releasePointerCapture(e.pointerId); } catch { /* 指针已经不在画布上 */ }
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    /* 双击：空白加点、点上删点 */
    c.addEventListener('dblclick', (e) => {
        e.preventDefault();
        const [w, h] = size();
        const p = local(e);
        const i = cvHitPoint(w, h, p.x, p.y);
        const pts = toneP.curves[toneCvCh].map((o) => ({ x: o.x, y: o.y }));
        if (i >= 0) {
            if (i === 0 || i === pts.length - 1) {
                showToast('两个端点不能删（端点决定最暗和最亮去哪）', 2200);
                return;
            }
            if (pts.length <= 2) { showToast('至少要留两个点', 1800); return; }
            pushToneUndo();
            pts.splice(i, 1);
            setCurvePts(toneCvCh, pts);
        } else {
            if (pts.length >= CURVE_MAX) {
                showToast(`一条曲线最多 ${CURVE_MAX} 个点`, 2200);
                return;
            }
            pushToneUndo();
            const q = cvFromPx(w, h, p.x, p.y);
            pts.push(q);
            pts.sort((a, b) => a.x - b.x);
            setCurvePts(toneCvCh, pts);
        }
        afterToneChange();
    });
    c.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const ch = toneCvCh;
        pushToneUndo();
        setCurvePts(ch, [{ x: 0, y: 0 }, { x: 1, y: 1 }]);
        afterToneChange();
        showToast(`已复位 ${ch === 'rgb' ? '复合' : ch.toUpperCase()} 曲线`, 1600);
    });
    const rv = $('tnCvReset');
    if (rv) {
        rv.addEventListener('click', () => {
            pushToneUndo();
            setCurvePts(toneCvCh, [{ x: 0, y: 0 }, { x: 1, y: 1 }]);
            afterToneChange();
        });
    }
    const lr = $('tnLvReset');
    if (lr) {
        lr.addEventListener('click', () => {
            pushToneUndo();
            const next = cloneTone(toneP);
            next.levels = { ...LEVELS0 };
            toneP = sanitizeTone(next);
            tonePreset = matchPreset(toneP);
            afterToneChange();
        });
    }
}

/* ---------------- 我的预设 + 导出 3D LUT（P1-26 A4） ----------------
 *
 * 两件事摆在一起，因为它们共享同一个前提：**当前参数必须能完整地拿出去**。
 *   预设 = 存进设置，下次点一下就回来（含色阶与曲线 —— 只存 11 个数字等于"存了个大概"）；
 *   LUT  = 存成 .cube 文件，给 Resolve / OBS / ffmpeg 用。
 *
 * 三处「别踩」写在前面，后面代码里不再重复：
 *   ① 存的是 `cloneTone(toneP)`，不是 `toneP`。曲线是数组，共享引用的话
 *      「存完再拖一下曲线」会把预设本身也改掉。
 *      **但要说实话**：这一条目前**没有任何判据能证伪** —— 拿掉 cloneTone 之后
 *      gate 与纯函数自检都还是绿的（`docs/cube-mutations.json` 的 m5，记 INCONCLUSIVE）。
 *      原因是真兜住这件事的不是这里，是下面第 ②：「落盘回来的那一份」会再过一遍
 *      normalizeMyPresets → sanitizeTone，那里本来就深拷贝。所以这个 clone 是双保险：
 *      防的是将来有人把第 ② 摘掉、或者把保存改成"先塞进内存再异步落盘"。
 *      谁要删它，先看 m5 的备注。
 *   ② 落盘之后**用主进程洗回来的那一份**覆盖内存。界面显示的东西必须等于盘上的东西，
 *      否则会出现「面板上有 24 条、下次开机少 3 条」这种没法解释的差。
 *   ③ LUT 的默认值不是白纸：没调过色时导出的是一张**恒等表**（合法但没用），
 *      所以要明说一句，别让用户以为导出失败了。
 */

/** 用户预设。数组顺序 = 面板顺序（不按 id 排序：用户存的时候就是这个顺序） */
let myPre: MyTonePreset[] = [];
/** 起名行是否展开。纯 UI 状态，不进撤销栈、不进快照 */
let preNaming = false;

function renderMyPresets(): void {
    const box = $('tnMyPresets');
    const cnt = $('tnMyCount');
    if (cnt) cnt.textContent = String(myPre.length);
    if (box) {
        box.textContent = '';
        for (const it of myPre) {
            const b = document.createElement('button');
            b.type = 'button';
            b.dataset.my = it.id;
            b.textContent = it.name;
            b.title = `应用预设「${it.name}」；右键删除`;
            b.addEventListener('click', () => applyMyPreset(it.id));
            /* 右键删除而不是加个 × 小按钮：面板已经 240px 宽，每个格子再塞一个 ×
               会把名字挤成两个字。删除是低频动作，藏进右键够用，且有 toast 回执。 */
            b.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                void delMyPreset(it.id);
            });
            box.appendChild(b);
        }
    }
    const row = $('tnPreRow');
    if (row) row.hidden = !preNaming;
    syncMyActive();
}

/** 只切高亮，不重建 DOM —— 拖滑杆时每帧都会走到这里，重建 24 个按钮是白烧。
 *  高亮条件是「参数与这条预设逐项相同」（sameTone），不是「上次点是它」：
 *  用户应用之后再拖一格，按钮就该灭掉，否则他会以为预设还在生效。 */
function syncMyActive(): void {
    const box = $('tnMyPresets');
    if (!box) return;
    for (const b of box.querySelectorAll<HTMLButtonElement>('button[data-my]')) {
        const it = myPre.find((x) => x.id === b.dataset.my);
        b.classList.toggle('on', !!it && sameTone(toneP, it.p));
    }
}

function applyMyPreset(id: string): void {
    const it = myPre.find((x) => x.id === id);
    if (!it) { showToast('这条预设不在了（可能在别处删掉了）', 2600); return; }
    pushToneUndo();
    toneP = cloneTone(it.p);
    /* 走 matchPreset 而不是写死 ''：用户可能存了一组与内置「黑白」完全相同的参数，
       那点「黑白」也应该亮着 —— 参数一致就是一致。 */
    tonePreset = matchPreset(toneP);
    afterToneChange();
    showToast(`已应用预设「${it.name}」`, 1400);
}

function defaultPreName(): string {
    const used = new Set(myPre.map((x) => x.name));
    for (let i = myPre.length + 1; i < 400; i++) {
        const n = `预设 ${i}`;
        if (!used.has(n)) return n;
    }
    return '预设';
}

function openPreNaming(): void {
    preNaming = true;
    const row = $('tnPreRow');
    if (row) row.hidden = false;
    const inp = $('tnPreName') as HTMLInputElement | null;
    if (inp) {
        /* 预填「预设 N」而不是留空：空名字会被 normalizeMyPresets 丢掉，
           于是「点了保存却什么都没发生」—— 那种失败没人能自己查出来。 */
        inp.value = defaultPreName();
        inp.focus();
        inp.select();
    }
}

function closePreNaming(): void {
    preNaming = false;
    const row = $('tnPreRow');
    if (row) row.hidden = true;
}

/** 把 list 整份写盘，并用**主进程洗过的结果**替换内存里的那一份。 */
async function saveMyPresets(list: MyTonePreset[]): Promise<boolean> {
    if (!api.setTonePresets) { showToast('当前壳不能存预设（请用安装版）', 2800); return false; }
    const r = await api.setTonePresets(list as unknown as Array<Record<string, unknown>>).catch(() => null);
    if (!r || !r.ok) { showToast('预设保存失败：' + ((r && r.error) || '主进程没有返回'), 3600); return false; }
    const back = normalizeMyPresets(r.list);
    myPre = back.list;
    if (back.dropped) showToast(`有 ${back.dropped} 条预设不合法，没有存进去`, 3200);
    renderMyPresets();
    return true;
}

async function addMyPreset(name: string): Promise<MyTonePreset | null> {
    const nm = String(name == null ? '' : name).trim().slice(0, MY_PRESET_NAME_MAX);
    if (!nm) { showToast('给预设起个名字（名字不能是空的）', 2400); return null; }
    if (myPre.length >= MY_PRESET_MAX) {
        showToast(`最多 ${MY_PRESET_MAX} 条 —— 右键删一条再存`, 3200);
        return null;
    }
    const p = cloneTone(toneP);   // 双保险，不是承重墙 —— 见文件头第 ① 与 m5 的备注
    const item: MyTonePreset = { id: nextMyPresetId(myPre), name: nm, p };
    /* 中性参数不拦（用户可能就想存一个「回到原样」），但要说清楚它等于内置的「原图」，
       否则下次点它「什么都没变」会被当成预设坏了。 */
    if (isNeutral(p)) showToast('这份参数和原图一样，存下来等于内置的「原图」', 2600);
    if (!(await saveMyPresets([...myPre, item]))) return null;
    /* 用洗回来的那一条（id 可能被改写）作为返回值 */
    return myPre.find((x) => x.name === nm) || item;
}

async function delMyPreset(id: string): Promise<boolean> {
    const it = myPre.find((x) => x.id === id);
    if (!it) return false;
    /* 和裁剪形状删除一致，先弹确认 —— 预设是本机数据，删错了要重调一遍再存。 */
    const ok = await askConfirm({
        title: '删除预设',
        msg: `确定删除调色预设「${it.name}」？`,
        hint: '删除后无法恢复。',
        okText: '删除'
    });
    if (!ok) return false;
    if (!(await saveMyPresets(myPre.filter((x) => x.id !== id)))) return false;
    showToast(`已删除预设「${it.name}」`, 2000);
    return true;
}

/** 导出的文件名：跟当前图同名，加 `-lut33`。没有当前图就叫 `tone-lut33` */
function lutFileName(size: number): string {
    const base = last && last.path
        ? (last.path.split(/[\\/]/).pop() || 'tone').replace(/\.[^./\\]+$/, '')
        : 'tone';
    return `${base}-lut${size}.cube`;
}

/**
 * 生成 `.cube` 文本并写盘（对话框之后的那一段）。
 *
 * 单独拆出来是为了让门禁能驱动**同一段代码**：原生保存对话框在无头环境里点不了，
 * 而白名单、无 BOM、文件名、标题这些真正会出错的地方全在对话框之后。
 * 让判据绕开 exportToneLut 自己拼一次 saveText，等于测了另一条路。
 */
async function writeToneLut(dest: string, size = CUBE_SIZE): Promise<{ ok: boolean; size?: number; error?: string }> {
    if (!api.saveText) return { ok: false, error: '当前壳没有写文件的通道' };
    const n = Math.max(2, Math.min(65, Math.round(Number(size) || CUBE_SIZE)));
    const base = last && last.path ? (last.path.split(/[\\/]/).pop() || '') : '';
    const text = cubeText(toneP, { size: n, title: base ? `阅图 ${n}³ · ${base}` : `阅图 ${n}³` });
    /* bom:false 是硬要求 —— .cube 前面多三个字节，Resolve/ffmpeg 会把第一行读成乱码，
       整份 LUT 被当成空文件（文件看着有内容，软件里什么也没变）。 */
    const r = await api.saveText(dest, text, { bom: false });
    if (!r) return { ok: false, error: '主进程没有返回' };
    return { ok: !!r.ok, size: r.size, error: r.error };
}

async function exportToneLut(size = CUBE_SIZE): Promise<boolean> {
    if (!api.saveDialog || !api.saveText) {
        showToast('当前壳没有写文件的通道（请用安装版）', 2600);
        return false;
    }
    const n = Math.max(2, Math.min(65, Math.round(Number(size) || CUBE_SIZE)));
    const dest = await api.saveDialog({
        title: `导出 ${n}³ 3D LUT`,
        defaultPath: lutFileName(n),
        filters: [{ name: '3D LUT (.cube)', extensions: ['cube'] }]
    });
    if (!dest) return false;
    const r = await writeToneLut(dest, n);
    if (r.ok) {
        const kb = Math.round((r.size || 0) / 1024);
        showToast(isNeutral(toneP)
            ? `已导出 ${n}³ LUT（${kb}KB）—— 当前没调过色，这是一张恒等表`
            : `已导出 ${n}³ LUT（${kb}KB）`, 3600);
        return true;
    }
    showToast('导出 LUT 失败：' + (r.error || '未知错误'), 3800);
    return false;
}

/**
 * 按住 `\` 看原图（P1 的前后对比）。
 * 为什么单独挂一对 keydown/keyup 而不是塞进主键盘处理器：主处理器按「工具态」分派，
 * 而 `\` 要的是**持续按压**语义 —— 按下显示原图、松手回来。
 * `e.repeat` 必须忽略：按住不放时 keydown 会连发，每次重画 2.2MP 会卡死。
 *
 * 窗口失焦也要复位：按住 `\` 切到别的窗口，keyup 永远收不到，
 * 回来时画面一直停在原图上，用户会以为「调色丢了」。
 */
function bindTonePeek(): void {
    const set = (on: boolean): void => {
        if (tonePeek === on) return;
        tonePeek = on;
        draw(false);
        syncTonePanel();
    };
    window.addEventListener('keydown', (e) => {
        if (e.key !== '\\' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
        const t = e.target as HTMLElement | null;
        /* 在输入框里打反斜杠是正常输入，不许被吃掉 —— 但**只有「能打字」的那种**算。
           范围滑杆、复选框也是 INPUT，而且拖完滑杆焦点就落在它身上（range 接焦点），
           把 range 也当成「在打字」，就等于「调完亮度顺手按 \ 看原图」毫无反应。
           这不是猜的：`tools/probe-tone.cjs` 的 B2 用真指针拖完滑杆再按 \，
           实测 peek 一直是 false。 */
        const typing = !!t && (t.isContentEditable || t.tagName === 'TEXTAREA'
            || (t.tagName === 'INPUT' && !/^(range|checkbox|radio|button|submit|reset|color|file)$/i
                .test((t as HTMLInputElement).type)));
        if (typing) return;
        if (!cur || !toneOn()) return;
        e.preventDefault();
        set(true);
    });
    window.addEventListener('keyup', (e) => {
        if (e.key !== '\\') return;
        set(false);
    });
    window.addEventListener('blur', () => set(false));
}


/* ---------------- 扫描（F8） ----------------
 *
 * 与调色同构：参数进 op 链，像素不动，「完成」只是收起面板。
 * 差别在于扫描的预览要重算一张整幅画（去底色要按位置算增益），所以它在 worker 里跑，
 * 而调色只查表（WebGL 一帧）。
 *
 * 顺序：几何 → **扫描** → 调色 → 马赛克 → 标注。所以：
 *   · 打开扫描不要求先把调色退掉（预览是「扫描之后又调过色」的那张，用户看到的就是成品）；
 *   · 但两个面板互斥（一屏只放得下一个面板），进来就把调色面板收起来，参数留着。
 */
let scanEnterBusy = false;

async function openScan(): Promise<void> {
    if (gridMode) { showToast('网格里没有「正在看的这一张」：先点开一张图，再扫描', 2600); return; }
    if (scanEnterBusy) return;
    scanEnterBusy = true;
    try {
        /* 扫描在链里位于几何之后：未落地的旋转/拉平/透视必须先完成，否则预览按旧坐标系 */
              flushPersp();
        if (!(await flushRotate())) return;
        if (crop.state()) exitCrop();
        if (!cur) { showToast('先打开一张图片再扫描', 2000); return; }
        if (an.active()) exitAnnot();
        if (!($('tn') as HTMLElement).hidden) exitTone();
        closeOtherTools('sc');
        scanCtl?.open();
        updateStatus();
    } finally {
        scanEnterBusy = false;
    }
}

function exitScan(): void {
    if (!scanCtl || !scanCtl.active()) return;
    scanCtl.close();
    /* D3：离开这一页就把扫描**关掉**，不是只把面板藏起来。
       面板关掉却留着参数与预览，等于「切到裁剪/调色时画面还是黑白的」——
       用户以为扫描件这个工具把图改坏了，而且再也退不回去（滑杆已经收走了）。
       要留下效果只能走面板里的「导出」，那条路会把扫描写成像素。 */
    scanCtl.cancelAll();
    draw(false);
    updateStatus();
}

function toggleScan(): void {
    if (scanCtl?.active()) exitScan();
    else void openScan();
}

/** 扫描面板的两条导出（PDF / 图片）。扫描 op 已经在 opsForExport 里，这里只管落盘 */
let scanToken = '';
/* 导出面板里点了「取消」：等主进程回话再关面板（R8，见 exportCtl.onCancel）。
   只关面板不等于取消 —— 写盘还在跑，文件照样会出来。 */
let saveCanceling = false;

async function scanExport(kind: 'image' | 'pdf'): Promise<void> {
    if (gridMode) { showToast('网格里没有「正在看的这一张」', 2200); return; }
    if (!last || !cur) { showToast('先打开一张图片', 2000); return; }
    if (saving) { showToast('上一次导出还没结束', 1800); return; }
    if (!api.exportImage || !api.saveDialog) { showToast('当前壳没有导出通道（请用安装版）', 2600); return; }
    if (!(await flushRotate())) return;

    const ops = opsForExport();
    if (!ops.length) { showToast('没有需要导出的改动', 1800); return; }
    const isPdf = kind === 'pdf';
    const stem = (last.path.split(/[\\/]/).pop() || '扫描件').replace(/\.[^.]+$/, '');
    const picked = await api.saveDialog({
        title: isPdf ? '导出 PDF' : '导出扫描件',
        defaultPath: `${stem}_扫描${isPdf ? '.pdf' : '.jpg'}`,
        filters: isPdf
            ? [{ name: 'PDF 文档', extensions: ['pdf'] }]
            : [{ name: '图片（JPG / PNG）', extensions: ['jpg', 'png'] }]
    });
    if (!picked) return;

    scanToken = 'sc-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36);
    const token = scanToken;
    saving = true;
    $('phase').textContent = '扫描导出中…（Esc 取消）';
    const off = api.onExportProgress?.((e) => {
        if (e.token === token) $('phase').textContent = `扫描导出 ${Math.round(e.frac * 100)}%…（Esc 取消）`;
    });
    try {
        const res = await api.exportImage({
            src: last.path, dest: picked, ops,
            expect: { w: srcW, h: srcH },
            bg: '#ffffff', quality: 92,
            token,
            pdfOrient: 'auto'
        });
        if (!res || !res.ok) {
            const canceled = !!(res && (res as { canceled?: boolean }).canceled);
            showToast(canceled ? '已取消导出（没有写文件）' : ('导出失败：' + ((res && res.error) || '未知错误')), canceled ? 2200 : 4200);
            $('phase').textContent = canceled ? '已取消导出' : '导出失败';
            return;
        }
        const name = picked.split(/[\\/]/).pop() || picked;
        $('phase').textContent = `已导出 ${name}`;
        showToast(`已导出 ${name} · ${fmtMB(res.size || 0)} · ${res.ms}ms`, 3200);
    } catch (e) {
        showToast('导出失败：' + String((e as Error).message || e), 4200);
        $('phase').textContent = '导出失败';
    } finally {
        off?.();
        scanToken = '';
        saving = false;
        updateStatus();
    }
}

/** 取消正在跑的扫描导出（Esc 或门禁调）。返回是否真的发了一次取消 */
function cancelScanExport(): boolean {
    if (!scanToken || !api.exportCancel) return false;
    void api.exportCancel(scanToken);
    $('phase').textContent = '正在取消…';
    return true;
}

/** 把识别到的行放成文字标注（每行一条，字号按行高，颜色黑） */
function ocrTextBack(lines: Array<{ t: string; x: number; y: number; w: number; h: number }>, scale: number): number {
    let n = 0;
    for (const ln of lines) {
        const txt = String(ln.t || '').trim();
        if (!txt) continue;
        /* 0.86 是旧壳的系数：OCR 的行高包含上下留白，直接当字号会偏大 */
        const px = Math.max(8, Math.round((ln.h || 12) * scale * 0.86));
        const it = an.makeText(txt, { x: ln.x * scale, y: ln.y * scale });
        it.px = px;
        it.style = { ...it.style, color: '#000000' };
        an.relayout(it);
        an.add(it);
        n++;
    }
    if (n) { scanCtl?.close(); void openAnnot(); }
    return n;
}

/* ---------------- 上屏 ---------------- */

/**
 * 透明区用棋盘格垫底（P0「透明棋盘格」）。
 *
 * 为什么不是把画布设成 alpha:true 让 CSS 的棋盘透上来：那样连「信件框」（图之外的空白）
 * 也会变成棋盘，语义就错了 —— 棋盘只该出现在**图自己的矩形里**，它表示的是「这里有透明像素」。
 * 所以画布保持不透明，只在图片矩形内先铺一层棋盘，再把图盖上去：
 * 不透明的图会完全盖住棋盘（视觉无变化），透明的地方才露出来。
 *
 * 成本：只有可能带 alpha 的格式才铺（JPEG 走不到这里），48MP 的平移门禁不受影响。
 */
let alphaImg = false;
let chkPat: CanvasPattern | null = null;
/** 可能带透明通道的扩展名。JPEG 系列永远不透明；BMP 的 alpha 在真实素材里基本不存在，不铺 */
const ALPHA_EXT = new Set(['.png', '.webp', '.gif', '.ico', '.avif', '.tif', '.tiff', '.heic', '.heif']);

/** 主题换了要重建：颜色是从 CSS 变量读的，缓存住就会停在旧主题上 */
function resetChecker(): void { chkPat = null; }

function checkerPattern(): CanvasPattern | null {
  if (chkPat) return chkPat;
  const cs = getComputedStyle(document.documentElement);
  const a = cs.getPropertyValue('--chk-a').trim() || '#22242a';
  const b = cs.getPropertyValue('--chk-b').trim() || '#1a1c21';
  const S = 8;                       // 8px 一格：比 16px 更容易看出「这是透明，不是黑」
  const c = document.createElement('canvas');
  c.width = S * 2; c.height = S * 2;
  const g = c.getContext('2d');
  if (!g) return null;
  g.fillStyle = a; g.fillRect(0, 0, S * 2, S * 2);
  g.fillStyle = b;
  g.fillRect(S, 0, S, S);
  g.fillRect(0, S, S, S);
  chkPat = ctx.createPattern(c, 'repeat');
  return chkPat;
}

/**
 * quality 分档：拖动/压测时用 low，松手后用 high 补一帧。
 *
 * 关于 smoothing：1:1（scale≈1）时不开插值——那本来就是像素级复制，插值只会糊。
 * 但要如实说明：实测（probe-frame，144Hz 屏）帧间隔全部量化在刷新周期的整数倍上
 * （6.9 / 13.8 / 20.7 / 27.6），开不开 smoothing 在同一轮里给不出可分辨差异，
 * 所以这不是性能优化，只是显示正确性。真正的成本在合成器排队，不在这次 drawImage。
 */
function drawWith(quality: ImageSmoothingQuality, smoothing?: boolean): void {
  /* 编辑态进出要同步胶片条（P1-03）：放这里而不是六个面板的开关里，
     因为「进了编辑态」这件事只有一个可信来源 —— editingLocked()。 */
  filmTick();
  if (!cur) return;
  /* 换图/裁剪/旋转/透视之后，扫描预览与 OCR 结果都不是这张的了 —— 收口在这里 */
  syncScanSource();
  /* 细节层：**必须在取 shown() 之前**算完。两件事都要它 ——
     ① 换底图（换图/裁剪/扫描预览算完）后 convFor 对不上，不重算就会画出未处理的底图；
     ② 参数变了（setConv）已经显式作废过缓存，这里是补上「底图变了」那一路。
     命中缓存时是一次比较，不花钱。 */
  refreshConv();
  /* 拉平与旋转都自己画整块画布（底色 + 变换后的图 + 轮廓/标尺）：
     让它们跟普通绘制叠加会出现「原图 + 转过的图」两层。
     拉平排在前面：它开着的时候角度还没交给旋转，但画面必须按拉平角度画。 */
  if (ps.active()) { ps.draw(); drawWmPreview(); return; }
  if (rot.state()) { rot.draw(); drawWmPreview(); return; }
  /* 底色从 CSS 变量读（--stage-a），不能写死：浅色主题下画布仍是深灰那种 bug
     就是写死造成的。缓存由 applyTheme() 负责失效。 */
  ctx.fillStyle = stageColor();
  ctx.fillRect(0, 0, cv.width, cv.height);
  const k = view.scale;
  const dx = Math.round(view.tx);
  const dy = Math.round(view.ty);
  const dw = Math.round(cur.width * k);
  const dh = Math.round(cur.height * k);
  /* 透明图：先在图自己的矩形里铺棋盘，再画图。铺在图下面而不是画布底下，
     是因为棋盘的含义是「这块像素是透明的」，不是「这里没有图」。 */
  if (alphaImg || (!!matteCtl && matteCtl.engaged() && matteCtl.transparent())) {
    const pat = checkerPattern();
    if (pat) {
      ctx.save();
      ctx.fillStyle = pat;
      ctx.fillRect(dx, dy, dw, dh);
      ctx.restore();
    }
  }
  ctx.imageSmoothingEnabled = smoothing === undefined ? (k < 0.98 || k > 1.02) && k < 2 : smoothing;
  ctx.imageSmoothingQuality = quality;
  /* 抠图（F9）在链的末尾（标注之前），所以它**顶替** shown() 而不是插在中间：
     预览画布 = 背景 + 蒙版后的画面。底图变了（调色/扫描）才重新合成一次。 */
  const mtOn = !!matteCtl && matteCtl.engaged() && matteCtl.previewFor() === cur;
  if (mtOn) {
    const v = shown();
    if (v && v !== matteViewMemo) { matteViewMemo = v; matteCtl!.refresh(); }
  }
  const mt = mtOn ? matteCtl!.preview() : null;
  /* 动图帧优先于其余一切：它只在自己是「纯浏览画面」时才返回非空（见 anim.live()），
     所以这里不需要再判一次状态。尺寸与 cur 一致（播放器按首帧位图尺寸归一到同一组像素），
     因此 dx/dy/dw/dh 仍按 cur 算，换帧不会让缩放比变。 */
  const af = anim.current();
  ctx.drawImage(af || mt || shown() || cur, dx, dy, dw, dh);
  /* 标注层永远画在图之后、裁剪框之前：它是「图上的内容」，不是「操作提示」。
     面板收起时也照画 —— 场景是文档的一部分，不是工具的临时状态。
     有内容才画（空场景每次 move 也白跑一遍循环）。 */
  if (an.state().count > 0 || an.active()) an.draw();
  /* 裁剪框跟图同一帧画：分成第二块 canvas 会出现「框比图晚一帧」，
     拖窗口时肉眼能看到框在追图。 */
  if (crop.state()) crop.draw();
  /* 点选套索进行中的那一圈：同一帧、同一块画布。
     为什么不在抠图的预览画布里画：那个画布只有蒙版真的改过（engaged）才会被这里取用，
     而「正在点」的时候蒙版一个像素都没动 —— 画在里面用户根本看不见。 */
  if (matteCtl && matteCtl.active()) drawLassoInk(ctx, k);
  /* 缩放/平移每帧都会走到这里：编辑中的框必须跟着这一帧的 view 重新钉一次，
     否则滚轮一缩放，字被放大缩小了、textarea 还停在旧位置，光标就「跑到图外面」（四轮 3）。
     反过来拖动图片（平移）时同一行会把框一起挪走，不会出现「光标不动」。 */
  if (editTarget) syncEditorBox(editTarget);
  drawWmPreview();
}

/**
 * 水印预览：只在「导出面板开着 + 勾了在画面上预览」时画。
 *
 * 画在最后一步、不写文档状态：水印是导出层，不该变成标注对象，也不该进 ops 链。
 * 几何使用 shared/watermark.watermarkLayout —— 与主进程导出同一套边距/旋转/夹取，
 * 只是把「输出像素」换成「当前显示矩形的像素」。字号按短边百分比，所以缩放图片时
 * 水印跟着缩放，看起来就是导出后的相对大小。
 */
function drawWmPreview(): void {
  const panel = $('ex');
  if (!panel || panel.hidden || !panel.classList.contains('wm-preview') || !exportCtl || !cur) return;
  const st = exportCtl.get();
  const wm = st.watermark;
  if (!wm.on || !wm.text.trim()) return;
  const k = view.scale || 1;
  const dx = Math.round(view.tx);
  const dy = Math.round(view.ty);
  const dw = Math.max(1, Math.round(cur.width * k));
  const dh = Math.max(1, Math.round(cur.height * k));
  const L = watermarkLayout(wm, dw, dh, exportCtl.wmTextRatio());
  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, wm.opacity / 100));
  ctx.fillStyle = wm.color;
  ctx.font = `${L.fontPx}px ${WM_FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.translate(dx + L.cx, dy + L.cy);
  ctx.rotate((L.angle * Math.PI) / 180);
  /* 与 SVG 的 textLength 对齐：canvas 量出来的宽度就是 L.textW，不另算一套 */
  ctx.fillText(wm.text, 0, 0, L.textW);
  ctx.restore();
}

/**
 * 套索的橡皮筋：已点的折线 + 最后一个点到指针的预览线 + 每个顶点的点 + 起点圈。
 *
 * 双描边（深色 3px + 白 1.4px）而不是主题色：抠图换背景时画面可能是白、黑或任意色，
 * 单色描边总有一种底上看不见。粗细用固定值、不随缩放变 —— 提示线是屏幕上的记号，
 * 不是图上的内容（与裁剪框的手柄同一套约定）。
 */
function drawLassoInk(ctx: CanvasRenderingContext2D, k: number): void {
  const ink = matteCtl?.lassoInk();
  if (!ctx || !ink || !ink.pts.length) return;
  const X = (v: number): number => view.tx + v * k;
  const Y = (v: number): number => view.ty + v * k;
  const pts = ink.pts.map((p) => ({ x: X(p.x), y: Y(p.y) }));
  const hover = ink.hover ? { x: X(ink.hover.x), y: Y(ink.hover.y) } : null;
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  const seg = (list: Array<{ x: number; y: number }>): void => {
    if (list.length < 2) return;
    ctx.beginPath();
    ctx.moveTo(list[0].x, list[0].y);
    for (let i = 1; i < list.length; i++) ctx.lineTo(list[i].x, list[i].y);
    ctx.strokeStyle = 'rgba(0,0,0,.55)';
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.strokeStyle = 'rgba(255,255,255,.95)';
    ctx.lineWidth = 1.4;
    ctx.stroke();
  };
  seg(pts);
  if (hover) seg([pts[pts.length - 1], hover]);
  ctx.fillStyle = 'rgba(255,255,255,.95)';
  ctx.strokeStyle = 'rgba(0,0,0,.6)';
  ctx.lineWidth = 1;
  for (const p of pts) {
    ctx.beginPath();
    ctx.arc(p.x, p.y, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  /* 起点：唯一的「点这里就闭合」提示。指针靠近时换成加粗的蓝圈 —— 没有这个反馈，
     用户只会一直加点，不知道该怎么结束。 */
  const near = !!hover && Math.hypot(hover.x - pts[0].x, hover.y - pts[0].y) <= ink.close * k;
  ctx.beginPath();
  ctx.arc(pts[0].x, pts[0].y, near ? 8 : 6, 0, Math.PI * 2);
  ctx.strokeStyle = near ? 'rgba(10,132,255,.95)' : 'rgba(255,255,255,.9)';
  ctx.lineWidth = near ? 2.6 : 1.8;
  ctx.stroke();
  ctx.restore();
}

/**
 * fast=true 是「正在动」的档：低质量重采样 + 关掉插值。
 *
 * 关插值不只是画质取舍，是实打实的帧预算：实测（probe-frame，144Hz 屏、空转 6.9ms）
 * 缩放 1.56× 开着 smoothing 时帧间隔 20.7ms（3 个刷新周期），关掉后降到 13.7ms（2 个）。
 * 拖动/平移过程中画面在动，最近邻取样看不出来；松手后补一帧 high + 插值即可。
 */
const draw = (fast = false): void => drawWith(fast ? 'low' : 'high', fast ? false : undefined);

/** 交互过程中用 low 快速重画，随后补一帧 high 把画质找回来 */
let refineId = 0;
function refine(): void {
  if (refineId) return;
  refineId = requestAnimationFrame(() => { refineId = 0; draw(false); });
}

/* ---------------- 动图播放（P1-01） ----------------
 *
 * 播放器必须建在 draw 之后：它每次换帧都要立刻重画一帧。
 *
 * `live()` 为什么这么长一串：动图只占「纯浏览」这一种画面。只要有一层编辑在生效
 * （调色参数非中性、扫描预览、抠图蒙版、裁剪/标注/旋转/拉平/透视面板、全分辨率编辑档），
 * 画面上显示的就不是 cur 本身，而是那条链合成出来的东西 —— 动图帧插进去的结果是
 * 「参数生效了但画面没变」（或者反过来），比不动更糟。
 *
 * 顺带定下一条产品口径：**动图只对第一帧做编辑与导出**。进编辑就停在首帧，
 * 不假装编辑的是当前那一帧（导出链用的是 cur，改不了这个事实）。
 */
const anim = createAnimPlayer({
  info: (p) => (api.animInfo ? api.animInfo(p) : Promise.resolve({ ok: false })),
  load: (p, o) => (api.animLoad ? api.animLoad(p, o) : Promise.resolve({ ok: false })),
  draw: () => draw(false),
  live: () => tool === 'browse' && !toneOn() && !editPath
    && !(scanCtl && scanCtl.active()) && !(matteCtl && matteCtl.engaged())
    && !crop.state() && !an.active() && !rot.state() && !ps.active(),
  dims: () => (cur ? { w: cur.width, h: cur.height } : null),
  onState: (s) => { syncAnimUI(s); }
});

/** 状态栏上的动图控件。文案只用两个字形 + 「3/48」，
 *  不写「第 3 帧 / 共 48 帧」—— 那会把状态栏撑到换行（同 P1-04 那类问题）。 */
function syncAnimUI(s: { on: boolean; loading: boolean; playing: boolean; i: number; n: number;
  pages: number; sampled: boolean; loop: number; slow: boolean; error: string }): void {
  const box = document.getElementById('animBox');
  const btn = document.getElementById('animPlay') as HTMLButtonElement | null;
  const cnt = document.getElementById('animCount');
  if (!box || !btn || !cnt) return;
  box.hidden = !s.on;
  if (!s.on) return;
  btn.disabled = !!s.loading;
  btn.textContent = s.playing ? '❚❚' : '▶';
  btn.setAttribute('aria-pressed', String(!!s.playing));
  btn.title = s.error ? `动图出错：${s.error}`
    : s.playing ? '暂停动图（K）' : '播放动图（K）';
  cnt.textContent = s.loading ? '解码…' : `${s.i + 1}/${s.n}`;
  /* 抽帧与超时都要说出来：显示「48/240」而不解释，用户会以为图少了一半 */
  cnt.title = s.error ? s.error
    : (s.sampled ? `原图 ${s.pages} 帧，按上限等间隔保留了 ${s.n} 帧（总时长不变）`
      : `共 ${s.pages} 帧`)
    + (s.loop > 0 ? `，循环 ${s.loop} 遍` : '，无限循环')
    + (s.slow ? '；解码超时，只解出前一段' : '');
}

/* ---------------- 裁剪（F3 ③） ----------------
 * 三层分工，任何一层都不许多做一件别人的事：
 *   shared/geo.ts  纯几何（41 条 spec 钉着，含吸附、最小尺寸、越界、换图指纹）
 *   crop.ts        状态 / 命中 / 画（只在设备像素的边界上换算坐标）
 *   main.ts        文档坐标 ↔ 视图、应用时换文档、撤销
 *
 * 为什么不把 apply 也放进 crop.ts：它要 close() 旧的位图、改 srcW/srcH、
 * 重算 fit、刷状态栏 —— 这些全是文档生命周期，面板不该持有。
 */
/* ---------------- 裁剪旋转：一个面板、两段（2026-12-05 R2 合并） ----------------
 *
 * 两段的「谁占着画布」只有一处判断：看 #secCrop / #rot 的 hidden。
 * 为什么不做成「两段同时展开」：裁剪框是文档坐标里的轴对齐矩形，旋转之后坐标系转了，
 * 框叠上去必然歪 —— 一台画布同一时刻只能有一个坐标原点。
 * 切换段因此等于一次落地（切到裁剪会把待烘角度烘进文档，退出时无裁剪则回滚），
 * 这条契约在 openCrop/exitCrop 里，判据是 crop/cancel-keeps-rot。
 */
function ctRotOn(): boolean { return !isHidden($('rot')); }
function ctCropOn(): boolean { return !isHidden($('secCrop')); }

/**
 * 页签上的摘要：裁剪报当前框，旋转报当前角度。
 *
 * 为什么摘要值得写：页签收起身子之后（以及面板刚打开那一眼），用户要靠这两三个字
 * 判断「现在框是多大 / 转了几度」。不写就会出现「两个页签都写着原图尺寸」，
 * 那不是摘要，是噪声。
 */
function ctSummary(): void {
  const cs = $('ctSumCrop');
  if (cs) {
    const cs0 = crop.state();
    const t = cs0
      ? (!cs0.rectSet ? '—' : cs0.full ? '全幅' : `${Math.round(cs0.rect.w)}×${Math.round(cs0.rect.h)}`)
      : '—';
    if (cs.textContent !== t) cs.textContent = t;
  }
  const rs0 = $('ctSumRot');
  if (rs0) {
    const s0 = rot.state();
    const t = s0 ? `${fmtAngle(s0.angle)}${s0.mirror === 'none' ? '' : s0.mirror === 'h' ? ' ⇋' : ' ⇅'}` : '—';
    if (rs0.textContent !== t) rs0.textContent = t;
  }
  /* 标题里的「原图」跟着页签走：两段的源文档可能是同一张，但尺寸在烘过之后会变 */
  const cd = $('cropDims');
  const rd = $('rotDims');
  if (cd && rd) {
    const rotOn = ctRotOn();
    if (cd.hidden !== rotOn) cd.hidden = rotOn;
    if (rd.hidden !== !rotOn) rd.hidden = !rotOn;
  }
}

/** 页签选中态 + 底部共用操作条：跟着「当前这一段」走 */
function ctSync(): void {
  const rotOn = ctRotOn();
  const cropOn = ctCropOn();
  const fc = $('ctFootCrop'); const fr = $('ctFootRot');
  const ac = $('ctActsCrop'); const ar = $('ctActsRot');
  if (fc) fc.hidden = rotOn;
  if (ac) ac.hidden = rotOn;
  if (fr) fr.hidden = !rotOn;
  if (ar) ar.hidden = !rotOn;
  const hc = $('ctHdCrop');
  const hr = $('ctHdRot');
  if (hc) {
    hc.classList.toggle('on', !rotOn);
    hc.setAttribute('aria-selected', rotOn ? 'false' : 'true');
    hc.setAttribute('aria-expanded', cropOn ? 'true' : 'false');
  }
  if (hr) {
    hr.classList.toggle('on', rotOn);
    /* 旋转段自己的展开态由它自己的 hidden 决定 —— 它没有第三种状态 */
    hr.setAttribute('aria-selected', rotOn ? 'true' : 'false');
    hr.setAttribute('aria-expanded', rotOn ? 'true' : 'false');
  }
  ctSummary();
}

/** 面板整体显隐：开一定露；关的时候只有另一段也收着才藏 */
function ctPanel(on: boolean): void {
  const box = $('crop') as HTMLElement;
  if (!box) return;
  if (on) box.hidden = false;
  else if (!ctRotOn()) box.hidden = true;
  ctSync();
}

const crop = createCrop({
  ctx: () => (cur ? ctx : null),
  map: () => {
    if (!cur || !srcW || !srcH) return null;
    /* k 用宽算、纵向同一份：预览位图与原图等比，乘两遍只会把取整误差放大 */
    return { k: (view.scale * cur.width) / srcW, tx: view.tx, ty: view.ty };
  },
  redraw: (fast) => draw(fast),
  toast: (text, ms) => showToast(text, ms),
  box: () => ({ w: cv.width, h: cv.height }),
  changed: () => { updateStatus(); },
  onApply: (rect, out, opts) => { cropApplying = applyCrop(rect, out, opts); },
  /* 合并面板之后「收起裁剪」不等于「收起面板」：旋转段可能还开着，判断权在这里 */
  panel: (on) => { ctPanel(on); }
});

/** 应用中的 Promise：门禁要等它落地才能量「应用耗时」与文档尺寸 */
let cropApplying: Promise<void> | null = null;

/**
 * 底部「应用」（C7）：确认这一刀，面板留着。
 *
 * applyCrop 收尾时会 `crop.close()`（它不知道调用方还想不想留在面板里），
 * 所以这里在落地之后按**新文档**重开一次：框回到新图的全幅，坐标系跟着换。
 * 标题栏那颗「完成」走的是「应用 + 退出」，见 .cpdone 的委托。
 */
async function applyCropStay(): Promise<void> {
  crop.apply();
  if (cropApplying) await cropApplying.catch(() => null);
  const m = cropMeta();
  if (m && !crop.state()) {
    crop.open(m);
    ctPanel(true);
    updateStatus();
    draw();
  }
}

/* ---------------- 保存的裁剪形状（2026-12-05） ----------------
 * 用户要求：给形状命名存起来，最多 3 个，下次点一下套用。
 * 存在 settings.cropShapes（主进程洗过顶点范围），这里只负责界面与顺序。
 */
let savedCropShapes: CropShapeSaved[] = [];

function renderCropShapes(): void {
  const box = $('cropShapeSaved');
  if (!box) return;
  box.textContent = '';
  savedCropShapes.forEach((s, i) => {
    /* 去掉名称后面的 ×，改成右键删除 —— 与调色里「我的预设」同一套手感。
       一颗小 × 挤在名字后面既难点、又容易误点成套用。 */
    const wrap = document.createElement('span');
    wrap.className = 'saved';
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.i = String(i);
    const size = s.w && s.h ? `，${Math.round(s.w)}×${Math.round(s.h)}` : '';
    b.title = (s.pts && s.pts.length ? `套用「${s.name}」（自定义多边形${size}）；右键删除` : `套用「${s.name}」${size}；右键删除`);
    /* 名字最多显示 4 个字，超出只留 3 个字 + 省略号；全名放 title，
       悬停能看到。按钮宽度固定成一格，不能因为名字长短把整排撑歪。 */
    const chars = Array.from(s.name);
    b.textContent = chars.length > 4 ? `${chars.slice(0, 3).join('')}…` : s.name;
    b.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      void deleteCropShape(i);
    });
    wrap.appendChild(b);
    box.appendChild(wrap);
  });
}

/** 删除一个保存的裁剪形状（右键触发； 起先弹确认，防止误删） */
async function deleteCropShape(i: number): Promise<void> {
  const s = savedCropShapes[i];
  if (!s) return;
  const ok = await askConfirm({
    title: '删除形状',
    msg: `确定删除保存的形状「${s.name}」？`,
    hint: '删除后无法恢复。',
    okText: '删除'
  });
  if (!ok) return;
  const next = savedCropShapes.filter((_, j) => j !== i);
  const r = await api.setCropShapes?.(next).catch(() => null);
  if (r && r.ok === false) { showToast(r.error || '删除失败', 2400); return; }
  savedCropShapes = next;
  renderCropShapes();
  showToast(`已删除形状「${s.name}」`, 2000);
}

async function loadCropShapes(): Promise<void> {
  if (!api.getCropShapes) return;
  try {
    const list = await api.getCropShapes();
    if (Array.isArray(list)) savedCropShapes = list;
  } catch { /* 读不到就不显示，功能本身不受影响 */ }
  renderCropShapes();
}

function cropSaveShape(): void {
  const cur = crop.currentShape();
  if (!cur) { showToast('先打开一张图、进入裁剪面板', 2200); return; }
  if (cur.shape === 'rect' && !cur.pts) {
    showToast('先在「自定义」里双击框边加点、拖出一个形状，或者选圆形/椭圆再保存', 3600);
    return;
  }
  const full = savedCropShapes.length >= 3;
  askText({
    title: '保存形状',
    value: savedCropShapes.length ? `形状 ${savedCropShapes.length + 1}` : '我的形状',
    okText: '保存',
    /* 最多 3 个。满了不再顶掉旧形状，而是在命名框里直接把「保存」置灰。
       悬停 title 说明原因；输入框仍可编辑/复制，用户可以先记住名字再去删一个。 */
    okDisabled: full,
    okDisabledHint: full ? '保存数量已满' : '',
    submit: async (v) => {
      if (savedCropShapes.length >= 3) return '保存数量已满';
      const name = String(v || '').trim();
      if (!name) return '形状名不能为空';
      if (savedCropShapes.some((s) => s.name === name)) return '已经有同名的形状了';
      const item: CropShapeSaved = { name: name.slice(0, 12), shape: cur.shape, w: cur.w, h: cur.h, pts: cur.pts || [] };
      /* 不再 slice(-3) 顶掉最早的一条 —— 满 3 条就不提供保存入口。 */
      const next = [...savedCropShapes, item];
      const r = await api.setCropShapes?.(next).catch(() => null);
      if (r && r.ok === false) return r.error || '保存失败';
      savedCropShapes = next;
      renderCropShapes();
      return null;
    }
  });
}

/** 上一次应用的耗时（几何 + 切图 + 生成位图），不含导出 */
let cropMs = 0;
/**
 * 单步撤销：只留「最后一次几何操作之前」。
 *
 * 裁剪与旋转共用一个槽位，不是省事：两者改的都是「文档像素 + 文档尺寸」这同一件事，
 * 而且都是不可逆的重采样。如果各留一份，用户在「裁 → 转 → Ctrl+Z」时恢复的是裁剪前，
 * 中间的旋转凭空消失 —— 那不是撤销，是跳步。多步历史属于 F5 的 op log，别在这里长出来。
 */
type GeoKind = 'crop' | 'rotate' | 'persp';
/**
 * 单步撤销槽的结构类型。
 *
 * 为什么要有名字、而不是内联在 `let geoUndo:` 上：TS 的**赋值收窄**会把
 * `let x: T` 的类型收窄成「已赋过的那个字面量」。这个槽有 3 处赋值（crop/rotate/persp），
 * 如果新赋值写在内联类型后面，函数体里看到的会是 `kind: 'crop' | 'rotate'`，
 * 加第三种 kind 时编译器会说「'persp' 不能赋给 'crop'|'rotate'」—— 明明声明里有。
 * 名字一抽象、赋值表达式显式标注，收窄就停在 GeoKind 上。
 */
interface GeoUndoRec { kind: GeoKind; bmp: ImageBitmap; srcW: number; srcH: number;
  /** 操作之前的标注场景。几何变换会连带改标注坐标，撤销时必须一起退回去 ——
   *  否则「撤销裁剪后箭头还在原地」会飞到画面外。 */
  anno: AnnoItem[] }
let geoUndo: GeoUndoRec | null = null;
/**
 * （用户第 8 条）：「撤销 = 按记录的操作顺序回调」，从一步变多步。
 *
 * 只存引用不存新位图 —— 每一项都是当时 `geoUndo` 那个对象，本来就活在内存里，
 * 从「一格」变「一格 + 一串」不额外增加位图数量（预算仍是「当前预览 + 栈里各步」）。
 * 深度封顶 GEO_PAST_MAX：每步是一张长边 2000 的位图（约 16MB），无限留会顶破内存。
 */
const geoPast: GeoUndoRec[] = [];
const GEO_PAST_MAX = 8;
/** 几何深度 = 栈 + 当前槽。各功能页进入时记一份，重置就回到这个数。 */
function geoDepth(): number { return geoPast.length + (geoUndo ? 1 : 0); }
/**
 * 把当前槽推进历史。**不关位图** —— 历史里还要用它撤销。
 *
 * 上限之外的丢最老那份（close 掉），避免「裁十几次」把内存堆到几百 MB。
 */
function pushGeoPast(): void {
  if (!geoUndo) return;
  geoPast.push(geoUndo);
  geoUndo = null;
  while (geoPast.length > GEO_PAST_MAX) {
    const old = geoPast.shift()!;
    old.bmp.close();
  }
}
/** 换图/保存后清空历史（含已入栈各步的位图，否则换一张图还占着上一张的几 MB） */
function clearGeoHistory(): void {
  for (const g of geoPast) g.bmp.close();
  geoPast.length = 0;
  if (geoUndo) { geoUndo.bmp.close(); geoUndo = null; }
}
/** 当前停留功能页进入时的深度 */
let panelBase = 0;
function markPanelBase(): void { panelBase = geoDepth(); }
/**
 * 重置的几何部分：把当前功能页里做过的几何操作逐步退回进入时。
 *
 * 为什么要循环而不是只退一步：用户明确「重置 = 回到本功能修改前（对应用也有效）」，
 * 在裁剪里连按三次应用之后点重置，要一次回到进面板那一刻，不是退一步。
 * `undoGeo(true)` 自己会先退未导出的旋转（那一步不占深度），所以用 guard 防死循环。
 */
function rewindToPanelBase(): void {
  let guard = 0;
  while (geoDepth() > panelBase && guard++ < 40) {
    if (!undoGeo(true)) break;
  }
}
/** 几何重做槽（2026-12-05）：WPS 式的「撤销之后还能改回来」。
 *  只留一步 —— 位图槽一步就是一个预览位图（长边 2000 约 16MB），
 *  留十步会直接顶破内存预算。op 一并存着：撤销时从 docOps 弹出去的那条，
 *  重做要原样压回来，否则「撤销裁剪再重做」画面回来了、保存却没裁。 */
let geoRedo: (GeoUndoRec & { op?: unknown }) | null = null;

/**
 * 导出用的几何链：每一步「相对上一步、在该步文档坐标里」。
 *
 * 为什么不在导出时从 UI 状态现推：一次会话里可能「裁 → 转 → 再裁」，
 * UI 只记得最后一次旋转的角度，前面那些已经烘进预览位图了。
 * 要把它们从**源文件**重放出来，只能按顺序记下来。
 *
 * 与撤销槽的关系：撤销是单步位图（F3/F4 的边界），这里是全链。
 * 撤销成功要 pop 最后一条 —— 否则「撤销了还照样导出」，
 * 用户看到的和存下来的又对不上。
 */
let docOps: DocOp[] = [];

/** 换图/重开文档时清空几何链：它属于「这一张图」 */
function resetDocOps(): void {
  docOps = [];
  savedCleanKey = null;
  /* 换图时正在编辑的文字要直接丢掉（不提交）：它属于上一张图的坐标系，
     提交上去会落在新图的某个随机位置。 */
  editTarget = null;
  showTextEdit(false);
  /* 标注也属于这一张图。历史一起清掉：换图之后「撤销上一张的标注」没有意义，
     而且图元坐标是上一张的文档坐标，退回来会画在新图上。 */
  if (an.items().length || an.state().canUndo) an.restoreScene([]);
  /* 抠图蒙版同理，而且更危险：蒙版尺寸是上一张图的编辑分辨率，换到一张形状不同的
     图上，adopt/导出会拿错尺寸的蒙版去合成（A1 的现场就是「蒙版是长图的、位图是方形的」）。
     invalidate() 平时靠 draw() 里的 syncScanSource 触发，但那条路要求先画一帧；
     换图时直接在这儿收掉，不依赖绘制时序。 */
  if (matteCtl && matteCtl.held()) matteCtl.discard();
  /* 调色参数同样是「这一张图」的属性。不跟着清的话，换到下一张会继承上一张的
     偏色 —— 而且面板上写着的数字会让用户以为新图就是这样。 */
  toneP = cloneTone(TONE0);
  tonePreset = 'none';
  /* 细节层同理：它是「这一张图的锐度」，换图不该继承上一张的 */
  convP = cloneConv(CONV0);
  convFor = null;
  convOut = null;
  convMs = 0;
  toneUndoStack.length = 0;
  toneCv = null;
  toneFor = null;
  histSrc = null;
  histFor = null;
  histStatsSrc = null;
  tonePeek = false;
  updateStatus();
}

/* ---------------- 编辑内容恢复（F11 第三轮） ----------------
 * 方案 679 行：「编辑中每 3 分钟写 `.pvrecover`，启动提示恢复」。
 *
 * 存什么：只存**能让这次编辑重新长出来的东西** —— 源文件路径 + 几何 op 链 + 各工具活参数。
 * 不存像素，理由是源文件本来就在盘上，存一份像素等于同一张图存两遍；
 * 而且「存下来的像素」与「导出会得到的像素」是两条路 —— 那是 F8 之前的老毛病。
 *
 * 为什么恢复分两段：
 *   几何（裁剪/旋转/透视）在预览位图上**烘过**，恢复要按顺序重烘；
 *   调色/扫描/标注/蒙版是各面板持有的**活状态**，恢复要直接灌回去。
 *   混成一条链再拆，等于在恢复时重新猜哪一段属于谁。
 *
 * 3 分钟这个数从哪来：方案给的。它是最坏情况下**最多丢多少编辑**，
 * 不是「每 3 分钟无论如何写一次」—— 没有改动就不写（见 docDirty）。
 *
 * 关窗**不**清快照：这个程序关窗时并不问「要不要保存」（P1 里有登记），
 * 快照是唯一的安全网，清掉等于「点一下 X 就把编辑扔了」。
 * 只有两处清：保存成功（内容已经进文件）、用户点「丢弃」。
 */
const REC_INTERVAL = 180000;
let recTimer = 0;
let recPending: RecoverSnap | null = null;

/* /06：保存或导出成功后的「干净基线」。
   用户原话：保存、另存为/导出后，只要没有新的修改，退出编辑就不该再问「要保存吗」。
   不能只看 docDirty()：标注/调色即使已经写进文件，内存里的场景还在，
   docDirty() 仍为 true。这里在成功后记一份状态签名，退出时比较。 */
let savedCleanKey: string | null = null;

function docStateSig(): string {
  const rs = rot.state();
  const mm = matteCtl && matteCtl.engaged() ? matteCtl.mask() : null;
  let matteHash = 0;
  if (mm) {
    /* 蒙版是 4MB 级字节数组；不整份 JSON，只抽样。参数变了也进签名，
       所以调羽化/背景这类操作仍会被判成「有新修改」。 */
    for (let i = 0; i < mm.data.length; i += 97) matteHash = (matteHash * 31 + mm.data[i]) | 0;
  }
  return JSON.stringify({
    ops: docOps,
    rot: rs && !rs.identity ? [rs.angle, rs.mirror, rs.mode, rs.ratio, rs.bg] : null,
    tone: toneOn() ? toneP : null,
    conv: convOn() ? convP : null,
    scan: scanCtl ? scanCtl.p() : null,
    scene: an.items(),
    matte: mm ? [matteHash, mm.w, mm.h, matteCtl ? matteCtl.params() : null] : null
  });
}

/** 保存/导出成功后调用：把「当前状态」记成干净基线。 */
function markDocSaved(): void {
  savedCleanKey = docStateSig();
}

/** 当前文档相对上次保存/导出有没有**新的**修改。 */
function hasUnsavedChanges(): boolean {
  if (!docDirty()) return false;
  if (!savedCleanKey) return true;
  if (docStateSig() === savedCleanKey) return false;
  /* 一旦出现新修改就把基线作废：之后所有判断都按普通 dirty 走，
     用户把改动撤销回原样也不会误判成「已保存」——那只是少问一次，不会丢内容。 */
  savedCleanKey = null;
  return true;
}

/** 有没有「还没进文件」的编辑。定时器与门禁都读这一个判断，不各自数一遍。 */
function docDirty(): boolean {
  if (!last || !cur || gridMode) return false;
  if (docOps.length) return true;
  /* 旋转在 F10 之后是**待烘状态**（不进 docOps）：只在面板上调了角度、还没烘进像素，
     画面已经斜着了，那就是一次真实的编辑。漏掉它等于「转了角度、崩了、什么都没了」——
     这条是门禁的 rec/rotate-inset 抓出来的（第一版就是漏的）。 */
  const rs = rot.state();
  if (rs && !rs.identity) return true;
  if (toneOn()) return true;
  /* ScanCtl 没有 state()：p() 非 null 就是「在扫描」（参数进 op 链）。
     面板开没开不重要 —— 关掉面板参数仍然算进导出，所以它属于「有改动」。 */
  if (scanCtl && scanCtl.p()) return true;
  if (an.items().length) return true;
  if (matteCtl && matteCtl.engaged()) return true;
  return false;
}

/** 组装一份快照。没开图或没有任何编辑时返回 null（不写空快照）。 */
function buildRecoverSnap(): RecoverSnap | null {
  if (!last || !cur || !srcW || !srcH || gridMode) return null;
  const tool: RecoverSnap['tool'] = {};
  const rs = rot.state();
  if (rs && !rs.identity) {
    tool.rotate = { angle: rs.angle, mirror: rs.mirror, mode: rs.mode, ratio: rs.ratio, bg: rs.bg };
  }
  /* cloneTone：曲线是数组，浅拷贝之后写盘的快照与内存里的参数共用同一份点 */
  if (toneOn()) tool.tone = cloneTone(toneP) as unknown as Record<string, number>;
  /* 细节层：中性时不写（与 tone 同一口径：没动过的东西不该出现在快照里，
     否则读回来会白跑一次 100ms 的卷积）。 */
  if (convOn()) tool.conv = cloneConv(convP);
  const sp = scanCtl ? scanCtl.p() : null;
  if (sp) tool.scan = { ...sp } as Record<string, unknown>;
  const scene = an.items();
  /* 深拷贝：场景对象之后还会被面板改（拖动、改色），而 IPC 是异步的 ——
     不拷的话「写盘时序列化出来的」可能是用户下一笔之后的样子。 */
  if (scene.length) tool.scene = JSON.parse(JSON.stringify(scene)) as unknown[];
  const mm = matteCtl && matteCtl.engaged() ? matteCtl.mask() : null;
  if (mm) {
    const pr = matteCtl ? matteCtl.params() : null;
    /* 蒙版同样要复制：理由同场景，而且它是 4MB 级的字节数组 */
    tool.matte = {
      w: mm.w, h: mm.h, data: new Uint8ClampedArray(mm.data),
      p: pr ? { feather: pr.feather, bg: pr.bg } : { feather: 0, bg: { kind: 'transparent' } }
    };
  }
  return { v: 1, at: Date.now(), src: last.path, docW: srcW, docH: srcH, geo: docOps.slice(), tool };
}

async function writeRecover(): Promise<{ ok: boolean; why?: string } | null> {
  const fn = api.recoverSave;
  if (!fn) return null;
  const snap = buildRecoverSnap();
  if (!snap) return { ok: false, why: '没有可恢复的内容' };
  const r = await fn(snap).catch((e) => ({ ok: false, why: String((e && e.message) || e) }));
  return r || null;
}

/** 保存写回源文件之后调用：内容已经进文件，快照没有存在意义了。
 *  换图**不**调它 —— 上一张的编辑仍然没进文件，快照还得留着。 */
async function dropRecover(): Promise<void> {
  const fn = api.recoverDrop;
  if (!fn) return;
  await fn().catch(() => null);
  recPending = null;
  recBar(false);
}

/**
 * 关窗前问一句（2026-12-05 R2 通用 9/25）。
 *
 * 用户的原话是「有未保存编辑时退出，弹一次保存 / 不保存 / 取消，去掉恢复/丢弃横幅」。
 * 落地时的分工：
 *   · 正常退出走这里 —— 有问题当场问，用户还在电脑前，能立刻决定；
 *   · `.pvrecover` 那条启动横幅**只留给崩溃**（进程被杀、断电、渲染进程挂掉）。
 *     正常退出的三条路都会把与当前这张相关的快照收拾掉，所以下次启动不该再看见它。
 * 两者是同一份快照的两种用法，不是两套功能 —— 所以这里不做「再存一次」，
 * 只是在用户已经表态之后把快照清掉（不保存）或留着（点导出但没存成）。
 *
 * 「保存」为什么只打开导出面板：这个程序没有「原样覆盖」的默认路径 ——
 * 格式、尺寸、质量都在面板里，替用户按一个默认值写回源文件是不可逆的。
 * 导出（覆盖原文件）成功之后 docOps 会清空，再点 × 就不会再问了。
 */
async function closeDecision(): Promise<'clean' | 'save' | 'discard' | 'cancel'> {
  if (!hasUnsavedChanges()) {
    /* 干净退出：盘上那份快照如果就是当前这张的，一并清掉 —— 它已经过时了。
       别的图的快照留着：用户可能压根没回到那张图，下次启动那条提示仍然有用。 */
    const pk = api.recoverPeek ? await api.recoverPeek().catch(() => null) : null;
    if (pk && pk.ok && pk.snap && last && pk.snap.src === last.path) await dropRecover();
    return 'clean';
  }
  const r = await askChoice({
    title: '还有没保存的编辑',
    msg: '这一张的编辑还没写进文件，关掉窗口就没了。',
    hint: '「保存」会打开导出面板（选格式与尺寸）；导出并覆盖原文件之后再关就不会再问。',
    saveText: '保存',
    discardText: '不保存',
    cancelText: '取消'
  });
  if (r === 'cancel') return 'cancel';
  if (r === 'save') {
    /* 不关窗：让用户把格式/尺寸选完。关掉对话框等于替他按了默认值写盘。 */
    void openExport();
    return 'save';
  }
  await dropRecover();
  return 'discard';
}

async function requestClose(): Promise<void> {
  const now = api.closeNow;
  if (!now) return;
  const d = await closeDecision();
  if (d === 'clean' || d === 'discard') now();
  /* 其余三条（取消 / 保存 / 关窗时还开着别的询问）都必须告诉主进程「这趟不关了」。
     以前这里是空的：closeAsking 留在 true，用户点「取消」后再点 × 直接被
     main.js:960 的「已经问过了」挡掉，要等 12 秒兜底或切一次窗口才恢复。 */
  else api.cancelClose?.();
}

function recBar(show: boolean, text?: string): void {
  const el = $('rec');
  const t = $('recText');  if (text && t) t.textContent = text;
  if (el) el.hidden = !show;
}

/** 启动时问一句：上次有没有没进文件的编辑。 */
async function bootRecover(): Promise<void> {
  const fn = api.recoverPeek;
  if (!fn) return;
  const r = await fn().catch(() => null);
  if (!r || !r.ok || !r.snap) return;
  recPending = r.snap;
  const name = String(recPending.src).split(/[\\/]/).pop() || recPending.src;
  const at = new Date(recPending.at || Date.now());
  const hh = String(at.getHours()).padStart(2, '0');
  const mm = String(at.getMinutes()).padStart(2, '0');
  const what = [
    recPending.geo.length ? `${recPending.geo.length} 步几何变换` : '',
    recPending.tool.rotate ? `旋转 ${recPending.tool.rotate.angle}°` : '',
    recPending.tool.tone ? '调色' : '',
    recPending.tool.scan ? '扫描增强' : '',
    recPending.tool.scene && recPending.tool.scene.length ? `${recPending.tool.scene.length} 个标注` : '',
    recPending.tool.matte ? '抠图' : ''
  ].filter(Boolean).join('、');
  /* 2026-12-05 R2 通用 9/25：正常退出现在会先问「保存 / 不保存 / 取消」并把快照收拾掉，
     所以看到这条横幅基本只剩一种情况 —— 上次是被杀掉的。文案必须说出来，
     否则用户会以为「我明明点了不保存，怎么又问一次」。 */
  recBar(true, `上次在 ${name} 上还有没保存的编辑（${hh}:${mm}，${what || '若干改动'}）`
    + ' · 程序上次没有正常退出');
}

/**
 * 恢复：按顺序重放几何，再把工具状态灌回去。
 *
 * 失败时说清楚**哪一步**没恢复，不静默降级 —— 「恢复出来少一步」是最坏的结果：
 * 用户会当成恢复成功，然后在错的图上继续编辑、导出、覆盖源文件。
 */
/**
 * 把一份快照**重放进当前文档**：几何 op 依次重做，工具状态依次灌回。
 *
 * 调用方负责「先 open(src)，再确认 cur 不是空」。抽出来是因为有两个消费者：
 * 崩溃恢复（`restoreRecover`）与工程文件（`openProj`）—— 两者存的是同一种东西
 * （源路径 + op 链 + 工具参数），只是存在不同地方。**不许各写一份重放**：
 * 两份重放就是两套语义，改了一边忘了另一边，工程文件打开的画面就会和恢复的不一样。
 *
 * `lost` 收集「哪一步没恢复」。不静默降级：少恢复一步而用户以为是成功，
 * 接下来会在错的图上编辑并覆盖源文件 —— 那比直接失败严重得多。
 */
async function replaySnap(s: RecoverSnap, lost: string[]): Promise<void> {
  docOps = [];
  for (const op of s.geo) {
    if (op.kind === 'crop') {
      await applyCrop(op.rect, op.out);
    } else if (op.kind === 'rotate') {
      const ok = await bakeRotate(
        { angle: op.angle, mirror: op.mirror },
        { mode: (op.mode || 'out') as CropMode, ratio: op.ratio == null ? null : op.ratio, bg: op.bg || '#fff' }
      );
      if (!ok) { lost.push('旋转'); break; }
    } else if (op.kind === 'persp') {
      const meta = cropMeta();
      const w = cur && meta
        ? warpPreview(cur, { w: srcW, h: srcH },
          op.quad as [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }, { x: number; y: number }], op.out)
        : null;
      if (!w || !meta) { lost.push('透视'); break; }
      await bakePersp(op.quad, w.out, op.m, meta, w.canvas);
    }
  }

  /* 细节层先于调色：它在 base() 里、调色之下。这里只灌参数并作废缓存，
     真正的计算交给 draw() 里的 refreshConv() —— 那时扫描预览可能还没算完，
     在这里算就会白算一遍（算的是未扫描的底图）。 */
  if (s.tool.conv) {
    convP = sanitizeConv(s.tool.conv);
    convFor = null;
    convOut = null;
  }
  if (s.tool.tone) {
    toneP = sanitizeTone(s.tool.tone);
    tonePreset = matchPreset(toneP);
    refreshTone();
  }
  /* 待烘的旋转：走面板那条 setAngle/setMode 的路（它们要求面板开着），设完就收起 ——
     close() 在 F4/F10 的口径里是「保留这次旋转」，所以收起不会把它丢掉。 */
  if (s.tool.rotate) {
    const meta = rotMeta();
    const rt = s.tool.rotate;
    if (meta) {
      rot.open(meta);
      /* 用控制器自己的赋值入口（setMirror 是直接赋值，面板上的按钮才走 toggle）：
         走 toggle 的话「已经开着的那一轴」会被切掉，镜像结果就反了。 */
      rot.setAngle(rt.angle);
      rot.setMirror((rt.mirror === 'h' || rt.mirror === 'v' || rt.mirror === 'hv' ? rt.mirror : 'none') as Mirror);
      rot.setMode(rt.mode === 'inset' || rt.mode === 'ratio' ? rt.mode : 'out', rt.ratio);
      rot.setBg(rt.bg);
      rot.close();
    } else {
      lost.push('旋转角度');
    }
  }
  if (s.tool.scan && scanCtl) {
    /* set() 只是派活（worker 里算），settled() 才是等它算完 ——
       不等就往下走，恢复出来的画面会是「参数对了但预览还是上一张」。 */
    scanCtl.set(sanitizeScan(s.tool.scan));
    await scanCtl.settled(1500);
  }
  if (s.tool.scene && s.tool.scene.length) {
    an.restoreScene(s.tool.scene as AnnoItem[]);
  }
  if (s.tool.matte && matteCtl) {
    const mt = s.tool.matte;
    const okM = matteCtl.adopt(
      { w: mt.w, h: mt.h, data: mt.data },
      { feather: mt.p.feather, bg: mt.p.bg as { kind: 'transparent' } }
    );
    if (!okM) lost.push('抠图蒙版');
  }
}

async function restoreRecover(): Promise<boolean> {
  const s = recPending;
  if (!s) return false;
  recBar(false);
  const lost: string[] = [];
  try {
    await open(s.src);
  } catch (e) {
    showToast('恢复失败：源文件打不开（' + String((e as Error).message || e) + '）', 3600);
    return false;
  }
  if (!cur) { showToast('恢复失败：源文件打不开', 3600); return false; }
  await replaySnap(s, lost);
  draw();
  updateStatus();
  updateZoomLabel();
  recPending = null;
  if (lost.length) showToast(`已恢复，但这些没恢复：${lost.join('、')}（源文件未被改动，可重新做一遍）`, 5200);
  else showToast('已恢复上次未保存的编辑', 2400);
  return true;
}

/* ---------------- 工程文件（.pvproj.json，P1-22 第三轮） ----------------
 *
 * 存的东西与崩溃恢复**同一种结构**（源路径 + 几何 op 链 + 工具参数 + 场景图），
 * 因为它们是同一个问题的两个答案：「这些编辑怎么重做一遍」。差别只有三处：
 *   · 工程是用户主动存的、长期存在的文件；恢复快照是程序自己写的临时文件
 *   · 工程带 kind/v 两个字段，读的时候认不出就整份拒绝（不许"读一半"）
 *   · 蒙版字节在工程里存 **base64**：JSON 序列化 Uint8ClampedArray 会变成
 *     `{"0":12,"1":255,...}` 这种数字键对象（4MB 的蒙版变成 20MB 文本），
 *     既慢又不可读；base64 是 1.33 倍。
 *
 * 为什么不存渲染层内存里的最终像素：本架构的导出**永远从源文件重放**。
 * 存像素等于存两套真相（像素与参数），改一个参数就得决定谁说了算。
 */

const PROJ_KIND = 'pvproj';
const PROJ_V = 1;
const PROJ_MAX_OPS = 500;
const PROJ_MAX_SCENE = 5000;

type ProjFile = RecoverSnap & { kind: string; app: string };

function b64Of(bytes: Uint8ClampedArray): string {
  let bin = '';
  /* 分块：一次 apply 4MB 会爆调用栈（String.fromCharCode 的参数个数上限） */
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode.apply(null, Array.prototype.slice.call(bytes, i, i + CH) as number[]);
  }
  return btoa(bin);
}

function bytesOfB64(s: string): Uint8ClampedArray {
  const bin = atob(s);
  const out = new Uint8ClampedArray(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 255;
  return out;
}

/** 当前编辑状态 → 工程对象（没有文档时 null） */
function projSnap(): ProjFile | null {
  const s = buildRecoverSnap();
  if (!s) return null;
  const tool: RecoverSnap['tool'] = { ...s.tool };
  if (s.tool.matte) {
    const mt = s.tool.matte;
    tool.matte = {
      w: mt.w, h: mt.h, p: mt.p,
      /* 类型上 matte.data 是 Uint8ClampedArray；序列化前换成字符串，
         读回来时由 sanitizeProj 换回去（两边是同一个字段名，靠 typeof 分辨） */
      data: b64Of(mt.data) as unknown as Uint8ClampedArray
    };
  }
  return { ...s, tool, kind: PROJ_KIND, app: '阅图' };
}

function projDefaultName(): string {
  const base = (last && last.path ? last.path : '未命名').replace(/\.[^\\/.]*$/, '').replace(/^.*[\\/]/, '');
  return `${base}.pvproj.json`;
}

function projText(): string {
  const s = projSnap();
  return s ? JSON.stringify(s, null, 1) : '';
}

type ProjParsed = { ok: true; snap: RecoverSnap } | { ok: false; error: string };

/**
 * 洗一份工程 JSON。
 *
 * 原则与所有其它入口一致：**认不出就整份拒绝**，不做"能读一半就用一半"。
 * 半用的工程会在重放的中途抛错，用户看到的是「打开了一半的图」——
 * 那比重放失败更糟（他会在半成品上继续编辑）。
 */
function sanitizeProj(raw: unknown): ProjParsed {
  if (!raw || typeof raw !== 'object') return { ok: false, error: '不是 JSON 对象' };
  const o = raw as Record<string, unknown>;
  if (o.kind !== PROJ_KIND) return { ok: false, error: '不是本程序的工程文件（缺 kind）' };
  if (Number(o.v) !== PROJ_V) return { ok: false, error: `工程版本 ${String(o.v)} 不认识（本程序只认 ${PROJ_V}）` };
  const src = typeof o.src === 'string' ? o.src : '';
  if (!src) return { ok: false, error: '工程里没有源图路径' };
  if (!Array.isArray(o.geo)) return { ok: false, error: '工程里没有几何 op 链' };
  if (o.geo.length > PROJ_MAX_OPS) return { ok: false, error: `几何 op 太多（${o.geo.length}，上限 ${PROJ_MAX_OPS}）` };
  const geo: DocOp[] = [];
  for (const g of o.geo) {
    if (!g || typeof g !== 'object') return { ok: false, error: '几何 op 里有坏条目' };
    const op = g as Record<string, unknown>;
    const k = String(op.kind || '');
    /* 只认这三种：docOps 里也只会有这三种（标注/马赛克/调色/扫描/蒙版都在 tool 段）。
       多认一种等于多一条没人重放过的路，宁可拒绝。 */
    if (k === 'crop') {
      const rect = op.rect as Record<string, unknown> | undefined;
      const out = op.out as Record<string, unknown> | undefined;
      if (!rect || !out) return { ok: false, error: 'crop op 缺 rect/out' };
      geo.push({
        kind: 'crop',
        rect: { x: Number(rect.x) || 0, y: Number(rect.y) || 0, w: Number(rect.w) || 0, h: Number(rect.h) || 0 },
        out: { w: Number(out.w) || 0, h: Number(out.h) || 0 }
      });
    } else if (k === 'rotate') {
      geo.push({
        kind: 'rotate',
        angle: Number(op.angle) || 0,
        mirror: String(op.mirror || 'none'),
        mode: String(op.mode || 'out'),
        ratio: op.ratio == null ? null : Number(op.ratio),
        bg: String(op.bg || '#fff')
      } as DocOp);
    } else if (k === 'persp') {
      const out = op.out as Record<string, unknown> | undefined;
      const m = op.m as unknown;
      if (!out || !Array.isArray(op.quad) || (op.quad as unknown[]).length !== 4) {
        return { ok: false, error: 'persp op 缺 quad/out' };
      }
      if (!Array.isArray(m) || m.length !== 9) return { ok: false, error: 'persp op 的矩阵不是 9 个数' };
      geo.push({
        kind: 'persp',
        quad: (op.quad as Array<Record<string, number>>).map((q) => ({ x: Number(q.x) || 0, y: Number(q.y) || 0 })) as [
          { x: number; y: number }, { x: number; y: number }, { x: number; y: number }, { x: number; y: number }
        ],
        m: (m as unknown[]).map((v) => Number(v) || 0),
        out: { w: Number(out.w) || 0, h: Number(out.h) || 0 }
      } as DocOp);
    } else {
      return { ok: false, error: `不认识的几何 op：${k || '(空)'}` };
    }
  }
  const t = (o.tool && typeof o.tool === 'object' ? o.tool : {}) as Record<string, unknown>;
  const scene = Array.isArray(t.scene) ? (t.scene as unknown[]).slice(0, PROJ_MAX_SCENE) : null;
  let matte: RecoverSnap['tool']['matte'] = null;
  if (t.matte && typeof t.matte === 'object') {
    const mt = t.matte as Record<string, unknown>;
    const w = Math.round(Number(mt.w) || 0);
    const h = Math.round(Number(mt.h) || 0);
    const data = mt.data;
    if (w > 0 && h > 0 && typeof data === 'string') {
      const bytes = bytesOfB64(data);
      if (bytes.length === w * h) {
        const p = (mt.p && typeof mt.p === 'object' ? mt.p : {}) as Record<string, unknown>;
        matte = {
          w, h, data: bytes,
          p: { feather: Number(p.feather) || 0, bg: p.bg || { kind: 'transparent' } }
        };
      }
    }
    /* 蒙版坏了不当致命错：它是"可以重画"的东西，而几何链坏了整张图就不对。
       记在 notes 里（openProj 会随风报出来）。 */
  }
  const rotate = t.rotate && typeof t.rotate === 'object'
    ? (() => {
      const r = t.rotate as Record<string, unknown>;
      return {
        angle: Number(r.angle) || 0,
        mirror: String(r.mirror || 'none'),
        mode: String(r.mode || 'out'),
        ratio: r.ratio == null ? null : Number(r.ratio),
        bg: String(r.bg || '#fff')
      };
    })()
    : null;
  return {
    ok: true,
    snap: {
      v: PROJ_V,
      at: Number(o.at) || Date.now(),
      src,
      docW: Math.round(Number(o.docW) || 0),
      docH: Math.round(Number(o.docH) || 0),
      geo,
      tool: {
        tone: t.tone && typeof t.tone === 'object' ? (t.tone as Record<string, number>) : null,
        scan: t.scan && typeof t.scan === 'object' ? (t.scan as Record<string, unknown>) : null,
        /* 细节层：两个 0..100 的整数，不合法一律 clamp —— 与其他工具参数同一口径。
           这里**不**因为缺字段而报错：老工程（第三轮之前存的）没有这一段。 */
        conv: t.conv && typeof t.conv === 'object' ? sanitizeConv(t.conv) : null,
        rotate,
        scene,
        matte
      }
    }
  };
}

/** 存工程。`dest` 省略时弹对话框（判据走的是"对话框之后那一段"，与 LUT 导出同理） */
async function saveProj(dest?: string): Promise<{ ok: boolean; path?: string; error?: string }> {
  const s = projSnap();
  if (!s) return { ok: false, error: '没有正在编辑的图片' };
  if (!api.saveText) return { ok: false, error: '当前壳没有写文本通道（请用安装版）' };
  let to = dest || '';
  if (!to) {
    if (!api.saveDialog) return { ok: false, error: '当前壳没有保存对话框' };
    to = (await api.saveDialog({
      title: '保存工程',
      defaultPath: projDefaultName(),
      filters: [{ name: '工程文件', extensions: ['json'] }]
    })) || '';
    if (!to) return { ok: false, error: '已取消' };
  }
  const text = JSON.stringify(s, null, 1);
  const r = await api.saveText(to, text, { bom: false })
    .catch((e: unknown) => ({ ok: false as const, error: String((e as Error).message || e) }));
  if (!r || !r.ok) return { ok: false, error: (r && r.error) || '写盘失败' };
  projLastPath = String((r && r.path) || to);
  showToast(`工程已保存：${projLastPath.split(/[\\/]/).pop()}（不含画面像素，只存编辑步骤）`, 3200);
  return { ok: true, path: projLastPath };
}

/** 最近一次存/开的工程路径（"再存一次"不弹框；也方便排障） */
let projLastPath = '';

/**
 * 打开工程：读 JSON → 洗 → open(源图) → 重放。
 *
 * 源图找不到时**不静默**：工程里存的是一条路径，用户挪了图就断了。
 * 这时提示里要带出那条路径 —— 否则用户只知道"打不开"，不知道该找谁。
 */
async function openProj(path?: string): Promise<{ ok: boolean; error?: string; lost?: string[] }> {
  if (!api.readText) return { ok: false, error: '当前壳没有读文本通道（请用安装版）' };
  let p = path || '';
  if (!p) {
    if (!api.openTextFile) return { ok: false, error: '当前壳没有打开对话框' };
    p = (await api.openTextFile({
      title: '打开工程',
      filters: [{ name: '工程文件', extensions: ['json'] }]
    })) || '';
    if (!p) return { ok: false, error: '已取消' };
  }
  const r = await api.readText(p).catch((e: unknown) => ({ ok: false as const, error: String((e as Error).message || e) }));
  if (!r || !r.ok) return { ok: false, error: (r && r.error) || '读不了这个文件' };
  let raw: unknown = null;
  try {
    raw = JSON.parse(String(r.text || ''));
  } catch (e) {
    return { ok: false, error: '不是合法的 JSON：' + String((e as Error).message || e) };
  }
  const sp = sanitizeProj(raw);
  if (!sp.ok) return { ok: false, error: sp.error };
  const snap = sp.snap;
  try {
    await open(snap.src);
  } catch (e) {
    return { ok: false, error: `工程指向的原图打不开：${snap.src}（${String((e as Error).message || e)}）` };
  }
  if (!cur) return { ok: false, error: `工程指向的原图打不开：${snap.src}` };
  const lost: string[] = [];
  await replaySnap(snap, lost);
  draw();
  updateStatus();
  updateZoomLabel();
  projLastPath = p;
  if (lost.length) showToast(`工程已打开，但这些没恢复：${lost.join('、')}`, 5200);
  else showToast('工程已打开（编辑步骤已按原样重放）', 2600);
  return { ok: true, lost };
}

/** 裁剪用的文档身份。orientation 固定 1：srcW/srcH 已经按 EXIF 转正，
 *  再传原始方向会让 5–8 的图在 docOf 里被换第二次 */
function cropMeta(): ImageMeta | null {
  if (!cur || !srcW || !srcH || !last) return null;
  return { path: last.path, width: srcW, height: srcH, orientation: 1 };
}

/**
 * 「为了裁剪而临时烘进去」的旋转。
 *
 * 裁剪框的坐标系是文档像素，而画面带着旋转，两者对不上 —— 所以进裁剪前必须在
 * 预览位图上烘一次（bakeRotate 唯一的调用理由）。但用户要的是
 * 「只有保存/导出才算数」：进裁剪看一眼再退出来，之前的旋转不该被固定。
 *
 * 于是这里记一份「烘之前的角度」：退出裁剪且**没有裁任何东西**时，
 * 位图退回去、角度写回 pending（见 restoreRotAfterCrop），
 * 画面上仍是转过的，滑杆也还是原来的角度。
 */
interface KeepRot { angle: number; mirror: Mirror; mode: CropMode; ratio: number | null; bg: string }
let cropKeepRot: KeepRot | null = null;

async function openCrop(): Promise<void> {
  if (gridMode) { showToast('网格里没有「正在看的这一张」：先点开一张图，再裁剪', 2600); return; }
  /* R2 通用 23：透视开着且拉过角时先问一句（标注不在这里问：它的场景关面板也留着） */
  if (!(await guardLeavingTool('crop'))) return;
  /* 标注面板先收起（场景保留）：裁剪会把标注整体平移，用户已经画的东西不会丢 */
  flushAnnot();
  /* 透视开着：它已经改过文档了（或用户放弃了），不能和裁剪并存 */
  flushPersp();
  /* 有未导出的旋转时先烘一次 —— 但要能把这次烘退回去（见 cropKeepRot） */
  const rs = rot.state();
  cropKeepRot = rs && !rs.identity
    ? { angle: rs.angle, mirror: rs.mirror, mode: rs.mode, ratio: rs.ratio, bg: rs.bg }
    : null;
  if (!(await flushRotate())) { cropKeepRot = null; return; }
  const meta = cropMeta();
  if (!meta) { showToast('先打开一张图片再裁剪', 2000); cropKeepRot = null; return; }
  /* （用户第 8 条）：记下「进这个功能页时」的几何深度，重置回到这里。
     必须放在 flushRotate 之后 —— 那次烘旋转本身也 push 了一步。 */
  markPanelBase();
  closeOtherTools('crop');
  crop.open(meta);
  ctPanel(true);
  updateStatus();
}

/**
 * 把「为了裁剪而临时烘进去」的旋转退回来。
 *
 * 三件事缺一不可：
 *   1. 位图 / srcW / srcH / 标注回到烘之前（undoGeo 的位图分支）；
 *   2. 弹掉那条 rotate op —— else「看着没转、导出来是转过的」；
 *   3. 角度写回 pending —— 画面仍是转过的，滑杆也还是那个角度。
 */
function restoreRotAfterCrop(keep: KeepRot): void {
  if (geoUndo && geoUndo.kind === 'rotate') undoGeo(true);
  const m = rotMeta();
  if (!m) return;
  rot.setPending(keep.angle, { path: m.path, width: m.width, height: m.height },
    { mode: keep.mode, ratio: keep.ratio });
  rot.setBg(keep.bg);
  updateZoomLabel();
  draw();
  updateStatus();
}

function exitCrop(): void {
  const keep = cropKeepRot;
  cropKeepRot = null;
  /* 只画了框没应用就关面板 = 直接丢弃，不弹三选一打断用户；
     但给一句 toast 说清楚「原图没动」，否则 Esc 后面板消失得像什么都没发生。 */
  const drewFrame = !!crop.state() && !crop.state()!.full;
  if (crop.state()) crop.close();
  if (drewFrame) showToast('已放弃未应用的裁剪（原图未改动）', 2200);
  /* 只有「什么都没裁」才回滚：applyCrop 会把 cropKeepRot 清空（裁完就已经确定了） */
  if (keep) restoreRotAfterCrop(keep);
  ctSync();
  updateStatus();
}

function toggleCrop(): void {
  if (crop.state()) exitCrop();
  else void openCrop();
}

/**
 * 应用裁剪。
 *
 * 只切**预览位图上的那一块**，不在渲染进程里摊一张全尺寸画布：
 * 旧壳 8000×6000 的画布在 Chromium 里实际吃约 2.8 倍像素内存（见「编辑档」实测），
 * 8K 一次性分配正是它峰值 1GB 的来源。这里切出来的最大也就是预览位图那么大。
 *
 * 文档尺寸 = 输出尺寸（有 out 用 out，否则按框取整）；像素级重采样留给导出（F10）——
 * CropOp 的 rect 与 out 已经把这个变换记全了，导出按它从源文件重取即可。
 */
async function applyCrop(
  rect: Rect,
  out: Size | null,
  opts?: { sharpen?: boolean; shape?: CropShape; poly?: Array<[number, number]> }
): Promise<void> {
  if (!cur || !srcW || !srcH) return;
  /* 用户点了「完成」= 这次裁剪算数，旋转也随之确定（不再回滚） */
  cropKeepRot = null;
  const t0 = performance.now();
  /* 编辑档持有的是**原图**全分辨率像素。裁剪后文档已经不是那张原图了，
     留着它会让下一次 enterEdit 直接拿到旧图的像素（N3 同一类错）。 */
  if (editPath) exitEdit();

  const k = cur.width / srcW;
  const sx = Math.max(0, Math.min(cur.width - 1, Math.round(rect.x * k)));
  const sy = Math.max(0, Math.min(cur.height - 1, Math.round(rect.y * k)));
  const sw = Math.max(1, Math.min(cur.width - sx, Math.round(rect.w * k)));
  const sh = Math.max(1, Math.min(cur.height - sy, Math.round(rect.h * k)));

  const c = document.createElement('canvas');
  c.width = sw;
  c.height = sh;
  const g = c.getContext('2d', { alpha: true });
  if (!g) { showToast('裁剪失败：画布不可用', 2600); return; }
  /* 这里开 high 不是「更好看」，是「不改像素」：源矩形与目标矩形同尺寸，
     高质量插值在 1:1 下等价于直拷，而 low 会在某些驱动上做一次重采样 */
  g.imageSmoothingQuality = 'high';
  g.drawImage(cur, sx, sy, sw, sh, 0, 0, sw, sh);

  /* 形状裁剪：预览这一份也要真的去掉框外像素，否则点「完成」之后画面上还是
     一个方框，而导出是圆的 —— 用户会以为导出坏了（而不是以为预览没更新）。
     用 destination-in 而不是「画个白底再贴」：要的是 alpha，不是颜色。
     导出侧用同一条 path 做蒙版（main.js 的 crop 分支），两处共用 shared/shape。 */
  const shape = opts?.shape && opts.shape !== 'rect' ? opts.shape : null;
  const poly = opts?.poly && opts.poly.length >= 3 ? opts.poly : null;
  if (poly || shape) {
    const mask = poly ? polyPathOf(poly, sw, sh) : new Path2D(shapeSvgPath(shape!, sw, sh));
    if (mask) {
      g.globalCompositeOperation = 'destination-in';
      g.fillStyle = '#fff';
      g.fill(mask);
      g.globalCompositeOperation = 'source-over';
    }
  }

  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(c);
  } catch (e) {
    showToast('裁剪失败：' + String((e as Error).message || e), 3000);
    return;
  }
  // 临时画布压到 1×1：backing store 要等尺寸归零才还（同编辑档那条实测）
  c.width = 1;
  c.height = 1;

  const size = out || { w: Math.max(1, Math.round(rect.w)), h: Math.max(1, Math.round(rect.h)) };
  /* 别在这里 close 旧槽 —— pushGeoPast 会把它留进历史供逐步撤销 */

  /* 标注跟着裁：新文档的原点就是裁剪框左上角，所以整场平移 -rect.xy。
     快照进撤销槽 —— 撤销裁剪时图元要回到原来的位置。
     预设比原图大时（out ≠ rect）文档被放大，只平移会让图元停在左上角、线宽还按旧文档算，
     所以走 scaleAll：平移 + 等比放大。用的 rect 必须与 op 里那条**同一组整数**，
     否则导出按整数矩形取像素、预览按浮点矩形摆框，边界上会差出一像素再被放大 18 倍。 */
  const annoSnap = an.scene();
  const ri = { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.max(1, Math.round(rect.w)), h: Math.max(1, Math.round(rect.h)) };
  if (ri.w === size.w && ri.h === size.h) translateAll(an.items(), -ri.x, -ri.y);
  else scaleAll(an.items(), size.w / ri.w, size.h / ri.h, ri.x, ri.y);
  pushGeoPast();
  geoUndo = { kind: 'crop', bmp: cur, srcW, srcH, anno: annoSnap };

  /* 记一条 op。rect 就是应用时用的那块（文档坐标），导出在全分辨率上按它取 */
  docOps.push({
    kind: 'crop',
    rect: ri,
    out: { w: size.w, h: size.h },
    /* 只在**真的放大**时才记：op 是给导出层重放的，它按 out≠rect 判断要不要 resize，
       sharpen 跟着同一条判断走，没放大时记了个 true 会在 1:1 上也锐化一遍 */
    ...(opts && opts.sharpen && (size.w !== ri.w || size.h !== ri.h) ? { sharpen: true } : {}),
    /* 形状只在**非矩形**时记：rect 是默认态，记了等于让导出多走一次无用的蒙版 */
    ...(poly ? { poly } : (shape ? { shape } : {}))
  });

  cur = bmp;
  srcW = size.w;
  srcH = size.h;
  if (last) {
    last.srcW = size.w;
    last.srcH = size.h;
    last.bmpW = bmp.width;
    last.bmpH = bmp.height;
  }
  crop.close();
  applyFit();
  draw();
  updateZoomLabel();
  updateStatus();
  $('info').textContent = `裁剪后 ${size.w} × ${size.h} · 预览 ${bmp.width}×${bmp.height}`;
  showToast(`已裁剪为 ${size.w} × ${size.h}（Ctrl+Z 撤销）`, 2600);
  cropMs = Math.round(performance.now() - t0);
}

/** 撤销上一次几何操作（裁剪或旋转）。没有历史就明确说，不静默 */
function undoGeo(silent = false): boolean {
  /* 未导出的旋转还没动过任何像素：撤销就是丢掉角度，不换位图。
     这条要排在 geoUndo 前面 —— 否则「转一下再 Ctrl+Z」会去撤销上一次裁剪。 */
  const s = rot.state();
  if (s && !s.identity) {
    rot.reset();
    /* 2026-12-09（用户第 4 条）：撤销旋转只退角度，**不关面板** ——
       以前这里还有 rot.close()，用户按一次 Ctrl+Z 就被踢出编辑态。 */
    draw();
    updateZoomLabel();
    updateStatus();
    if (!silent) showToast('已撤销旋转', 1600);
    return true;
  }
  if (!geoUndo) { if (!silent) showToast('没有可撤销的编辑', 1800); return false; }
  const u = geoUndo;
  /* 撤销前把「现在这一份」存进重做槽（2026-12-05）。不 close 它 ——
     它马上就要变成「重做」的目标，关掉就重做不回来了。 */
  if (cur) {
    geoRedo = { kind: u.kind, bmp: cur, srcW, srcH, anno: an.scene(), op: docOps[docOps.length - 1] };
  }
  cur = u.bmp;
  srcW = u.srcW;
  srcH = u.srcH;
  /* （用户第 8 条）：退一步 = 从历史里取回上一步，而不是清空。
     栈空才是真的退到头。 */
  geoUndo = geoPast.pop() || null;
  /* 标注坐标跟着位图一起退回去：几何变换改过它们的坐标系，
     只退位图不退标注，图元会停在「已经裁掉的那块」外面。 */
  an.restoreScene(u.anno);
  /* 位图退回去了，导出链也要退一步：否则「撤销了裁剪，保存时还是裁过的」。
     第一条分支（pending 旋转）没 push 过 op，所以只有这里 pop。 */
  docOps.pop();
  /* last 里也存了一份尺寸：它被胶条/状态栏/「另存为」的默认名读，
     不退的话撤销之后那些地方还写着转过的宽高。 */
  if (last) {
    last.srcW = srcW;
    last.srcH = srcH;
    last.bmpW = cur.width;
    last.bmpH = cur.height;
  }
  /* C1：裁剪面板里缓存的 doc 是「打开面板那一刻」的尺寸。位图退回 6000×4000 后
     不重建的话，框仍然按 1800×1200 的坐标系算 —— 投影到真实图上只剩左上 30%，
     用户看到的是「撤销把画幅缩小了」。setDoc 的 key 是「路径|宽x高」，
     尺寸一变必然重进（rect 回到全图），正好是要的语义。 */
  const cm = crop.state() ? cropMeta() : null;
  if (cm) crop.setDoc(cm);
  /* 2026-12-09（用户第 4 条）：撤销换了文档尺寸，四角必须按新文档重算。
     收掉后立刻按新尺寸重开 —— 面板还在，编辑态不退出。 */
  if (ps.active()) { exitPersp(); void openPersp(); }
  applyFit();
  draw();
  updateZoomLabel();
  updateStatus();
  $('info').textContent = `源图 ${srcW} × ${srcH} · 预览 ${cur.width}×${cur.height}`;
  if (!silent) showToast(u.kind === 'crop' ? '已撤销裁剪' : u.kind === 'persp' ? '已撤销透视' : '已撤销旋转', 1600);
  return true;
}

/** 重做上一次几何操作（= 撤销的反向）。对调两个槽，所以可以反复来回。 */
function redoGeo(silent = false): boolean {
  if (!geoRedo) { if (!silent) showToast('没有可重做的编辑', 1800); return false; }
  const r = geoRedo;
  geoRedo = null;
  /* 再存一份「撤销」：重做之后按 Ctrl+Z 还能退回去，两个槽始终互为镜像。
     当前槽要先入历史，多步栈才不会因为重做而断链。 */
  if (cur) { pushGeoPast(); geoUndo = { kind: r.kind, bmp: cur, srcW, srcH, anno: an.scene() }; }
  cur = r.bmp;
  srcW = r.srcW;
  srcH = r.srcH;
  an.restoreScene(r.anno);
  /* 撤销时 pop 掉的那条 op 原样压回来：不压的话画面回来了、保存还是没裁的样子。 */
  if (r.op) docOps.push(r.op as never);
  if (last) { last.srcW = srcW; last.srcH = srcH; last.bmpW = cur.width; last.bmpH = cur.height; }
  /* 与 undoGeo 对称：重做把文档尺寸换掉了，裁剪面板的 doc 必须跟着换 */
  const cmR = crop.state() ? cropMeta() : null;
  if (cmR) crop.setDoc(cmR);
  if (ps.active()) { exitPersp(); void openPersp(); }
  applyFit();
  draw();
  updateZoomLabel();
  updateStatus();
  $('info').textContent = `源图 ${srcW} × ${srcH} · 预览 ${cur.width}×${cur.height}`;
  if (!silent) showToast('已重做', 1400);
  return true;
}

/**
 * 撤销 / 重做（2026-12-05，「像 WPS 那样」）。
 *
 * 顺序：正在开着的工具面板先退它自己的历史（调色参数 → 标注对象 → 抠图笔迹），
 * 都退不动了再退几何位图。这套顺序原来散在键盘处理器的五个分支里，
 * 菜单按钮和快捷键必须走同一个入口 —— 两处各写一份，迟早有一处漏掉某一层。
 */
async function doUndo(): Promise<boolean> {
  queueMicrotask(syncUndoButtons);
  if (!isHidden($('tn')) && undoTone()) return true;
  if (!isHidden($('an')) && an.undo()) return true;
  if (!isHidden($('mt')) && matteCtl) {
    const h = matteCtl.hist();
    if (h.undo > 0) { matteCtl.undo(); syncMattePanel(); return true; }
  }
  return undoGeo();
}

/** 和 doUndo() 同一套层序的「能不能撤销」判断。
 *  2026-12-12 用户第 3/7 条：右键菜单的「撤销」只看 an.state().canUndo，
 *  而面板上的箭头走 doUndo()（还会退几何），于是出现「右键灰、箭头能按」。
 *  所有入口只问这一个函数。 */
function canUndoAny(): boolean {
  if (!isHidden($('tn')) && toneUndoStack.length > 0) return true;
  if (!isHidden($('an')) && an.state().canUndo) return true;
  if (!isHidden($('mt')) && matteCtl && matteCtl.hist().undo > 0) return true;
  const s = rot.state();
  if (s && !s.identity) return true;
  return !!geoUndo;
}

/** 面板标题栏的 ↶ 与右键「撤销」共用同一个可用态，避免一个灰一个亮。 */
function canRedoAny(): boolean {
  if (!isHidden($('an')) && an.state().canRedo) return true;
  if (!isHidden($('mt')) && matteCtl && matteCtl.hist().redo > 0) return true;
  return !!geoRedo;
}

function syncUndoButtons(): void {
  const on = canUndoAny();
  document.querySelectorAll<HTMLButtonElement>('[data-und="undo"]').forEach((b) => {
    b.disabled = !on;
    b.setAttribute('aria-disabled', on ? 'false' : 'true');
  });
  const re = canRedoAny();
  document.querySelectorAll<HTMLButtonElement>('[data-und="redo"]').forEach((b) => {
    b.disabled = !re;
    b.setAttribute('aria-disabled', re ? 'false' : 'true');
  });
}

async function doRedo(): Promise<boolean> {
  queueMicrotask(syncUndoButtons);
  if (!isHidden($('an')) && an.redo()) return true;
  if (!isHidden($('mt')) && matteCtl) {
    const h = matteCtl.hist();
    if (h.redo > 0) { matteCtl.redo(); syncMattePanel(); return true; }
  }
  return redoGeo();
}

/** 撤销全部（R2 通用 21）：一路退到没有可撤销的为止。
 *  面板标题栏的下拉里那一项，语义就是 WPS 的「撤销全部」——
 *  用户改了一堆参数又觉得还是原图好，一个个点撤销点不动。
 *  `doUndo` 自己会在到底时返回 false，所以这里不需要预先知道栈有多深；
 *  200 是防呆上限（真到 200 步还没退完，那也已经回到原样了）。 */
async function undoAll(): Promise<void> {
  let n = 0;
  while (n < 200 && await doUndo()) n += 1;
  showToast(n ? `已撤销全部（${n} 步）` : '没有可撤销的编辑', 1800);
}

/** 面板标题栏「▾」：撤销 / 撤销全部。坐标跟着按钮走，和顶栏那些菜单同一个画法。 */
function openUndoMenu(anchor: HTMLElement): void {
  const r = anchor.getBoundingClientRect();
  renderMenu([
    { label: '撤销', hint: 'Ctrl+Z', act: () => { void doUndo(); }, disabled: !canUndoAny() },
    { label: '撤销全部', act: () => { void undoAll(); }, disabled: !canUndoAny() }
  ], Math.round(r.left), Math.round(r.bottom + 4));
  anchor.setAttribute('aria-expanded', 'true');
}

/* ---------------- 旋转（F4 P0） ----------------
 * 与裁剪同一套分工：几何在 shared/rotate.ts，画面在 rotate.ts，文档替换在这里。
 *
 * 口径限制（写清楚，免得被当成「像素级无损旋转」）：
 *   1. 「应用」只变换**预览位图**（长边 ≤1800），和 F3 裁剪同一条边界；
 *      全尺寸重采样在导出（F10），由 op 里的角度重放。
 *   2. 所以「48MP 提交 ≤600ms」这条预算在本阶段极易满足 —— 真正要守的是
 *      「预览角度 → 导出角度」不跑偏，这由几何单一来源保证（一条变换函数两处调用）。
 *   3. 直角（90/180/270）走整数像素置换，关插值；任意角必然重采样一次。
 */
const rot = createRotate({
  ctx: () => (cur ? ctx : null),
  box: () => ({ w: cv.width, h: cv.height }),
  stage: () => stageColor(),
  base: () => (cur && srcW && srcH ? { bmp: cur, doc: { w: srcW, h: srcH } } : null),
  /* 画预览用调过色的那张：不这么做，「调完色进旋转」会看到颜色跳回去。
     apply 仍走 base() —— 调色是参数，不许被烘进像素。 */
  shown: () => (cur && srcW && srcH ? { bmp: shown() || cur, doc: { w: srcW, h: srcH } } : null),
  redraw: () => draw(),
  toast: (text, ms) => showToast(text, ms),
  /* 缩放标签也要跟着刷：旋转态（含 pending）画面固定按适应窗口摆位，
     状态栏不写「适应」就会显示一个画面上并不成立的百分比。 */
  changed: () => { updateStatus(); updateZoomLabel(); },
  /* 透明背景铺棋盘（P1-12）。走 checkerPattern 而不是自己造一份：
     主题切换时 resetChecker() 会把它置空，两处各自缓存就会一半新一半旧。 */
  checker: () => checkerPattern(),
  /* 收旋转这一段的出口都走 close()/setPending()，它们会问一句「面板还该露吗」：
     裁剪段开着就留着，两段都收着才把整块 aside 藏掉（合并面板只有这一处判断）。 */
  panel: (on) => { ctPanel(on); }
});

/* ---------------- 背景取色器（P1-12） ----------------
 * 白/黑两档覆盖不了真实场景（浅米色的纸、某张图的底色）。吸管从**画面上看到的像素**取值，
 * 包括调色后的结果 —— 用户要的是「我看到的那种颜色」，不是源文件里的原值。
 *
 * 为什么点完就自动关：取色是一个动作，不是一个模式。留在模式里，用户下一次想拖动画面
 * 却变成了又一次取色（而且毫无提示）。
 */
let rotPicking = false;

/** 自定义颜色要能显示在 <select> 里：没有这个 option，选中态会变成空白（看起来像没生效） */
function ensureBgOption(hex: string): void {
  const sel = $('rotBg') as HTMLSelectElement | null;
  if (!sel) return;
  let op = sel.querySelector('option[data-custom="1"]') as HTMLOptionElement | null;
  if (!op) {
    op = document.createElement('option');
    op.dataset.custom = '1';
    sel.appendChild(op);
  }
  op.value = hex;
  op.textContent = `自定义 ${hex}`;
}

function stopRotPick(): void {
  if (!rotPicking) return;
  rotPicking = false;
  $('rotPick')?.classList.remove('on');
  window.removeEventListener('pointerdown', onRotPickDown, true);
}

function onRotPickDown(e: PointerEvent): void {
  if (!rotPicking) return;
  /* 只吃画布上的按下：面板/顶栏的点击不该被这次取色吃掉 */
  const r = cv.getBoundingClientRect();
  const x = (e.clientX - r.left) * dpr();
  const y = (e.clientY - r.top) * dpr();
  if (x < 0 || y < 0 || x >= cv.width || y >= cv.height) { stopRotPick(); return; }
  e.preventDefault();
  e.stopPropagation();
  const d = ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data;
  const hex = '#' + [d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, '0')).join('');
  ensureBgOption(hex);
  rot.setBg(hex);
  stopRotPick();
  showToast(`背景取色 ${hex}`, 2200);
}

function startRotPick(): void {
  if (!rot.state()) return;
  stopRotPick();
  rotPicking = true;
  $('rotPick')?.classList.add('on');
  window.addEventListener('pointerdown', onRotPickDown, true);
  showToast('点画面上任意位置取色（Esc 取消）', 2600);
}


function rotMeta(): { path: string; width: number; height: number } | null {
  if (!cur || !srcW || !srcH || !last) return null;
  return { path: last.path, width: srcW, height: srcH };
}

function openRotate(): void {
  if (gridMode) { showToast('网格里没有「正在看的这一张」：先点开一张图，再旋转', 2600); return; }
  const meta = rotMeta();
  if (!meta) { showToast('先打开一张图片再旋转', 2000); return; }
  if (crop.state()) exitCrop();
  /* 拉平开着：先把它完成，角度会作为起始角度带进旋转面板（两件事同一个量） */
  /* 透视开着：它已经改过文档了（或用户放弃了），不能和旋转面板并存 */
  flushPersp();
  /* 标注先收起（场景保留）：完成旋转时标注会跟着一起转（applyDocXform） */
  flushAnnot();
  const keepV = { scale: view.scale, tx: view.tx, ty: view.ty, mode: view.mode };
  /* （用户第 8 条）：记下进旋转页的几何深度（旋转本身不 push op，深度不会变） */
  markPanelBase();
  closeOtherTools('rot');
  rot.open(meta);
  /* 合并面板：旋转段住在 #crop 里，光把 #rot 露出来是不够的（它是 section 不是 aside） */
  ctPanel(true);
  /* 2026-12-09（用户第 2 条）：裁剪↔旋转是同一块面板、同一宽度，view 一步都不该动。
     只要模式没变，就把 scale/tx/ty 原样放回去 —— 避免中间出现「缩一下又回来」的一帧。 */
  if (keepV.mode === view.mode) {
    view.scale = keepV.scale; view.tx = keepV.tx; view.ty = keepV.ty;
    if (cur) draw();
  }
  /* 2026-12-09（用户第 4 条）：面板占位让画布变窄后，旋转段没有像裁剪那样重算 fit ——
     scale 停在进面板前的值（实测 0.72 → 0.62），用户看到图缩了一下。
     这里补一次同步 fit；自由档不动，交给 fitCanvas 的中心补偿。 */
  if (cur && view.mode === 'fit') {
    /* 布局在下一帧才落地，此刻 fitScale() 拿到的还是旧画布宽 —— 延后一帧再算。 */
    requestAnimationFrame(() => {
      if (cur && view.mode === 'fit') { fitCanvas(); draw(); }
    });
  }
  updateStatus();
}

/**
 * 用户点出来的「旋转」入口（R2 通用 23）：裁剪框还没应用就先问一句。
 *
 * 为什么不在 openRotate 里 await：那个函数原本是同步的，`__pv.rotate.open()`
 * 之后紧跟着调 `angle()` 的调用方很多（门禁、探针、批量）。改成 async 之后
 * 那些调用会在 `st.active` 还是 false 的时候设角度 —— 静默丢掉，导出时才炸。
 * 所以拦截只挂在**用户会点的两个入口**上，openRotate 保持同步。
 */
async function openRotateAsk(): Promise<void> {
  /* 2026-12-08（用户第 16/17 条）：裁剪与旋转合并后，切到旋转不能把
     用户刚画的裁剪框直接 exitCrop() 掉。这里先把裁剪**应用进文档**，
     再进旋转；应用不是保存，不写盘、不弹保存框，切回来还能继续裁。
     程序接口 openRotate() 保持同步（门禁/探针会紧跟着设角度），只有
     用户入口走这条异步路。 */
  const cs = crop.state();
  if (cs) {
    /* 2026-12-09（用户第 1 条）：从裁剪切到旋转，未应用的裁剪框**直接丢弃**。
       以前这里是 applyCropStay()，把框烘进文档 —— 用户看到的是「我只是切个页签，
       图被裁了、还跳了一下」。exitCrop() 会 toast「已放弃未应用的裁剪（原图未改动）」。 */
    exitCrop();
  }
  if (!(await guardLeavingTool('rot'))) return;
  openRotate();
}

function exitRotate(): void {
  /* 关面板时退出取色态：留在取色态的话，用户下一次点画布会被「取一个色」吃掉，
     而面板已经不在了，看不出发生了什么。 */
  stopRotPick();
  rot.close();
  if (!crop.state()) ($('crop') as HTMLElement).hidden = true;
  ctSync();
  updateStatus();
}

async function toggleRotate(): Promise<void> {
  /* 用 active 而不是 state：面板收起后角度还在（pending），
     拿 state 当「面板开着」会让再点一次「旋转」变成关面板。 */
  if (rot.active()) exitRotate();
  else await openRotateAsk();
}

/* ---------------- 拉直（原 F5 拉平，2026-12-04 并入旋转） ----------------
 * 拉平曾经是一个独立面板（H/V 切换 + 自动检测 + 裁切档位 + 拖线）。
 * 用户要求「把水平和垂直的区分去掉，做一个 360 度的旋转，挪到旋转里；辅助线也挪过去，
 * 其余都去掉」—— 那些能力现在都在 rotate.ts：
 *   · 拖一条线求角度 → rot.dragStart/dragMove/dragEnd（不再需要声明横还是竖）
 *   · 辅助线（三分线 + 中心十字）→ rot.setGuide
 *   · 角度范围 → ±180（整圈），不再是 ±45
 * 所以这里不再有第二个角度源：一条 rotate op 就是全部。
 * 换成别的工具（换图、进裁剪/透视）时，角度仍然只是 pending，不会先烘进像素。
 */

/* ---------------- 透视（F5.5） ----------------
 * 与旋转/拉平最大的不同：透视**改的是文档**（四个角框住的区域变成新的矩形），
 * 不像角度那样只是个待导出的状态。所以「完成」= 烘一次预览位图 + push 一条 op，
 * 全分辨率仍然留到导出时从源文件重放（与 F4/F10 同一条边界）。
 *
 * 为什么主画面显示原图、结果放在右下角预览窗：
 *   反过来（主画面直接显示结果）时，四个手柄会落在结果矩形的四角上 ——
 *   而那四个角永远铺满视口，等于没有东西可拖。旧壳也是这么分的。
 *
 * 为什么没有「未完成也算数」：透视不点完成就什么都没发生。从透视面板去裁剪/旋转时
 * 直接收起并提示，不偷偷提交一个用户没确认过的裁剪。
 */

const ps = createPersp({
  ctx: () => (cur ? ctx : null),
  box: () => ({ w: cv.width, h: cv.height }),
  stage: () => stageColor(),
  base: () => (cur && srcW && srcH ? { bmp: cur, doc: { w: srcW, h: srcH } } : null),
  shown: () => (cur && srcW && srcH ? { bmp: shown() || cur, doc: { w: srcW, h: srcH } } : null),
  /* 主画面用**常规 view**（不像旋转那样自己 fit）：透视要边拖边参照原图，
     滚轮缩放、拖动画布都得照常可用。 */
  /* 2026-12-09（用户第 2 条）：文档坐标 → 屏幕**必须**乘「位图/源图」比。
     view.scale 是位图缩放（预览位图 1834 / 源图 6000），直接拿它乘文档坐标，
     6000 宽的图会被算成 4320px —— 四角全在画布外，一进透视就是错位。
     裁剪用的是同一个系数（createCrop 的 map: view.scale * cur.width / srcW）。 */
  toDoc: (sx, sy) => {
    const k = cur && srcW ? (view.scale * cur.width) / srcW : view.scale;
    return { x: (sx - view.tx) / k, y: (sy - view.ty) / k };
  },
  toScreen: (p) => {
    const k = cur && srcW ? (view.scale * cur.width) / srcW : view.scale;
    return { x: p.x * k + view.tx, y: p.y * k + view.ty };
  },
  /* 2026-12-09（用户报「四个点拖不动」的根因）：命中半径 HIT_RADIUS/host.scale() 必须和
     toDoc/toScreen 共用同一个「设备像素 / 文档像素」系数。用 view.scale（0.76）时
     tol≈10 文档单位，而实际比例是 0.23（≈34 文档单位）—— 半径小了 3 倍，点不中角。 */
  scale: () => (cur && srcW ? (view.scale * cur.width) / srcW : view.scale),
  redraw: () => draw(),
  toast: (text, ms) => showToast(text, ms),
  changed: () => updateStatus(),
  onCommit: (quad, out, m, meta, canvas) => bakePersp(quad, out, m, meta, canvas)
});

/* ---------------- 标注（F6 第一轮：场景图 + 4 个几何图元） ----------------
 *
 * 与裁剪/旋转/拉平/透视的根本区别：它**不改文档像素**。图元是场景图里的对象，
 * 画面每帧重画一遍，导出时才由主进程把场景拼成一段 SVG 合成到像素上
 * （一条 `kind:'annot'` 的 op 挂在链尾）。所以：
 *
 *  1. 永不烘进预览位图 —— 烘一次就多一次重采样，改个颜色越改越糊（老壳的老路）；
 *  2. 几何变换时标注**跟着一起变**：裁剪按框平移（translateAll），
 *     旋转/镜像走 applyDocXform（和 paintInto 同一条变换顺序）；
 *  3. 透视是投影变换，一个仿射变换跟不过去 —— 场景非空时**直接拒绝**开透视并说明，
 *     而不是让用户标完一堆之后发现全错位。
 *
 * 撤销归属：各工具面板先退自己的历史（调色参数 → 标注对象 → 抠图笔迹），
 * 都退不动了再退几何位图；快捷键与按钮共用 main.ts 的 doUndo()。
 */

const an = createAnnot({
  ctx: () => (cur ? ctx : null),
  /* 文档坐标 → 设备像素。和裁剪同一份换算：预览位图是等比缩小的文档，
     所以 k = 视图缩放 × (位图宽 / 文档宽)。 */
  view: () => (cur && srcW && srcH
    ? { k: (view.scale * cur.width) / srcW, tx: view.tx, ty: view.ty }
    : null),
  dpr: () => dpr(),
  doc: () => (srcW && srcH ? { w: srcW, h: srcH } : null),
  /* 马赛克要从**底图**取像素做块平均。给的是 cur（预览位图）+ 文档尺寸，
     annot 自己算 bmp/doc 的比例 —— 大图预览是降采样的，直接拿文档坐标当像素坐标会取错。 */
  base: () => (cur && srcW && srcH ? { bmp: shown() || cur, docW: srcW, docH: srcH } : null),
  redraw: (fast) => draw(fast),
  toast: (text, ms) => showToast(text, ms),
  changed: () => { syncAnnotPanel(); updateStatus(); },
  editText: (it, at) => openTextEditor(it, at),
  /* 2026-12-09：编辑态那条文字改由**实时内容**渲染（透明 textarea 只留光标）。
     画布必须每帧读 textarea 的当前值，否则打字时画布上还是旧文本。 */
  liveText: () => {
    const it = editTarget;
    const ta = $('textEdit') as HTMLTextAreaElement | null;
    if (!it || !ta || ta.hidden) return null;
    /* 返回**整条** item（含 x/y/px/maxW/font…），不只是 id+text：
       新建中的空框还没进场景，annot 拿不到它的几何就画不出来。 */
    return {
      ...it,
      text: ta.value,
      seg: editSegs.length ? editSegs.map((s) => ({ ...s })) : undefined
    };
  },
  /* 自绘光标要读选区：原生 caret 关掉后（CSS caret-color: transparent），
     画布上这条就是用户唯一能看见的光标。 */
  liveSel: () => {
    const ta = $('textEdit') as HTMLTextAreaElement | null;
    if (!editTarget || !ta || ta.hidden) return null;
    return { s: ta.selectionStart, e: ta.selectionEnd };
  }
});

/* 扫描控制器（F8）。放在这里而不是文件后面：它的 preview() 被 shown() 读，
   而 shown() 在第一次 draw() 之前就该能工作。 */
scanCtl = createScan({
    /* 扫描预览只从几何后的原始画面算 —— 不从 view()（那会自己吃自己） */
    source: () => cur,
    /* OCR 与「看图上的字」用人眼看到的那张（含扫描与调色） */
    view: () => shown(),
    docSize: () => (srcW && srcH ? { w: srcW, h: srcH } : null),
    onPreview: () => { draw(false); updateStatus(); },
    toast: (t, ms) => showToast(t, ms),
    onTextBack: (lines, scale) => ocrTextBack(lines, scale),
    exportAs: (kind) => scanExport(kind),
    fileName: () => (last ? last.path.split(/[\\/]/).pop() || '' : ''),
    /* 扫描参数的「身份证」（R2 扫描 4）：路径 + 这次打开的起点时间。
       带 lastOpenAt 是为了「重新打开同一张」也算换图 —— 不带的话，
       同一路径重开一次，上一轮的扫描参数会原样贴回来。裁剪/旋转/透视不动这两个值。 */
    docKey: () => (last ? `${last.path}@${lastOpenAt}` : ''),
    /* 存 txt：对话框由主进程开，写盘也由主进程做（只许 .txt/.md/.csv，见 main.js） */
    saveText: async (name, text) => {
        if (!api.saveDialog || !api.saveText) { showToast('当前壳没有写文件的通道（请用安装版）', 2600); return false; }
        const dest = await api.saveDialog({
            title: '保存识别结果',
            defaultPath: name,
            filters: [{ name: '文本文件', extensions: ['txt'] }]
        });
        if (!dest) return false;
        const r = await api.saveText(dest, text);
        if (r && r.ok) { showToast(`已保存 ${dest.split(/[\\/]/).pop()}`, 2600); return true; }
        showToast('保存失败：' + ((r && r.error) || '未知错误'), 3600);
        return false;
    }
});

/* ---------------- 抠图（F9） ----------------
 *
 * 与扫描同构：面板参数（这里是**蒙版 + 羽化 + 背景**）进导出 op 链，预览不烘像素。
 * 两处不同，理由写在 matte.ts 的文件头：
 *   · 蒙版是用户画的，所以进 op 的是一张字节图，不是一组数字；
 *   · 编辑分辨率（长边 2400）低于输出，导出时用 shared/matte 的 scaleMask 放大。
 *
 * 顺序：几何 → 扫描 → 调色 → 马赛克 → **抠图** → 标注。
 *   必须在标注之前：标注画在成品上（红箭头不该被抠掉一半）；
 *   必须在马赛克之后：马赛克遮的是照片，反了会把背景块也当成照片留住。
 */
let matteEnterBusy = false;

async function openMatte(): Promise<void> {
  if (gridMode) { showToast('网格里没有「正在看的这一张」：先点开一张图，再抠图', 2600); return; }
  if (matteEnterBusy) return;
  matteEnterBusy = true;
  try {
    /* 抠图在链的最后一段（标注之前）：未落地的几何必须先完成，否则蒙版画在旧坐标系上 */
      flushPersp();
    if (!(await flushRotate())) return;
    if (crop.state()) exitCrop();
    if (!cur) { showToast('先打开一张图片再抠图', 2000); return; }
    if (an.active()) exitAnnot();
    if (!($('tn') as HTMLElement).hidden) exitTone();
    if (scanCtl?.active()) exitScan();
    closeOtherTools('mt');
    matteCtl?.open();
    syncMattePanel();
    /* 每次开面板都重问一次组件状态：用户完全可能刚把文件手动放进 models 目录
       （下载不通时的兜底路径），不重问就永远显示「下载」。 */
    void aiRefresh();
    updateStatus();
  } finally {
    matteEnterBusy = false;
  }
}

function exitMatte(): void {
  if (!matteCtl || !matteCtl.active()) return;
  matteCtl.close();
  syncMattePanel();
  draw(false);
  updateStatus();
}

/* ================= 导出（F10） ================= */

/**
 * 批量套用调色（P1-26 A4）。
 *
 * 复用同一条批量通道：调色是**全局参数**（不是每张各自的文档状态），所以它不像标注/裁剪
 * 那样"批量时不在内存里"。批量循环里那个 `ops` 补一条 tone op 就够了，
 * 主进程的 tone 分支对单张与批量是同一段代码。
 *
 * `out` 不传：批量时候选清单里只有路径（FilmFile 不带尺寸），而 tone op 不需要它 ——
 * 主进程从 raw 读 W/H。硬塞一个 0×0 等于在数据里写一句假话，将来有人信了就是错。
 */
let batchToneWant = true;

function batchToneOn(): boolean {
  /* 面板上的「带上当前调色」已按用户要求撤掉。批量不再偷偷把当前调色带上 ——
     没有开关的隐式行为比没有这个功能更糟。 */
  return false;
}

/** 把状态推给面板（不反向读 DOM：DOM 是视图，变量才是状态）。 */
function syncBatchTone(): void {
  const on = toneOn();
  const row = $('exToneRow');
  if (row) row.hidden = !on;
  const c = $('exTone') as HTMLInputElement | null;
  if (c) c.checked = on && batchToneWant;
}

async function openExport(): Promise<void> {
  /* 每次打开面板都从“默认 PDF 名称”开始；否则上一次手填的合集名会跟着另一批图走。 */
  pdfNameOverride = '';
  /* 完全没有内容时不打开导出面板：它里面每一项（格式/尺寸/体积/命名）都要以一个文档
     为前提，打开会是一排灰控件 + 「打开一张图之后才有尺寸」—— 而「保存」在同一时刻
     直接弹「先打开一张图片再保存」。同一件事两种反应，用户会以为导出坏了
     （用户视角验收 P2-7：不一致）。这里对齐保存的处置。
     **网格态仍然放行**：批量导出读的是 files（不需要「正在看的这一张」），
     而它在网格里恰恰是最常用的路径 —— 一刀切会把批量锁在门外。 */
  if (!cur && !files.length && !gridView.sel.state().set.length) {
    showToast('先打开一张图片再导出', 3200);
    return;
  }
  /* 一次最多导出 10 张，只限导出层（工作台选择不设上限，重命名/删除照旧）。
     探针直接 open() 时也要有对象，否则预览带是空的。 */
  if (!exportTargets.length) exportTargets = currentPath() ? [currentPath()] : [];
  let overCount = 0;
  if (exportTargets.length > 10) {
    overCount = exportTargets.length;
    exportTargets = exportTargets.slice(0, 10);
    if (exportStems.length > 10) exportStems = exportStems.slice(0, 10);
  }
  exportCtl?.setTargets(
    exportTargets.map((p) => ({ path: p, name: baseOf(p) })),
    currentPath() || ''
  );
  /* E1：**不关别的工具**。导出以前和裁剪/调色挤在同一块右栏，所以开它必须先关
     另一个 —— 代价是「编辑到一半点了导出，回来发现裁剪框没了」。现在它是居中弹窗
     （见 shell.css 的 #ex），两者可以同时开着；关掉导出后原状态原样还在。
     反过来（开裁剪/调色时收掉导出）仍然成立，见 closeOtherTools 的调用方。 */
  syncBatchTone();
  await exportCtl?.open();
  /* 开面板前后可能有一次换图会把提示条收掉，所以「只带前 10 张」放到 open 之后再报 */
  if (overCount) showToast(`一次最多导出 10 张：这次只带前 10 张（共选了 ${overCount} 张）`, 3600);
  /* 第 10 条：导出面板可拖（面板上任意空白处按下就能拖，控件上不拖 ——
     见 attachDrag 的 isCtl）。每次打开先归位：开在「上次拖去的角落」比开在中间更费解。 */
  attachDrag($('ex')).reset();
}

/* ---------------- 导出对象（R9） ----------------
 * 面板不再问「导出哪些」，而是在打开那一刻把对象定下来：
 *   单张浏览 / 编辑态 → 当前这一张（走系统另存为，带裁剪/标注/调色）
 *   工作台有选中     → 选中的那几张（写到一个文件夹，带批量确认）
 *   工作台没选中     → 空，面板上「导出」灰着并提示先选图
 * 右键菜单里的「导出」带 `only`（右键点中的那些），优先级最高。
 */
let exportTargets: string[] = [];
/** 多张导出上次用的文件夹（只在本次会话里记：换个会话还记着，用户会写错地方） */
let exportDest = '';
/**
 * 这次导出的每个文件叫什么（stem，不含扩展名），下标对齐 exportTargets。
 * undefined = 这一张按原文件名。
 *
 * 第 9 条：单张与多张共用这一份 —— 单张的「改名…」写 [stem]，
 * 多张的批量改名弹窗写一整排。扩展名永远跟着当前格式走（面板上改了格式，名字跟着变），
 * 所以这里只存 stem，不存整名。
 */
let exportStems: Array<string | undefined> = [];
/** 合并 PDF 的手动名称（stem，不含 .pdf）。空串 = 跟随当前页序第一张的导出文件名。 */
let pdfNameOverride = '';

/** 打开导出面板，并指定这一批的对象。不给 = 按当前视图推。 */
function openExportFor(only?: string[]): void {
  if (only && only.length) {
    exportTargets = only.slice();
  } else if (gridMode) {
    const st = gridView.sel.state();
    exportTargets = st.set.length
      ? st.set.map((i) => gridView.file(i)).filter(Boolean).map((f) => (f as { path: string }).path)
      : [];
  } else {
    exportTargets = currentPath() ? [currentPath()] : [];
  }
  if (!exportTargets.length) {
    showToast(gridMode ? '先在工作台里选几张图' : '先打开一张图片再导出', 3000);
    return;
  }
  /* 输出目录默认落在「第一张所在的文件夹」：
     多数时候用户就是想把导出的图放回原位或旁边；他也可以点「选择…」换。 */
  if (!exportDest) exportDest = dirOf(exportTargets[0]);
  /* 换了对象就丢掉上一次的名字计划：名字是「这一批的行」算出来的，行变了就都对不上 */
  if (exportStems.length && exportStems.length !== exportTargets.length) exportStems = [];
  void openExport();
}

/** 这一批每一张自己的导出名（含扩展名）。
 *  即使这一批最终要合成一个 PDF，也保留逐张名：文件名顺序要按它排，改名…也要改它。 */
function exportImageNamesAll(): { names: string[]; error: string } {
  const items = exportTargets;
  const fmtOf = (i: number): string => {
    const s = exportCtl ? exportCtl.settingsFor(items[i]) : null;
    const f = exportCtl ? exportCtl.effFmtFor(items[i], s || undefined) : 'jpeg';
    return fmtToExt(f);
  };
  if (!items.length) return { names: [], error: '' };
  /* 改名弹窗的结果优先：那是用户逐个看过的名字，不能被模板再改一遍。
     每张图的格式可能不同（微调），扩展名按各自设置算。 */
  if (exportStems.some((s) => s != null)) {
    return {
      names: items.map((p, i) => {
        const stem = exportStems[i];
        return `${stem != null && String(stem).trim() ? String(stem).trim() : stemOf(p)}.${fmtOf(i)}`;
      }),
      error: ''
    };
  }
  /* 保留原名：撞车由主进程加序号。：扩展名按各自设置，换了格式要能看出来。
     （：导出侧的命名模板入口已删，这里不再有模板分支 —— 模板只服务工作台的批量重命名） */
  return { names: items.map((p, i) => `${stemOf(p)}.${fmtOf(i)}`), error: '' };
}

/** 这张图最终会写成 PDF 吗（微调可以把它改回别的格式）。
 *  按**已保存**的设置判断，浮窗草稿不算 —— 保存之后 PDF 页序/名称才出现。 */
function isPdfTarget(p: string): boolean {
  if (!exportCtl) return false;
  return exportCtl.effFmtFor(p, exportCtl.savedSettingsFor(p)) === 'pdf';
}

/** 当前页序下，默认的合并 PDF 名称（不含 .pdf）：取第一页的逐张导出名。
 *  混合格式时只看 PDF 那几张 —— 默认名应该来自真的会进 PDF 的第一页。
 *  手动输入过 pdfNameOverride 时，由 pdfStemEffective() 优先返回它。 */
function pdfStemDefault(): string {
  const items = exportTargets;
  if (!items.length) return '';
  const pv = exportImageNamesAll();
  const stemAt = (i: number): string => {
    const name = String(pv.names[i] || '').trim();
    if (name && name !== '（算不出）') return stripImgExt(name);
    const ov = exportStems[i];
    return ov != null && String(ov).trim() ? String(ov).trim() : stemOf(items[i]);
  };
  const idx = items.map((_p, i) => i).filter((i) => isPdfTarget(items[i]));
  const pick = idx.length ? idx : items.map((_p, i) => i);
  let first = pick[0];
  if (exportCtl?.pdfOrder() === 'name') {
    first = pick
      .slice()
      .sort((a, b) => stemAt(a).localeCompare(stemAt(b), 'zh-CN', { numeric: true })
        || stemAt(a).localeCompare(stemAt(b)))[0] ?? pick[0];
  }
  return stemAt(first) || stemOf(items[first]);
}

function pdfStemEffective(): string {
  return String(pdfNameOverride || '').trim() || pdfStemDefault();
}

/** 输入 PDF 名称：只留 stem，右侧 .pdf 是固定后缀；空串 = 回到默认名。 */
function setPdfNameValue(name: string): void {
  pdfNameOverride = stripImgExt(String(name || '')).trim();
}

/** 导出的文件名：合成 PDF 时第一项是 PDF 名，其余是非 PDF 的逐张名；否则仍逐张给名。 */
function exportNameAll(): { names: string[]; error: string } {
  if (!exportTargets.length) return { names: [], error: '' };
  if (exportCtl?.isMultiPDF()) {
    const stem = pdfStemEffective();
    const full = `${stem}.pdf`;
    const v = validateName(full, { dir: exportDest, exists: () => false });
    if (!v.ok) return { names: [], error: v.msg || 'PDF 名称不能用' };
    /* 混合格式：除了那一个 PDF，还有几张（微调成别的格式的）会各写一个文件 */
    const per = exportImageNamesAll();
    const others = exportTargets
      .map((p, i) => ({ pdf: isPdfTarget(p), name: String(per.names[i] || '') }))
      .filter((x) => !x.pdf && x.name)
      .map((x) => x.name);
    return { names: [full, ...others], error: '' };
  }
  return exportImageNamesAll();
}

/** 文件名行只取前三个；全量给预览带同步。 */
function exportImageNamePreview(): { names: string[]; total: number; error: string } {
  const r = exportImageNamesAll();
  return { names: r.names.slice(0, 3), total: exportTargets.length, error: r.error };
}

/** 预览只取前三个；全量给预览带同步 */
function exportNamePreview(): { names: string[]; total: number; error: string } {
  const r = exportNameAll();
  const total = r.names.length;
  return { names: r.names.slice(0, 3), total, error: r.error };
}

function exitExport(): void { exportCtl?.close(); }
function toggleExport(): void { if (exportCtl?.active()) exitExport(); else openExportFor(); }

function stemOf(p: string): string {
  const base = p.slice(Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/')) + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

/**
 * 「另存为」：走系统对话框选路径，然后按面板上的输出设置导出。
 *
 * 与 Ctrl+S 的分工：保存是「写回原文件」（覆盖语义，带备份），另存为是「导出一份新的」。
 * 另存为**不做自动改名** —— 路径是用户在对话框里自己定的，系统对话框本身已经问过
 * 「要覆盖吗」。自动改名只用在批量（没人逐个确认，撞车必须让开）。
 */
/** 导出面板的对外读数（门禁/探针读它，不读 DOM） */
function outStateNow(): OutState | null {
  const c = exportCtl;
  if (!c) return null;
  const set = c.panel ? c.panel() : c.get();
  const r = c.readout();
  const f = c.fit();
  const sz = set.size;
  const sizeStr = typeof sz === 'string'
    ? sz
    : (isPrint(sz)
      ? `mm:${sz.mm.w}x${sz.mm.h}@${sz.dpi}`
      : (sz && 'w' in sz
        ? `custom:${sz.w}x${sz.h}`
        : (sz && 'longEdge' in sz ? `custom:${(sz as { longEdge: number }).longEdge || 0}` : 'custom:0')));
  return {
    on: c.active(),
    fmt: c.effFmt(),
    size: sizeStr,
    quality: set.quality,
    targetKB: set.targetKB,
    bg: set.bg,
    w: r.w,
    h: r.h,
    bytes: r.bytes,
    note: r.note,
    dpi: f ? f.dpi : null,
    wantDpi: f ? f.wantDpi : null,
    short: !!f && f.short,
    mm: c.mmLine(),
    allowUp: !!set.allowUp,
    /* P1-14：面板上的「保留拍摄信息」是否勾着。判据要能读它，
       否则只能靠点 DOM —— 而点 DOM 在无头门禁里不可靠。 */
    keepMeta: !!set.keepMeta,
    mode: set.mode,
    aiUpscale: !!set.aiUpscale,
    watermark: set.watermark
  };
}

/** 三档导出请求里与档位/水印有关的字段。集中一处，避免三条导出路径各拼一套。 */
function exportR35(setIn?: OutSet): {
  mode: 'normal' | 'compress' | 'enhance';
  aiUpscale: boolean;
  watermark: Watermark;
  wmTextRatio: number;
} {
  const s = setIn || exportCtl!.get();
  return {
    mode: s.mode,
    aiUpscale: s.mode === 'enhance' && s.aiUpscale,
    watermark: s.watermark,
    wmTextRatio: exportCtl!.wmTextRatioFor(s.watermark.text)
  };
}

/**
 * 直接写到指定路径（跳过系统对话框）。门禁与「另存为」共用同一段导出逻辑，
 * 区别只有「路径从哪来」：这里由调用方给，另存为来自用户点的对话框。
 */
async function exportSaveTo(dest: string): Promise<ExportResult | null> {
  if (!last || !cur || !exportCtl || !api.exportImage) return { ok: false, error: '没有打开的文档或导出通道' };
  const set = exportCtl.settingsFor(last.path);
  const ops = opsForExport();
  try {
    return await api.exportImage({
      src: last.path,
      dest,
      ops,
      expect: { w: srcW, h: srcH },
      bg: set.bg,
      quality: set.mode === 'compress' ? set.quality : 92,
      size: set.size,
      /* P1-14：默认保留拍摄信息（面板默认为 true），关掉才剥离 */
      keepMeta: set.keepMeta,
      /* P1-57：印刷规格下「允许插值放大」要传给主进程，否则面板勾了也不生效 */
      allowUpscale: set.mode === 'compress' ? false : (set.mode === 'enhance' ? true : !!set.allowUp),
      targetKB: set.mode === 'compress' ? set.targetKB : 0,
      srcSize: { w: srcW, h: srcH },
      ...exportR35(set)
    });
  } catch (e) {
    return { ok: false, error: String((e as Error).message || e) };
  }
}

/** 导出结果里「要对用户说的话」（P1-79 起）。没有就返回空串，调用方不拼空尾巴 */
function exportNote(r: ExportResult | null): string {
  return r && Array.isArray(r.notes) && r.notes.length ? String(r.notes[0]) : '';
}

async function exportAs(targetPath?: string, destPath?: string): Promise<ExportResult | null> {
  /* R9：带 targetPath = 「导出这一张」而不是「导出正在看的这张」。
     工作台里右键一张没在浏览的图时，`last` 指的还是上一次打开的那张 ——
     不改的话会把错的那张写到用户选的路径里。
     第 9 条：带 destPath = 面板上「输出到 + 文件名」已经算好的完整路径，
     这时**不再弹系统另存为**（单张与多张从此是同一套操作）。
     返回结果而不是 void —— 单张导出也要走「导出中 / 导出成功」面板，
     面板要知道成没成、是不是被取消。 */
  const srcPath = targetPath || (last ? last.path : '');
  const live = !!last && !!srcPath && samePath(srcPath, last.path);
  if (!srcPath || (live && !cur)) { showToast('先打开一张图片', 1800); return null; }
  if (!api.exportImage) { showToast('当前壳没有导出通道（请用安装版）', 2600); return null; }
  if (!destPath && !api.saveDialog) { showToast('当前壳没有另存为通道（请用安装版）', 2600); return null; }
  if (saving) { showToast('上一次导出还没结束', 1600); return null; }
  if (live && !(await flushRotate())) return null;

  const set = exportCtl!.settingsFor(srcPath);
  const fmt = set.fmt !== 'auto' ? set.fmt : exportCtl!.effFmtFor(srcPath, set);
  const ext = fmtToExt(fmt);
  const picked = destPath || await api.saveDialog!({
    title: '导出',
    defaultPath: exportNameFor(srcPath, ext),
    filters: [{ name: FMT_INFO[fmt].label, extensions: [ext === 'jpg' ? 'jpg' : ext] }]
  });
  if (!picked) return null;

  /* 用户在对话框里可能改了扩展名（把 .png 打成 .jpg）。以他选的为准，
     否则文件名说 JPG、内容却是 PNG —— 那种文件双击才炸。 */
  const realExt = (/\.[^./\\]+$/.exec(picked) || [''])[0].toLowerCase();
  const f2 = extToFmt(realExt) || fmt;
  if (realExt && extToFmt(realExt) === null) {
    showToast(`不认识的扩展名 ${realExt}：请用 PNG / JPG / WebP / BMP / ICO / PDF`, 3200);
    return null;
  }

  /* 不是「正在看的这张」时没有编辑链可带（裁剪/标注都是那个文档的状态）——
     这批 op 传空，导出的就是源文件按当前格式/尺寸设置转一遍。 */
  const ops = live ? opsForExport() : [];
  saving = true;
  /* 取消令牌（2026-12-07）：以前这条路径不带 token —— 用户点「取消」只能关面板，
     主进程照样写完文件。现在带 token，取消走 api.exportCancel 的检查点
     （编码前 / writeAtomic 前各一次，见 main.js）。 */
  const token = `as-${Date.now().toString(36)}`;
  scanToken = token;
  /* 写盘卡住的兜底（清单 P1-17 的同类风险）：至少告诉用户「可以取消」，
     而不是盯着一条不动的进度条猜是不是死了。 */
  const slowT = window.setTimeout(() => {
    if (saving) showToast('导出已超过 25 秒：可能卡在编码。可以点「取消」放弃这一张', 5200);
  }, 25000);
  beginExportPhase(live ? srcW : 0, live ? srcH : 0, f2);
  const t0 = performance.now();
  try {
    const res = await api.exportImage({
      src: srcPath,
      dest: picked,
      ops,
      /* 尺寸守卫只对「正在看的那张」成立：它的预览尺寸就是我们报的 expect。
         别的文件没在内存里，报一个猜的尺寸会被主进程按「对不上」拒掉。 */
      expect: live ? { w: srcW, h: srcH } : undefined,
      bg: set.bg,
      quality: set.mode === 'compress' ? set.quality : 92,
      size: set.size,
      /* P1-14：默认保留拍摄信息（面板默认为 true），关掉才剥离 */
      keepMeta: set.keepMeta,
      /* P1-57：印刷规格下「允许插值放大」要传给主进程，否则面板勾了也不生效 */
      allowUpscale: set.mode === 'compress' ? false : (set.mode === 'enhance' ? true : !!set.allowUp),
      targetKB: set.mode === 'compress' ? set.targetKB : 0,
      srcSize: live ? { w: srcW, h: srcH } : undefined,
      token,
      ...exportR35(set)
    });
    const wall = Math.round(performance.now() - t0);
    if (!res || !res.ok) {
      const canceled = !!(res && (res as { canceled?: boolean }).canceled);
      showToast(canceled ? '已取消导出（没有写文件）' : ('导出失败：' + ((res && res.error) || '未知错误')), canceled ? 2200 : 4200);
      $('phase').textContent = canceled ? '已取消导出' : '导出失败';
      return res || { ok: false, error: '未知错误' };
    }
    const dims = `${res.width} × ${res.height}`;
    const name = picked.split(/[\\/]/).pop() || picked;
    showToast(`已导出 ${name}（${dims}，${fmtMB(res.size || 0)}，${wall}ms）`, 3200);
    $('phase').textContent = `已导出 ${name}`;
    $('info').textContent = `${FMT_INFO[f2].label} ${dims} · ${fmtMB(res.size || 0)}`;
    /* 导出成功（即使只是另存为一份）也算「这份编辑已经落地」，
       退出编辑不再重复问保存。原文件没动，但用户已经明确把结果交出去了。 */
    if (live) markDocSaved();
    exitExport();
    updateStatus();
    return res;
  } catch (e) {
    showToast('导出失败：' + String((e as Error).message || e), 4200);
    $('phase').textContent = '导出失败';
    return { ok: false, error: String((e as Error).message || e) };
  } finally {
    window.clearTimeout(slowT);
    scanToken = '';
    saving = false;
    endExportPhase();
    /* 用户在写盘中途点了「取消」：等这一趟真的收尾了再关面板，
       否则面板先没了、进度条和「已取消」的提示都没地方落。 */
    if (saveCanceling) { saveCanceling = false; exitExport(); }
  }
}

/**
 * 导出面板底下那颗「导出」（R9 用户第 14 / 15 条）。
 *
 * 一颗按钮，两种行为，按数量分：
 *   · 1 张 → 系统「另存为」对话框（带裁剪/标注/调色；这是「导出一张成品」的动作）
 *   · 多张 → 写到面板上选好的文件夹，写前问一句「将写出 N 个文件」
 *
 * 为什么不给多张也弹 N 次另存为：用户的原话是「把一些图片改一下格式或大小，
 * 然后导出到一个文件夹里」—— 一个目录 + 一套命名才是他要的，N 次对话框只是折磨。
 */
/* =================：导出进行中 / 导出成功 =================
 *
 * 用户口径：「点导出之后，一直到导出成功，这中间的过程不能卡住。确认导出后收起导出面板，
 * 切换一个『导出中…』的提示面板；成功后换成『导出成功』，上面两个按钮：
 * 打开文件夹 / 确认（直接关掉）。」
 *
 * 为什么不是继续用面板里的状态栏：面板本身挡着画面，状态栏那行字又小，
 * 用户看不出「在动」还是「死了」。这一块只回答两个问题：写到哪了、写完没有。
 */
type ExRunSum = { ok: number; fail: number; total: number; pdf: number; cancel: boolean };

let exRunDest = '';

function exRunBox(): HTMLElement | null {
  return $('exRun');
}

/** 打开「导出中」面板（导出面板此时已经收起） */
function showExportRun(dest: string): void {
  exRunDest = dest;
  const box = exRunBox();
  if (!box) return;
  box.hidden = false;
  box.dataset.state = 'busy';
  const title = $('exRunTitle');
  if (title) title.textContent = '导出中…';
  const num = $('exRunNum');
  if (num) num.textContent = '';
  const text = $('exRunText');
  if (text) text.textContent = `写到「${baseOf(dest) || dest}」`;
  const bar = $('exRunBar') as HTMLElement | null;
  if (bar) bar.hidden = false;
  const fill = $('exRunFill') as HTMLElement | null;
  if (fill) fill.style.width = '0%';
  const acts = $('exRunActs') as HTMLElement | null;
  if (acts) acts.hidden = true;
}

/** 进度：只在「导出中」面板开着时才动，探针/其它入口不受影响 */
function exRunPhase(text: string, k?: number, n?: number): void {
  const box = exRunBox();
  if (!box || box.hidden || box.dataset.state !== 'busy') return;
  const t = $('exRunText');
  if (t) t.textContent = text;
  if (typeof k === 'number' && typeof n === 'number' && n > 0) {
    const fill = $('exRunFill') as HTMLElement | null;
    if (fill) fill.style.width = `${Math.round((k / n) * 100)}%`;
    const num = $('exRunNum');
    if (num) num.textContent = `${k}/${n}`;
  }
}

/** 换成成功/失败态：两个出口（打开文件夹 / 确认） */
function finishExportRun(sum: ExRunSum): void {
  const box = exRunBox();
  if (!box) return;
  const bad = sum.fail > 0;
  const one = sum.total === 1 && sum.pdf === 0;
  box.dataset.state = sum.cancel ? 'fail' : (bad ? 'fail' : 'done');
  const title = $('exRunTitle');
  if (title) {
    title.textContent = sum.cancel
      ? '已取消导出'
      : (bad ? (one ? '导出失败' : '导出完成，有失败的') : '导出成功');
  }
  const num = $('exRunNum');
  if (num) num.textContent = '';
  const files = sum.ok + sum.pdf;
  const lines: string[] = [];
  if (one) {
    /* 单张：说「这张」，不要说「完整清单见控制台」—— 就一张，没什么清单可看 */
    lines.push(bad ? '这张没有写出来，原因见上面的提示。' : '已写出 1 个文件');
  } else {
    lines.push(files > 0 ? `已写出 ${files} 个文件${sum.pdf > 0 ? '（含 1 个多页 PDF）' : ''}` : '没有写出文件');
    if (bad) lines.push(`${sum.fail} 张失败，完整清单见控制台`);
  }
  lines.push(`目录：${exRunDest}`);
  const t = $('exRunText');
  if (t) t.textContent = lines.join('\n');
  const bar = $('exRunBar') as HTMLElement | null;
  if (bar) bar.hidden = true;
  const acts = $('exRunActs') as HTMLElement | null;
  if (acts) acts.hidden = false;
}

function hideExportRun(): void {
  const box = exRunBox();
  if (!box) return;
  box.hidden = true;
  box.dataset.state = '';
}

/** 「导出中 / 导出成功」面板上的两个出口 */
function bindExportRunPanel(): void {
  $('exRunOpen')?.addEventListener('click', () => {
    if (!exRunDest || !api.openDirPath) { showToast('这个壳打不开文件夹', 2400); return; }
    void api.openDirPath(exRunDest).catch(() => null);
    /* （用户 2026-12-14）：打开文件夹与「确认」一样收面板。
       用户原话：「不管点打开文件夹，还是点确认，都关闭面板」。 */
    hideExportRun();
  });
  $('exRunOk')?.addEventListener('click', () => hideExportRun());
  const box = exRunBox();
  /* 点遮罩：写盘中点了没反应（避免误以为取消了）；成功之后点一下等于关掉 */
  box?.addEventListener('click', (e) => {
    if (e.target === box && !exRunBusy()) hideExportRun();
  });
}

function exRunBusy(): boolean {
  const box = exRunBox();
  return !!box && !box.hidden && box.dataset.state === 'busy';
}

/** 状态栏 + 「导出中」面板同一处写：两处各写各的，迟早出现一边 3/10、一边 5/10 */
function setPhaseText(text: string, k?: number, n?: number): void {
  const ph = $('phase');
  if (ph) ph.textContent = text;
  exRunPhase(text, k, n);
}

/** 确认框里那句「页序已经是哪种」：选了哪种就报哪种 */
function pdfOrderHint(): string {
  const o = exportCtl?.pdfOrder() || 'workbench';
  return o === 'name' ? 'PDF 页序已选择文件名顺序。' : 'PDF 页序已选择工作台顺序。';
}

async function exportGo(): Promise<void> {
  if (!exportCtl) return;
  if (!exportTargets.length) { showToast('没有要导出的图片', 2200); return; }
  if (!exportDest) { showToast('先点「选择…」挑一个输出文件夹', 3000); return; }
  if (exportTargets.length === 1) { await exportSingleTo(exportDest); return; }
  const n = exportTargets.length;
  const multiPDF = exportCtl.isMultiPDF();
  const pdfEach = exportCtl.isPdfBatch() && exportCtl.pdfOrder() === 'each';
  /* PDF 张数与「另外几张别的格式」分开算 —— 混合批次要报两个数字 */
  const pdfN = exportCtl.pdfCount();
  const otherN = Math.max(0, n - pdfN);
  const pv = exportNamePreview();
  if (pv.error) { showToast(pv.error, 4200); return; }
  const destLabel = baseOf(exportDest) || exportDest;
  const pdfTitle = multiPDF
    ? (otherN ? `导出 PDF（${pdfN} 页）+ ${otherN} 张到「${destLabel}」？` : `导出 PDF（${pdfN} 页）到「${destLabel}」？`)
    : (pdfEach
      ? (otherN ? `导出 ${pdfN} 个 PDF + ${otherN} 张到「${destLabel}」？` : `导出 ${pdfN} 个 PDF 到「${destLabel}」？`)
      : `导出 ${n} 张到「${destLabel}」？`);
  const pdfMsg = multiPDF
    ? (otherN
      ? `会把其中 ${pdfN} 张合成一个 PDF（${pv.names[0] || '一个文件'}），另外 ${otherN} 张按各自的格式写出。${pdfOrderHint()}`
      : `会把 ${pdfN} 张图合成一个 PDF（${pv.names[0] || '一个文件'}）。${pdfOrderHint()}`)
    : (pdfEach
      ? (otherN
        ? `其中 ${pdfN} 张各导出一个单页 PDF，文件名使用「文件名」行里的逐张名称；另外 ${otherN} 张按各自的格式写出。同名不会覆盖，自动加序号。`
        : '每张图片各导出一个单页 PDF，文件名使用「文件名」行里的逐张名称；同名不会覆盖，自动加序号。')
      : `会写出 ${n} 个文件。同名文件不会被覆盖 —— 自动加序号（a (2).jpg）。`);
  const yes = await askConfirm({
    title: pdfTitle,
    msg: pdfMsg,
    hint: pv.names.length
      ? (multiPDF ? `文件名：${pv.names[0]}` : `名字示例：${pv.names.join('、')}${n > pv.names.length ? ' …' : ''}`)
      : '',
    okText: multiPDF
      ? (otherN ? `导出 PDF（${pdfN} 页）+ ${otherN} 张` : `导出 PDF（${pdfN} 页）`)
      : (pdfEach
        ? (otherN ? `导出 ${pdfN} 个 PDF + ${otherN} 张` : `导出 ${pdfN} 个 PDF`)
        : `导出 ${n} 张`)
  });
  if (!yes) return;
  /* 确认之后立刻收面板、换成「导出中」；写盘全程只更新这一块，
     导出面板不再挡在画面上（用户原话：这中间的过程不能卡住）。 */
  exitExport();
  showExportRun(exportDest);
  const sum = await exportBatch(undefined, exportDest, exportStems);
  finishExportRun(sum || { ok: 0, fail: 0, total: 0, pdf: 0, cancel: true });
}

/**
 * 单张导出：按面板上的「输出到 + 文件名」直接写，不再弹系统另存为。
 *
 * 撞名规则与多张一致：`a.jpg` 已存在就写 `a (2).jpg`，**绝不覆盖**。
 * 目录里有哪些文件必须现场扫：面板可能开着很久，中间用户可能在资源管理器里删过。
 */
async function exportSingleTo(destDir: string): Promise<void> {
  const src = exportTargets[0];
  if (!src || !exportCtl) return;
  const set = exportCtl.settingsFor(src);
  const fmt = set.fmt !== 'auto' ? set.fmt : exportCtl.effFmtFor(src, set);
  const ext = fmtToExt(fmt);
  const stem = String(exportStems[0] ?? '').trim() || stemOf(src);
  let names = new Set<string>();
  const scan = api.scanDir ? await api.scanDir(destDir).catch(() => null) : null;
  if (scan && Array.isArray(scan.files)) names = new Set(scan.files.map((f) => pathKey(String(f.path))));
  const plan = planExports([{ path: src, stem }], {
    dir: destDir, ext, exists: (full) => names.has(pathKey(full))
  });
  const to = plan[0];
  if (!to) { showToast('算不出输出文件名', 3000); return; }
  /* （用户 2026-12-14 场景体检）：单张导出也要有「导出中…」和「导出成功」。
     以前单张是 toast + 面板一直开着，800×600 转 PNG 实测 4.6 秒，这中间界面
     没有任何「在动」的反馈，用户会以为点空了。 */
  exitExport();
  showExportRun(destDir);
  const r = await exportAs(src, to.path);
  const canceled = !!(r && (r as { canceled?: boolean }).canceled);
  finishExportRun({
    ok: r && r.ok ? 1 : 0,
    fail: r && r.ok ? 0 : 1,
    total: 1,
    pdf: 0,
    cancel: canceled
  });
}

/**
 * 批量导出。
 *
 *   ① **只导出当前设置，不带每张的编辑**（批量转格式/改尺寸）。每张的标注/调色是
 *      各自的文档状态，批量时它们不在内存里 —— 要连编辑一起导，请逐张另存为。
 *   ② 输出到**各自所在目录**（修旧壳 B6「转错目录」），不是「当前目录」。
 *   ③ 撞车自动让开：a.jpg 已存在就写 a (2).jpg，绝不覆盖源文件。
 *      计划在开跑前一次算完（planExports），所以跑起来之后不会中途改主意。
 *   ④ 串行、可取消：再点一次「批量」或按 Esc 停下，已完成的保留、未开始的跳过。
 */
/**
 * 多页 PDF：逐张按各自的通用/微调设置渲染成临时 JPEG，再交给主进程合成一个 PDF。
 *
 * 为什么不直接改 pdf:multi 的旧路径：那条只读原图、不认 op 链/水印/尺寸/增强，
 * 而用户是在同一个导出面板里选 PDF 的，必须让 PDF 页和「导出 JPG」看起来一致。
 * 临时图放在目标目录、带 `.pvpdf-` 前缀，成功后由主进程清理；失败也清理，
 * 不让用户目录里留下神秘文件。页数沿用导出层的 10 张上限。
 */
async function exportPDFFromPanel(
  items: Array<{ path: string; stem: string; set: OutSet; ext: string; sig: string }>,
  destDir: string,
  /* 混合格式（这批里还有非 PDF 的图）时，PDF 先写、面板继续用来写剩下的图片，
     所以不在这里收面板，也不弹“已导出”的 toast，由 exportBatch 统一汇报。 */
  solo = true
): Promise<{ to: string; pages: number } | null> {
  if (!api.exportImage || !api.pdfMulti) { showToast('当前壳没有多页 PDF 通道（请用安装版）', 3000); return null; }
  if (!items.length) { showToast('没有可导出的图片', 1800); return null; }
  const order = exportCtl?.pdfOrder() || 'workbench';
  const list = items.slice();
  if (order === 'name') {
    list.sort((a, b) => a.stem.localeCompare(b.stem, 'zh-CN', { numeric: true }) || a.path.localeCompare(b.path));
  }
  const first = list[0];
  let names = new Set<string>();
  const scan = api.scanDir ? await api.scanDir(destDir).catch(() => null) : null;
  if (scan && Array.isArray(scan.files)) names = new Set(scan.files.map((f) => pathKey(String(f.path))));
  const pdfStem = pdfStemEffective() || first.stem || stemOf(first.path);
  const stemVerdict = validateName(`${pdfStem}.pdf`, { dir: destDir, exists: () => false });
  if (!stemVerdict.ok) { showToast(stemVerdict.msg || 'PDF 名称不能用', 3600); return null; }
  const plan = planExports([{ path: first.path, stem: pdfStem }], {
    dir: destDir, ext: '.pdf', exists: (full) => names.has(pathKey(full))
  });
  const to = plan[0];
  if (!to) { showToast('算不出 PDF 输出文件名', 3000); return null; }

  const sep = /[\\/]$/.test(destDir) ? '' : '\\';
  const stamp = Date.now();
  const temps = list.map((_it, i) => `${destDir}${sep}.pvpdf-${stamp}-${String(i + 1).padStart(2, '0')}.jpg`);
  const cleanup = async (): Promise<void> => {
    if (api.pdfCleanup) await api.pdfCleanup(temps).catch(() => null);
  };

  batchRunning = true;
  batchCancel = false;
  try {
    for (let i = 0; i < list.length; i += 1) {
      if (batchCancel) { await cleanup(); showToast('已取消多页 PDF', 1800); return null; }
      const it = list[i];
      const set = it.set;
      setPhaseText(`多页 PDF ${i + 1}/${list.length}…`, i + 1, list.length);
      const res = await api.exportImage({
        src: it.path,
        dest: temps[i],
        ops: batchToneOn() ? [{ kind: 'tone' as const, p: cloneTone(toneP) }] : [],
        bg: set.bg,
        quality: set.mode === 'compress' ? set.quality : 92,
        size: set.size,
        keepMeta: set.keepMeta,
        allowUpscale: set.mode === 'compress' ? false : (set.mode === 'enhance' ? true : !!set.allowUp),
        targetKB: set.mode === 'compress' ? set.targetKB : 0,
        ...exportR35(set)
      });
      if (!res || !res.ok) {
        await cleanup();
        showToast(`多页 PDF 停在第 ${i + 1} 张：${(res && res.error) || '未知错误'}`, 4600);
        return null;
      }
    }
    const r = await api.pdfMulti({
      files: temps, dest: to.path, quality: 92, orient: 'auto', margin: 28,
      reencode: false, cleanup: true
    });
    if (!r || !r.ok) {
      await cleanup();
      showToast(`多页 PDF 生成失败：${(r && r.error) || '未知错误'}`, 4600);
      return null;
    }
    setPhaseText(`PDF ${r.pages || list.length} 页`);
    if (solo) {
      const failed = r.failed && r.failed.length ? `；${r.failed.length} 张没进 PDF` : '';
      /* 走「导出中/成功」面板时不再弹这条 toast —— 面板上已经写了一遍，
         右下角再飘一个同样的句子只是噪音。 */
      if (exRunBusy()) setPhaseText(`已导出 PDF：${baseOf(to.path)}（${r.pages || list.length} 页）`);
      else showToast(`已导出 PDF：${baseOf(to.path)}（${r.pages || list.length} 页${failed}）`, 4200);
      exitExport();
    }
    return { to: to.path, pages: r.pages || list.length };
  } finally {
    batchRunning = false;
  }
}

/**
 * 批量导出（P1-13 起带范围）。
 *
 * `scopeOverride` 只给探针/快捷键用：面板上选的那一档由 `exportCtl.scope()` 决定，
 * 而门禁的 `__pv.batch()` 要的是「旧行为」（工作台有选中就选中，否则整目录）——
 * 让它跟着面板状态跑，一条 `--only=out` 就会因为面板默认「当前这张」而空跑。
 */
async function exportBatch(
  scopeOverride?: 'cur' | 'sel' | 'all',
  destOverride?: string,
  /* 第 9 条：批量改名弹窗算出来的 stem（按下标对齐 exportTargets）。
     undefined = 这一张用原名。给了就不再套模板 —— 用户已经在弹窗里逐个看过名字了。 */
  stemOverride?: Array<string | undefined>
): Promise<ExRunSum | null> {
  if (!exportCtl) return null;
  if (!api.exportImage) { showToast('当前壳没有导出通道（请用安装版）', 2600); return null; }
  if (batchRunning) { batchCancel = true; showToast('正在停下…', 1200); return null; }

  /* 每张图可能各有一套设置（微调快照）。这里只取「通用」做模板/兜底，
     真正的字段在 jobs 里逐张带。 */
  const set0 = exportCtl.get();

  /* 每张的 wantDpi（只有印刷规格才有）；混用不同 dpi 时最后不汇总，避免报错口径 */
  const mmPer: Array<{ name: string; w: number; h: number; dpi: number; want: number }> = [];

  /* 目标（R9）。
     · 带 destOverride = 面板上那颗「导出 N 张」：对象就是打开面板时定下的 exportTargets，
       全部写进同一个目录。
     · 不带 = 探针/校验的旧语义（scopeOverride 指定 sel / all），逐张写回各自目录。
     范围三选一已经撤掉，所以 `scope()` 没有了：默认取「工作台=选中，单张=当前这张」。 */
  const sc: 'cur' | 'sel' | 'all' = scopeOverride || (gridMode ? 'sel' : 'cur');
  const fmtOfSet = (s: OutSet, p: string): string => fmtToExt(exportCtl!.effFmtFor(p, s));
  const pack = (p: string, s: OutSet, stem?: string): { path: string; stem: string; set: OutSet; ext: string; sig: string } => ({
    path: p,
    stem: stem != null && String(stem).trim() ? String(stem).trim() : stemOf(p),
    set: s,
    ext: '.' + fmtOfSet(s, p),
    sig: JSON.stringify(s)
  });
  let items: Array<{ path: string; stem: string; set: OutSet; ext: string; sig: string }> = [];
  const take = (arr: unknown[]): Array<{ path: string; stem: string; set: OutSet; ext: string; sig: string }> => arr
    .filter(Boolean)
    .map((f) => pack(String((f as { path: unknown }).path), set0));
  if (destOverride) {
    /* 面板路径：一次最多 10 张，按每张的微调快照打包 */
    items = exportTargets.slice(0, 10).map((p) => pack(p, exportCtl!.settingsFor(p)));
  } else if (sc === 'cur') {
    /* 「当前这张」走单张通道：批量那条路只带调色，带不了裁剪/标注/扫描，
       在编辑态用它导出等于把用户刚做的编辑丢掉。 */
    showToast('「当前这张」请用「导出」（会弹另存为），批量只用于多张', 3200);
    return null;
  } else if (sc === 'sel') {
    items = take(gridView.sel.state().set.map((i) => gridView.file(i)));
  } else {
    items = take(gridMode ? (gridView.all() as unknown[]) : (files as unknown[]));
  }
  if (!items.length) { showToast('没有可导出的图片', 1800); return null; }
  if (items.length > 200) { showToast(`一次最多 200 张（这次 ${items.length} 张）`, 2600); return null; }

  /* ---- 命名模板（P1-35）：只改每个源的 stem，**不改**让名与源文件保护 ----
   * 为什么在分组之前就把 stem 算好：planExports 按目录分组调用，而 `{n}` 的语义是
   * 「在选中清单里第几张」—— 分组之后算，序号就会变成「在这个目录里第几张」，
   * 用户在胶片条上看到的顺序与文件名对不上。
   *
   * 第 9 条：改名弹窗给的名字（stemOverride）优先，原样写出去。
   */
  const useStems = !!(stemOverride && stemOverride.some((s) => s != null));
  if (useStems) {
    items = items.map((it, i) => {
      const s = stemOverride![i];
      return { ...it, stem: s != null && String(s).trim() ? String(s).trim() : it.stem };
    });
  }
  /* 导出侧的命名模板入口（旧「导出文件名模板」弹窗）已删，模板恒为空 ——
     这一段「按模板重算 stem」不再有消费者。工作台的批量重命名仍用同一套引擎。 */

  /* 只要这一批里有 PDF，就先把 PDF 部分写成一份（页序/名称见面板）；
     不是 PDF 的那几张继续走下面的普通批量路径 —— 混合格式不再拆成 K 个单页 PDF。 */
  let pdfOut: { to: string; pages: number } | null = null;
  let pdfMerged = 0;
  if (destOverride && exportCtl.isMultiPDF()) {
    const pdfItems = items.filter((it) => it.ext === '.pdf');
    const rest = items.filter((it) => it.ext !== '.pdf');
    pdfMerged = pdfItems.length;
    if (pdfItems.length) {
      pdfOut = await exportPDFFromPanel(pdfItems, destOverride, rest.length === 0);
      /* PDF 这一步失败/取消就整批停手：不然用户会拿到「图片出来了、PDF 没了」的半批 */
      if (!pdfOut) return null;
    }
    items = rest;
    if (!items.length) return pdfOut ? { ok: 0, fail: 0, total: 1, pdf: 1, cancel: false } : null;
  }

  /* 按「目录 + 格式 + 设置签名」分组做命名计划：同一组的图片可以共用一次目录扫描；
     微调不同的图片自然落进不同的组，导出时各用各的设置。 */
  const groups = new Map<string, { dir: string; ext: string; set: OutSet; list: Array<{ path: string; stem: string }> }>();
  for (const it of items) {
    /* destOverride = 全部写到一个目录；否则按各自所在目录分组（旧语义） */
    const d = destOverride || dirOf(it.path);
    const key = JSON.stringify([d, it.ext, it.sig]);
    if (!groups.has(key)) groups.set(key, { dir: d, ext: it.ext, set: it.set, list: [] });
    groups.get(key)!.list.push({ path: it.path, stem: it.stem });
  }
  const jobs: Array<{ plan: ExportPlan; set: OutSet }> = [];
  const scanCache = new Map<string, Set<string>>();
  for (const g of groups.values()) {
    /* 每批都**实际扫一次目录**，不用渲染层快照。
       为什么改（2026-12-01 由 out/mm-batch-up 判据抓到）：原来当导出目录 == 当前浏览目录时
       直接用 `files` 快照，而快照是换目录/刷新时建的 —— 两次批量之间新写出的文件不在里面，
       于是第二次批量认为同名路径空闲，把上一次的产物**再写一遍（覆盖）**。
       P1-35 承诺的「撞名仍 (2)」在这条路径上破了。
       代价：一次目录扫描（1 万张约 200ms，见 grid/first/10000 的 229ms），
       相对批量本身（100 张 24MP 约 26s）可以忽略；扫描失败再退回快照。 */
    let names = scanCache.get(pathKey(g.dir));
    if (!names) {
      const scanNow = await api.scanDir!(g.dir).catch(() => null);
      if (scanNow && Array.isArray((scanNow as { files?: unknown[] }).files)) {
        names = new Set(((scanNow as { files: Array<{ path: string }> }).files).map((f) => pathKey(String(f.path))));
      } else if (scanDirPath && pathKey(g.dir) === pathKey(scanDirPath) && files.length) {
        names = new Set((files as any[]).map((f) => pathKey(String(f.path))));
      } else {
        names = new Set();
      }
      scanCache.set(pathKey(g.dir), names);
    }
    for (const pl of planExports(g.list, { dir: g.dir, ext: g.ext, exists: (full) => names!.has(pathKey(full)) })) {
      jobs.push({ plan: pl, set: g.set });
    }
  }

  batchRunning = true;
  batchCancel = false;
  const fail: string[] = [];
  let done = 0;
  const perMs: number[] = [];
  const progress: number[] = [];
  /**
   * 进度：写 DOM 与记历史是**同一处**。
   * 为什么要记历史：`done` 在两条 worker 之间共享，只看最后一帧无法区分
   * 「逐张 +1」与「跳到一半再跳到底」；判据 `batch/progress` 比对的是这个序列。
   */
  const setPhase = (n: number): void => {
    progress.push(n);
    setPhaseText(`批量导出 ${n}/${jobs.length}…`, n, jobs.length);
  };
  /* 少张数走串行：maxInFlight 会因此是 1（判据 `batch/serial-inflight` 正是判这个） */
  const wantConc = batchConcOverride || (jobs.length >= BATCH_CONC_MIN_COUNT ? BATCH_CONC : 1);
  const conc = Math.max(1, Math.min(wantConc, jobs.length));
  const t0All = performance.now();
  let cursor = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      /* 取消的语义：**不再领新活**，手上那张写完（writeAtomic 是 tmp→rename，
         不存在「写一半的文件」）。不 abort 在编码的那张：sharp 的 encode 是一次
         同步 C 调用，中途打断只会得到半个 buffer，而不是更快的取消。 */
      if (batchCancel) return;
      const i = cursor++;
      if (i >= jobs.length) return;
      const job = jobs[i];
      const pl = job.plan;
      const set = job.set;
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      const t1 = performance.now();
      try {
        const res = await api.exportImage!({
          src: pl.src,
          dest: pl.path,
          /* 批量套用调色（A4）：调色是全局参数，可以整批一起走；
             每张自己的标注/裁剪仍然不在这里（它们不在内存里，见函数头 ①）。 */
          ops: batchToneOn() ? [{ kind: 'tone' as const, p: cloneTone(toneP) }] : [],
          bg: set.bg,
          quality: set.mode === 'compress' ? set.quality : 92,
          size: set.size,
          /* P1-14：批量也走同一个开关。批量出来的图同样会被直接交付，
             没理由「单张保留、批量剥离」—— 那种不一致最难解释。 */
          keepMeta: set.keepMeta,
          allowUpscale: set.mode === 'compress' ? false : (set.mode === 'enhance' ? true : !!set.allowUp),
          targetKB: set.mode === 'compress' ? set.targetKB : 0,
          ...exportR35(set)
        });
        if (!res || !res.ok) fail.push(`${pl.name}：${(res && res.error) || '未知错误'}`);
        else if (isPrint(set.size)) {
          const w = Number(res.width) || 0;
          const h = Number(res.height) || 0;
          const mmSize = set.size as { mm: { w: number; h: number }; dpi: number };
          const want = mmSize.dpi > 0 ? Math.round(mmSize.dpi) : 300;
          if (w > 0 && h > 0) mmPer.push({ name: pl.name, w, h, dpi: mmDpi({ w, h }, mmSize.mm).min, want });
        }
      } catch (e) {
        fail.push(`${pl.name}：${String((e as Error).message || e)}`);
      }
      perMs.push(Math.round(performance.now() - t1));
      done++;
      inFlight--;
      setPhase(done);
    }
  };
  try {
    setPhase(0);
    await Promise.all(Array.from({ length: conc }, () => worker()));
  } finally {
    batchRunning = false;
  }
  batchStat = { conc, maxInFlight, perMs, totalMs: Math.round(performance.now() - t0All), plans: jobs.length, progress };

  const ok = done - fail.length;
  let mmSum: BatchMm | undefined;
  /* 微调可能让每张的印刷规格不同；只有「整批同一个 dpi」时才汇总，
     否则报一个「全部达标」是拿一张的 dpi 去解释另一张。 */
  const wants = Array.from(new Set(mmPer.map((x) => x.want)));
  const wantDpi = wants.length === 1 ? wants[0] : 0;
  if (mmPer.length && wantDpi > 0) {
    const below = mmPer.filter((x) => x.dpi < wantDpi);
    mmSum = {
      wantDpi,
      min: mmPer.length ? Math.min(...mmPer.map((x) => x.dpi)) : 0,
      below: below.length,
      files: below.slice(0, 200)
    };
    /* 不足清单不吞（与失败清单同一条规矩）：toast 只报数，全量进控制台 */
    if (below.length) {
      console.warn(`[批量导出] ${wantDpi}dpi 未达标 ${below.length} 张：\n`
        + below.map((x) => `${x.name} ${x.w}×${x.h} → ${x.dpi}dpi`).join('\n'));
    }
  }
  lastBatch = { ok, fail: fail.length, total: jobs.length, mm: mmSum };
  /* 选了印刷规格时，「写成功了」不是用户要的答案 —— 他要知道几张真能按这个 dpi 打 */
  const mmTail = mmSum
    ? (mmSum.below
      ? `；@${mmSum.wantDpi}dpi 有 ${mmSum.below} 张不足（最低 ${mmSum.min}dpi，清单见控制台）`
      : `；@${mmSum.wantDpi}dpi 全部达标`)
    : '';
  /* 混合格式：PDF 先写完了，这里把它的结果补进同一句汇报 */
  const pdfTail = pdfOut ? `；另有 PDF ${baseOf(pdfOut.to)}（${pdfOut.pages} 页，含 ${pdfMerged} 张）` : '';
  if (fail.length) {
    /* 失败清单不吞：前 3 条进 toast，完整清单进控制台与状态栏 */
    const head = fail.slice(0, 3).join('；');
    showToast(`批量导出完成 ${ok}/${jobs.length}，失败 ${fail.length}：${head}${fail.length > 3 ? '…' : ''}${mmTail}${pdfTail}`, 7000);
    console.warn('[批量导出] 失败清单：\n' + fail.join('\n'));
    $('phase').textContent = `批量 ${ok}/${jobs.length}（失败 ${fail.length}）`;
  } else {
    /* 走「导出成功」面板时不重复弹同一条结论；失败仍然要弹（那条是清单入口） */
    if (!exRunBusy()) showToast(`批量导出完成：${ok} 张${batchCancel ? '（已取消剩余）' : ''}${mmTail}${pdfTail}`, mmSum || pdfOut ? 5200 : 3000);
    $('phase').textContent = `批量导出 ${ok} 张${mmSum ? ` · ${mmSum.below ? mmSum.below + ' 张不足 ' + mmSum.wantDpi + 'dpi' : mmSum.wantDpi + 'dpi 达标'}` : ''}`;
  }
  exitExport();
  return {
    ok,
    fail: fail.length,
    total: jobs.length + (pdfOut ? 1 : 0),
    pdf: pdfOut ? 1 : 0,
    cancel: batchCancel
  };
}

function toggleMatte(): void {
  if (matteCtl?.active()) exitMatte();
  else void openMatte();
}

/** 十六进制色 → [r,g,b]。面板的取色器只给 #rrggbb，别的一律当白色 */
function mtHexRgb(hex: string): [number, number, number] {
  const m2 = /^#([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m2) return [255, 255, 255];
  const v = parseInt(m2[1], 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

/** 抠图的对外读数（门禁/探针读它，不读 DOM） */
function matteStateNow(): MatteState | null {
  const c = matteCtl;
  /* 面板收起（「完成」）但蒙版仍在：读数照样要能看见。
     on 与 held 是两个问题（面板开着没有 / 这份文档有没有抠图），
     合成一个答案的话，判据就只能看见「面板关了」，看不见「抠图还在」。 */
  if (!c || !c.held()) {
    return {
      on: false, held: false, tool: '', sel: null, act: '', radius: 0, tol: 0, feather: 0, bg: '',
      cover: 0, sizes: null, transparent: false, undo: 0, redo: 0, histBytes: 0
    };
  }
  const bg = c.bg();
  const h = c.hist();
  return {
    on: c.active(),
    held: true,
    tool: c.tool(),
    sel: c.sel(),
    act: c.act(),
    radius: c.radius(),
    tol: c.tolerance(),
    feather: c.feather(),
    bg: bg.kind === 'solid' ? 'solid:' + bg.color.join(',') : 'transparent',
    cover: c.coverage(),
    sizes: c.sizes(),
    transparent: c.transparent(),
    undo: h.undo,
    redo: h.redo,
    histBytes: h.bytes
  };
}

/* ---------------- 抠图四种光标（R2 抠图 1） ----------------
 * 涂抹 = 圆点十字、擦除 = 带斜杠圆、魔棒 = 星形、套索 = 绳圈。
 *
 * 为什么在运行时画成 data: URL，而不是往包里塞四个 .png：
 *   ① CSP 的 `style-src 'self'` 不允许行内样式，光标只能走 CSSOM（`el.style.cursor`）；
 *   ② `img-src` 已经放行 `data:`，画出来的 PNG 直接能当 cursor 用；
 *   ③ 少四个二进制文件，就不用同步打包白名单与 pv 协议白名单（漏一个就是 404）。
 * 形状一律「白描边 + 深色芯」：抠图时底图可能是白纸也可能是黑背景，单色总有一边看不见。
 */

/** 生成（并缓存）一条 CSS cursor 值：`url(data:image/png;…) 14 14, crosshair` */
let ringInCursor = false;
function cursorCss(kind: MatteSel | MatteAct): string {
  /* 统一到 cursors.ts 的「十字 + 右下角符号」（2026-12-12 用户第 9 条）。 */
  /* 半径 ≤62 时把预览圈直接画进 cursor 图里（100–128 方图），
     让 Windows 和准心一起画；DOM 圈再快也至少慢一个合成帧。半径更大时
     128×128 的图装不下，退回 DOM 圈。 */
  if ((kind === 'brush' || kind === 'erase') && matteCtl && matteCtl.sel() === null) {
    const css = matteRingCursor(kind, matteCtl.radius());
    if (css) {
      ringInCursor = true;
      return css;
    }
  }
  ringInCursor = false;
  return matteCursor(kind);
}
/** 把光标贴到画布上。离开面板要还回去 —— 否则浏览和别的工具还是抠图光标 */
function applyMatteCursor(on: boolean): void {
  const el = $('cv') as HTMLCanvasElement | null;
  if (!el) return;
  if (!on || !matteCtl) {
    ringInCursor = false;
    if (el.style.cursor) el.style.cursor = '';
    hideMatteRing();
    return;
  }
  const css = cursorCss(matteCtl.sel() || matteCtl.act());
  /* 无条件写：调整笔刷大小/工具后，浏览器偶尔会把自绘光标退回兜底的 crosshair；
     同值也重新赋一次，保证画布上的字形还在。 */
  el.style.cursor = css;
  /* 笔刷预览圈是 #stage 的子元素，会继承 #stage.editing 的 crosshair。
     它盖在指针下方时（虽然 pointer-events:none）部分 Chromium 版本会按它的
     cursor 显示，于是工具字形变成纯十字。把同一个自绘 cursor 也贴到圈上。 */
  const ring = $('brushRing');
  if (ring) ring.style.cursor = css;
}

/* ---------------- 笔刷预览圈 ----------------
 *
 * 用户报「涂抹/擦除看不见笔刷多大」：光标是个固定像素的 PNG，笔径从 4 到 240 都长一个样，
 * 只有在画布上落笔之后才知道画粗了还是画细了。这里用一个跟着指针的圆圈把真实笔径画出来
 * （含视图缩放），涂抹白圈、擦除红圈 —— 与「按 Alt 临时反向」的颜色也一致。
 */
let ringX = 0;
let ringY = 0;
/* 圈的定位基准只在 resize/全屏变化时读一次。
   每个 pointermove 都 getBoundingClientRect() 会强制同步布局，哪怕只改 transform，
   样式重算也会被拖到下一帧——用户看到的就是圈总比系统光标慢一截。 */
let ringBase: { left: number; top: number } | null = null;
/* width/height/erase 只在真正变化时写，别让每次移动都触发一轮样式重算。 */
let ringSize = -1;
let ringErase: boolean | null = null;
const clearRingBase = (): void => { ringBase = null; };
window.addEventListener('resize', clearRingBase, { passive: true });
document.addEventListener('fullscreenchange', clearRingBase);

function matteRing(cx: number, cy: number): void {
  const ring = $('brushRing');
  if (!ring) return;
  ringX = cx;
  ringY = cy;
  /* 圈已经画进系统 cursor 图（半径 ≤48）时，DOM 圈必须收起，
     否则同一个位置会出现两圈；大半径仍由下面的 DOM 圈兜底。 */
  if (ringInCursor) { if (!ring.hidden) ring.hidden = true; return; }
  /* 只有「自由涂抹」有笔径：选了魔棒/套索，圈不代表任何东西，画出来反而误导 */
  const on = !!matteCtl && matteCtl.active() && matteCtl.sel() === null && !!cur;
  if (!on) { if (!ring.hidden) ring.hidden = true; return; }
  const stage = $('stage');
  if (!stage) return;
  if (!ringBase) {
    const box = stage.getBoundingClientRect();
    ringBase = { left: box.left, top: box.top };
  }
  /* radius 现在是屏幕 CSS 像素（与笔径同一口径），不再乘视图缩放。
     以前 view.scale 放大会把圈和真实笔刷一起放大，用户看到「笔刷跟着图变大」。 */
  const r = Math.max(3, matteCtl!.radius());
  ring.hidden = false;
  const erase = matteCtl!.act() === 'erase';
  if (ringSize !== r) {
    ringSize = r;
    ring.style.width = `${Math.round(r * 2)}px`;
    ring.style.height = `${Math.round(r * 2)}px`;
  }
  if (ringErase !== erase) {
    ringErase = erase;
    ring.classList.toggle('erase', erase);
  }
  /* 第 8 条：用 transform 定位，不用 left/top。
     left/top 改一次要重排一次，主画布又在同一帧里合成蒙版，圈就会被拖到画布后面；
     translate3d 让圈单独一层，指针一动先把它交给合成器，画面重绘不再拖住圈。 */
  ring.style.transform =
    `translate3d(${Math.round(cx - ringBase.left)}px, ${Math.round(cy - ringBase.top)}px, 0) translate(-50%, -50%)`;
}

function hideMatteRing(): void {
  const ring = $('brushRing');
  if (ring && !ring.hidden) ring.hidden = true;
}

/** 面板同步（幂等：每帧都可能调，只在值变了才写 DOM） */
function syncMattePanel(): void {
  const on2 = !!matteCtl && matteCtl.active();
  applyMatteCursor(on2);
  const pane = $('mt');
  if (pane) pane.hidden = !on2;
  document.body.classList.toggle('matte', on2);
  if (!on2 || !matteCtl) return;
  /* 两组按钮各高亮各的（R2 抠图 3/4）：选区工具决定「哪一块」、动作决定「怎么处理」，
     所以同一时刻最多一个选区亮着（可能都不亮 = 自由涂抹）、一个动作亮着。 */
  const selNow = matteCtl.sel();
  const actNow = matteCtl.act();
  document.querySelectorAll<HTMLElement>('#mtSel button').forEach((b) => {
    b.classList.toggle('on', b.dataset.sel === selNow);
  });
  document.querySelectorAll<HTMLElement>('#mtTools button').forEach((b) => {
    b.classList.toggle('on', b.dataset.tool === actNow);
  });
  const bg = matteCtl.bg();
  const bgBtns = document.querySelectorAll<HTMLElement>('#mtBgs button');
  bgBtns.forEach((b) => {
    const k = b.dataset.bg;
    b.classList.toggle('on', (k === 'transparent' && bg.kind === 'transparent')
      || (k === 'white' && bg.kind === 'solid' && bg.color[0] === 255 && bg.color[1] === 255 && bg.color[2] === 255)
      || (k === 'black' && bg.kind === 'solid' && bg.color[0] === 0 && bg.color[1] === 0 && bg.color[2] === 0)
      || (k === 'color' && bg.kind === 'solid' && !(bg.color[0] === 255 && bg.color[1] === 255 && bg.color[2] === 255)
        && !(bg.color[0] === 0 && bg.color[1] === 0 && bg.color[2] === 0)));
  });
  const tolRow = $('mtTolRow');
  if (tolRow) tolRow.hidden = selNow !== 'wand';
  const sizeRow = $('mtSize')?.closest('.cprow') as HTMLElement | null;
  /* 笔刷大小只在「自由涂抹」时有用：选了选区工具，笔径不参与任何计算 */
  if (sizeRow) sizeRow.hidden = selNow !== null;
  const colorRow = $('mtColorRow');
  if (colorRow) colorRow.hidden = bg.kind !== 'solid';
  const cover = $('mtCover');
  if (cover) cover.textContent = Math.round(matteCtl.coverage() * 100) + '%';
  const sz = matteCtl.sizes();
  const hint = $('mtHint');
  if (hint && sz) {
    /* 第 7 条：上一轮把抠图提示整段收掉了，但涂抹/擦除的 Alt 反向操作要留。
       只在自由笔（没有魔棒/套索选区）时显示这一句；其余说明不再放回。 */
    const showAlt = selNow === null;
    hint.hidden = !showAlt;
    hint.textContent = showAlt
      ? (actNow === 'erase' ? '按住 Alt 改成涂抹' : '按住 Alt 改成擦除')
      : '';
  }
  /* 撤销/重做的可点状态。读的是 hist() 而不是「最近一次操作」：
     魔棒/套索/反选各自都可能压栈，只有栈本身说了算。
     面板底部的撤销/重做按钮已删，这里只剩步数提示。 */
  const h = matteCtl.hist();
  const hn = $('mtHistN');
  if (hn) {
    hn.textContent = h.undo || h.redo
      ? `${h.undo} 步可撤${h.redo ? ` / ${h.redo} 步可重做` : ''}（${Math.round(h.bytes / 1024)}KB）`
      : '';
  }
  /* 面板顶栏那组 ↶ / ▷ / ↷ 的灰亮（2026-12-16 用户第 2 条）。
     它原来只在 updateStatus() 里刷 —— 而画一笔、魔棒点一下、反选都不经过 updateStatus，
     于是文字已经写着「1 步可撤」，箭头却还是 disabled，点它一点反应都没有；
     右键菜单与 Ctrl+Z 各自现算 canUndoAny()，所以那两个是好的。
     三个入口本来就共用 doUndo()，缺的只是这一步刷新。 */
  syncUndoButtons();
}

function bindMattePanel(): void {
  /* 抠图的入口在「编辑 ▾」菜单里（快捷键 M 照旧），这里只剩面板自己的控件。 */
  /* 「完成」右边那个 ▾ 是同一个入口的另一半：导出 / 另存为 / 批量。
     它不再直接开面板 —— 直接开面板会让用户以为「完成 = 导出」两件事是一件事。 */
  $('exBtn')?.addEventListener('click', () => { openDoneMenu(); });
  /* 两组按钮各管各的（R2 抠图 3/4）：选区行只换「哪一块」，动作行只换「怎么处理」，
     互不清除 —— 先圈选区再换动作是常见顺序，换动作就把圈清掉等于每步都要重圈。 */
  const onMatteTool = (e: Event): void => {
    const b = (e.target as HTMLElement).closest('button') as HTMLElement | null;
    const sel = b && b.dataset.sel;
    const act = b && b.dataset.tool;
    if (sel) {
      /* 再点一次已亮的选区按钮 = 回到自由涂抹。没有这个出口的话，
         一旦选过魔棒就再也回不到自由笔，只能关面板重开。 */
      matteCtl?.setTool(matteCtl.sel() === sel ? null : (sel as MatteTool));
    } else if (act) {
      matteCtl?.setTool(act as MatteTool);
    } else return;
    syncMattePanel();
  };
  $('mtSel')?.addEventListener('click', onMatteTool);
  $('mtTools')?.addEventListener('click', onMatteTool);
  const size = $('mtSize') as HTMLInputElement | null;
  const sizeV = $('mtSizeVal');
  size?.addEventListener('input', () => {
    const v = Number(size.value) || 0;
    matteCtl?.setRadius(v);
    if (sizeV) sizeV.textContent = String(v);
    applyMatteCursor(true);      //：改笔径后把工具字形重新贴回去
    matteRing(ringX, ringY);   // 拖滑杆时圈要跟着变，否则「多粗」还是要落笔才知道
  });
  const tol = $('mtTol') as HTMLInputElement | null;
  const tolV = $('mtTolVal');
  tol?.addEventListener('input', () => {
    const v = Number(tol.value) || 0;
    matteCtl?.setTolerance(v);
    if (tolV) tolV.textContent = String(v);
  });
  const fe = $('mtFeather') as HTMLInputElement | null;
  const feV = $('mtFeatherVal');
  fe?.addEventListener('input', () => {
    const v = Number(fe.value) || 0;
    matteCtl?.setFeather(v);
    if (feV) feV.textContent = String(v);
  });
  $('mtBgs')?.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('button');
    const k = b && b.dataset.bg;
    if (!k || !matteCtl) return;
    if (k === 'transparent') matteCtl.setBg({ kind: 'transparent' });
    else if (k === 'white') matteCtl.setBg({ kind: 'solid', color: [255, 255, 255] });
    else if (k === 'black') matteCtl.setBg({ kind: 'solid', color: [0, 0, 0] });
    else {
      const pick = $('mtColor') as HTMLInputElement | null;
      matteCtl.setBg({ kind: 'solid', color: mtHexRgb(pick ? pick.value : '#ffffff') });
    }
    syncMattePanel();
  });
  const pick = $('mtColor') as HTMLInputElement | null;
  pick?.addEventListener('input', () => {
    if (!matteCtl) return;
    matteCtl.setBg({ kind: 'solid', color: mtHexRgb(pick.value) });
    syncMattePanel();
  });
  $('mtInvert')?.addEventListener('click', () => { matteCtl?.invert(); syncMattePanel(); });
  $('mtReset')?.addEventListener('click', () => { matteCtl?.reset(); syncMattePanel(); });
  /* （用户第 8 条）：面板底部的撤销/重做按钮已删 —— 面板顶部与右键都有撤销，
     同一个功能不该有第三、第四个入口。Ctrl+Z / Ctrl+Shift+Z 仍然可用（键盘那条路保留）。 */
  /* 取消 ≠ 完成：取消要把蒙版整份丢掉（否则保存出来的图还带着那个洞），
     完成只收面板。两个按钮曾经接同一个 exitMatte()，见 matte.ts discard() 的注释。 */
  $('mtCancel')?.addEventListener('click', () => {
    matteCtl?.discard();
    syncMattePanel();
    draw(false);
    updateStatus();
  });
  /* C7：底部「应用」不再收起面板 —— 蒙版本来就是「留着、导出时才写成像素」的，
     收面板这件事交给标题栏的「完成」。 */
  $('mtDone')?.addEventListener('click', () => {
    syncMattePanel();
    updateStatus();
    showToast('已应用这张蒙版（保存/导出时写成像素）', 2400);
  });
  /* AI 抠图（P1-30②）：三个入口各自只做一件事 —— 下载 / 打开目录 / 算 */
  $('mtAiDl')?.addEventListener('click', () => { void aiDoDownload(); });
  $('mtAiOpen')?.addEventListener('click', () => { void aiFolder(); });
  $('mtAi')?.addEventListener('click', () => { void aiDoMatte(); });
}

/* ---------------- AI 抠图（P1-30②） ----------------
 * 一条规矩：组件没验过就**不显示 AI 按钮**，只显示「下载 AI 组件」与「打开目录」。
 * 为什么不留灰按钮：灰按钮用户会去点，点完只能得到一句「没装」；
 * 而下载按钮说的是它真做的事，点下去真的会下 —— 少一次「是不是坏了」的怀疑。
 * 为什么下载失败要给目录：CDN 都是第三方（jsdelivr / unpkg / hf-mirror / gh-proxy），
 * 半年后挂掉是概率事件。给一条「手动放文件」的路，这个功能就永远不死。
 */
let aiState: AiStatus | null = null;
let aiBusy = false;
/* AI 推理在飞（2026-12-16 用户第 3 条）。
   与 aiBusy 分开：下载可以在后台慢慢跑，推理不行 —— 推理期间用户一关面板，
   结果回来照样 adopt 进文档，人已经在浏览态，却看到图被判了一次抠图。
   这个标志同时负责「禁操作」：画布按下、面板按钮、完成/×/退出编辑都让路。 */
let aiComputing = false;
let aiUnsub: (() => void) | null = null;
let aiMsgTimer = 0;
/** 状态的"代次"。开面板会顺手刷一次状态，用户也可能同时在点下载 ——
 *  两个请求乱序返回时，晚发出的那个才是真相；没有这个序号，
 *  先发出的旧结果会把新结果盖掉（实测：组件刚放进去，面板还显示"下载"）。 */
let aiSeq = 0;

function aiMsg(text: string, warn = false): void {
  const el = $('mtAiMsg');
  if (!el) return;
  el.hidden = !text;
  el.textContent = text;
  el.classList.toggle('warn', warn);
  if (aiMsgTimer) { clearTimeout(aiMsgTimer); aiMsgTimer = 0; }
  if (text && !warn) aiMsgTimer = window.setTimeout(() => { el.hidden = true; }, 7000);
}

function aiPaint(): void {
  const ready = !!aiState?.ready;
  const a = $('mtAi') as HTMLButtonElement | null;
  const d = $('mtAiDl'); const o = $('mtAiOpen');
  /* 2026-12-04：主按钮**常驻**。旧逻辑是「组件没验过就藏掉 AI 按钮」——
     结果是第一次打开抠图面板的人根本不知道有一键抠图，只看到一个被挤成三行的下载按钮。
     现在它一直在，只是禁用 + 标题写清原因；下载是它的前置条件，不是替代品。 */
  if (a) {
    a.hidden = false;
    a.disabled = !ready;
    a.title = ready
      ? '用 BiRefNet-lite 模型估计前景（约 4–9 秒，取决于线程），算完还能用笔改'
      : '需要先下载 AI 组件（约 108MB），只下一次';
  }
  if (d) d.hidden = ready;
  if (o) o.hidden = ready;
}

async function aiRefresh(): Promise<void> {
  const my = ++aiSeq;
  const st = await aiStatus();
  if (my !== aiSeq) return;   // 有更晚的一次在飞：这次的结果已经过期
  aiState = st;
  aiPaint();
  if (!aiState.ready && aiState.broken.length) {
    aiMsg('组件校验没过（' + aiState.broken.join('、') + '），需要重新下载', true);
  }
}

/* 下载速度表：376 秒那次的教训不是「慢」，是**看不出还要多久** ——
   百分比每 3 秒动 1%，用户没法判断该等还是该关。
   速度用两次采样之差算（指数平滑 0.6/0.4）：单次块间隔抖动太大，
   直接拿瞬时值会让 ETA 在 2 分钟与 20 分钟之间跳。 */
let aiDlMark = { at: 0, got: 0, bps: 0 };
function aiFmtEta(sec: number): string {
  if (!isFinite(sec) || sec <= 0) return '';
  if (sec < 60) return `${Math.max(1, Math.round(sec))} 秒`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m} 分 ${Math.round(sec % 60)} 秒`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}
function aiFmtSize(n: number): string {
  return n >= 1048576 ? `${(n / 1048576).toFixed(1)}MB` : `${Math.max(0, Math.round(n / 1024))}KB`;
}

async function aiDoDownload(): Promise<void> {
  if (aiBusy) return;
  aiBusy = true;
  const btn = $('mtAiDl') as HTMLButtonElement | null;
  if (btn) btn.disabled = true;
  aiDlMark = { at: 0, got: 0, bps: 0 };
  const dl = aiDownload((p: AiProgress) => {
    if (p.phase === 'bytes') {
      const t = performance.now();
      if (!aiDlMark.at || p.got < aiDlMark.got) aiDlMark = { at: t, got: p.got, bps: 0 };
      const dt = (t - aiDlMark.at) / 1000;
      if (dt >= 0.4) {
        const inst = (p.got - aiDlMark.got) / dt;
        aiDlMark.bps = aiDlMark.bps > 0 ? aiDlMark.bps * 0.6 + inst * 0.4 : inst;
        aiDlMark = { at: t, got: p.got, bps: aiDlMark.bps };
      }
      const pct = Math.min(100, Math.round((p.got / p.total) * 100));
      const spd = aiDlMark.bps > 0 ? `${Math.max(1, Math.round(aiDlMark.bps / 1024))}KB/s` : '';
      const eta = aiDlMark.bps > 0 ? aiFmtEta((p.total - p.got) / aiDlMark.bps) : '';
      aiMsg(`正在下载 ${p.name}（${p.idx + 1}/${p.count}）${pct}% · `
        + `${aiFmtSize(p.got)}/${aiFmtSize(p.total)}`
        + `${spd ? ' · ' + spd : ''}${eta ? ' · 剩 ' + eta : ''}`);
    } else if (p.phase === 'start') {
      aiDlMark = { at: 0, got: p.got || 0, bps: 0 };
      aiMsg(`开始下载 ${p.name}（${p.idx + 1}/${p.count}）${p.got ? '，从 ' + Math.round((p.got / p.total) * 100) + '% 接着下' : ''}`);
    } else if (p.phase === 'resume') {
      aiDlMark = { at: 0, got: p.got, bps: 0 };
      aiMsg(`接着下 ${p.name}（从 ${Math.round((p.got / p.total) * 100)}% 继续，已下的不重下）`);
    } else {
      aiMsg(`这个源不通（${p.err}），换下一个源`, true);
    }
  });
  aiUnsub = dl.un;
  try {
    const r = await dl.done;
    if (r.ok) { aiMsg('组件已就位，可以点「AI 抠图」了'); await aiRefresh(); }
    else if (r.kind === 'cancel') aiMsg('已取消（已经下完的文件保留）');
    else aiMsg(`下载失败：${r.err || r.kind}。可以把 4 个文件手动放到 ${aiState?.dir || 'models 目录'}`, true);
  } finally {
    if (aiUnsub) { aiUnsub(); aiUnsub = null; }
    aiBusy = false;
    if (btn) btn.disabled = false;
  }
}

/* AI 推理期间的「禁操作」（2026-12-16 用户第 3 条）。
   只挡 layer：面板整块 pointer-events:none（连标题栏的完成/×一起挡），
   顶栏的「完成 ▾」在面板外，单独 disabled；编辑菜单那条路由 exitEditing 自己挡。
   不用逐按钮 disable：算完还得把每个按钮恢复成它「本来该是」的样子
   （AI 按钮要不要灰取决于组件状态），那种恢复逻辑迟早会写错一个。 */
function aiLock(on: boolean): void {
  const mt = $('mt');
  if (mt) {
    mt.style.pointerEvents = on ? 'none' : '';
    mt.setAttribute('aria-busy', on ? 'true' : 'false');
  }
  const ex = $('exBtn') as HTMLButtonElement | null;
  if (on) { if (ex) ex.disabled = true; return; }
  /* 解锁时交给状态函数重新算一遍，不要在这里猜 */
  updateStatus();
}

async function aiDoMatte(): Promise<{ ok: boolean; err?: string; ms?: number; coverage?: number; aspect?: number; w?: number; h?: number; ridge?: { med: number; frac: number } }> {
  if (aiBusy || !matteCtl || !cur) return { ok: false, err: 'not-ready' };
  const sz = matteCtl.sizes();
  if (!sz) return { ok: false, err: 'no-mask-size' };
  aiBusy = true;
  aiComputing = true;
  const btn = $('mtAi') as HTMLButtonElement | null;
  if (btn) { btn.disabled = true; btn.textContent = '算…'; }
  /* 算的时候把面板与画布都锁住（用户第 3 条）：几秒内产生的任何编辑，
     都会在 adopt 之后被整份蒙版覆盖掉，用户白画。 */
  aiLock(true);
  /* 结果只对「发起这次计算的那张图 + 那个还开着的面板」有效。
     cur 是渲染层此刻的位图对象，换图/重开同文件都会换成新对象。 */
  const docRef = cur;
  const t0 = performance.now();
  try {
    const { mask, ridge } = await aiMask(cur, sz.mw, sz.mh);
    if (!matteCtl || !matteCtl.active() || docRef !== cur) {
      aiMsg('这次计算作废了（面板已关或换了图），蒙版没改', true);
      return { ok: false, err: 'aborted' };
    }
    /* 低置信守卫。v2（u2netp）的现场：一张白纸/合同在它眼里没有主体 ——
       原始输出 max 0.078、覆盖率 0.07%，装进去等于把整张图删掉，
       用户看到的却是「AI 抠图」点了以后图没了，所以 <1% 一律拒绝。
       v3（modnet）的现场：同一张合同给 **64%** —— 覆盖率守卫不触发，
       而这份蒙版是一团穿过文字的破碎色块（`_shots/_aihist/contract_mask_raw.png`）。
       覆盖率分不开它和真人像（特写 59.7%），所以补一条**与覆盖率无关**的判据：
       蒙版边界是不是压在图像的真实边缘上（`ridgeOf`，实测真人像中位 3.2–3.6、合同 0.98）。
       两个数一起用：中位低**且**过脊点不足一半才判无主体 —— 只用中位会误伤
       「白衣服配白背景」这种低对比主体（边界确实软，但过脊点仍在 70% 上下）。 */
    let keep = 0;
    for (let i = 0; i < mask.length; i++) if (mask[i] > 127) keep++;
    const cov = keep / mask.length;
    /* 比例用**文档源尺寸**（srcW/srcH），不用运行时位图 cur 的宽高。
       为什么（A1，2026-12-04 验收）：cur 是「此刻画面上那张位图」，它会被预览档、
       裁剪、换图、方向还原换掉；而 srcW/srcH 是这张文档的身份证。用 cur 判比例，
       等于把闸门建在一个会被别的路径改写的量上 —— 实测出现过「蒙版是 320×32000 的，
       但 cur 已经换成方形位图」，于是 ar≈1、闸门放行。 */
    const ar = srcW > 0 && srcH > 0
      ? Math.max(srcW, srcH) / Math.max(1, Math.min(srcW, srcH))
      : (cur ? Math.max(cur.width, cur.height) / Math.max(1, Math.min(cur.width, cur.height)) : 1);
    /* 长宽比守卫**不靠覆盖率**（M3 / P1-93）：
       1:100 的 320×32000 被应用先压成 19×1925 的位图，模型在上面给出的是一张
       覆盖 57% 的整条带 —— 57% 既不在 <1% 也不在 >99%，旧守卫于是把这份「几乎全图」
       的假蒙版当了真（gate 实测 ok=true、保留 56%）。同一类图在 1:10/20/50 上
       之所以能拒绝，只是模型恰好什么也没找到，不是判据在守。
       8:1 这条线产品文案里本来就写着（「这张图太长（N:1）…先裁掉多余的部分再抠」），
       这里让它同时成为真正的闸门：比例到线就拒绝，模型怎么说都不落蒙版。 */
    /* 「边界守不住」只在**覆盖率两头**才否决 —— 脊线比对主体大小敏感：
       合影（人占 25%）中位 1.53、全身照 12% 时 1.96，都贴着阈值，按脊线一刀切会把它们误杀；
       而覆盖率在 5%–50% 之间时，一份「多抠了一点」的蒙版用户拿笔改两下就能用，不值得拦。
       两头则没有这个问题：
         · 超过 50%：真人特写 59.7% 时脊线 3.04，合同照 64% 只有 1.15 —— 差了 2.5 倍。
           「占了半张画面、边界却一处都没压在图像边缘上」只能是模型在编主体。
         · 低于 5%：手写笔记（1279×1706）只给 2.3%、脊线 1.20 —— 装上一份只留 2% 的蒙版，
         用户看到的是「点了 AI 抠图，图没了」，比拒绝更糟。
       门槛取 1.50：旧 modnet 的好图 3.04、坏图 1.15，2.0 合适；
       BiRefNet 边缘更软，真实特写 57.6% 时脊线只有 1.88（蒙版本身完整，见
       `.spike/birefnet/mask-real.png`），2.0 会把它误杀。坏图（合同/手写）仍是 0，
       1.50 两边都留出余量；不要只凭 1.88 一组就再往上抬。 */
    const blind = ridge.med < 1.5 && (cov > 0.5 || cov < 0.05);
    if (ar >= 8 || cov < 0.01 || cov > 0.99 || blind) {
      /* 细长图要说清「为什么」：模型只按 320 像素看，1:10 的图等比装进去之后
         中间那条只有 32 像素宽，主体在 320 里不到 10 像素 —— 不是「没有主体」，
         是「看不见」（2026-12-03 J5 实测：320×3200 上无主体；同图改成拉伸后
         倒是给出 30% 覆盖，但那是整条中间带，比拒绝更糟）。 */
      aiMsg(ar >= 8
        ? `这张图太长（${Math.round(ar)}:1），模型只按 512 像素看，主体在这么细的图里认不出来。蒙版没改 —— 先裁掉多余的部分再抠。`
        : '这张图上没找到明显主体（这个模型只认物体，不认纸张、文字、证件）。蒙版没改。', true);
      /* w/h 一并带出来：aspect 是「量出来的」，判据拿它跟文件的真实比例对账时，
         只有比例看不出是取错了图还是位图被缩过（1:50 上实测 49.3，差的就是这个）。 */
      return { ok: false, err: 'no-subject', coverage: cov, aspect: Math.round(ar * 10) / 10, w: cur?.width, h: cur?.height, ridge };
    }
    /* adopt 会把蒙版当成「已有的一份抠图」装进文档（撤销栈清空、touched 按内容重判），
       所以算完立刻能用笔改，也能被导出链当普通蒙版处理 —— 没有第二条合成路径。 */
    const p = matteCtl.params();
    const ok = matteCtl.adopt(
      { w: sz.mw, h: sz.mh, data: mask },
      p || { feather: matteCtl.feather(), bg: matteCtl.bg() }
    );
    if (!ok) {
      aiMsg('蒙版尺寸对不上，没装上（换一张图再试）', true);
      return { ok: false, err: 'size-mismatch' };
    }
    const ms = Math.round(performance.now() - t0);
    aiMsg(`算完（${ms}ms），保留 ${Math.round(matteCtl.coverage() * 100)}%，可以用笔修`);
    syncMattePanel();
    draw(false);
    updateStatus();
    return { ok: true, ms, coverage: matteCtl.coverage(), ridge };
  } catch (e) {
    /* 引擎失败要能被重试：用户可能刚把文件手动放进来，或换了一个能通的网络 */
    aiForget();
    const msg = String((e as Error)?.message || e);
    aiMsg('AI 引擎起不来：' + msg, true);
    return { ok: false, err: msg };
  } finally {
    aiBusy = false;
    aiComputing = false;
    aiLock(false);
    if (btn) { btn.disabled = false; btn.textContent = 'AI 抠图'; }
  }
}

matteCtl = createMatteCtl({
  /* 蒙版画在几何之后的原始画面上（与扫描的输入同一张） */
  source: () => cur,
  /* 合成用的是「画面上这一张」：抠完图之后再调色，预览要跟着变 */
  view: () => shown(),
  toImg: (cx, cy) => {
    if (!cur) return null;
    const k = view.scale || 1;
    const x = (cx - view.tx) / k;
    const y = (cy - view.ty) / k;
    if (x < -2 || y < -2 || x > cur.width + 2 || y > cur.height + 2) return null;
    return { x, y };
  },
  /* 视图缩放（一个图像像素占几个画布设备像素）。套索的「点回起点」容差按屏幕像素给，
     蒙版只拿到图像坐标，所以要这一句才能把 12px 换算过去。 */
  px: () => view.scale || 1,
  dpr: () => dpr(),
  onPreview: () => { draw(false); },
  toast: (t, ms) => showToast(t, ms)
});
bindMattePanel();
bindExportRunPanel();

exportCtl = createExportCtl({
  /* 导出编的是「画面上这一张」：扫描/调色/抠图都已经在预览里合成过了 */
  source: () => shown() || cur,
  srcSize: () => (cur ? { w: srcW, h: srcH } : null),
  isCurrent: (p: string) => !!last && samePath(p, last.path),
  srcFmt: () => {
    if (!last) return null;
    return extToFmt((/\.[^./\\]+$/.exec(last.path) || [''])[0]);
  },
  onSaveAs: () => { void exportGo(); },
  /* 多张：选输出文件夹。用系统目录对话框 —— 用户可能想把图导到一个还没加进工作台的目录。 */
  pickDest: () => {
    void (async () => {
      if (!api.openFolder) { showToast('当前壳没有选目录的通道', 2600); return; }
      const d = await api.openFolder({ title: '导出到文件夹' }).catch(() => null);
      if (!d) return;
      exportDest = d;
      exportCtl?.set({});
    })();
  },
  /* 改名弹窗：数量 = 1 用单张改名框，> 1 用批量改名框（可手写、可用序号）。
     两个都只改**这次导出的名字**，不动磁盘上的源文件。 */
  openRename: () => {
    if (exportTargets.length === 1) { openExportNameDialog(); return; }
    openBatchRename(exportTargets, 'export');
  },
  onCancel: () => {
    /* 写盘中点「取消」= 取消这一趟导出，不只是关面板（2026-12-07）。
       只关面板的话，主进程还在编码/写盘，用户以为没写，文件却出现在目标目录 ——
       这是「取消」这个词最不该有的行为。 */
    if (saving && cancelScanExport()) { saveCanceling = true; return; }
    exitExport();
  },
  toast: (m, ms) => showToast(m, ms),
  /* 水印预览让主画布补一帧；面板参数改动实时看 */
  redraw: () => { draw(false); },
  /* 增强档需要 Real-ESRGAN 组件。四验/下载都在主进程，渲染层只显示状态。 */
  upscaleStatus: async () => {
    const r = api.upscaleStatus ? await api.upscaleStatus().catch(() => null) : null;
    return r || { ready: false, error: '当前壳没有 AI 超分通道' };
  },
  openUpscaleFolder: () => {
    void (async () => {
      if (!api.upscaleFolder) { showToast('当前壳没有组件目录通道', 3200); return; }
      const r = await api.upscaleFolder().catch(() => null);
      if (!r || !r.ok) showToast('打不开组件目录：' + ((r && r.err) || '未知错误'), 4200);
    })();
  },
  downloadUpscale: async () => {
    if (!api.upscaleDownload) return { ok: false, error: '当前壳没有下载通道' };
    const r = await api.upscaleDownload().catch((e) => ({ ok: false, error: String((e as Error)?.message || e) }));
    if (!r) return { ok: false, error: '下载通道没有响应' };
    return { ok: !!r.ok, error: r.error || '' };
  },
  onUpscaleProgress: (cb) => {
    if (!api.onUpscaleProgress) return () => {};
    return api.onUpscaleProgress(cb);
  },
  /* R9：面板只问「几张、哪种模式」，不再有三档范围 */
  exportPlan: () => ({
    n: exportTargets.length,
    mode: exportTargets.length > 1 ? 'many' as const : 'one' as const
  }),
  dest: () => exportDest,
  namePreview: () => exportNamePreview(),
  imageNamePreview: () => exportImageNamePreview(),
  pdfName: () => pdfStemEffective(),
  setPdfName: (name) => setPdfNameValue(name),
  allNames: () => exportImageNamesAll().names,
  /* 预览带用 260px 缩略图（主进程有磁盘缓存，命中 <1ms） */
  thumb: (p: string) => (api.thumbGet ? api.thumbGet(p).catch(() => null) : Promise.resolve(null)),
  /* 真实尺寸走 outDims('keep')：它认 EXIF 方向，与导出同一套口径 */
  srcSizeOf: async (p: string) => {
    if (!api.outDims) return null;
    const r = await api.outDims(p, 'keep', { allowUpscale: true }).catch(() => null);
    const w = Number(r && r.ok ? r.w : 0);
    const h = Number(r && r.ok ? r.h : 0);
    return w > 0 && h > 0 ? { w, h } : null;
  }
});


/** 多选批量时的「当前编辑类型」：跟随主选中，点顶部工具可切换。
 *  key 记选中下标，换了一批选择（即使数量相同）要重新跟随主选中。 */
let anEditKind: AnnoKind | null = null;
let anSelKey = '';

/** 标注面板与状态同步（幂等：每帧/每次改动都会调，所以只在值变了才写 DOM） */
function syncAnnotPanel(): void {
  const raw = an.state();
  if (raw.selKey !== anSelKey) {
    anSelKey = raw.selKey;
    /* 多选里增/减一个同类，不要抢走用户刚点的「当前编辑类型」：
       只有当前类型已经不在选中集合里时才回落到主选中类型。 */
    const keep = raw.selCount > 1 && anEditKind
      && raw.selKinds.some((x) => x.kind === anEditKind);
    if (!keep) anEditKind = raw.selCount > 1 ? (raw.selKind || raw.tool) : null;
  }
  const kind = raw.selCount > 1
    ? (anEditKind || raw.selKind || raw.tool)
    : (raw.selKind || raw.tool);
  const s = raw.selCount > 1 ? an.state(kind) : raw;
  const pane = $('an');
  if (pane) pane.hidden = !s.active;
  document.body.classList.toggle('annot', s.active);
  const cnt = $('anCount');
  if (cnt) cnt.textContent = String(s.count);
  const pick = $('anColorPick') as HTMLInputElement | null;
  if (pick) {
    if (pick.value.toLowerCase() !== s.style.color) pick.value = s.style.color;
    pick.title = s.mixed.color ? '多值：选中的同类标注颜色不同，改一下会统一' : '';
  }
  const sws = document.querySelectorAll<HTMLElement>('#anSw .sw');
  sws.forEach((el) => {
    /* 色块的颜色在这里写进 style —— 不能写 HTML 的 style 属性：
       这道壳的 CSP 是 `style-src 'self'`，style 属性里的 background 会被整条丢掉，
       七个色块全渲染成灰块（R2 反馈 4）。CSSOM 赋值不受 CSP 限制。
       每帧都写一遍没意义（值不变），只在没设过的时候写。 */
    const c = (el.dataset.color || '').toLowerCase();
    if (c && el.style.backgroundColor !== c) el.style.backgroundColor = c;
    el.classList.toggle('on', !s.mixed.color && c === s.style.color.toLowerCase());
  });
  const w = $('anWidth') as HTMLInputElement | null;
  const wv = $('anWidthVal');
  if (w) w.value = String(s.style.width);
  if (wv) wv.textContent = s.mixed.width ? '多值' : String(s.style.width);
  const a = $('anAlpha') as HTMLInputElement | null;
  const av = $('anAlphaVal');
  if (a) a.value = String(s.style.alpha);
  if (av) av.textContent = s.mixed.alpha ? '多值' : s.style.alpha + '%';
  const fill = $('anFill') as HTMLInputElement | null;
  if (fill) {
    fill.checked = s.style.fill;
    fill.indeterminate = !!s.mixed.fill;
    fill.title = s.mixed.fill ? '多值：选中的框有的填充、有的不填充' : '';
  }
  /* 设置按当前工具/选中对象归属显示。单选取 `selKind` 优先；
     多选时用 `kind`（当前编辑类型，点工具可切）—— 面板只编辑这一类。 */
  const isMosaic = kind === 'mosaic';
  const isHi = kind === 'highlight';
  const isBox = kind === 'rect' || kind === 'ellipse';
  const isStroke = kind === 'line' || kind === 'arrow' || kind === 'pen' || isBox;
  const toggleRow = (id: string, on: boolean): void => {
    const el = $(id);
    if (el) el.hidden = !on;
  };
  toggleRow('anSw', !isMosaic);
  toggleRow('anWidthRow', isStroke);
  toggleRow('anFillRow', isBox);
  toggleRow('anCellRow', isMosaic);
  toggleRow('anHiAlphaRow', isHi);
  toggleRow('anHiRadiusRow', isHi);
  const wl = $('anWidthLab');
  if (wl) wl.textContent = isBox ? '边宽' : '线宽';
  const cell = $('anCell') as HTMLInputElement | null;
  const cellv = $('anCellVal');
  if (cell) cell.value = String(Math.round(s.style.width * 1.5));
  if (cellv) cellv.textContent = s.mixed.width ? '多值' : String(Math.round(s.style.width * 1.5));
  const hia = $('anHiAlpha') as HTMLInputElement | null;
  const hiav = $('anHiAlphaVal');
  if (hia) hia.value = String(s.style.alpha);
  if (hiav) hiav.textContent = s.mixed.alpha ? '多值' : s.style.alpha + '%';
  const hir = $('anHiRadius') as HTMLInputElement | null;
  const hirv = $('anHiRadiusVal');
  if (hir) hir.value = String(Math.round(s.style.width / 2));
  if (hirv) hirv.textContent = s.mixed.width ? '多值' : String(Math.round(s.style.width / 2));
  document.querySelectorAll<HTMLElement>('#anTools button').forEach((b) => {
    b.classList.toggle('on', b.dataset.kind === (raw.selCount > 1 ? kind : s.tool));
  });
  /* 撤销/重做的可用态由标题栏那一组（data-und）自己读 state()；
     底部那两颗已经撤掉（R2-D11），这里不再往不存在的元素上写。 */

  /* 文字选项只在「文字」工具或选中一条文字时出现。
     一直显示会让面板变长，而画笔/矩形根本用不到字号与折行。 */
  const textOn = kind === 'text' || s.selKind === 'text';
  const to = $('anTextOpts');
  if (to) to.hidden = !textOn;
  /* 文字批量只做对象级属性。选中段（粗/斜/色）只在单条编辑时有意义，
     多选时把它收起来，免得用户以为改的是某一句。 */
  const segRow = $('anSegRow');
  if (segRow) segRow.hidden = raw.selCount > 1;
  if (textOn) {
    const fp = $('anFont') as HTMLInputElement | null;
    const fpv = $('anFontVal');
    if (fp) fp.value = String(s.fontPx);
    if (fpv) fpv.textContent = s.mixed.fontPx ? '多值' : String(s.fontPx);
    document.querySelectorAll<HTMLElement>('#anAlign button').forEach((b) => {
      b.classList.toggle('on', !s.mixed.textAlign && b.dataset.align === s.textAlign);
      b.title = s.mixed.textAlign ? '多值：选中的文字对齐方式不同' : '';
    });
    const mw = $('anMaxW') as HTMLInputElement | null;
    const mwv = $('anMaxWVal');
    if (mw) mw.value = String(s.textMaxW);
    if (mwv) mwv.textContent = s.mixed.textMaxW ? '多值' : (s.textMaxW > 0 ? String(Math.round(s.textMaxW)) : '关');
    const ff = $('anFontFam') as HTMLSelectElement | null;
    if (ff) {
      let mo = ff.querySelector<HTMLOptionElement>('option[data-mixed]');
      if (s.mixed.textFont) {
        if (!mo) {
          mo = document.createElement('option');
          mo.value = '__mixed';
          mo.textContent = '多值';
          mo.disabled = true;
          mo.dataset.mixed = '1';
          ff.add(mo);
        }
        ff.value = '__mixed';
        ff.title = '多值：选中的文字字体不同';
      } else {
        if (mo) mo.remove();
        ff.value = s.textFont || '';
        ff.title = '';
      }
    }
    const lhR = $('anLh') as HTMLInputElement | null;
    const lhV = $('anLhVal');
    if (lhR) lhR.value = String(s.textLhMul);
    if (lhV) lhV.textContent = s.mixed.textLhMul ? '多值' : Number(s.textLhMul || 1.18).toFixed(2);
    const lsR = $('anLs') as HTMLInputElement | null;
    const lsV = $('anLsVal');
    if (lsR) lsR.value = String(s.textLs || 0);
    if (lsV) lsV.textContent = s.mixed.textLs ? '多值' : String(Math.round(s.textLs || 0));
    const sw = $('anStrokeW') as HTMLInputElement | null;
    const swv = $('anStrokeVal');
    if (sw) sw.value = String(s.textStrokeW);
    if (swv) swv.textContent = s.mixed.textStrokeW ? '多值' : String(s.textStrokeW);
    const sc = $('anStroke') as HTMLInputElement | null;
    if (sc) {
      if (s.textStroke) sc.value = s.textStroke;
      sc.title = s.mixed.textStroke ? '多值：选中的文字描边颜色不同' : '';
    }
    const bgOn = $('anBgOn') as HTMLInputElement | null;
    if (bgOn) {
      bgOn.checked = !!s.textBg;
      bgOn.indeterminate = !!s.mixed.textBg;
      bgOn.title = s.mixed.textBg ? '多值：有的文字有底色、有的没有' : '';
    }
    const bgc = $('anBg') as HTMLInputElement | null;
    if (bgc) {
      if (s.textBg) bgc.value = s.textBg;
      bgc.title = s.mixed.textBg ? '多值：选中的文字底色不同' : '';
    }
  }

  const hint = $('anHint');
  if (hint) {
    let t: string;
    if (raw.selCount > 1) {
      const counts = raw.selKinds.map((x) => `${labelOfAnno(x.kind)} ${x.count}`).join('、');
      const n = raw.selKinds.find((x) => x.kind === kind)?.count || 0;
      t = n
        ? `已选 ${raw.selCount} 个：${counts} · 正在编辑${labelOfAnno(kind)}（${n} 个）。改设置只作用于选中的${labelOfAnno(kind)}；点上方工具切换类型。`
        : `已选 ${raw.selCount} 个：${counts} · 选中的没有${labelOfAnno(kind)}。点上方工具换成已选的类型，或直接画新的。`;
      if (Object.keys(s.mixed).length) t += ' 不同值显示为「多值」，改一下会统一。';
    } else if (s.selKind === 'text') {
      t = '已选中文字：双击进编辑（Enter 换行，Ctrl+Enter 完成）；拖本体挪位置，拖手柄改字号。';
    } else if (s.selKind === 'mosaic') {
      t = '已选中马赛克：拖本体挪位置，8 个手柄改大小；调「线宽」改格子粗细（越大越糊）。马赛克不能旋转。';
    } else if (s.selKind) {
      t = `已选中「${labelOfAnno(s.selKind)}」：拖本体移动，8 个方块手柄改大小，上方圆圈旋转；改颜色/线宽会立刻作用在它身上。`;
    } else if (s.tool === 'text') {
      t = '在画面上单击一下就开始打字（Enter 换行，Ctrl+Enter 或点空白处完成）。已写的字双击可以再改。';
    } else {
      t = '拖一下就画出来。单击已有图元选中：拖本体移动，拖手柄改大小，拖上方的圈旋转；按住 Shift 在空白处拖框可加选，Ctrl+A 全选。';
    }
    hint.textContent = t;
  }
}

function labelOfAnno(k: AnnoKind): string {
  return ({
    arrow: '箭头', line: '直线', rect: '矩形', ellipse: '椭圆',
    pen: '画笔', text: '文字', mosaic: '马赛克', highlight: '高亮'
  } as Record<AnnoKind, string>)[k] || '图元';
}

/**
 * 导出用的完整 op 链：几何链 + [马赛克]? + [标注]?。
 *
 * 为什么马赛克要单独一条、而且排在标注**之前**：
 *   librsvg 没有像素化原语（`<feImage>` 之类靠不住），马赛克只能回主进程
 *   对原始像素做块平均。它遮的是**照片**而不是箭头 —— 用户打完码再画个箭头指过去，
 *   箭头不该被方块化。所以顺序固定：马赛克 → 标注。
 *
 * 为什么不把 annot 塞进 docOps：docOps 是「撤销要 pop 的那条链」，
 * 而标注的撤销走自己的场景历史（20 步）。混在一起，undoGeo 一 pop 就把标注也退了，
 * 或者标注每改一次都要动几何链 —— 两种都不对。标注只在「要写盘」这一刻追加。
 */
function opsForExport(): DocOp[] {
  const scene = an.scene();
  if (!srcW || !srcH) return docOps.slice();
  const out: Size = { w: srcW, h: srcH };
  const mosaics = scene.filter((x): x is MosaicItem => x.kind === 'mosaic');
  const blends = scene.filter((x): x is HiItem => x.kind === 'highlight');
  const rest = scene.filter((x) => x.kind !== 'mosaic' && x.kind !== 'highlight');
  const tail: DocOp[] = [];
  /* 扫描排在几何之后、调色之前：
       · 几何之后 —— 用户看到的是「转正/裁好之后再扫」的结果，导出要一致；
       · 调色之前 —— 扫描件生成好了再调亮度/对比才是语序；反过来（先调色再扫描）
         会让 Otsu 在「已经被调过的亮度」上算阈值，预览与导出的阈值跟着参数漂。
     参数复制一份：op 要能独立存在（取消后 scanCtl.p() 会变）。 */
  const sp = scanCtl ? scanCtl.p() : null;
  if (sp) tail.push({ kind: 'scan', p: { ...sp }, out });
  /* 细节层：**在 tone 之前**（与预览的 base() → shown() 同序）。
     参数复制一份：op 要能独立存在（撤销/重开后 convP 会被换成新对象）。 */
  if (convOn()) tail.push({ kind: 'conv', p: cloneConv(convP), out });
  /* 调色排在几何之后、马赛克之前：
       · 在几何之后 —— 用户看到的是「转正/裁好之后再调色」的结果，导出要一致；
       · 在马赛克之前 —— 马赛克遮的是**调过色**的画面，遮完再调色会把方块边缘染上色偏；
       · 在标注之前 —— 标注画在成品上，不该被调色影响（红箭头永远是同一个红）。
     参数复制一份：op 要能独立存在（撤销/重开后 toneP 会被替换成新对象）。 */
  if (toneOn()) tail.push({ kind: 'tone', p: cloneTone(toneP), out });
  if (mosaics.length) tail.push({ kind: 'mosaic', items: mosaics, out });
  /* 抠图（F9）：蒙版是**编辑分辨率**的字节图 + 羽化/背景两个参数；
     放大到原图与合成都在 shared/matte（主进程与预览同一套函数）。
     放在标注之前 —— 标注是成品上的内容，不该被抠掉一半。 */
  /* engaged 而不是 active：点过「完成」的抠图同样要写成像素；
     而「全保留」的蒙版（打开面板看一眼）不算抠图，不该白跑这一整段 24MP 缩放 */
  const mm = matteCtl && matteCtl.engaged() ? matteCtl.mask() : null;
  const mp = matteCtl && matteCtl.engaged() ? matteCtl.params() : null;
  if (mm && mp) tail.push({ kind: 'matte', mask: mm, p: { feather: mp.feather, bg: mp.bg }, out });
  if (rest.length) tail.push({ kind: 'annot', items: rest, out });
  if (blends.length) tail.push({ kind: 'blend', items: blends, out });
  return tail.length ? [...docOps, ...tail] : docOps.slice();
}

async function openAnnot(): Promise<void> {
  if (gridMode) { showToast('网格里没有「正在看的这一张」：先点开一张图，再标注', 2600); return; }
  /* R2 通用 23：裁剪框/透视还没应用就先问一句 */
  if (!(await guardLeavingTool('an'))) return;
  /* 进标注前先把「还没落地的几何」完成掉：标注坐标是文档像素，
     而拉平/旋转此刻还只是预览 —— 不烘就会标在旧坐标系上，完成之后再转一次就全错位。 */
  flushPersp();
  if (!(await flushRotate())) return;
  if (crop.state()) exitCrop();
  if (!cur) { showToast('先打开一张图片再标注', 2000); return; }
  closeOtherTools('an');
  an.open();
  syncAnnotPanel();
  updateStatus();
}

function exitAnnot(): void {
  if (!an.active()) return;
  an.close();
  syncAnnotPanel();
  updateStatus();
}

function toggleAnnot(): void {
  if (an.active()) exitAnnot();
  else void openAnnot();
}

/* ---------------- 文字编辑框 ---------------- */

/** 正在编辑的文字。null = 没在编辑 */
let editTarget: TextItem | null = null;
/**
 * 编辑框里的**分段**（富文本，P1-22 第三轮）。
 *
 * `textarea` 只认纯文本，没有「第 3 到第 7 个字是粗体」这种概念，所以分段要在外面
 * 自己维护：改动靠 `reconcileSegs`（公共前缀/后缀）跟，选中段加粗/换色靠
 * `setSegAttr`。提交时一起交给 `an.commitText(it, text, seg)`。
 */
let editSegs: TextSeg[] = [];
/* 选中段的粗/斜/色改成「开关」。
   segMode 是**没有选区时**新输入文字的样式；有选区时按钮反映选区里「有没有」该属性。
   默认全关 —— 打开编辑框不会莫名其妙把新字加粗。 */
let segMode: { b: boolean; i: boolean; c: string } = { b: false, i: false, c: '' };
/* 记录一次输入前的选区/长度，input 后据此找出「刚插入的那一段」并套 segMode。 */
let segBeforeLen = 0;
let segBeforeStart = 0;
let segBeforeEnd = 0;

/**
 * 打开文字编辑框（B13 的另一半：**单击就进来**）。
 *
 * 为什么用一个真 textarea 而不是在画布上自己画光标：中文输入法的 composition
 * 事件、候选窗跟着光标走、系统级复制粘贴与撤销，全都要一个真 input 元素。
 * 自己画光标只是「看起来像」，实际打字会漏掉整个输入法。
 *
 * 位置按视口换算成 CSS 像素（设备像素 / dpr），字号同比例缩 ——
 * 缩到 25% 看的时候，编辑框里的字也跟着小，提交后画布上的位置才对得上。
 */
/** 显示 / 隐藏文字编辑框。
 *
 *  必须**两样一起动**：
 *   · `hidden` 属性 —— 语义层。屏幕阅读器按它决定读不读这个控件，任何代码
 *     （包括探针、包括下一个人）读 `ta.hidden` 也按它判断「现在能不能打字」；
 *   · inline `display` —— 渲染层。CSS 里 `#textEdit { display: none }` 是首帧兜底：
 *     没有它，JS 还没跑起来的那一帧会在左上角闪出一个空 textarea。
 *     而这条 CSS 规则不会因为移除 `hidden` 就失效，所以 `display` 也得显式改。
 *
 *  只动其中一样的两种假象都很难认：设了 `display:block` 但 `hidden` 还是 true
 *  （看得见、属性说隐藏，本次就踩到了），或者移除了 `hidden` 但 CSS 仍 display:none
 *  （属性说显示、屏幕上看不见）。 */
function showTextEdit(on: boolean): void {
  const ta = $('textEdit') as HTMLTextAreaElement | null;
  if (!ta) return;
  ta.hidden = !on;
  ta.style.display = on ? 'block' : 'none';
  /* 编辑期间让输入框**自己接指针**。
     CSS 里常驻 `pointer-events:none` 的初衷是「放大后别挡住画布」，
     但它同时让 `caretPositionFromPoint` 永远命中最底下的 CANVAS ——
     双击时光标只能退到文末，点文字中间也定位不了、拖不出选区，
     用户看到的就是「进了编辑态但不能插光标」。
     只在编辑框可见时打开，关闭立刻恢复，画布上的其它点击仍归画布。 */
  ta.style.pointerEvents = on ? 'auto' : 'none';
}

/**
 * 把 textarea 钉到文字块的文档位置上（2026-12-09 透明输入代理的核心）。
 *
 * 透明 textarea 只提供光标/选区/输入法，字形由画布画。两者要对齐，
 * 必须共用同一组数：字号 `px*k/dpr`、行高 `lh/px`、左上角 `x/y`。
 * padding/border 在 CSS 里已清零 —— 它们会平移字符起点，让光标偏几像素。
 * 折行宽度也是同一个 `maxW`：不折行时给 `pre`（不软换行），折行时给 `pre-wrap`。
 */
function syncEditorBox(it: TextItem): void {
  const ta = $('textEdit') as HTMLTextAreaElement | null;
  if (!ta || !cur || !srcW) return;
  const k = (view.scale * cur.width) / srcW;
  const d = dpr();
  /* 编辑态的显示字号要跟画布**同一公式**（五轮 1）：字号太小时按最小屏幕字号放大，
     否则框只有 2px 高、字母糊成一团。两边都用 editDisplayPx，框和字才对得上。 */
  const cssPx = Math.max(1, (editDisplayPx(it.px, k) * k) / d);
  /* 清空一条曾经折行的文字时，把旧的折行宽度一起清零：否则接着输入短文字，
     还会被旧 maxW 撑成一条很宽的框。 */
  if (!ta.value.length && it.maxW) it.maxW = 0;
  const wrap = it.maxW > 0;
  /* 宽度必须**贴着已用的文字范围**（2026-12-09 二轮）：
     原来不折行时给整幅图宽（srcW=6000 → 1140 CSS），两个后果——
     ① textarea 的矩形盖住整个画布，`pointerdown` 里「点在框内 → 移动光标」的判断
        永远成立，用户点别处也提交不了、拖不动别的标注；
     ② 光标能跑到的范围远大于文字，看起来「框和字不匹配」。
     现在按最长一行估：中文 1em、英文更窄，1.05 倍留余量，再多给一个字放光标。 */
  /* 宽度按**显示字号** + 真实的那个最长行来量（五轮 1）：按 it.px 估的话，8px 的框只有
     十来个 CSS 像素，而画布上的字已经被放大到可读尺寸 —— 框和字完全不适配。
     量宽用与画布同一把尺（measureAnnoText），框就贴着字，只多留半个字给光标。 */
  const dispPx = editDisplayPx(it.px, k);
  const longestLine = ta.value.split('\n').reduce((a, s) => (s.length >= a.length ? s : a), '');
  const lwDoc = longestLine
    ? measureAnnoText(longestLine, dispPx, false, { font: it.font, ls: it.ls }).w
    : dispPx * 0.4;
  /* 空框无论这条文字之前有没有 maxW，都只占排版的最小宽 0.4em。
     以前 wrap=true（曾输入过长文字被自动折行过）时走 `wDoc = it.maxW`，
     把文字删空后仍留着一条几百像素宽的空框，光标在左边、右边框离人很远。
     有字时再恢复原来的折行宽度。 */
  const emptyText = ta.value.length === 0;
  const padDoc = Math.max(2, dispPx * 0.18);
  const wDoc = emptyText
    ? dispPx * 0.4 + padDoc * 2
    : (wrap ? it.maxW + padDoc * 2 : lwDoc + padDoc * 2);
  const availDoc = wrap ? it.maxW : Math.max(1, srcW - it.x);
  const dispPerDoc = dispPx / Math.max(1, it.px);
  const availDisp = Math.max(1, availDoc * dispPerDoc);
  const softWrap = !emptyText && (wrap || lwDoc > availDisp + 0.01);
  const estLines = ta.value.split('\n').reduce((n, s) => {
    if (!softWrap) return n + 1;
    const w = s ? measureAnnoText(s, dispPx, false, { font: it.font, ls: it.ls }).w : 0;
    return n + Math.max(1, Math.ceil(w / availDisp));
  }, 0);
  /* 位置与尺寸都夹在**画布矩形内**（2026-12-09 六轮）：视图放大到 14 倍、字号 143 时，
     cssPx 会算出 1670px、textarea 有 2004×1971 CSS —— 比画布还大，于是
     ① 盖出一个「大黑框」；② 浏览器为了让它可见会把 <main> 滚 400+ px，
     画布整体位移，表现就是「视角乱跳、不知道跑到哪」。
     夹到画布内之后，textarea 永远不出画布，页面不会被它推动。 */
  const cvW = Math.max(1, cv.clientWidth);
  const cvH = Math.max(1, cv.clientHeight);
  /* 尺寸先算出来，位置要按**尺寸**夹：只夹 left 不夹 right 的话，
     left=1132 + width=1140 仍然伸出画布 1132 px，<main> 照样被撑出滚动。 */
  const cssW = Math.min(Math.max(1, ((softWrap && !wrap ? availDoc : wDoc) * k) / d), cvW);
  /* 空框只保留一行高度：清空一条曾经折行的文字后，it.lines 仍是旧的多行，
     高度不跟着归零的话，光标上下也会留出一大块空白编辑区。 */
  const lineCount = emptyText ? 1 : Math.max(1, estLines);
  const cssH = Math.min(Math.max(1, cssPx * (it.lhMul && it.lhMul > 0 ? it.lhMul : 1.18) *
    lineCount), cvH);
  const leftDoc = emptyText ? it.x - wDoc / 2 : it.x - padDoc;
  const leftCss = (leftDoc * k + view.tx) / d;
  const topCss = (it.y * k + view.ty) / d;
  const clampedLeft = Math.max(0, Math.min(leftCss, cvW - cssW));
  const clampedTop = Math.max(0, Math.min(topCss, cvH - cssH));
  ta.style.left = clampedLeft + 'px';
  ta.style.top = clampedTop + 'px';
  /* 把 textarea 的**真实 doc 矩形**记到图元上：paintEditFrame/paintSelection
     共用它，框宽才会和光标/输入区域一致（2026-12-12 用户第 1/2 条）。
     不夹取时 leftCss 就是 it.x；夹到画布内时用夹后的值，框也不会跑出画布。 */
  it.editW = (cssW * d) / k;
  it.editH = (cssH * d) / k;
  const clampedDocX = (clampedLeft * d - view.tx) / k;
  it.editPadX = Math.max(0, it.x - clampedDocX);
  ta.style.fontSize = cssPx + 'px';
  /* 字体/字距必须与画布同源（2026-12-09）：textarea 里的字形不可见，
     但它的**排版**决定了原生光标与选区落在哪儿 —— 字体或字距不一致，
     光标就会偏一两个字。 */
  ta.style.fontFamily = it.font ? `'${it.font}', ${FONT_STACK}` : FONT_STACK;
  ta.style.letterSpacing = ((it.ls || 0) * k) / d + 'px';
  /* 行高必须用**倍率**（px × 倍率），不能用 `it.lh / it.px`：
     `lh` 是按旧字号算出来的像素值，改字号后它还是旧的 ——
     两者相除等于把字号变化抵消掉，框的高度就不跟手（P5 实测 60/160 都是 36px）。 */
  ta.style.lineHeight = String(it.lhMul && it.lhMul > 0 ? it.lhMul : 1.18);
  ta.style.width = cssW + 'px';
  /* 空文字：光标（以及唯一的空行）放在框的正中；一有字就恢复 0，否则整行都缩进半个字。 */
  ta.style.textIndent = emptyText ? (cssW / 2) + 'px' : ((padDoc * k) / d) + 'px';
  ta.style.whiteSpace = softWrap ? 'pre-wrap' : 'pre';
  ta.rows = 1;
  /* 高度按「行高 × 行数」直接算（2026-12-09 四轮 4）：以前用 height='auto' + scrollHeight，
     每调一次字号都要浏览器同步重排一次，拖滑杆每帧一次，光标会闪掉。
     六轮：高度与位置在上面的 cssH 里一起夹到了画布内，理由见那条注释。 */
  ta.style.height = cssH + 'px';
}

function openTextEditor(it: TextItem | null, at?: { x: number; y: number }): void {
  if (!it) {
    closeTextEditor(true);
    return;
  }
  const ta = $('textEdit') as HTMLTextAreaElement | null;
  if (!ta || !cur || !srcW || !srcH) return;
  editTarget = it;
  ta.value = it.text;
  editSegs = it.seg && it.seg.length ? it.seg.map((x) => ({ ...x })) : [{ t: it.text, b: false, c: '', i: false }];
  /* 每次打开编辑都从「全关」开始；有选区后按钮再按选区状态点亮。 */
  segMode = { b: false, i: false, c: '' };
  showTextEdit(true);
  refreshSegButtons();
  syncEditorBox(it);
  /* 编辑态的画布要重画：那条文字改由「实时内容」渲染（见 annot 的 liveText），
     不再用场景里的旧文本。 */
  draw();
  /* preventScroll 是必须的（2026-12-09 六轮）：放大视图 + 大字号时 textarea 能算出
     2000×1900 CSS，focus 默认会把它「滚进视野」——<main> 被滚 400+ px，画布整体位移，
     用户看到的就是「视角乱跳、不知道跑到哪」。 */
  ta.focus({ preventScroll: true });
  /* D9：双击进编辑时把光标放在**双击的那一处**，不要全选。
     全选的后果是「想改一个字，结果一按键整句被替换」——而且用户看不见光标，
     以为框只是「亮了」。用文档坐标换算成视口坐标，再让浏览器自己命中 textarea 里的字。
     命中不了（点在行尾/空白处）就退到「文末」，至少不是一个反白的全选块。 */
  const k = (view.scale * cur.width) / srcW;
  const d = dpr();
  /* caretPositionFromPoint 吃的是**视口坐标**，不是画布内坐标。
     少了 rect.left/top 就等于把整块画布往上抬了约 82px ——
     双击时光标永远落空、退到文末，用户看到的就是「没在双击的地方加光标」（二轮 4）。 */
  const cvEl = $('cv') as HTMLCanvasElement | null;
  const cr = cvEl ? cvEl.getBoundingClientRect() : { left: 0, top: 0 };
  let placed = false;
  if (at) {
    const cx = (at.x * k + view.tx) / d + cr.left;
    const cy = (at.y * k + view.ty) / d + cr.top;
    const pos = (document as Document & {
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    }).caretPositionFromPoint?.(cx, cy);
    if (pos && pos.offsetNode && ta.contains(pos.offsetNode)) {
      const o = Math.max(0, Math.min(ta.value.length, pos.offset));
      ta.setSelectionRange(o, o);
      placed = true;
    }
  }
  if (!placed) {
    const end = ta.value.length;
    ta.setSelectionRange(end, end);
  }
}

/**
 * 编辑框跟着字号/折行重排（R2-D8/D9）。
 *
 * 两件事都靠它：
 *   · 面板上调字号时，编辑框里的字要**同比例变大**，否则输入框和画布上的字差一截，
 *     用户没法判断自己调到了多大（D8）；
 *   · 空框（还没提交、场景里没有这条）调字号时，高度只能按内容量（scrollHeight），
 *     按 `it.th` 量会得到一个 0 高的框 —— 看起来像「框消失了」（D9）。
 */
/**
 * 编辑框跟着字号/折行重排（R2-D8/D9；2026-12-09 改为「盒子 + 画布」一起变）。
 *
 * 以前只有 box 变、画布不变 —— 因为字是 textarea 自己画的。现在字由画布画，
 * 所以这里必须两件事都做：重新钉盒子（字号/行高/折行宽度）并重画。
 */
function restyleEditor(opts?: { focus?: boolean }): void {
  const it = editTarget;
  if (!it || !cur || !srcW) return;
  /* 新建中的空框还没进场景（items 里没有它）：面板改的是「下次新建的默认值」，
     setTextStyle 写不到 it 上，于是字号/折行/字体调了框不变（P5）。
     只在「不在场景里」时同步；已提交的对象以 setTextStyle 改过的那份为准，不能覆盖。 */
  if (!an.items().some((x) => x.id === it.id)) {
    const s = an.state();
    it.px = s.fontPx;
    it.maxW = s.textMaxW;
    it.font = s.textFont || undefined;
    it.lhMul = s.textLhMul;
    it.ls = s.textLs;
    it.align = s.textAlign;
    it.stroke = s.textStroke;
    it.strokeW = s.textStrokeW;
    it.bg = s.textBg;
  }
  syncEditorBox(it);
  draw();
  /* 拖字号/行距滑杆时焦点在滑杆上，textarea 一失焦浏览器就不画光标 ——
     用户看到的是「拖动字号时光标消失」（四轮 4）。把焦点还给 textarea 并恢复选区，
     光标立刻回来；滑杆走的是 pointer 拖动，被抢焦点不影响继续拖。 */
  if (opts && opts.focus) {
    const ta = $('textEdit') as HTMLTextAreaElement | null;
    if (ta && !ta.hidden) {
      const a = ta.selectionStart;
      const b = ta.selectionEnd;
      if (document.activeElement !== ta) ta.focus({ preventScroll: true });
      try { ta.setSelectionRange(a, b); } catch { /* 失焦瞬间选区可能已被清空，忽略 */ }
    }
  }
}

function closeTextEditor(commit: boolean): void {
  const ta = $('textEdit') as HTMLTextAreaElement | null;
  const it = editTarget;
  editTarget = null;
  showTextEdit(false);
  if (!it) return;
  /* 提交走 an.commitText：它负责「新增/改并重排/清空即删除」与入历史。
     取消就什么都不做 —— 新建的那条本来就没进场景，本来就在场景里的也没被改过。 */
  /* 只有「真的分了段」才传 seg：全篇一个属性时传 undefined，走纯文本那条老路径
     （导出仍是单条 <text>，与历史版本逐像素一致）。 */
  if (commit) {
    const txt = ta ? ta.value : it.text;
    const rich = editSegs.length > 1 || (editSegs[0] && (editSegs[0].b || editSegs[0].c || editSegs[0].i));
    an.commitText(it, txt, rich ? editSegs : undefined);
  }
  editSegs = [];
  segMode = { b: false, i: false, c: '' };
  refreshSegButtons();
  draw();
}

function bindTextEdit(): void {
  const ta = $('textEdit') as HTMLTextAreaElement | null;
  if (!ta) return;
  ta.addEventListener('blur', (e) => {
    /* 焦点交给「文字选项」里的控件（字号/折行/描边…）= 用户还在调这一行，
       不是「写完了」。旧代码在这里直接提交并关闭：空框一碰滑杆就整条消失，
       而且调完字号再点回画布，框已经没了（R2-D9 的真身）。 */
    const to = e.relatedTarget as HTMLElement | null;
    if (to && typeof to.closest === 'function' && to.closest('#anTextOpts')) {
      restyleEditor();
      return;
    }
    /* 点输入框的 pad 时，浏览器会先让 textarea 失焦、再派发画布的 pointerdown。
       这里若同步提交，pointerdown 里的「点在可见框内 → 继续编辑」就永远走不到。
       推到下一轮事件循环再判断：pointerdown 已把焦点抢回去时不关。 */
    const blurTarget = editTarget;
    if (blurTarget) {
      window.setTimeout(() => {
        if (editTarget === blurTarget && document.activeElement !== ta) closeTextEditor(true);
      }, 0);
    }
  });
  ta.addEventListener('keydown', (e) => {
    /* Esc = 取消，Ctrl+Enter = 提交。两个都要 stopPropagation：
       全局键盘处理里有「Esc 两段式退出工具」，不拦住会把整个标注一起关掉。 */
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeTextEditor(false);
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      e.stopPropagation();
      closeTextEditor(true);
    }
  });
  ta.addEventListener('beforeinput', () => {
    /* 在 DOM 改之前记下选区与长度，input 后才找得到「刚插入的那一段」。 */
    segBeforeStart = ta.selectionStart ?? 0;
    segBeforeEnd = ta.selectionEnd ?? 0;
    segBeforeLen = ta.value.length;
  });
  ta.addEventListener('input', () => {
    /* 分段跟着文字改：textarea 只给「改完的整串」，用公共前缀/后缀把段挪过去 */
    editSegs = reconcileSegs(editSegs, ta.value);
    /* 新输入的文字套用当前开关状态（粗/斜/色）。
       没有这段的话，打开粗体后新打的字仍按前一个字符的样式走，开关就成了摆设。 */
    const afterLen = ta.value.length;
    const removed = Math.max(0, segBeforeEnd - segBeforeStart);
    const inserted = afterLen - segBeforeLen + removed;
    if (inserted > 0) {
      const start = Math.max(0, Math.min(segBeforeStart, afterLen - inserted));
      editSegs = setSegAttr(editSegs, start, start + inserted, {
        b: segMode.b, i: segMode.i, c: segMode.c
      });
    }
    segBeforeLen = afterLen;
    segBeforeStart = ta.selectionStart ?? afterLen;
    segBeforeEnd = ta.selectionEnd ?? afterLen;
    /* 2026-12-09：字由画布画，所以每次输入都要 ①重钉盒子（跟着长高）②重画。
       以前只改高度 —— 因为字是 textarea 自己显示的。 */
    if (editTarget) {
      syncEditorBox(editTarget);
      draw();
    } else {
      /* 没有正在编辑的文字块时（原生 textarea 直用，探针/兜底路径）也要长高：
         以前只走 syncEditorBox，editTarget 为空就永远 35px。按行数算，200px 封顶。 */
      const cs = getComputedStyle(ta);
      const fs = parseFloat(cs.fontSize) || 16;
      const lh = parseFloat(cs.lineHeight) || fs * 1.18;
      const lines = Math.max(1, ta.value.split('\n').length);
      const want = Math.ceil(lines * lh + 2);
      ta.style.height = Math.min(200, want) + 'px';
      ta.style.overflowY = want > 200 ? 'auto' : 'hidden';
    }
  });
  /* 原生光标/选区一动，画布上的自绘光标要跟着重画。
     拖选时浏览器只改 selection，不会触发 input —— 只靠 input 重画的话，
     选区高亮动了、画布光标还停在旧位置。 */
  document.addEventListener('selectionchange', () => {
    if (!editTarget) return;
    const el = $('textEdit') as HTMLTextAreaElement | null;
    if (!el || el.hidden || document.activeElement !== el) return;
    segSavedSel = [el.selectionStart ?? 0, el.selectionEnd ?? 0];
    refreshSegButtons();
    draw();
  });
}

/**
 * 选中段的粗/斜/色是「开关」，不是「一次性动作」。
 *
 * - 有选区：按钮亮 = 选区里**含有**该属性；点一下把整个选区设成相反状态
 *   （含粗体 → 点一下全部取消；不含 → 全部加上）。
 * - 没有选区：按钮亮 = 接下来新输入的文字带这个属性；点一下切换。
 * - 色：按钮控制「有颜色/默认色」；右侧取色器负责具体颜色。
 *
 * 仍然绑 `mousedown` 保存选区：click 时 textarea 可能已经失焦，原生选区会被清掉。
 */
let segSavedSel: [number, number] | null = null;

/** 当前 textarea 的选区；失焦/取色器抢焦点时退回按按钮前保存的那一份。 */
function segRangeNow(): [number, number] | null {
  const ta = $('textEdit') as HTMLTextAreaElement | null;
  if (!ta || ta.hidden) return null;
  let a = ta.selectionStart ?? 0;
  let b = ta.selectionEnd ?? 0;
  if (b <= a && segSavedSel && segSavedSel[1] > segSavedSel[0]) [a, b] = segSavedSel;
  return [a, b];
}

/** 按「选区（有则看选区，无则看开关）」刷新三颗按钮的亮态。 */
function refreshSegButtons(): void {
  const ta = $('textEdit') as HTMLTextAreaElement | null;
  const segB = $('anSegB');
  const segI = $('anSegI');
  const segC = $('anSegC');
  const segColor = $('anSegColor') as HTMLInputElement | null;
  if (!ta || !segB || !segI || !segC) return;
  const r = ta.hidden ? null : segRangeNow();
  let b = segMode.b;
  let i = segMode.i;
  let c = segMode.c;
  if (r && r[1] > r[0]) {
    /* 用户原话：「选中的文字中有粗体的，选中段的粗体就开启」。
       所以是 some，不是 every —— 混排选区点一下就是「全部关掉/全部打开」。 */
    b = false; i = false; c = '';
    for (let k = r[0]; k < r[1]; k++) {
      const at = segAt(editSegs, k);
      if (at.b) b = true;
      if (at.i) i = true;
      if (at.c) c = at.c;
    }
    segMode = { b, i, c };
  }
  segB.classList.toggle('on', b);
  segI.classList.toggle('on', i);
  segC.classList.toggle('on', !!c);
  segB.setAttribute('aria-pressed', b ? 'true' : 'false');
  segI.setAttribute('aria-pressed', i ? 'true' : 'false');
  segC.setAttribute('aria-pressed', c ? 'true' : 'false');
  if (segColor && c && /^#[0-9a-f]{6}$/i.test(c)) segColor.value = c;
}

function bindSegOps(): void {
  const ta = $('textEdit') as HTMLTextAreaElement | null;
  if (!ta) return;
  const segB = $('anSegB');
  const segI = $('anSegI');
  const segC = $('anSegC');
  const segColor = $('anSegColor') as HTMLInputElement | null;
  const apply = (attr: { b?: boolean; c?: string; i?: boolean }): void => {
    const r = segRangeNow();
    if (!r) { showToast('先双击文字进编辑，再选中要变的那几个字', 2600); return; }
    /* 有选区：改选中的字；没有选区：只改「接下来输入」的开关。
       两种都先更新 segMode，用户接着打字能延续同一状态。 */
    if (attr.b !== undefined) segMode.b = attr.b;
    if (attr.i !== undefined) segMode.i = attr.i;
    if (attr.c !== undefined) segMode.c = attr.c;
    if (r[1] > r[0]) {
      editSegs = setSegAttr(editSegs, r[0], r[1], attr);
      const what = attr.c !== undefined ? '颜色' : attr.i !== undefined ? '倾斜' : '字重';
      showToast(`已改选中 ${r[1] - r[0]} 个字的${what}`, 1600);
      /* 保持选区：设回去，用户还能接着点另一个按钮 */
      try { ta.setSelectionRange(r[0], r[1]); } catch { /* 失焦瞬间选区可能被清空，忽略 */ }
      segSavedSel = [r[0], r[1]];
    } else {
      showToast(attr.c !== undefined
        ? (segMode.c ? '新输入的文字将使用这个颜色' : '新输入的文字恢复默认颜色')
        : (attr.b !== undefined
          ? (segMode.b ? '新输入的文字将加粗' : '新输入的文字不再加粗')
          : (segMode.i ? '新输入的文字将倾斜' : '新输入的文字不再倾斜')), 1600);
    }
    /* 2026-12-09：画布立刻重画 —— 编辑态按 seg 分段渲染（粗体/斜体/颜色都看得见）。 */
    draw();
    refreshSegButtons();
  };
  for (const el of [segB, segI, segC]) {
    if (!el) continue;
    el.addEventListener('mousedown', (e) => {
      const a = ta.selectionStart ?? 0;
      const b = ta.selectionEnd ?? 0;
      segSavedSel = b > a ? [a, b] : null;
      /* 按钮不抢焦点：焦点一丢，textarea 的原生选区就没了，apply 时找不到范围 */
      e.preventDefault();
    });
  }
  if (segB) {
    segB.addEventListener('click', () => {
      apply({ b: !segMode.b });
    });
  }
  if (segI) {
    segI.addEventListener('click', () => {
      apply({ i: !segMode.i });
    });
  }
  if (segC && segColor) {
    segC.addEventListener('click', () => {
      apply({ c: segMode.c ? '' : (segColor.value || '#e04a2f').toLowerCase() });
    });
  }
  if (segColor) {
    /* 不能在 mousedown 上 preventDefault —— 那一下正是浏览器打开原生取色器的入口，
       拦掉之后颜色输入框根本不弹，用户看到的就是「点色没反应」。改成只记选区。 */
    segColor.addEventListener('mousedown', () => {
      const a = ta.selectionStart ?? 0;
      const b = ta.selectionEnd ?? 0;
      segSavedSel = b > a ? [a, b] : null;
    });
    segColor.addEventListener('change', () => {
      apply({ c: segColor.value.toLowerCase() });
    });
  }
  /* Ctrl+B / Ctrl+I：textarea 里也认（外面全局键位表不处理输入框内的组合键） */
  ta.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    if ((k === 'b' || k === 'i') && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      e.stopPropagation();
      if (k === 'b' && segB) segB.click();
      if (k === 'i' && segI) segI.click();
    }
  });
}

/** 别处（裁剪/旋转/拉平/透视/换图）要动文档时调它：先收起标注面板 */
function flushAnnot(): void {
  if (editTarget) closeTextEditor(true);
  if (an.active()) exitAnnot();
}

/** 标注面板的事件绑定。控件少，就不单开一个 buildPanel 了 */
function bindAnnotPanel(): void {
  /** 多选时当前编辑类型；单选取 undefined，保持旧行为（只改主选中） */
  const batchKind = (): AnnoKind | undefined => {
    const st = an.state();
    return st.selCount > 1 ? (anEditKind || st.selKind || st.tool) : undefined;
  };
  const stylePatch = (p: Partial<AnnoStyle>): void => {
    an.setStyle(p, batchKind());
  };
  const textPatch = (p: Parameters<typeof an.setTextStyle>[0]): void => {
    const st = an.state();
    an.setTextStyle(p, st.selCount > 1 ? 'text' : undefined);
  };
  /** 滑杆/取色盘的一次手势只落一条撤销：pointerdown/keydown begin，松手/change 结束 */
  const txRange = (el: HTMLInputElement | null): void => {
    if (!el) return;
    el.addEventListener('pointerdown', () => an.beginStyleTx());
    el.addEventListener('keydown', (e) => {
      if (/^(Arrow|Home|End|PageUp|PageDown)/.test(e.key)) an.beginStyleTx();
    });
    const end = (): void => an.endStyleTx();
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('keyup', end);
    el.addEventListener('change', end);
    el.addEventListener('blur', end);
  };
  document.querySelectorAll<HTMLElement>('#anTools button').forEach((b) => {
    b.addEventListener('click', () => {
      const k = b.dataset.kind as AnnoKind | undefined;
      if (!k) return;
      /* 多选：工具按钮先改「当前编辑类型」，再换下一次绘制工具；
         单选取 null（面板仍按选中对象的类型显示，旧行为不变）。 */
      if (an.state().selCount > 1) anEditKind = k;
      an.setTool(k);
    });
  });
  document.querySelectorAll<HTMLElement>('#anSw .sw').forEach((el) => {
    el.addEventListener('click', () => stylePatch({ color: (el.dataset.color || '#ff3b30').toLowerCase() }));
  });
  const pick = $('anColorPick') as HTMLInputElement | null;
  if (pick) {
    // input 事件跟着拖色盘实时改（预览），change 才是「定下来」——
    // 选中有对象时由 setStyle 入历史；一次取色手势只算一步。
    pick.addEventListener('pointerdown', () => an.beginStyleTx());
    pick.addEventListener('input', () => stylePatch({ color: pick.value.toLowerCase() }));
    pick.addEventListener('change', () => {
      stylePatch({ color: pick.value.toLowerCase() });
      an.endStyleTx();
    });
    pick.addEventListener('blur', () => an.endStyleTx());
  }
  const w = $('anWidth') as HTMLInputElement | null;
  if (w) {
    txRange(w);
    w.addEventListener('input', () => stylePatch({ width: parseFloat(w.value) }));
  }
  const a = $('anAlpha') as HTMLInputElement | null;
  if (a) {
    txRange(a);
    a.addEventListener('input', () => stylePatch({ alpha: parseFloat(a.value) }));
  }
  const f = $('anFill') as HTMLInputElement | null;
  if (f) f.addEventListener('change', () => stylePatch({ fill: f.checked }));
  /* 马赛克的「格子」和高亮的「透明度/圆角」都写回同一份 style：
     格子 = width × 1.5（渲染层 cellOf 的同一公式），圆角 = width / 2（radiusOf 的同一公式）。
     不在 setStyle 里另开字段 —— 场景格式与导出都只认 style.width / style.alpha。 */
  const cell = $('anCell') as HTMLInputElement | null;
  if (cell) {
    txRange(cell);
    cell.addEventListener('input', () => stylePatch({ width: parseFloat(cell.value) / 1.5 }));
  }
  const hia = $('anHiAlpha') as HTMLInputElement | null;
  if (hia) {
    txRange(hia);
    hia.addEventListener('input', () => stylePatch({ alpha: parseFloat(hia.value) }));
  }
  const hir = $('anHiRadius') as HTMLInputElement | null;
  if (hir) {
    txRange(hir);
    hir.addEventListener('input', () => stylePatch({ width: parseFloat(hir.value) * 2 }));
  }

  /* ---- 文字选项 ---- */
  const fp = $('anFont') as HTMLInputElement | null;
  if (fp) {
    txRange(fp);
    fp.addEventListener('input', () => {
      textPatch({ px: parseFloat(fp.value) });
      restyleEditor({ focus: true });
    });
  }
  document.querySelectorAll<HTMLElement>('#anAlign button').forEach((b) => {
    b.addEventListener('click', () => {
      const a = b.dataset.align;
      if (a === 'left' || a === 'center' || a === 'right') {
        textPatch({ align: a });
        restyleEditor();
      }
    });
  });
  const mw = $('anMaxW') as HTMLInputElement | null;
  if (mw) {
    txRange(mw);
    mw.addEventListener('input', () => {
      textPatch({ maxW: parseFloat(mw.value) });
      restyleEditor({ focus: true });
    });
  }
  /* 字体 / 行距 / 字距（2026-12-09）。改完都要 restyleEditor：
     编辑中时盒子的字号/行高/字体跟着变，光标才不会漂。 */
  const ff = $('anFontFam') as HTMLSelectElement | null;
  if (ff) ff.addEventListener('change', () => {
    textPatch({ font: ff.value });
    restyleEditor();
  });
  const lhR = $('anLh') as HTMLInputElement | null;
  if (lhR) {
    txRange(lhR);
    lhR.addEventListener('input', () => {
      const v = parseFloat(lhR.value);
      textPatch({ lhMul: v });
      const lhv = $('anLhVal');
      if (lhv) lhv.textContent = v.toFixed(2);
      restyleEditor({ focus: true });
    });
  }
  const lsR = $('anLs') as HTMLInputElement | null;
  if (lsR) {
    txRange(lsR);
    lsR.addEventListener('input', () => {
      const v = parseFloat(lsR.value);
      textPatch({ ls: v });
      const lsv = $('anLsVal');
      if (lsv) lsv.textContent = String(Math.round(v));
      restyleEditor({ focus: true });
    });
  }
  const swRange = $('anStrokeW') as HTMLInputElement | null;
  if (swRange) {
    txRange(swRange);
    swRange.addEventListener('input', () => {
      const v = parseFloat(swRange.value);
      // 描边宽度 0 = 关；>0 时用色板里选的颜色（默认黑）——一次改动把两件事都定下来
      textPatch(v > 0 ? { strokeW: v, stroke: ($('anStroke') as HTMLInputElement).value.toLowerCase() } : { strokeW: 0 });
    });
  }
  const sc = $('anStroke') as HTMLInputElement | null;
  if (sc) {
    sc.addEventListener('pointerdown', () => an.beginStyleTx());
    sc.addEventListener('input', () => textPatch({ stroke: sc.value.toLowerCase() }));
    sc.addEventListener('change', () => { textPatch({ stroke: sc.value.toLowerCase() }); an.endStyleTx(); });
    sc.addEventListener('blur', () => an.endStyleTx());
  }
  const bgOn = $('anBgOn') as HTMLInputElement | null;
  if (bgOn) {
    bgOn.addEventListener('change', () => {
      textPatch({ bg: bgOn.checked ? ($('anBg') as HTMLInputElement).value.toLowerCase() : '' });
    });
  }
  const bgc = $('anBg') as HTMLInputElement | null;
  if (bgc) {
    bgc.addEventListener('pointerdown', () => an.beginStyleTx());
    bgc.addEventListener('input', () => {
      if (bgOn && bgOn.checked) textPatch({ bg: bgc.value.toLowerCase() });
    });
    bgc.addEventListener('change', () => {
      if (bgOn && bgOn.checked) textPatch({ bg: bgc.value.toLowerCase() });
      an.endStyleTx();
    });
    bgc.addEventListener('blur', () => an.endStyleTx());
  }

  /* 层级四颗按钮已撤（R2-D1）：它们的效果只有在「两个以上图元」时才看得见，
     而面板上没有任何提示说明这件事 —— 用户点十次有九次是「没选中东西」，
     报上来就是「点了无效」。快捷键（Ctrl+] / Ctrl+[）保留，zOp 本身没动。 */
  /* 分组（P1-22 第二轮）。成组/解组按了没反应时给一句 toast：
     「成组」要求至少两个选中，用户不知道这一点会以为按钮坏了。 */
  const gp = $('anGroup');
  if (gp) {
    gp.addEventListener('click', () => {
      if (!an.group()) showToast('先选中至少两个图元：按住 Shift 点第二个（同一组里的点一个就够）', 2800);
    });
  }
  const ug = $('anUngroup');
  if (ug) {
    ug.addEventListener('click', () => {
      if (!an.ungroup()) showToast('当前选中的不在组里', 2000);
    });
  }
  /* 「吸附」开关已撤（R2-D7）：位置不再被改，改成拖动时画辅助线。
     没有开关可点，所以这一块也没了 —— 辅助线一直在。 */
  $('anDup').addEventListener('click', () => { if (!an.duplicate()) showToast('先选中一个图元再再制', 2000); });
  $('anCutAn').addEventListener('click', () => {
    if (an.cut()) showToast('已剪切图元（Ctrl+V 粘贴）', 1800);
    else showToast('先选中一个图元再剪切', 2000);
  });
  $('anPasteAn').addEventListener('click', () => {
    if (!an.paste()) showToast('剪贴板里还没有图元', 2000);
  });
  $('anDel').addEventListener('click', () => { an.removeSel(); });
  $('anClear').addEventListener('click', () => { an.clear(); });
  /* 底部「完成」已撤（R2-D11）：标题栏那颗（data-done="anApply"）是同一个动作，
     绑定在通用的 .cpdone 委托上，这里不再重复绑。 */
}

/**
 * 把透视结果换成文档位图。与 bakeRotate 同一套收尾：
 * 旧位图进撤销槽、push 几何 op、换 cur/srcW/srcH、重新 fit。
 *
 * op 里带的是 **m（源→输出 的 3×3）**，不是「角度 + 尺寸」那种可以由主进程重算的东西：
 * 透视的矩阵有 8 个自由度，主进程自己从 quad 再算一遍就是第二份几何实现。
 */
async function bakePersp(
  quad: { x: number; y: number }[],
  out: Size,
  m: number[],
  meta: { path: string; width: number; height: number },
  canvas: HTMLCanvasElement
): Promise<void> {
  if (!cur) return;
  if (editPath) exitEdit();
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(canvas);
  } catch (e) {
    showToast('透视失败：' + String((e as Error).message || e), 3000);
    return;
  }
  canvas.width = 1;
  canvas.height = 1;

  pushGeoPast();
  /* 透视前如果场景非空，openPersp 已经拒绝了，所以这里一定是空场景；
     仍然带上快照 —— 万一将来放开，撤销也不会丢标注。 */
  const rec: GeoUndoRec = { kind: 'persp', bmp: cur, srcW, srcH, anno: an.scene() };
  geoUndo = rec;

  docOps.push({ kind: 'persp', quad, m, out: { w: out.w, h: out.h } });

  cur = bmp;
  srcW = out.w;
  srcH = out.h;
  if (last) {
    last.srcW = srcW;
    last.srcH = srcH;
    last.bmpW = bmp.width;
    last.bmpH = bmp.height;
  }
  applyFit();
  draw();
  updateZoomLabel();
  updateStatus();
  $('info').textContent = `透视后 ${srcW} × ${srcH} · 预览 ${bmp.width}×${bmp.height}`;
  void meta;
}

/** 打开透视。旋转的 pending 角度要先烘进位图 —— 否则四角框画在没转过的图上，坐标对不上 */
async function openPersp(): Promise<void> {
  if (gridMode) { showToast('网格里没有「正在看的这一张」：先点开一张图，再透视矫正', 2600); return; }
  /* R2 通用 23：从裁剪过来时，框还没应用就先问一句 */
  if (!(await guardLeavingTool('ps'))) return;
  const meta = rotMeta();
  if (!meta) { showToast('先打开一张图片再透视矫正', 2000); return; }
  /* 透视是**投影**变换，标注没法用一个仿射跟着走（裁剪/旋转可以）。
     与其让用户标完一堆之后发现全错位，不如在这里直接挡住并说清怎么办。 */
  if (an.state().count > 0) {
    showToast('透视会重排整幅画面，已画的标注对不上：先清空标注（标注面板的「清空」），或先做透视再标注', 4200);
    return;
  }
  if (crop.state()) exitCrop();
  flushAnnot();
  if (rot.active()) rot.close();
  if (!(await flushRotate())) return;
  const m2 = rotMeta();
  if (!m2) return;
  /* （用户第 8 条）：记下进透视页的几何深度，重置回到这里（含已应用的透视） */
  markPanelBase();
  closeOtherTools('ps');
  ps.open(m2);
  /* 2026-12-09（用户报「视角还在左上角」）：进入透视 = 重新构图，**无条件**按 fit 居中。
     之前只在 mode==='fit' 时做，外加 rAF 兜底；只要 mode 是 free/actual，
     画面就停在左上（实测四角 y=0，图贴着画布顶边）。 */
  if (cur) { applyFit(); draw(); }
  requestAnimationFrame(() => {
    fitCanvas();
    if (cur) { applyFit(); draw(); }
  });
  updateStatus();
}

function exitPersp(): void {
  ps.close();
  updateStatus();
}

function togglePersp(): void {
  if (ps.active()) exitPersp();
  else void openPersp();
}

/** 从透视面板去别的工具：四角没点「完成」就等于没改过 —— 直接丢，不再提示。 */
function flushPersp(): void {
  /* 2026-12-09（用户第 1 条）：未应用的四角调整不算需要保存的操作，关面板/切工具直接丢弃。 */
  if (!ps.active()) return;
  ps.close();
}

/**
 * 把当前旋转烘进预览位图。**只在离开旋转、进入别的像素工具时调用**
 * （现在只有裁剪入口；F5 矫正 / F6 标注接进来时也走这里）。
 *
 * 为什么还需要它：裁剪框的坐标系是文档像素，而画面带着旋转，两者对不上。
 * 进裁剪前烘一次，坐标系就重新一致了。这是整个旋转流程里唯一的预览重采样点 ——
 * 单纯调角度、关面板、再调，都不经过这里。
 *
 * 直角路径把 imageSmoothing 关掉（rotate.ts 的 renderToCanvas）：90° 是像素置换，
 * 开插值会在边界渗色。
 */
async function bakeRotate(t: Transform, opts: { mode: CropMode; ratio: number | null; bg: string }): Promise<boolean> {
  if (!cur || !srcW || !srcH) return false;
  /* 烘之前的文档尺寸：op 里的 rect/out 都要按它算（烘完 srcW/srcH 就变了） */
  const doc: Size = { w: srcW, h: srcH };
  /* 编辑档持有的是原图全分辨率像素；旋转后文档已不是那张原图，先归还 */
  if (editPath) exitEdit();

  let r: { canvas: HTMLCanvasElement; out: Size; bmpOut: Size };
  try {
    r = renderToCanvas(cur, doc, t, opts);
  } catch (e) {
    showToast('旋转失败：' + String((e as Error).message || e), 3000);
    return false;
  }

  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(r.canvas);
  } catch (e) {
    showToast('旋转失败：' + String((e as Error).message || e), 3000);
    return false;
  }
  /* 临时画布压到 1×1：backing store 要等尺寸归零才还（与裁剪同一条实测） */
  r.canvas.width = 1;
  r.canvas.height = 1;

  /* 别在这里 close 旧槽 —— pushGeoPast 会把它留进历史供逐步撤销 */
  /* 标注跟着转：走 applyDocXform（与 paintInto 同一条顺序：镜像 → 旋转 → 平移到输出中心）。
     不这么做的话「先标后转」箭头会留在原地，用户看到的是「标注跟图没关系」。 */
  const annoSnap = an.scene();
  const rotRect = outRect(doc, t.angle, opts.mode, opts.ratio);
  applyDocXform(an.items(), {
    angle: t.angle,
    mirror: t.mirror,
    from: doc,
    to: outSize(doc, normAngle(t.angle)),
    crop: rotRect
  });
  pushGeoPast();
  geoUndo = { kind: 'rotate', bmp: cur, srcW, srcH, anno: annoSnap };

  /* 记一条 op：导出时按它从源文件重放。rect 是**文档坐标**里的内接矩形，
     不是预览位图坐标 —— 导出在全分辨率上执行，和预览位图的缩放无关。 */
  docOps.push({
    kind: 'rotate',
    angle: t.angle,
    mirror: t.mirror,
    rect: outRect(doc, t.angle, opts.mode, opts.ratio),
    out: { w: r.out.w, h: r.out.h },
    /* 这三项只有恢复会读（导出只用 rect/out）。见 DocOp 上 rotate 那条的注释。 */
    mode: opts.mode,
    ratio: opts.ratio,
    bg: opts.bg
  });

  cur = bmp;
  srcW = r.out.w;
  srcH = r.out.h;
  if (last) {
    last.srcW = srcW;
    last.srcH = srcH;
    last.bmpW = bmp.width;
    last.bmpH = bmp.height;
  }
  /* 烘完就清掉角度：像素已经是转过的，再留一份角度会在下一次绘制里转第二遍 */
  rot.reset();
  rot.close();
  applyFit();
  draw();
  updateZoomLabel();
  updateStatus();
  $('info').textContent = `旋转后 ${srcW} × ${srcH} · 预览 ${bmp.width}×${bmp.height}`;
  return true;
}

/**
 * 把未导出的旋转烘进预览。没有 pending 就什么都不做，返回 true。
 *
 * 只有一个调用理由：接下来要做的事**按文档像素坐标**工作（进裁剪、写盘后
 * 让画面与文件一致）。单纯调角度、关面板、再调，都不经过这里。
 */
async function flushRotate(): Promise<boolean> {
  const s = rot.state();
  if (!s || s.identity) return true;
  return bakeRotate({ angle: s.angle, mirror: s.mirror }, { mode: s.mode, ratio: s.ratio, bg: s.bg });
}

/* ---------------- 导出（F10 最小版） ----------------
 *
 * 用户要的是「转了半天，最后能拿到一张转过的图」。F4 把「应用」改成不烘像素之后，
 * 这件事只能由导出来完成：主进程用 sharp 从**源文件**重放整条 op 链，
 * 直角无重采样、任意角只有一次，输出全分辨率。
 *
 * 两条写盘语义，故意不同：
 *   保存（Ctrl+S）    覆盖源文件；成功后几何链清空（文件已是结果，再放一次会转两遍）
 *   另存为（Ctrl+Shift+S）写新文件；当前文档身份不变，几何链保留
 *
 * 覆盖是破坏性的，但有原子写兜底（临时文件 + fsync + rename），
 * 而且用户刚在预览里看过结果 —— 比「只能另存为、原文件永远不动」更符合直觉。
 */
let saving = false;

/** 另存为的默认文件名：`原名-编辑.扩展名`，扩展名决定编码格式 */
function exportNameFor(src: string, wantExt?: string): string {
  const m = /^(.*?)(\.[^./\\]+)?$/.exec(src);
  const base = (m && m[1]) || src;
  /* 给了目标扩展名就用它：导出的格式由面板决定，不是由源文件决定 */
  const ext = wantExt ? (wantExt.startsWith('.') ? wantExt : '.' + wantExt) : ((m && m[2]) || '.png');
  /* 命名模板只服务工作台的批量重命名。导出侧的模板入口（旧「导出文件名模板」弹窗）
     已删，所以「另存为」的默认名恒为 `原名-编辑.扩展名` —— 不再有第二套算名口径。 */
  return `${base}-编辑${ext}`;
}

/** 导出完成之后：把「文件已经是结果」这件事同步到界面 */
function afterSaveInPlace(res: ExportResult): void {
  docOps = [];
  clearGeoHistory();
  if (last && typeof res.size === 'number') last.bytes = res.size;
  /* 缩略图按 mtime 缓存，主进程会失效；渲染层这份 dataURL 也要丢掉，否则胶片条还是旧图 */
  if (last) thumbCache.delete(last.path);
  renderFilm();
  const note = exportNote(res);
  $('info').textContent = `已保存 ${res.width} × ${res.height} · ${fmtMB(res.size || 0)}${note ? ' · ' + note : ''}`;
  if (note) showToast(note, 5600);
  /* /06：几何链已清空，余下的标注/调色就是「文件里的内容」；
     先记成干净基线，再刷状态栏，圆点才会立刻熄灭。 */
  markDocSaved();
  updateStatus();
}

/* ---------------- 慢导出的静态预期（P1-73 / P1-63 裁决） ----------------
 * 用户裁决原文：「只对 >1s 的显示『约 N 秒』，N 取实测中位 ×1.2，不做假进度条」。
 *
 * 两条不能省：
 *   1. timer 只在估算 ≥1s 时才挂 —— 24MP 的 JPG 实测 0.27s，给它挂一个 timer
 *      永远只会在「已经导出完」之后才触发（如果忘了清），那种一闪而过的「约 1 秒」比不显示更糟。
 *   2. 结束必须清 timer。清理点放在每个 finally 里，不放成功分支 ——
 *      失败路径也会让「约 2 秒」留在状态栏上，下次导出一张小图时它还在。
 */
let expPhaseTimer = 0;

/** 目标路径 → 导出格式。BMP/ICO/PDF 也会被认出来，但估算表里没有它们（返回 0 → 不显示） */
function fmtOfDest(dest: string): Fmt {
  return extToFmt((/\.[^./\\]+$/.exec(dest) || [''])[0]) || 'png';
}

function beginExportPhase(w: number, h: number, fmt: Fmt): void {
  window.clearTimeout(expPhaseTimer);
  expPhaseTimer = 0;
  $('phase').textContent = '导出中…';
  const est = exportEstimateSec(w, h, fmt);
  /* est=0 是「没有这把尺」（BMP/ICO/PDF 没有实测）——不显示，不编 */
  if (!(est >= 1)) return;
  expPhaseTimer = window.setTimeout(() => {
    expPhaseTimer = 0;
    $('phase').textContent = `导出中…（约 ${Math.max(1, Math.round(est))} 秒）`;
  }, 1000);
}

function endExportPhase(): void {
  window.clearTimeout(expPhaseTimer);
  expPhaseTimer = 0;
  /* 只清「还在导出中」的那种文案。调用方在 try 里已经写过结果（「已保存」/「已另存为 …」/
     「导出失败」）时不能覆盖 —— finally 在它们之后跑，无脑清会把结果擦掉。
     这一步是 P1-73 第一次跑门禁时抓到的真缺陷：导出完了状态栏还挂着「约 3 秒」。 */
  const el = $('phase');
  if (/^导出中…/.test(el.textContent || '')) el.textContent = '';
}

function fmtMB(bytes: number): string {
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + 'MB';
  return Math.max(1, Math.round(bytes / 1024)) + 'KB';
}

/**
 * 门禁/探针用：直接导出到指定路径，不弹对话框。
 *
 * 与 saveDoc 的区别只有一个：不碰「写回后清链」那套语义 —— 门禁要连存几次到
 * 不同文件、比对像素，清链反而让它没法验「同一条链重放两次结果一致」。
 */
async function saveDocTo(dest: string): Promise<ExportResult | null> {
  if (!last || !cur || !api.exportImage) return { ok: false, error: '没有打开的文档或导出通道' };
  if (!(await flushRotate())) return { ok: false, error: '旋转烘进预览失败' };
  const ops = opsForExport();
  if (!ops.length) return { ok: false, error: '没有需要保存的改动' };
  saving = true;
  beginExportPhase(srcW, srcH, fmtOfDest(dest));
  try {
    return await api.exportImage({
      src: last.path, dest,
      ops,
      expect: { w: srcW, h: srcH },
      bg: '#ffffff', quality: 92
    });
  } catch (e) {
    return { ok: false, error: String((e as Error).message || e) };
  } finally {
    saving = false;
    endExportPhase();
    updateStatus();
  }
}


/**
 * 保存 / 另存为。
 *
 * 失败时**不动**任何状态（几何链还在、撤销还在），用户可以重试或另存为 ——
 * 「导出失败就把编辑清掉」会让一次磁盘写入失败变成一次编辑丢失。
 */
async function saveDoc(as: boolean): Promise<ExportResult | null> {
  if (gridMode) { showToast('网格里没有「正在看的这一张」：先点开一张图再保存', 2600); return null; }
  if (!last || !cur) { showToast('先打开一张图片再保存', 2000); return null; }
  if (saving) { showToast('上一次导出还没结束', 1600); return null; }
  if (!api.exportImage || !api.saveDialog) { showToast('当前壳没有导出通道（请用安装版）', 2600); return null; }

  /* JPG 没有 alpha：旋转留下的透明角要铺一个底色。这里只取用户选过的实色 */
  const rs = rot.state();
  const bg = rs && rs.bg !== 'transparent' ? rs.bg : '#ffffff';

  /* 有未烘的旋转先烘：保存之后「画面上的」和「文件里的」必须是同一张 */
  if (!(await flushRotate())) return null;
  /* 有没有「要写的东西」看**完整链**：标注不是几何 op，但它确实要合成到成品上 */
  const ops = opsForExport();
  if (ops.length === 0) { showToast('没有需要保存的改动', 1800); return null; }

  const src = last.path;
  let dest = src;
  if (as) {
    const ext = (/\.([^./\\]+)$/.exec(src) || [, 'png'])[1].toLowerCase();
    const picked = await api.saveDialog({
      title: '另存为',
      defaultPath: exportNameFor(src),
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }]
    });
    if (!picked) return null;
    dest = picked;
  }

  saving = true;
  beginExportPhase(srcW, srcH, fmtOfDest(dest));
  const t0 = performance.now();
  try {
    const res = await api.exportImage({
      src, dest,
      ops,
      expect: { w: srcW, h: srcH },
      bg, quality: 92,
      /* 保存（dest === src）必须显式允许覆盖：主进程的源文件保护默认拒绝，
         那条闸是给「另存为/导出」用的，不能让它把 Ctrl+S 也拦掉。
         主进程收到 true 会先备份再写，写成功后把备份送进回收站。 */
      allowOverwrite: !as || dest === src
    });
    const wall = Math.round(performance.now() - t0);
    if (!res || !res.ok) {
      const msg = (res && res.error) || '未知错误';
      showToast('导出失败：' + msg, 4200);
      $('phase').textContent = '导出失败';
      return res || null;
    }
    const dims = `${res.width} × ${res.height}`;
    /* 「另存为」时用户完全可能把路径改回原文件（手打同名）。这时语义必须是**保存**：
       不清链的话，下次保存会拿已经转过的文件再转一遍 —— 存一次转一次。 */
    if (!as || dest === src) {
      afterSaveInPlace(res);
      /* 内容已经进文件，恢复快照没有意义了（F11 第三轮）。
         另存为**不**清：源文件没被改动，这份编辑相对源文件仍然是「没保存的」。 */
      void dropRecover();
      showToast(`已保存 ${dims}（覆盖原文件，${wall}ms）`, 3000);
      $('phase').textContent = '已保存';
    } else {
      const name = dest.split(/[\\/]/).pop() || dest;
      showToast(`已另存为 ${name}（${dims}，${wall}ms；原文件未改动）`, 3200);
      $('phase').textContent = `已另存为 ${name}`;
      $('info').textContent = `另存为 ${dims} · ${fmtMB(res.size || 0)}`;
    }
    return res;
  } catch (e) {
    showToast('导出失败：' + String((e as Error).message || e), 4200);
    $('phase').textContent = '导出失败';
    return null;
  } finally {
    saving = false;
    endExportPhase();
  }
}

/**
 * 等一帧，确保 drawImage 的结果真的进了合成器。
 *
 * 必须带超时。窗口被别的窗口完全挡住（或最小化）时 Chromium 会暂停渲染，
 * rAF 就不再回调 —— 实测真 exe 在门禁跑的时候`present` 段出现过 8753ms，
 * 而 read 9ms / decode 105ms 都很正常，也就是「图早就画好了，只是在等一个回不来的帧」。
 * 用户视角这不算慢（他看不见窗口），但首帧统计会被它彻底污染，甚至让 open() 的
 * Promise 一直挂着。500ms 是上限：超过就认为已经上屏，计时按这个上界算（保守）。
 */
function nextFrame(timeout = 500): Promise<void> {
  return new Promise((res) => {
    let done = false;
    const finish = () => { if (!done) { done = true; res(); } };
    requestAnimationFrame(finish);
    setTimeout(finish, timeout);
  });
}

/* ---------------- 缩放/拖拽 ---------------- */

function zoomAt(cx: number, cy: number, factor: number, fast = false): void {
  if (!cur) return;
  /* 旋转态（面板开着或角度未导出）画面固定为「适应窗口」：draw 用结果尺寸自己摆位，
     不读 view 的 scale/tx/ty。这里直接不接缩放，否则状态栏会显示 200% 而画面不动 ——
     标签撒谎比不能缩放更糟。完成（角度归零或导出）后自然恢复。 */
  if (rot.state()) return;
  /* 锚点必须用**缩放前**的 tx/ty。老写法先 clampView() 再算 k，小图区间
     clampView 会把 tx 强制居中，居中后的 tx 被当成锚点基准 —— 指针下的那个点
     在「图刚好还没铺满画布」的那几格跳一下，之后就正常了（T01）。 */
  const before = view.scale;
  const tx0 = view.tx;
  const ty0 = view.ty;
  const minS = Math.min(fitScale(), 1) / 4;
  view.scale = Math.max(minS, Math.min(16, before * factor));
  const k = view.scale / before;
  view.tx = cx - (cx - tx0) * k;
  view.ty = cy - (cy - ty0) * k;
  clampView(false);
  // 从「适应」档滚轮放大时，mode 仍是 'fit'，状态栏会一直写「适应」。
  // 只有**缩放后仍贴着 fit** 才保留 fit；显式 fill/width 也不因为滚轮被降级。
  if (view.mode !== 'fill' && view.mode !== 'width') {
    view.mode = Math.abs(view.scale - fitScale()) < 0.5 ? 'fit' : 'free';
  }
  draw(fast);
  updateZoomLabel();
}

/* 滚轮语义（R3 是「缩放开关」；R9 改成二选一）。
   变量名保持 wheelZoomOn（true = 缩放），因为门禁与探针一直按这个名字读；
   **按钮的选中态反过来表示「切图」**，这是用户拍的口径：
     · 不选中（默认）= 滚轮缩放 —— 与改版前的实际行为一致，升级不改变老习惯；
     · 选中 = 滚轮切换图片。
   两处入口写同一个值：顶栏 #wheel 与设置面板 #pfWheel，
   都走 setWheelZoom() → syncWheelBtn()，存 localStorage。 */
let wheelZoomOn = localStorage.getItem('pv.wheelZoom') !== '0';

/* 开关的两处外观（class + aria）只在这里改：用户点它、门禁/探针用 __pv.wheel.set()
   改它，走的都是这一条路 —— 分两处写迟早出现「class 亮着但 aria 说关着」。
   注意 class 表示的是**切图**（!wheelZoomOn）：按钮亮着 = 滚轮在翻页。 */
function syncWheelBtn(): void {
  const b = $('wheel');
  if (!b) return;
  const flip = !wheelZoomOn;
  b.classList.toggle('on', flip);
  b.setAttribute('aria-pressed', String(flip));
  const cb = $('pfWheel') as HTMLInputElement | null;
  if (cb) cb.checked = wheelZoomOn;
  b.title = flip
    ? '鼠标滚轮：切换图片（点一下改回缩放）'
    : '鼠标滚轮：缩放（点一下改成切换图片）';
}

/** 门禁/探针的接缝：直接设定开关，不走 click。
 *  为什么要它：click 是「取反」，而判据需要「先确保是开」「再确保是关」这种绝对状态；
 *  靠 click 取反就得先读状态再决定点不点，读到的是持久化留下的上一轮状态，
 *  判据会随上一次运行的残留时红时绿。 */
function setWheelZoom(on: boolean): boolean {
  wheelZoomOn = !!on;
  localStorage.setItem('pv.wheelZoom', wheelZoomOn ? '1' : '0');
  syncWheelBtn();
  return wheelZoomOn;
}

function bindInteractions(): void {
  const stage = $('stage');

  /* 第 9 条：编辑面板的所有 range 支持「悬停 + 滚轮」调值。
     逐个绑在 range 自己身上，而不是挂 document：面板的 wheel 监听会
     stopPropagation（面板内只滚面板），挂 document 捕获虽能先跑，但实测
     调色面板的合成 wheel 目标不稳定；绑在元素上最直接，也天然满足
     「离开滑杆就不调节」——指针离开后事件根本不会落到这个 range。 */
  const bindRangeWheel = (el: HTMLInputElement): void => {
    el.addEventListener('wheel', (e) => {
      if (el.disabled || !e.deltaY) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.deltaY < 0) el.stepUp();
      else el.stepDown();
      /* 面板的绑定都听 input；change 一并补上，兼容只监听 change 的旧控件。 */
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, { passive: false });
  };
  for (const el of document.querySelectorAll<HTMLInputElement>(
    '#crop input[type="range"], #rot input[type="range"], #ps input[type="range"], #an input[type="range"], ' +
    '#tn input[type="range"], #sc input[type="range"], #mt input[type="range"], ' +
    '#ex input[type="range"]'
  )) bindRangeWheel(el);

  /* 先把滚轮开关的初始外观与点击接上。写在 stage 的 wheel 监听之前，
     不然首屏滚一下会用的还是默认值（这行本身不阻塞，只是顺序上更清楚）。 */
  syncWheelBtn();
  $('wheel')?.addEventListener('click', () => {
    const on = setWheelZoom(!wheelZoomOn);
    /* 只有一颗按钮表示两种模式，光看边框分不清现在是哪种 —— 点完说一句。
       与「锁定」那颗一致（同一个顶栏里的两个二态开关，反馈语言要一样）。 */
    showToast(on ? '滚轮：缩放（以指针为中心）' : '滚轮：切换图片', 1800);
  });

  /* 滚轮：缩放态（默认）以指针为中心缩放；切图态翻上一张/下一张。
     切图不能「一格一张」—— 触控板一次滑动会连发几十个 wheel，瞬间翻十几张。
     做法是累计 deltaY、够一格才翻一张，翻完有一小段冷却。

     第 1 条（用户：「滚轮切图有点慢，有延迟，显得卡顿」）：
     冷却从 220ms 降到 90ms、阈值从 60 降到 40 —— 原来最快 4.5 张/秒，
     连续滚时会明显「顶手」；现在约 11 张/秒。阈值仍保留，触控板的
     惯性滑动（每次 1–4px）不会因为降阈值就变成一路飞奔。 */
  let wheelAcc = 0;
  let wheelAt = 0;
  let ctrlWheelAt = 0;
  stage.addEventListener('wheel', (e) => {
    if (!cur) return;
    const editing = editingLocked();
    /* Shift+滚轮 = 水平平移（2026-12-09 鼠标方案）。旋转页画面由 fitView 自己摆位，
       没有可平移的 view，直接让给缩放/忽略。 */
    if (e.shiftKey && !e.ctrlKey && !rot.state()) {
      e.preventDefault();
      view.tx -= e.deltaY * dpr() * 1.1;
      if (view.mode === 'fit') view.mode = 'free';
      clampView();
      draw(true);
      return;
    }
    /* Ctrl+滚轮 = 与当前滚轮模式**相反**的那个动作（用户 2026-12-10 #2）：
       滚轮=切图（wheelZoomOn=false）时 Ctrl 变缩放；滚轮=缩放时 Ctrl 变切图。
       编辑态例外 —— 切图会丢当前工具状态，Ctrl 与不按 Ctrl 一样走缩放。
       触控板捏合在 Chromium 里也带 ctrlKey：只在「Ctrl 本该切图」时把小增量 +
       双轴变化认成捏合交回缩放，否则触控板用户就没有捏合缩放了（它们没有中键）。 */
    const zoomByWheel = (ev: WheelEvent): void => {
      const r = cv.getBoundingClientRect();
      const d = dpr();
      const factor = Math.exp(-ev.deltaY * 0.0015);
      if (rot.state() && rot.zoomAt) {
        rot.zoomAt((ev.clientX - r.left) * d, (ev.clientY - r.top) * d, factor);
        refine();
        return;
      }
      zoomAt((ev.clientX - r.left) * d, (ev.clientY - r.top) * d, factor, true);
      refine();
    };
    if (e.ctrlKey && !editing) {
      const pinch = wheelZoomOn && Math.abs(e.deltaY) < 24 && Math.abs(e.deltaX) < 24;
      if (!pinch) {
        e.preventDefault();
        if (!wheelZoomOn) {
          zoomByWheel(e);
          return;
        }
        const now = performance.now();
        if (now - ctrlWheelAt < 140) return;
        ctrlWheelAt = now;
        void goStep(e.deltaY > 0 ? 1 : -1);
        return;
      }
    }
    if (wheelZoomOn || editing) {
      e.preventDefault();
      zoomByWheel(e);
      return;
    }
    /* 切图态：横向滚动（触控板横扫）不参与，否则「左右滑」会被当成翻页。 */
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    e.preventDefault();
    const now = performance.now();
    if (now - wheelAt < 90) return;
    /* deltaMode：0 像素、1 行、2 页。Firefox 与部分鼠标驱动给的是「行」，
       3 行 × 6 = 18 永远够不到 60，必须换算成像素再累计。 */
    const raw = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
    wheelAcc += raw;
    if (Math.abs(wheelAcc) < 40) return;
    const step = wheelAcc > 0 ? 1 : -1;
    wheelAcc = 0;
    wheelAt = now;
    void goStep(step);
  }, { passive: false });

  let drag: { x: number; y: number; tx: number; ty: number; moved: boolean } | null = null;
  /* 右键单击/拖动的统一阈值：4 CSS px。按下只记账，移动过线才进入平移；
     没过线松手就交给 contextmenu 出菜单。 */
  const DRAG_SLOP = 4;
  let rightPan: { x: number; y: number; moved: boolean } | null = null;
  let suppressMenuAt = 0;
  /* 工具按下后指针被 stage 捕获；Chromium 在捕获态下会用捕获元素的 cursor。
     把 #cv 上刚算出的手柄光标同步到 stage，拖动全程就不会退回十字。
     pointerup 里清掉，下一帧 hoverCursor 会重新算。 */
  const captureToolPointer = (e: PointerEvent): void => {
    if (cv.style.cursor) stage.style.cursor = cv.style.cursor;
    stage.setPointerCapture(e.pointerId);
  };
  /* 抠图笔刷的「重活」按帧做。
     指针事件本身只更新那个 DOM 圈（translate3d，合成器能独立跟手）；
     compose + 主画布重绘一帧只跑一次，且总是用最新的指针位置。
     不这么做时，每个 pointermove 都同步合成一次 1279×1706 的蒙版，
     主线程被占住，圈就落后于系统光标。 */
  let matteMoveRaf = 0;
  let matteMovePending: { x: number; y: number } | null = null;
  const cancelMatteMove = (): void => {
    if (matteMoveRaf) {
      cancelAnimationFrame(matteMoveRaf);
      matteMoveRaf = 0;
    }
    matteMovePending = null;
  };
  const flushMatteMove = (): void => {
    if (matteMoveRaf) {
      cancelAnimationFrame(matteMoveRaf);
      matteMoveRaf = 0;
    }
    const p = matteMovePending;
    matteMovePending = null;
    if (!p || !matteCtl?.active()) return;
    const r = cv.getBoundingClientRect();
    const d = dpr();
    matteCtl.move((p.x - r.left) * d, (p.y - r.top) * d);
  };
  const queueMatteMove = (x: number, y: number): void => {
    matteMovePending = { x, y };
    if (matteMoveRaf) return;
    matteMoveRaf = requestAnimationFrame(() => {
      matteMoveRaf = 0;
      flushMatteMove();
    });
  };
  stage.addEventListener('pointerdown', (e) => {
    if (!cur) return;
    /* 胶片条开着时，单击「图片以外」**或图片本身**都收起。
       只认 #stage / #cv 本体，不碰左右翻页热区与画布上的按钮；
       点击图片时继续走后面的拖拽/编辑逻辑，只是先把带子收掉。 */
    if (e.button === 0 && !gridMode && !editingLocked() && !isHidden($('film'))) {
      const target = e.target as HTMLElement | null;
      if (target === stage || target === cv) {
        filmPref = false;
        applyFilm();
      }
    }
    /* 点在透明输入框自己身上 = 交给浏览器做原生定位/拖选。
       不 return 的话事件冒泡到舞台，下面那套「点在框内→caretPositionFromPoint」
       会先把这次按下吃掉，原生选区就建不起来。 */
    if ((e.target as HTMLElement | null)?.id === 'textEdit') return;
    /* 「编辑里拖不动放大的图」——工具态下按下几乎都被工具吃掉（裁剪框要移动、标注要画、
       透视要拖角），画布就没有机会接手。补三条所有工具一致认的通道：
         · 中键拖动
         · 空格 + 左键拖动（Photoshop / 阅读器的通用手势）
         · 右键拖动（2026-12-05：用户点名要这一条，「所有编辑工具都改成右键拖动平移」）
       先于所有工具判断，用户这么做时他就是想挪画面。
       右键在浏览态也先记账：移动 >4px 才平移，没移动仍出文件菜单（2026-12-09）。 */
    const wantPan = e.button === 1 || (e.button === 0 && spaceDown) || e.button === 2;
    if (wantPan) {
      e.preventDefault();
      drag = { x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty, moved: false };
      rightPan = e.button === 2 ? { x: e.clientX, y: e.clientY, moved: false } : null;
      stage.setPointerCapture(e.pointerId);
      return;
    }
    if (e.button !== 0) return;
    /* 文字编辑框开着时，点画布分三种（2026-12-09 二轮）：
       · 点在编辑框范围内 = 想把光标挪过去 —— 移动光标，不退出（4）。
       · 点在框外 = 写完了，**提交但不再吞掉这次点击**（5）：
         以前 `return` 掉了，用户必须先把输入框点掉才能拖别的标注 ——
         现在提交完继续往下走，这一下同时把别的标注选中/开始拖动。
       · 提交后顺手清掉选择（7）：否则「点一下先选中、再点一下才取消」多一步。 */
    let justClosedText = false;
    if (editTarget) {
      const taEl = $('textEdit') as HTMLTextAreaElement | null;
      if (taEl && !taEl.hidden) {
        const r = taEl.getBoundingClientRect();
        const insideTa = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
        /* 可见输入框比 textarea 的墨迹盒四周各多一个 pad（frameBoxOf）。
           点在这个 pad 里也必须继续编辑、把光标放到最近的文字处；否则会先提交，
           再被 hitTest 选中，用户看到的是「框内边缘点一下，输入框没了」。 */
        let insideFrame = false;
        if (!insideTa && cur && srcW) {
          const fb = frameBoxOf(editTarget);
          const k = (view.scale * cur.width) / srcW;
          const d = dpr();
          const cr = cv.getBoundingClientRect();
          const x0 = cr.left + (fb.x * k + view.tx) / d;
          const y0 = cr.top + (fb.y * k + view.ty) / d;
          const fw = (fb.w * k) / d;
          const fh = (fb.h * k) / d;
          insideFrame = e.clientX >= x0 && e.clientX <= x0 + fw && e.clientY >= y0 && e.clientY <= y0 + fh;
        }
        if (insideTa || insideFrame) {
          /* 不让浏览器把焦点按默认行为交给画布：否则这里刚 focus 回去，
             紧接着的默认动作又 blur 一次，延迟的 blur 判断就会把编辑器提交掉。 */
          e.preventDefault();
          taEl.focus({ preventScroll: true });
          /* caretPositionFromPoint 只认 textarea 内部：落在 pad 上时先把坐标夹到
             最近的文字行里，再交给浏览器定位 —— 不另写一套「第几行第几个字」。 */
          const px = Math.min(Math.max(e.clientX, r.left + 1), r.right - 1);
          const py = Math.min(Math.max(e.clientY, r.top + 1), r.bottom - 1);
          const pos = (document as Document & {
            caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
          }).caretPositionFromPoint?.(px, py);
          const o = pos && pos.offsetNode && taEl.contains(pos.offsetNode)
            ? Math.max(0, Math.min(taEl.value.length, pos.offset))
            : taEl.value.length;
          taEl.setSelectionRange(o, o);
          draw();
          return;
        }
      }
      closeTextEditor(true);
      an.select(-1);
      /* 三轮 4：这一下如果落在空白处，是「取消输入」而不是「换个地方再开一个框」。
         命中已有标注时仍照常往下走 —— 用户可以边编辑边直接拖别的标注（二轮 5）。 */
      justClosedText = true;
    }
    /* 抠图态：画笔/魔棒/套索吃掉按下，不能顺手把画布拖走 */
    if (matteCtl?.active()) {
      /* AI 算的过程中不接受落笔：adopt 一装，这几笔就白画了（用户第 3 条） */
      if (aiComputing) return;
      matteRing(e.clientX, e.clientY);
      const r = cv.getBoundingClientRect();
      const d = dpr();
      /* 新的一笔开始：丢掉上一笔还没跑的那一帧，避免把旧坐标画到新笔画上。 */
      cancelMatteMove();
      if (matteCtl.down((e.clientX - r.left) * d, (e.clientY - r.top) * d, e.altKey)) {
        captureToolPointer(e);
        syncMattePanel();
        return;
      }
    }
    /* 标注态优先于一切：画图元不能顺便把画布拖走（那样每画一笔图就跟着跑） */
    if (an.active()) {
      const r = cv.getBoundingClientRect();
      const d = dpr();
      /* shiftKey 传进去：Shift+单击 = 加选/减选（P1-22 第二轮的多选入口）
         justClosedText 传进去：刚关闭输入框的这一下，点空白只取消、不开新框（三轮 4） */
      if (an.down((e.clientX - r.left) * d, (e.clientY - r.top) * d, e.shiftKey, justClosedText)) {
        captureToolPointer(e);
        return;
      }
    }
    /* 裁剪态优先：框上的按下不能变成「拖动画布」，否则一拖框整张图就跟着跑 */
    if (crop.state()) {
      const r = cv.getBoundingClientRect();
      const d = dpr();
      if (crop.pointerDown((e.clientX - r.left) * d, (e.clientY - r.top) * d,
        { alt: e.altKey, shift: e.shiftKey })) {
        captureToolPointer(e);
        return;
      }
    }
    /* 旋转态：按下就开始画参考线（拉直，原 F5 拉平的交互）。
       参考线在**屏幕空间**（设备像素），图跟着角度转 —— 反过来（线跟着图转）
       会让线在拖动过程中离指针越来越远。
       平移在旋转态下用空格/中键，和所有工具同一条通道。 */
    if (rot.active()) {
      const r = cv.getBoundingClientRect();
      const d = dpr();
      if (rot.dragStart({ x: (e.clientX - r.left) * d, y: (e.clientY - r.top) * d })) {
        captureToolPointer(e);
        return;
      }
    }
    /* 透视态：按在角上就拖那个角，按在空白处才落到下面的画布平移 ——
       否则用户想拖着画面找参照物就找不到了。 */
    if (ps.active()) {
      const r = cv.getBoundingClientRect();
      const d = dpr();
      if (ps.dragStart((e.clientX - r.left) * d, (e.clientY - r.top) * d)) {
        captureToolPointer(e);
        draw();
        return;
      }
    }
    drag = { x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty, moved: false };
    /* （2026-12-11 用户）：浏览态左键一按下就是「抓住」，
       不能等移动 4px 才换成手形 —— 用户点下去时就得看到反馈。 */
    stage.classList.add('dragging');
    stage.setPointerCapture(e.pointerId);
  });
  /* 若运行环境支持 pointerrawupdate（比 pointermove 更早、更密），圈先在这里跟一次；
     本机 Electron 43 / Chromium 150 实测 `'onpointerrawupdate' in window === false`，
     所以真正兜底的是下面的 pointermove，以及半径 ≤48 时把圈直接画进系统 cursor 图。 */
  const rawRingMove = (e: PointerEvent): void => {
    if (matteCtl?.active()) matteRing(e.clientX, e.clientY);
  };
  (stage as EventTarget).addEventListener('pointerrawupdate', rawRingMove as EventListener, { passive: true, capture: true });
  stage.addEventListener('pointermove', (e) => {
    /* 笔刷圈最先更新：它跟指针走，和哪个工具接手这次 move 无关 */
    if (matteCtl?.active()) matteRing(e.clientX, e.clientY);
    /* 右键拖动平移优先于一切工具：这时候右键已经表达了「挪画面」，
       再让工具去响应 hover（裁剪框光标、透视手柄点亮）只会让人以为拖错了东西。
       4px 起判：没到阈值就原地不动，松手交给 contextmenu 出菜单。 */
    if (rightPan && drag) {
      if (!rightPan.moved) {
        if (Math.hypot(e.clientX - rightPan.x, e.clientY - rightPan.y) < DRAG_SLOP) return;
        rightPan.moved = true;
        drag.moved = true;
        stage.classList.add('dragging');
      }
      const dd = dpr();
      view.tx = drag.tx + (e.clientX - drag.x) * dd;
      view.ty = drag.ty + (e.clientY - drag.y) * dd;
      /* 手动挪过就不再是「适应窗口」：否则状态栏还写 fit，下一次 resize 会把画面弹回 */
      view.mode = 'free';
      /* 拖动中不夹（B2/B3）：夹一次就会跟手停住，用户以为图卡了。
         边界交给松手时的 settleView()。 */
      draw(true);
      return;
    }
    if (matteCtl?.active()) {
      /* 圈已经在上面用 pointermove 的原始坐标同步走了；这里只把画笔/套索的
         蒙版更新排到下一帧，别让一次移动里的重合成拖住圈。 */
      queueMatteMove(e.clientX, e.clientY);
      return;
    }
    if (an.active()) {
      const r = cv.getBoundingClientRect();
      const d = dpr();
      an.move((e.clientX - r.left) * d, (e.clientY - r.top) * d);
      return;
    }
    if (crop.state()) {
      const r = cv.getBoundingClientRect();
      const d = dpr();
      crop.pointerMove((e.clientX - r.left) * d, (e.clientY - r.top) * d,
        { alt: e.altKey, shift: e.shiftKey });
      return;
    }
    if (rot.dragging()) {
      const r = cv.getBoundingClientRect();
      const d = dpr();
      rot.dragMove({ x: (e.clientX - r.left) * d, y: (e.clientY - r.top) * d });
      return;
    }
    if (ps.active()) {
      const r = cv.getBoundingClientRect();
      const d = dpr();
      const sx = (e.clientX - r.left) * d;
      const sy = (e.clientY - r.top) * d;
      if (ps.dragging()) { ps.dragMove(sx, sy); return; }
      /* 悬停只为了让手柄在指针靠近时变亮；没变化就不重画（否则每次 move 都全屏重绘） */
      if (ps.hover(sx, sy)) draw(true);
      return;
    }
    if (!drag) return;
    if (!drag.moved) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < DRAG_SLOP) return;
      drag.moved = true;
      stage.classList.add('dragging');
    }
    const d = dpr();
    view.tx = drag.tx + (e.clientX - drag.x) * d;
    view.ty = drag.ty + (e.clientY - drag.y) * d;
    view.mode = 'free';
    /* 同上：拖动过程完全跟手，松手才软收敛 */
    draw(true);
  });
  const endDrag = (e: PointerEvent) => {
    /* 工具捕获期间同步到 stage 的临时光标到此结束；下一帧 hoverCursor 会按新位置重算。 */
    stage.style.cursor = '';
    /* 右键平移收尾（通用 18/22）：拖动过就压住紧接着那次 contextmenu
       （Windows 上它在 mouseup 之后派发），没拖动过就放行 —— 那是用户真的要菜单。
       这里必须**先**返回：下面的 an.up()/crop.pointerUp() 是给工具收尾用的，
       而这一轮右键从头到尾没让任何工具接手。 */
    if (rightPan) {
      if (rightPan.moved) suppressMenuAt = Date.now() + 500;
      const moved = rightPan.moved;
      rightPan = null;
      if (drag) {
        drag = null;
        stage.classList.remove('dragging');
        try { stage.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }
        /* 只处理过阈值的那次：单击右键不该让画面回弹/重绘。 */
        if (moved) { settleView(); draw(false); }
      }
      return;
    }
    if (matteCtl?.active()) { flushMatteMove(); matteCtl.up(); syncMattePanel(); }
    if (an.active()) an.up();
    if (crop.state()) crop.pointerUp();
    if (rot.dragging()) rot.dragEnd();
    if (ps.active()) ps.dragEnd();
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    stage.classList.remove('dragging');
    try { stage.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }
    if (!moved) return;
    settleView();
    // 松手补一帧高质量：拖动时为了跟手牺牲了重采样质量
    draw(false);
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);
  /* 指针离开画布时把手柄光标收掉：不然一个 resize 光标会挂在工具栏上 */
  stage.addEventListener('pointerleave', () => { crop.pointerLeave(); hideMatteRing(); });

  stage.addEventListener('dblclick', (e) => {
    if (!cur) return;
    /* 标注态：双击一条文字 = 进编辑（R2-D10）。
       **不管有没有命中都要吃掉** —— 掉到下面的「切 1:1 / 适应窗口」会让画面
       跳一下，用户刚瞄好的那个字跑到别处去了，编辑框也会跟着错位。 */
    if (an.active()) {
      const r = cv.getBoundingClientRect();
      const d = dpr();
      an.dblclick((e.clientX - r.left) * d, (e.clientY - r.top) * d);
      return;
    }
    /* 裁剪态：双击裁剪框 = 进入任意形状 / 在边线加点。
       必须**先**吃掉这次双击 —— 否则用户想加个手柄，画面顺手切成 1:1 或适合窗口，
       框整体跳一下，刚瞄准的那个点就跑到别处去了。 */
    if (crop.state()) {
      const r = cv.getBoundingClientRect();
      const d = dpr();
      /* 结果只决定「这次双击有没有落在手柄上」，舞台一律吞掉：
         用户第 5 条——双击裁剪框边缘是要加手柄，不能顺手把画面切全屏。 */
      crop.dblclick((e.clientX - r.left) * d, (e.clientY - r.top) * d);
      e.preventDefault();
      return;
    }
    /* 抠图套索：双击 = 闭合。
       注意第二下 down 已经加过一个顶点了（双击 = 两次 down），所以这里只做闭合。
       必须吃掉这次双击：否则用户在图上双击闭合套索，画面顺手切成 1:1 或适合窗口，
       而闭合用的是**文档坐标**，缩放不会改变形状 —— 但画面跳一下会让人以为点错了。 */
    if (matteCtl?.active() && matteCtl.lassoPending() >= 3) {
      e.preventDefault();
      matteCtl.lassoClose();
      syncMattePanel();
      updateStatus();
      return;
    }
    /* 编辑态双击一律由工具优先；工具没处理就吞掉，不落到全屏。
       旋转/透视/调色/扫描/抠图没有自己的双击动作，双击空白不应把画面全屏。 */
    if (editingLocked()) { e.preventDefault(); return; }
    /* 第 10 条（用户）：双击 = 全屏的进入 / 退出。
       以前这里是「双击在 1:1 与适应窗口之间切」—— 那件事顶栏有 #z100 / #zfit
       两颗专用按钮，而全屏只有 F11（键位表里藏着）。用户要的是「双击一下就
       满屏看」这个最直觉的手势。两个工具的 dblclick（标注进编辑、裁剪加点、
       套索闭合）在上面已经各自 return，不会被这条抢走。 */
    void toggleFs();
  });

  /* 右键菜单：画布上按「当前这张」，胶片格上按「那一格」。
     不给整个窗口挂 contextmenu：Electron 默认没有右键菜单，
     工具栏/状态栏右键什么都不弹是正常行为，抢过来只会多一层意外。 */
  stage.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    /* 刚用右键拖过画面：这一次右键是「平移」不是「要菜单」（通用 18/22）。
       suppressMenuAt 由 pointerup 写入，只有拖动过才有值。 */
    if (Date.now() < suppressMenuAt) return;
    /* D2：套索点了一半时右键 = 退回一个点。
       以前这里一次清空整圈，用户描了半天一下子全没了；右键只该退一步。
       退到没有点时，套索本身结束（matte.lassoBack 已处理），再右键才出菜单。 */
    if (matteCtl?.active() && matteCtl.lassoPending() > 0) {
      matteCtl.lassoBack();
      syncMattePanel();
      draw();
      updateStatus();
      return;
    }
    /* D-2（2026-12-07 复核）：编辑态不给文件菜单。
       这份菜单第 6 项就是「删除到回收站」—— 裁剪框拖到一半时误触右键、再顺手点一下，
       文件直接进回收站，而且画面上看不出发生了什么（菜单和裁剪毫无关系）。
       「少一个菜单」是可接受的，「多一个能删文件的入口」不是。
       退出编辑（完成 / ×）之后右键照常。 */
    /* ---- 编辑态右键菜单----
       每套都是用户给的三段：动作 / 保存 / 撤销·放弃。
       动作一律是「点面板上那颗按钮」的别名 —— 菜单不另写一份语义，
       禁用态也跟面板走（btn.disabled 时 .click() 不触发，正好等于禁用）。
       「放弃更改」必须先 askConfirm：它会丢掉这个工具里的全部改动，
       面板的 ×/Esc 走的就是确认框，右键不能成为绕过它的后门。 */
    const discard = (name: string): void => {
      void (async () => {
        const ok = await askConfirm({
          title: '放弃更改',
          msg: `放弃${name}里还没保存的改动？`,
          hint: '会回到打开这张图时的样子，所有工具里的修改都会丢掉。',
          okText: '放弃更改'
        });
        if (!ok) return;
        /* （用户第 8 条）：放弃更改 = **丢掉所有修改，回到原始状态**。
           以前只走 cancelTool（各面板自己退一步），别处工具的修改还留在文档里；
           现在直接重载磁盘版本，和 × 里的「放弃修改」同一条路。 */
        const p = last?.path || '';
        closeEditPanels();
        if (p) await open(p, { keepView: true });
        updateStatus();
        showToast(`已放弃${name}的全部更改`, 1800);
      })();
    };
    if (an.active()) {
      /* 右键直接命中图元时先选中它，避免“菜单弹了但操作的是上一个选中项”。 */
      const rr = cv.getBoundingClientRect();
      const dd = dpr();
      const kk = cur && srcW ? (view.scale * cur.width) / srcW : view.scale;
      const p = {
        x: ((e.clientX - rr.left) * dd - view.tx) / kk,
        y: ((e.clientY - rr.top) * dd - view.ty) / kk
      };
      const hit = an.hit(p.x, p.y);
      if (hit >= 0) an.select(hit);
      const st = an.state();
      const hasSel = st.sel >= 0;
      const items: MenuEntry[] = [];
      /* 有剪切板时在横排上方给「粘贴」—— 用户要的就是资源管理器那种：
         剪切/复制过东西，右键第一行先给粘贴；没剪切板时它不占位置。 */
      if (an.hasClip()) items.push({ label: '粘贴', act: () => { an.paste(p); syncAnnotPanel(); } });
      /* 横排四个（用户指定顺序：再制 / 剪切 / 删除 / 清空）。
         剪切 = 复制 + 删原件：annot 没有 cutSel，两个方法各自进历史，拼起来等价。 */
      items.push({
        row: [
          { label: '再制', icon: 'dup', act: () => { an.duplicate(); syncAnnotPanel(); }, disabled: !hasSel },
          { label: '剪切', icon: 'cut', act: () => { an.copySel(); an.removeSel(); syncAnnotPanel(); showToast('已剪切图元', 1200); }, disabled: !hasSel },
          { label: '删除', icon: 'trash', act: () => { an.removeSel(); syncAnnotPanel(); }, disabled: !hasSel },
          { label: '清空', icon: 'clear', act: () => { an.clear(); syncAnnotPanel(); }, disabled: st.count === 0 }
        ]
      });
      /* （用户第 9 条）竖向顺序：撤销 / 成组、解组 / 保存、另存为 / 放弃修改 */
      items.push({ sep: true });
      items.push(
        { label: '撤销', act: () => { void doUndo(); syncAnnotPanel(); }, disabled: !canUndoAny() },
        { label: '全选', act: () => { an.selectAll(); syncAnnotPanel(); }, disabled: st.count === 0 }
      );
      items.push({ sep: true });
      items.push(
        /* 成组要至少两个；解组要选中项带 gid（多选时也算可能有组） */
        { label: '成组', act: () => { an.group(); syncAnnotPanel(); }, disabled: st.selCount < 2 },
        { label: '解组', act: () => { an.ungroup(); syncAnnotPanel(); }, disabled: !st.gid && st.selCount < 2 }
      );
      items.push({ sep: true });
      items.push(
        { label: '保存', act: () => { void completePanel('anApply', 'save'); } },
        { label: '另存为…', act: () => { void completePanel('anApply', 'as'); } }
      );
      items.push({ sep: true });
      items.push(
        { label: '放弃更改', act: () => discard('标注') }
      );
      renderMenu(items, e.clientX, e.clientY);
      return;
    }
    /* editingLocked() 里调色那一项是 toneOn()（参数非中性），刚进面板时还是中性，
       右键会漏给文件菜单。用户 #8 要的是「调色态右键有调色菜单」，所以这里
       额外认一次面板可见 —— 只影响右键，不动 editingLocked 对光标/Esc 的口径。 */
    if (editingLocked() || !isHidden($('tn'))) {
      /* 编辑态右键：工具自己的菜单（不给文件菜单，避免「删除到回收站」误触） */
      /* （用户第 9 条）：没有操作环境就置灰。先回答两个问题：
         「当前停留的这页有没有改过」「有没有可撤销的一步」。 */
      const dirtyNow = (): boolean => {
        /* （用户第 5 条）：应用之后再点重置也是**有意义的** —— 它要把这一步退掉。
           以前只看「框是不是全幅 / 四角是不是归位 / 角度是不是 0」，应用一完参数就回默认，
           重置立刻变灰，用户以为功能坏了。现在再加上「本功能页有没有几何历史」。 */
        const hist = geoDepth() > panelBase;
        if (rot.active()) { const s = rot.state(); return hist || (!!s && !s.identity); }
        if (crop.state()) { const s = crop.state()!; return hist || !s.full || !!s.out || !!s.poly; }
        if (ps.active()) { const s = ps.state(); return hist || (!!s && !s.identity); }
        if (!isHidden($('tn'))) return toneOn();
        if (scanCtl?.active()) {
          /* 扫描件打开就套着「文档」预设（mode=bw/white=55/contrast=45），
             重置 = 回到那个预设，**始终有环境**，不置灰。 */
          return true;
        }
        if (matteCtl?.active()) return matteCtl.engaged();
        return false;
      };
      const undoable = (): boolean => canUndoAny();
      const items: MenuEntry[] = [];
      if (crop.state() || rot.active()) {
        const rotOn = ctRotOn();
        if (rotOn) {
          /* 旋转（用户第 7/9 条）：没有「应用」—— 旋转直接生效，只由重置/保存/放弃控制 */
          items.push(
            { label: '重置', disabled: !dirtyNow(), act: () => { ($('rotReset') as HTMLButtonElement).click(); } },
            { label: '撤销', disabled: !undoable(), act: () => { void doUndo(); } },
            { sep: true },
            { label: '保存', act: () => { void completePanel('ctApply', 'save'); } },
            { label: '另存为…', act: () => { void completePanel('ctApply', 'as'); } },
            { sep: true },
            { label: '放弃更改', act: () => discard('旋转') }
          );
        } else {
          items.push(
            { label: '应用', act: () => { ($('cropApply') as HTMLButtonElement).click(); } },
            { sep: true },
            { label: '重置', disabled: !dirtyNow(), act: () => { ($('cropReset') as HTMLButtonElement).click(); } },
            { label: '撤销', disabled: !undoable(), act: () => { void doUndo(); } },
            { sep: true },
            { label: '保存', act: () => { void completePanel('ctApply', 'save'); } },
            { label: '另存为…', act: () => { void completePanel('ctApply', 'as'); } },
            { sep: true },
            { label: '放弃更改', act: () => discard('裁剪') }
          );
        }
      } else if (ps.active()) {
        items.push(
          { label: '应用', act: () => { ($('psApply') as HTMLButtonElement).click(); } },
          { sep: true },
          { label: '重置', disabled: !dirtyNow(), act: () => { ($('psReset') as HTMLButtonElement).click(); } },
          { label: '撤销', disabled: !undoable(), act: () => { void doUndo(); } },
          { sep: true },
          { label: '保存', act: () => { void completePanel('psApply', 'save'); } },
          { label: '另存为…', act: () => { void completePanel('psApply', 'as'); } },
          { sep: true },
          { label: '放弃更改', act: () => discard('透视矫正') }
        );
      } else if (!isHidden($('tn'))) {
        /* 判「面板开着」，不是 toneOn()（那是「参数非中性」）——刚进调色时参数
           还是中性的，用 toneOn() 会把右键漏给文件菜单。与 editToolOpen 同口径。 */
        items.push(
          { label: '重置', disabled: !dirtyNow(), act: () => { ($('tnReset') as HTMLButtonElement).click(); } },
          { label: '撤销', disabled: !undoable(), act: () => { void doUndo(); } },
          { sep: true },
          { label: '保存', act: () => { void completePanel('tnDone', 'save'); } },
          { label: '另存为…', act: () => { void completePanel('tnDone', 'as'); } },
          { sep: true },
          { label: '放弃更改', act: () => discard('调色') }
        );
      } else if (scanCtl?.active()) {
        items.push(
          { label: '导出 PDF…', act: () => { ($('scPdf') as HTMLButtonElement).click(); } },
          { sep: true },
          { label: '重置', disabled: !dirtyNow(), act: () => { ($('scReset') as HTMLButtonElement).click(); } },
          { label: '撤销', disabled: !undoable(), act: () => { void doUndo(); } },
          { sep: true },
          { label: '保存', act: () => { void completePanel('scDone', 'save'); } },
          { label: '另存为…', act: () => { void completePanel('scDone', 'as'); } },
          { sep: true },
          { label: '放弃更改', act: () => discard('扫描件') }
        );
      } else if (matteCtl?.active()) {
        items.push(
          { label: '反选', act: () => { ($('mtInvert') as HTMLButtonElement).click(); } },
          { label: '应用', act: () => { ($('mtDone') as HTMLButtonElement).click(); } },
          { sep: true },
          { label: '重置', disabled: !dirtyNow(), act: () => { ($('mtReset') as HTMLButtonElement).click(); } },
          { label: '撤销', disabled: !undoable(), act: () => { void doUndo(); } },
          { sep: true },
          { label: '保存', act: () => { void completePanel('mtDone', 'save'); } },
          { label: '另存为…', act: () => { void completePanel('mtDone', 'as'); } },
          { sep: true },
          { label: '放弃更改', act: () => discard('抠图') }
        );
      }
      if (items.length) { renderMenu(items, e.clientX, e.clientY); return; }
      return;
    }
    openMenuAt(e.clientX, e.clientY);
  });
  $('filmRail').addEventListener('contextmenu', (e) => {
    e.preventDefault();
    /* 编辑态胶片条同样不给文件菜单：它下面就是裁剪框，误触一次右键的距离
       比舞台上还近。理由见上面 stage 那条 D-2 注释。 */
    if (editingLocked()) return;
    const cell = (e.target as HTMLElement).closest('.cell') as HTMLElement | null;
    if (!cell) return;
    const i = Number(cell.dataset.i);
    openMenuAt(e.clientX, e.clientY, files[i] ? files[i].path : '');
  });
  /* 胶片条的滚轮（2026-12-04 用户报「鼠标滚轮没有用」）。
   *
   * 两件事缺一不可：
   *  1. **滚动元素是 #film，不是 #filmRail**。`overflow-x:auto` 在 #film 上，
   *     里面那条 rail 只是内容行。第一版把 deltaY 加到 `rail.scrollLeft` 上，
   *     而 rail 根本不是滚动容器 —— 赋值静默失败，滚轮看起来毫无反应（判据
   *     ui/film-wheel 实测 scrollLeft 0 → 0 才抓到）。
   *  2. 监听挂在 #film 上：挂 rail 时，指针停进两侧留白或格子之间的 6px 缝隙里，
   *     wheel 落在 rail 的子元素上都还能冒泡，但落进 #film 的 padding 就收不到。
   *
   * 换算：横向滚动条收到的是 deltaY（纵向），浏览器只把它用于纵滚，
   * 而容器纵向上没有可滚内容 —— 所以必须自己把纵向滚量换到 scrollLeft 上。
   * deltaX（触控板横滑）优先，且不 preventDefault 掉横向手势（浏览器自己会处理）。 */
  const filmBox = $('film');
  filmBox.addEventListener('wheel', (e) => {
    const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (!d) return;
    const before = filmBox.scrollLeft;
    filmBox.scrollLeft = before + d;
    if (filmBox.scrollLeft !== before) e.preventDefault();
  }, { passive: false });

  /* 属性弹窗：点遮罩或「关闭」都能关。内容只读，不接编辑 */
  const propsBox = $('props');
  propsBox.addEventListener('click', (e) => { if (e.target === propsBox) hideProps(); });
  (propsBox.querySelector('.ok') as HTMLElement).addEventListener('click', hideProps);

  $('zfit').addEventListener('click', () => { applyFit(); draw(); updateZoomLabel(); });
  $('zwidth').addEventListener('click', () => { applyWidth(); draw(); updateZoomLabel(); });
  /* 「填满」在图片两边都超出窗口时，算出来的比例和「适应」一样（fillScale 本来就 <1，
     而「适应」只封顶 1 倍）。以前首次点击会弹一条长提示解释这件事，
     2026-11-29 用户明确说不要：这是效果差异，不是操作错误，解释反而像在道歉。
     按钮的 title 里已经写清了「图片比窗口小时会放大；两边都超出窗口的大图，结果与适应相同」。 */
  $('zfill').addEventListener('click', () => { applyFill(); draw(); updateZoomLabel(); });
  $('z100').addEventListener('click', () => { applyActual(); draw(); updateZoomLabel(); });
  /* 锁定是 P0 的四档之一，之前只有门禁能开（__pv.setLock），用户点不到。
     默认开，与旧壳一致：翻页保持档位，而不是每张都跳回适应窗口。
     点完补一句话：光看边框分不清「锁着」还是「鼠标正停在上面」。 */
  $('zlock').addEventListener('click', () => {
    lock = !lock;
    updateZoomLabel();
    showToast(lock
      ? '已锁定：翻页保持当前缩放档位'
      : '已解锁：每翻一张都回到「适应窗口」', 2000);
  });

  $('prev').addEventListener('click', () => { void goStep(-1); });
  $('next').addEventListener('click', () => { void goStep(1); });
  /* 左右切图热区（P2-01；R9 修「有时点不动」； 收窄到圆钮）。
     原来的写法有两个坑，叠起来就是「有时候能翻、有时候不能」：
       1. 判定挂在 `click` 上。而 #stage 的 pointerdown 会对左键 setPointerCapture，
          指针被画布捕获后 pointerup 的 target 变成 #stage，按规范 click 落在
          两者的共同祖先上 —— 也就是 #stage，按钮收不到。
       2. 热区不 stopPropagation。用户从边缘往里拖图时确实该拖，但「点在热区上」
          本身不该启动画布平移。
     现在：pointerdown 就 stopPropagation（不进捕获），判定改 pointerup。

     第 12 条（用户）：**唤出箭头的整条热区不再能点**，只有圆钮本身能切图。
     所以点击判定全部挪到 span（圆钮）上；外层按钮只剩键盘的 Enter/空格
     （键盘派发的 click `detail === 0`，鼠标点带子的 click `detail >= 1`，按这个区分）。 */
  {
    /** 走一步；首尾不绕回，只提示。
        基准取 `navTarget`：快速连点时上一张还在解码，此时 idx 还没更新，
        用 idx 会连报三次「已经是第一张」。 */
    const flip = (step: number): void => {
      const base = navTarget >= 0 ? navTarget : idx;
      const next = base + step;
      if (next < 0) { showToast('已经是第一张', 1200); return; }
      if (next >= files.length) { showToast('已经是最后一张', 1200); return; }
      void goStep(step);
    };
    let from: { x: number; y: number } | null = null;
    const bindEdge = (id: string, step: number): void => {
      const el = $(id) as HTMLButtonElement | null;
      const dot = el ? (el.querySelector('span') as HTMLElement | null) : null;
      if (!el || !dot) return;
      dot.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        from = { x: e.clientX, y: e.clientY };
        /* 松手判定挂在 window 上（捕获阶段），不靠 setPointerCapture：
           合成指针下捕获会抛，真实鼠标下把指针拖出窗口也会丢事件。
           位移 ≤6px 才算点击 —— 用户在圆钮上按下再拖走是「想拖画面」，不是翻页。 */
        const onUp = (u: PointerEvent): void => {
          window.removeEventListener('pointerup', onUp, true);
          window.removeEventListener('pointercancel', onUp, true);
          const a = from;
          from = null;
          if (!a || u.button !== 0) return;
          if (Math.hypot(u.clientX - a.x, u.clientY - a.y) > 6) return;
          flip(step);
        };
        window.addEventListener('pointerup', onUp, true);
        window.addEventListener('pointercancel', onUp, true);
      });
      /* 第 1 条：**圆钮上的双击没有第二个含义**。
         连点两下时浏览器会把第二下补一个 dblclick，它冒泡到 #stage 就是
         「切 1:1 / 适应窗口」—— 用户看到的是「点快一点，按钮没了、图还放大了一下」，
         而 1:1 档本来就不显示热区（见 syncEdges），于是热区真的消失了。
         只在圆钮上吃掉；带子别处的双击照旧冒到画布。 */
      el.addEventListener('dblclick', (e) => {
        if (!dot.contains(e.target as Node)) return;
        e.preventDefault();
        e.stopPropagation();
      });
      /* 键盘路径：圆钮是 <button> 的子元素，焦点在按钮上按 Enter/空格 → click(detail=0)。
         鼠标点在带子上也会冒泡出 click(detail>=1) —— 那种必须忽略。 */
      el.addEventListener('click', (e) => {
        if (e.detail !== 0) return;
        e.preventDefault();
        flip(step);
      });
    };
    bindEdge('edgePrev', -1);
    bindEdge('edgeNext', 1);
  }
  /* 胶片条开关（P1-03，2026-12-06 重新上线）：单张常显、可收起且记住；
     编辑里当「批量套参数」的入口唤出；工作台里 disabled（那里它是重复的）。 */
  $('filmBtn').addEventListener('click', () => { toggleFilm(); });
  /* 动图播放/暂停（P1-01）。按钮与 K 键走同一个 toggle()：
     两条路各写一遍，迟早出现「按键能停、点按钮停不了」。 */
  $('animPlay').addEventListener('click', () => { anim.toggle(); });
  /* 裁剪（F3）：面板里的比例/预设/输入框由 crop.ts 自己建（它才是这些控件的所有者），
     这里只建面板 —— 退出、重置、应用三个按钮由它自己绑。 */
  crop.buildPanel();
  /* 旋转（F4）：面板控件由 rotate.ts 自己绑（滑杆与数字框必须同一状态，
     那件事只有它知道）。 */
  rot.buildPanel();
  /* 透视（F5.5）：面板控件由 persp.ts 自己绑 */
  ps.buildPanel();
  /* 标注（F6）：面板控件少、没有「滑杆与数字框同一状态」那种坑，
     所以直接绑在这里；几何与场景状态在 shared/annot.ts 与 annot.ts。 */
  bindAnnotPanel();
  bindTextEdit();
  bindSegOps();
  /* 调色（F7）：面板控件全在这里绑（预设/滑杆/四个动作按钮都是表驱动） */
  bindTonePanel();
  bindTonePeek();
  /* 八个工具的入口不再是八个按钮，而是「编辑 ▾」里的一张菜单（见 editMenuEntries）。
     快捷键照旧直连（键位表 actionOf → toggleXxx），所以这里只有一条绑定：
     面板本身的开关状态由各面板自己维护，菜单只负责把它们摆出来。 */
  $('editBtn').addEventListener('click', () => {
    /* 再点一次按钮就关上：菜单已经开着时，点它是「收起」，不是「再开一遍」。
       没有这一条的话，点按钮 → closeMenu → 立刻重开，看起来像点不动。 */
    if (menuEl) { closeMenu(); return; }
    openEditMenu();
  });
  /* 键盘用户：按钮上按 ↓ / Enter / 空格都能拉开菜单（菜单按钮的通用预期）。
     Enter 与空格本来就是 button 的默认行为（会触发 click），这里只补 ↓。 */
  $('editBtn').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); openEditMenu(); }
  });
  /* 外观主题（顶栏）：与「编辑 ▾」同一套开合约定 —— 开着时再点就是收起。 */
  $('themeBtn').addEventListener('click', () => {
    if (menuEl) { closeMenu(); return; }
    openThemeMenu();
  });
  $('themeBtn').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); openThemeMenu(); }
  });
  $('exBtn').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); openDoneMenu(); }
  });
  /* 保存（F10 最小版）：把几何链从源文件重放后写盘。
     另存为/导出/批量走右边的 ▾（见 openDoneMenu），不是没有入口，是不占主按钮。 */
  $('saveBtn').addEventListener('click', () => { void saveDoc(false); });
  /* 吸管（P1-12）：进入取色态；下一次画布按下取值并自动退出。
     退出旋转面板时也要退取色态 —— 否则「关掉面板后点画布」会取一个色什么也不发生。 */
  $('rotPick').addEventListener('click', () => startRotPick());
  /* （用户第 8 条）：重置 = 回到进入本功能页时的样子（对已应用的裁剪同样有效）。
     先按历史把应用过的几何步退回去，再让面板自己回全图。 */
  $('cropReset').addEventListener('click', () => { rewindToPanelBase(); crop.reset(); });
  /* 旋转/透视的重置按钮绑在各自模块里（rotate.ts / persp.ts），
     这里用捕获阶段先跑一次回退，模块自己的回调照旧清参数。 */
  $('rotReset').addEventListener('click', () => { rewindToPanelBase(); }, true);
  $('psReset').addEventListener('click', () => { rewindToPanelBase(); }, true);
  $('cropCancel').addEventListener('click', () => exitCrop());
  $('cropApply').addEventListener('click', () => { void applyCropStay(); });
  /* 保存的形状（2026-12-05）：一个存、一个套用、一个删。 */
  $('cropShapeSave')?.addEventListener('click', () => { cropSaveShape(); });
  $('cropShapeSaved')?.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    /* × 已去掉，删除走右键（见 renderCropShapes） */
    const b = t.closest('button[data-i]') as HTMLElement | null;
    if (!b) return;
    const s = savedCropShapes[Number(b.dataset.i)];
    if (s) crop.applySaved(s);
  });
  /* 改名弹窗：只有两颗按钮能关（G2）。点遮罩空白处关闭已撤 ——
     用户在改名时常常去点一下旁边的窗口确认名字对不对，一点就把输入框连同
     刚敲的字一起关掉，还看不出是什么关的。和另外三个弹窗（批量重命名/裁剪预设/导出）
     的口径统一成「点遮罩不关」。 */
  $('renameOk').addEventListener('click', () => { void commitRename(); });
  $('renameCancel').addEventListener('click', () => closeRename());
  $('rename').addEventListener('pointerdown', (e) => {
    /* 遮罩上的按下只是「什么都不做」，但要吞掉：不吞的话它会冒到下面的画布，
       变成一次平移/画框的起点。 */
    if (e.target === $('rename')) e.stopPropagation();
  });
  /* 批量重命名：结构化字段（名称 / 序号 / 起始 / 位数）即时重算预览。
     用户不需要知道 {name}_{n} 这种写法 —— 模板由 brnTemplate() 生成。
     用户一碰这些字段，就解除「探针直接设的模板」的压制（brnTplManual），
     否则门禁跑过一次之后，界面上再改名字都没反应。 */
  const brnField = (): void => { brnTplManual = null; renderBatchPreview(); };
  for (const id of ['brnName', 'brnStart', 'brnPad']) {
    brnEl(id).addEventListener('input', brnField);
  }
  brnEl('brnSeq').addEventListener('change', brnField);
  /* 页签已删（2026-12-05 R2 通用 1）：模板与逐张填写合成同一页，
     名称那一栏就是「整批的规则」，列表里每一格可单独覆盖。 */
  $('brnClear').addEventListener('click', () => {
    /* 清空 = 回到「什么偏好都没设置」的状态：名称、序号归零，手填的名字全丢。
       只清输入框不清 brenameGiven 的话，用户会看到格子空了、预演却还是旧名字。 */
    brnEl('brnName').value = '';
    brnEl('brnStart').value = '1';
    brnEl('brnPad').value = '3';
    brnEl('brnSeq').checked = true;
    brnTplManual = null;
    brenameGiven = [];
    renderBatchPreview();
    brnEl('brnName').focus();
  });
  $('brnOk').addEventListener('click', () => { void commitBatchRename(); });
  $('brnCancel').addEventListener('click', () => closeBatchRename());
  $('brename').addEventListener('pointerdown', (e) => {
    /* 点遮罩不关（G2 同口径）。批量重命名是一格一格填的，误点一下整批白填。 */
    if (e.target === $('brename')) e.stopPropagation();
  });
  /* 按格填：一格一个输入框。输入时只刷校验状态、不重画列表（重画会打断打字）。
     2026-12-05 R2 通用 1：输入框**空着**= 跟上面的模板走（不是「把名字清空」），
     所以清空时要 delete 而不是写一个空串进去 —— 否则这一行会被标成「手改」，结果却和模板一样。 */
  $('brnList').addEventListener('input', (e) => {
    const inp = (e.target as HTMLElement).closest('input.newname') as HTMLInputElement | null;
    if (!inp) return;
    const i = Number(inp.dataset.i);
    if (!Number.isFinite(i)) return;
    if (inp.value.trim()) brenameGiven[i] = inp.value;
    else delete brenameGiven[i];
    brenameOps = batchPlan().ops;
    updateBatchFooter();
  });
  /* 离开一格时把「补全后的名字」写回格子：用户填「封面」，实际会存成「封面.jpg」，
     格子里却一直显示「封面」—— 提交那一刻名字突然多出个 .jpg，看起来像软件改了他的字。
     只在合法时回写：不合法就留着他写的东西，配着红字说明怎么改。 */
  $('brnList').addEventListener('change', (e) => {
    const inp = (e.target as HTMLElement).closest('input.newname') as HTMLInputElement | null;
    if (!inp) return;
    const i = Number(inp.dataset.i);
    /* 清空 = 回到「跟模板走」（R2 通用 1）：删掉手填记录并重画，
       让它重新显示成 placeholder 里的模板名，而不是存一个空名字。 */
    if (!inp.value.trim()) {
      if (brenameGiven[i] != null) { delete brenameGiven[i]; renderBatchPreview(); }
      return;
    }
    const op = brenameOps[i];
    if (!op || !op.ok || brenameGiven[i] == null) return;
    if (inp.value !== op.to) {
      brenameGiven[i] = op.to;
      inp.value = op.to;
    }
  });
  /* ↺ = 这一格恢复成模板算出来的名字 */
  $('brnList').addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('.unpin') as HTMLElement | null;
    if (!b) return;
    const i = Number(b.dataset.i);
    if (!Number.isFinite(i)) return;
    delete brenameGiven[i];
    renderBatchPreview();
  });
  $('brename').addEventListener('keydown', (e) => {
    /* 焦点在格子里时：Enter = 下一格（表格的习惯），Esc = 离开这一格。
       不这样的话「填完一格按回车」会直接提交整批 —— 用户下一格还没填。 */
    const cell = (e.target as HTMLElement).closest('input.newname') as HTMLInputElement | null;
    if (cell) {
      if (e.key === 'Enter') {
        e.preventDefault();
        const row = cell.closest('.brnitem') as HTMLElement | null;
        const next = row?.nextElementSibling?.querySelector('input.newname') as HTMLInputElement | null;
        if (next) { next.focus(); next.select(); } else cell.blur();
        return;
      }
      if (e.key === 'Escape') { e.preventDefault(); cell.blur(); return; }
    }
    /* 回车提交只在面板内生效。不在捕获阶段 stopPropagation：这个面板没有「按 Delete
       会走全局删除」的风险（全局那条已经由 typing 守卫挡住输入框），
       多拦一层反而会把 Esc 关面板的正常路径也掐掉。 */
    if (e.key === 'Enter') { e.preventDefault(); void commitBatchRename(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeBatchRename(); }
  });
  /* 批量旋转（P1-12 补）：角度一改就重算「会转几张」并管住按钮 ——
     0° 与超范围当场就按不下去，不用等到提交才报错。 */
  brotEl('brotAngle').addEventListener('input', () => renderBatchRotate());
  brotEl('brotBg').addEventListener('input', () => renderBatchRotate());
  for (const b of Array.from(document.querySelectorAll('#brot .brnquick button'))) {
    b.addEventListener('click', () => {
      const a = Number((b as HTMLElement).dataset.a);
      if (!Number.isFinite(a)) return;
      brotEl('brotAngle').value = String(a);
      renderBatchRotate();
    });
  }
  $('brotOk').addEventListener('click', () => { void commitBatchRotate(); });
  $('brotCancel').addEventListener('click', () => closeBatchRotate());
  /* 点遮罩不关（G2 同口径）：批量旋转的勾选与角度是几步才填完的，
     手一抖点到外面就全没了。只吞事件，不让它冒到下面的网格。 */
  $('brot').addEventListener('pointerdown', (e) => {
    if (e.target === $('brot')) e.stopPropagation();
  });
  $('brot').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); void commitBatchRotate(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeBatchRotate(); }
  });
  /* 虚拟滚动的窗口重算入口。用 rAF 节流：一次滚轮能给几十个 scroll 事件，
     每个都重建 DOM 就等于没虚拟化。 */
  $('film').addEventListener('scroll', onFilmScroll, { passive: true });

  /* 焦点环的模态开关（配 shell.css 的 body.kb）。
     :focus-visible 判的是「最近一次交互」，鼠标点完按钮再按方向键切图，它会把这个
     停着的焦点点亮成蓝色 outline —— 用户看到的就是「适应和宽度同时高亮」。
     这里只认一件事：Tab 才是键盘导航；指针一按下就不再算。 */
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') document.body.classList.add('kb');
  }, true);
  document.addEventListener('pointerdown', () => document.body.classList.remove('kb'), true);

  /* 键盘：翻页是最常用的动作，不该只能点按钮。
     ←/→ 与旧壳一致；L 切胶片条（list）；Home/End 到首尾。
     F11/Esc 全屏、Ctrl+O 开图、Ctrl+Shift+O 开文件夹 —— 都在带修饰键的提前返回**之前**，
     否则 Ctrl+O 会被那一行吞掉。 */
  window.addEventListener('keydown', (e) => {
    /* 正在改键（设置面板的「按新键…」）：这一下按键属于改键流程，
       不许它顺带触发自己的动作 —— 否则把「裁剪」改成 R 的那一下会先把旋转打开。 */
    if (consumeCapture(e)) return;
    /* 界面缩放（P1-59）：Ctrl+= 放大 / Ctrl+- 缩小 / Ctrl+0 复位。
       为什么排在「输入框里不抢键」之前：缩放是整个界面的动作，在输入框里打字时
       按 Ctrl+= 也该放大（浏览器就是这样），而且它不改输入内容。
       Ctrl 与 Cmd 都认：Mac 上 Cmd 是习惯键（P1-37 记的是另一个问题：Meta 从事件侧
       解析不出来，这里只读 e.metaKey，不解析字符串）。 */
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key;
      if (k === '=' || k === '+' || k === '-' || k === '_' || k === '0') {
        e.preventDefault();
        void applyZoom(k === '0' ? 1 : stepZoom(k === '-' || k === '_' ? -1 : 1));
        return;
      }
    }
    /* 裁剪态优先于一切视图快捷键：方向键在裁剪里是「挪框 1px」，不是翻页。
       输入框/下拉框里打字时一律不抢 —— 用户正在输 800×600，按 ← 不能把框挪走。 */
    const typing = (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement
      || e.target instanceof HTMLTextAreaElement)
      /* Esc 不算「编辑文本」：在输入框里按 Esc 的语义仍是「取消/收起这个面板」，
         浏览器和系统对话框都是这个习惯。放行 Esc 才能保住原来「Esc 关面板」的行为。 */
      && e.key !== 'Escape';
    /* 设置是居中弹窗，焦点可能在遮罩/输入框上；Esc 只收设置，
       不能顺手把底下的编辑面板（标注/裁剪）一起退掉。 */
    if (e.key === 'Escape' && !$('pref').hidden) { e.preventDefault(); closePrefs(); return; }

    /* 导出中/成功面板优先吃 Esc —— 导出中按了不理（不能假装取消了），
       成功/失败后按一下等于「确认」。 */
    {
      const runEl = exRunBox();
      if (e.key === 'Escape' && runEl && !runEl.hidden) {
        e.preventDefault();
        if (!exRunBusy()) hideExportRun();
        return;
      }
    }

    /* 导出面板盖在编辑面板上，Esc 必须先收它；
       不能因为底下还开着标注/裁剪就把下面那层关掉。 */
    if (e.key === 'Escape' && !menuEl && exportCtl?.active()) {
      e.preventDefault(); exitExport(); return;
    }

    /* 扫描态（F8）：Esc 先取消正在跑的导出，再退面板；Enter 等同「完成」。
       与标注互斥，谁开着谁的键优先 —— 所以这一块放在标注之前。 */
    if (scanCtl && scanCtl.active() && !typing) {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (cancelScanExport()) return;
        exitScan();
        return;
      }
      if (e.key === 'Enter') { e.preventDefault(); exitScan(); return; }
    }
    /* 标注态：方向键挪图元、Delete 删图元、Ctrl+Z 退一步标注 —— 都不该漏到翻页/删文件去。
       排在裁剪之前：标注和裁剪互斥，但标注态里按 Esc 的语义是「先取消选中、再退出工具」。 */    if (an.active() && !typing) {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (!an.escape()) exitAnnot();
        return;
      }
      if (e.key === 'Enter') { e.preventDefault(); exitAnnot(); return; }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        if (e.shiftKey) an.redo(); else an.undo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'y' || e.key === 'Y')) {
        e.preventDefault(); an.redo(); return;
      }
      /* 标注全选。放在删除之前，且只在标注态、焦点不在输入框时接管；
         Ctrl+A 在网格里仍是「全选文件」，这里不能漏过去。 */
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'a' || e.key === 'A')) {
        if (an.selectAll()) { e.preventDefault(); return; }
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && !e.ctrlKey && !e.metaKey) {
        if (an.removeSel()) { e.preventDefault(); return; }
      }
      /* 层级（P1-22）：Ctrl+] 上移一层，Ctrl+[ 下移一层；加 Shift 直接置顶/置底。
         键位跟着「方括号就是把东西夹起来」的直觉走，也是 PS/Figma 的老习惯。 */
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === ']' || e.key === '[')) {
        const up = e.key === ']';
        const done = an.zOp(e.shiftKey ? (up ? 'front' : 'back') : (up ? 'up' : 'down'));
        if (done) { e.preventDefault(); return; }
        /* 到顶/到底时不吞事件：吞掉会让人以为「快捷键坏了」，其实只是已经到头 */
      }
      /* 剪切/粘贴/再制：只有标注态、且焦点不在输入框时接管 ——
         全局的 Ctrl+X 在网格里是「剪切文件」，这里不能把它抢走。
         面板去掉了复制，改用剪切（要复制一份用再制）。 */
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'x' || e.key === 'X')) {
        if (an.cut()) { e.preventDefault(); showToast('已剪切图元（Ctrl+V 粘贴）', 1600); return; }
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'v' || e.key === 'V')) {
        if (an.paste()) { e.preventDefault(); return; }
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'd' || e.key === 'D')) {
        if (an.duplicate()) { e.preventDefault(); return; }
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey && /^Arrow(Left|Right|Up|Down)$/.test(e.key)) {
        const step = e.shiftKey ? 10 : 1;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
        if (an.nudge(dx, dy)) { e.preventDefault(); return; }
      }
    }
    /* 抠图面板开着时，Ctrl+Z 只退**抠图**，不退几何 ——
       与标注同一条理由（见 3182 那句注释）：各工具的历史各自独立，
       undoGeo 一 pop 会把用户刚画的蒙版和几何一起退，顺序还是错的。
       重做用 Ctrl+Shift+Z 或 Ctrl+Y（两套习惯都认）。 */
    if (matteCtl && matteCtl.active() && !typing) {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        const done = e.shiftKey ? matteCtl.redo() : matteCtl.undo();
        if (done) { syncMattePanel(); updateStatus(); }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'y' || e.key === 'Y')) {
        e.preventDefault();
        if (matteCtl.redo()) { syncMattePanel(); updateStatus(); }
        return;
      }
      /* 套索进行中：这三个键属于「这一圈」，不属于面板。
         Esc 只取消多边形、**不关面板** —— 用户按 Esc 想撤掉的是刚才点歪的那几个点；
         要收面板再按一次（面板自己的 × / 完成）。 */
      if (matteCtl.lassoPending()) {
        if (e.key === 'Enter') {
          e.preventDefault();
          matteCtl.lassoClose();
          syncMattePanel();
          updateStatus();
          return;
        }
        if (e.key === 'Backspace' || e.key === 'Delete') {
          e.preventDefault();
          matteCtl.lassoBack();
          syncMattePanel();
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          matteCtl.lassoCancel();
          syncMattePanel();
          return;
        }
      }
    }
    if (crop.state() && !typing) {
      if (e.key === 'Escape') { e.preventDefault(); escCancelTool('crop'); return; }
      if (e.key === 'Enter') { e.preventDefault(); crop.apply(); return; }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault(); undoGeo(); return;
      }
      /* 吸附不作用于键盘（spec §5 的未定项按「不吸」实现）：按一下右键就该正好 1px，
         吸到 2px 外的边线会让「微调」变成「跳一格」 */
      if (!e.ctrlKey && !e.metaKey && !e.altKey && /^Arrow(Left|Right|Up|Down)$/.test(e.key)) {
        if (crop.nudge(e.key, e.shiftKey)) { e.preventDefault(); return; }
      }
    }
    if (ps.active() && !typing) {
      if (e.key === 'Escape') { e.preventDefault(); escCancelTool('ps'); return; }
      if (e.key === 'Enter') { e.preventDefault(); void ps.commit(); updateStatus(); return; }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault(); undoGeo(); return;
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey && /^Arrow(Left|Right|Up|Down)$/.test(e.key)) {
        ps.nudge(e.key, e.shiftKey);
        e.preventDefault();
        return;
      }
    }
    if (rot.active() && !typing) {
      if (e.key === 'Escape') { e.preventDefault(); cancelTool('rot'); return; }
      if (e.key === 'Enter') { e.preventDefault(); rot.apply(); return; }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault(); undoGeo(); return;
      }
      /* 方向键转角度：1°，Shift 0.1°。和裁剪里「方向键挪框」同一个理由 ——
         在工具态里，方向键属于工具，不属于翻页。 */
      if (!e.ctrlKey && !e.metaKey && !e.altKey && /^Arrow(Left|Right|Up|Down)$/.test(e.key)) {
        rot.nudge(e.key, e.shiftKey);
        e.preventDefault();
        return;
      }
    }
    /* 网格模式下方向键/Home/End/Ctrl+A 属于网格（移动焦点与选择），
       不是翻页 —— 同一个键在两个视图里做两件事，必须按视图分派。
       `!typing` 是搜索框加进来之后的新前提：焦点在输入框里时，方向键属于光标，
       Ctrl+A 属于「全选文字」—— 网格把它们吃掉的话，用户在搜索框里连字都改不了。 */
    if (gridMode && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey
      && (e.key === 'f' || e.key === 'F')) {
      /* Ctrl+F 定位搜索框（工作台）。放在 `if (typing) return` 之前：
         已经在框里再按一次，应该是「全选已有的词」，不是什么都不做。 */
      e.preventDefault();
      const inp = gSearchEl();
      if (inp) { inp.focus(); inp.select(); }
      return;
    }
    if (gridMode && !typing) {
      /* Esc 两级：选择非空先清选择（用户「取消选中」的直觉），
         已经空了才退回单张浏览。直接关掉会让「我只想取消选中」变成「退出网格」。 */
      if (e.key === 'Escape' && gridView.sel.state().set.length === 0) {
        e.preventDefault(); setGridMode(false); updateZoomLabel(); return;
      }
      if (gridView.handleKey(e)) return;
    }
    /* Esc 的优先级：先关菜单，再关属性，最后才是退全屏。
       不这么排的话，全屏里右键→Esc 想关菜单，会把全屏一起退掉。 */
    if (e.key === 'Escape' && menuEl) { e.preventDefault(); closeMenu(); return; }
    if (e.key === 'Escape' && !$('props').hidden) { e.preventDefault(); hideProps(); return; }
    /* F5 刷新当前视图（R9 第 11 条）：菜单里写着 F5，键却没绑。
       走 refreshAfterFs 而不是各自写一遍 —— 它会按「工作台 / 网格 / 单张」分派，
       而且单张那条会保住正在看的那张，不会刷新完跳到第一张。 */
    if (e.key === 'F5') {
      e.preventDefault();
      refreshAfterFs(currentPath());
      showToast('已刷新', 1400);
      return;
    }
    if (e.key === 'F9') {
      e.preventDefault();
      /* 编辑态锁住换图（R2 通用 24）：开工作台就是「去看别的图」，门要关着。 */
      if (editingLocked()) { showToast('编辑中不能换图：先点「完成」或按 Esc 退出编辑', 2400); return; }
      void setLibOpen(!libOpen);
      return;
    }
    if (e.key === 'F11') { e.preventDefault(); void toggleFs(); return; }
    // Esc 只在全屏时有意义：非全屏时别抢（以后可能要用来取消编辑态）
    if (e.key === 'Escape' && fsOn) { e.preventDefault(); void toggleFs(); return; }
    /* Ctrl+S 保存 / Ctrl+Shift+S 另存为。放在 Ctrl+O 旁边、且在「带修饰键就返回」之前：
       裁剪/旋转态里也应该能保存（那两个分支只拦了自己的键）。 */
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 's' || e.key === 'S')) {
      e.preventDefault();
      /* Ctrl+Shift+S 也走导出面板（另存为 = 导出），不再弹系统另存为。 */
      if (e.shiftKey) openExportFor(); else void saveDoc(false);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'o' || e.key === 'O')) {
      e.preventDefault();
      if (editingLocked()) { showToast('编辑中不能换图：先点「完成」或按 Esc 退出编辑', 2400); return; }
      void (e.shiftKey ? pickFolder() : pickFiles());
      return;
    }
    /* 改名弹窗开着的时候，键盘归它：Enter 确定、Esc 取消。
       放在全局快捷键之前，否则输入框里按 Esc 会顺便退出全屏。 */
    if (!$('rename').hidden) {
      if (e.key === 'Enter') { e.preventDefault(); void commitRename(); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeRename(); return; }
      return;                     // 其它键留给输入框，别被下面的 Delete/F2 抢走
    }
    /* 焦点在文本控件里：这个按键属于「编辑文本」，**会改文件/文档的**快捷键一律不接。
       2026-12-02 功能巡检抓到两条真实破坏，根因都是这里没拦：
         · 导出面板名字框（#exPreName）里按 Delete → 当前这张图被扔进回收站
           （用户以为在删一个字符，toast 却显示「外部变化：-1」）；
         · 同一个框里打字母 r → 打开了旋转面板（打 "crop"/"cat" 会一路开面板）。
       位置选在这里，不是更靠前：Ctrl+S / Ctrl+O 在上面已经处理过，它们是「对整份文档」
       的动作，在输入框里按也该生效（浏览器里 Ctrl+S 同样不受焦点影响）；
       从这条线往下才是 Ctrl+C/X/V（文件剪贴板）、Ctrl+Z（文档撤销）、F2/Delete、
       键位表的单字母动作 —— 这些在文本控件里必须让位给输入框自己。 */
    if (typing) return;
    /* 剪贴板类快捷键：Ctrl+C/X/V 操作**文件**，Ctrl+Shift+C 才复制路径。
       旧壳里 Ctrl+C 是复制路径，但菜单上写着「复制路径 Ctrl+C」而「复制」没有键 ——
       用户对着网格按 Ctrl+C 期待的是复制文件。两者必须分开，否则永远有一个是错的。 */
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const kk = e.key.toLowerCase();
      if (kk === 'c' && e.shiftKey) {
        const p = currentPath();
        if (p) { e.preventDefault(); void api.copyText?.(p); return; }
      } else if (kk === 'c' || kk === 'x') {
        /* R9 第 11 条：键盘只认**选中集**。
           以前复用 menuTargets(currentPath())，而它带「右键点了谁就只操作谁」的语义：
           选中 2 张但「上次浏览的那张」不在选中集里时，它只返回那 1 张 ——
           实测按 Ctrl+C 的 toast 是「已复制 1 张」，复制的还是没选中的那张。 */
        const t = clipTargets();
        if (t.length) { e.preventDefault(); void doCopyOrCut(t, kk === 'x'); return; }
      } else if (kk === 'v') {
        /* R9 第 11 条：落点 = 工作台左栏选中的那个文件夹。
           以前用 gridView.stat().dir —— 停在「全部文件夹」时那是个**标题字符串**，
           不是路径，粘贴会落到上一个目录去。 */
        if (clip.paths.length) {
          const dir = gridMode ? libView.selected() : scanDirPath;
          e.preventDefault();
          if (!dir) { showToast('先在左边选一个文件夹，再粘贴', 2600); return; }
          void doPaste(dir);
          return;
        }
      }
      /* R9 第 11 条补的两个常用键：菜单里一直写着它们，键却没绑 */
      if (kk === 'n' && e.shiftKey) {
        e.preventDefault();
        void libNewFolder();
        return;
      }
    }
    /* 全局撤销：先退「最后动的那一层」。标注有对象级历史（20 步），
       几何只有单步位图槽 —— 混在一个栈里会让「撤销裁剪」把标注一起退掉。 */
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
      e.preventDefault();
      /* 三层各退各的：调色（参数）→ 标注（对象）→ 几何（位图槽）。
         顺序与菜单里的「撤销」共用 doUndo —— 两处各写一份迟早走偏。 */
      void doUndo();
      return;
    }
    /* Ctrl+Y 重做（Windows 约定）。Shift+Ctrl+Z 也认，Mac 用户更习惯那一个。 */
    if ((e.ctrlKey || e.metaKey) && !e.altKey
      && ((e.key === 'y' || e.key === 'Y') || ((e.key === 'z' || e.key === 'Z') && e.shiftKey))) {
      e.preventDefault();
      void doRedo();
      return;
    }
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const k = e.key;
    /* F2 改名、Delete 删到回收站：只在有目标时拦，否则把键还给页面。
       这两个不进键位表 —— F2 与 Delete 是 Windows 的通用约定，改了反而找不到。 */
    if (k === 'F2') {
      /* 多选 → 批量（模板一次改完）；单选 → 单张弹层。没有这一条的话，
         用户在网格里框了 30 张按 F2 会「什么也没发生」—— 那正是这一项要消灭的体验。 */
      if (gridMode) {
        const set = gridView.sel.state().set;
        if (set.length > 1) {
          const picked = set.map((i) => (gridView.file(i) || { path: '' }).path).filter(Boolean);
          if (picked.length > 1) { e.preventDefault(); openBatchRename(picked); return; }
        }
      }
      const p = gridMode ? (gridView.sel.state().set.length === 1
        ? (gridView.file(gridView.sel.state().set[0]) || { path: '' }).path : '') : currentPath();
      if (p) { e.preventDefault(); void doRename(p); return; }
    }
    if (k === 'Delete') {
      /* 编辑态里 Delete 不是「删这张图」。用户在裁剪/调色里按它，多半是想删掉
         刚画的框或选中的调色点 —— 把它当删除文件用，一按就把整张图送进回收站，
         而且窗口还停在编辑器里，很容易以为只是「删了刚才那一步」。
         标注面板自己拦了一道（删图元），其余六个面板都靠这里兜底。 */
      if (editingLocked()) { e.preventDefault(); return; }
      const t = menuTargets(currentPath());
      if (t.length) { e.preventDefault(); void doTrash(t); return; }
    }
    /* 视图与工具的键全部走键位表（F11 起可改）。
       顺序在这里仍然重要：同一件事只由一张表决定，不再有「先判 k === 'c' 再看 shift」这类
       散落的组合判断 —— 那种写法没法让用户改键，也没法做冲突检测。
       空格键额外保留为「下一张」（表里没绑时才算）：这是一个所有人都有的肌肉记忆，
       而它不进表是为了避免「用户把下一张改成别的键，空格就变成什么都不做」。 */
    const act = actionOf(e);
    if (act === 'prev') { e.preventDefault(); void goStep(-1); return; }
    if (act === 'next') { e.preventDefault(); void goStep(1); return; }
    if (act === 'first') { if (files.length) { e.preventDefault(); void goTo(0); } return; }
    if (act === 'last') { if (files.length) { e.preventDefault(); void goTo(files.length - 1); } return; }
    /* 胶片条（P1-03）：单张里常显/收起，编辑里把它当「批量套参数」的入口唤出，
       工作台里按了没反应（那里它是重复的）。 */
    if (act === 'film') { e.preventDefault(); toggleFilm(); return; }
    /* 播放/暂停只在当前图真是动图时才吃这个键：不是动图就别抢，
       否则用户按 K 毫无反应，还以为键位坏了（更糟：把默认键改成了别的动作） */
    if (act === 'play') {
      if (anim.state().on) { e.preventDefault(); anim.toggle(); }
      return;
    }
    if (act === 'crop') { e.preventDefault(); toggleCrop(); return; }
    if (act === 'rotate') { e.preventDefault(); toggleRotate(); return; }
    /* 「拉平」键（默认 F5）：拉平已经是旋转里的一种方法，所以它不再开第二个面板 ——
       开旋转、把辅助线打开，用户拖一条边就是原来的动作。 */
    if (act === 'level') {
      /* 扶正（T）：并入旋转之后它就是「开旋转 + 打开辅助线」。
       * 第二次按要**收起**，而不是再开一次辅助线 —— 九键循环的前提是「每个键按一下开、
       * 再按一下关」（门禁 set/keys-all 一条条按真键验的就是这个）。辅助线本身有面板里的
       * 按钮，不需要独占这个键。 */
      e.preventDefault();
      if (rot.active()) rot.close();
      else void openRotateAsk();
      return;
    }
    if (act === 'persp') { e.preventDefault(); togglePersp(); return; }
    if (act === 'annot') { e.preventDefault(); toggleAnnot(); return; }
    if (act === 'tone') { e.preventDefault(); toggleTone(); return; }
    if (act === 'scan') { e.preventDefault(); toggleScan(); return; }
    if (act === 'matte') { e.preventDefault(); toggleMatte(); return; }
    if (act === 'export') { e.preventDefault(); toggleExport(); return; }
    if (act === 'fullscreen') { e.preventDefault(); void toggleFs(); return; }
    if (act === 'help') { e.preventDefault(); void showShortcuts(); return; }
    if (k === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      /* 编辑态里空格是「按住拖动画布」（见 pointerdown 的 wantPan），不再兼翻页 ——
         一个键两个含义会在按下的瞬间就翻走一张，正好把用户想拖的那张换掉。 */
      if (editToolOpen()) return;
      void goStep(1);
      return;
    }
    if (k === 'Escape' && batchRunning) { e.preventDefault(); batchCancel = true; showToast('正在停下…', 1200); }
  });
}

function updateZoomLabel(): void {
  const s = state();
  const el = $('zoom');
  /* 旋转态（含未导出）画面固定为适应窗口：这时 view.scale 不是画面上真实的缩放比，
     报一个数字就是撒谎。写「适应」并说清楚什么时候恢复。 */
  if (rot.state()) {
    el.textContent = '适应';
    el.title = '旋转预览固定按适应窗口显示；角度归零或导出后再缩放';
    return;
  }
  /* 百分比 + 一个「预览」后缀（P1-8）：
   * 旧实现在同一位置写「100%」（512px 小图）或「1:1」（宽图），同一个功能两个名字；
   * 而且点「1:1」之后数字变成 37%，用户会以为按钮没生效。
   * 现在：数字永远按「相对源图」的口径给，只有不是真像素时才加「预览」二字 ——
   * 按钮名固定 1:1，数字永远是同一个量的同一个口径。 */
  const isPreview1 = !!s && s.mode === 'actual' && s.oneToOne === 'preview';
  el.textContent = s ? (isPreview1 ? `${s.percent}%（预览）` : `${s.percent}%`) : '—';
  el.title = !s ? ''
    : isPreview1
      ? `正在看预览位图（${s.bmpW}×${s.bmpH}）的 1:1，等于源图的 ${s.percent}%。`
        + '源图 100% 需要全分辨率瓦片，属后续版本；当前比例就是屏幕上真实看到的比例。'
      : `相对源图 ${s.srcW}×${s.srcH} 的显示比例`;

  /* 「1:1」这个名字**不再变**。以前没有全分辨率源时写 1:1、有源时写 100% ——
     同一位置两个名字，用户以为点的是两个功能。能力差异放 title，不改按钮文案。 */
  const b = document.getElementById('z100') as HTMLButtonElement | null;
  if (b) {
    const full = s ? s.oneToOne === 'src' : false;
    // 点 1:1 之后会落在哪个比例：位图 1:1 换算回源，是 bmpW/srcW，不是当前 s.percent
    const at1 = s && s.srcW ? Math.round((s.bmpW / s.srcW) * 100) : 0;
    b.textContent = '1:1';
    b.title = full
      ? '1 源像素 = 1 屏幕像素'
      : `预览位图的 1:1（等于源图的 ${at1}%）。源图 100% 需要全分辨率瓦片，属后续版本`;
  }

  /* 当前档位高亮。free 是滚轮/拖拽后的自由态，四档都不亮 —— 那正是它想表达的：
     比例已经不属于任何预设。 */
  const active: Record<string, string> = { fit: 'zfit', width: 'zwidth', fill: 'zfill', actual: 'z100' };
  const on = s ? active[s.mode] || '' : '';
  for (const id of ['zfit', 'zwidth', 'zfill', 'z100']) {
    $(id).classList.toggle('on', id === on);
  }
  const lk = $('zlock');
  lk.classList.toggle('on', lock);
  /* aria-pressed 与视觉同步：光靠边框颜色，用户分不清「锁着」和「当前档」；
     屏幕阅读器也读不出这个状态。 */
  lk.setAttribute('aria-pressed', String(lock));
  /* 左右热区的显隐依赖 view.mode，而 mode 会在这里被改（滚轮一缩就从 fit 变 free）：
     不在这一处同步的话，热区会停在「缩过之后还挂着」的状态，直到下一次换图。 */
  syncEdges();
}

/* ---------------- 同目录列表：扫描 / 胶片条 / 翻页 ----------------
 *
 * 设计约束（为什么不是一个 openPath 全做完）：
 *  1. 扫描目录要 stat 几百个文件，48MP 大目录下能到 100ms 量级。和首帧串行做，
 *     首帧预算（340ms）会被它吃掉一截。所以 open 先出图，扫描是后面补的。
 *  2. 扫描结果必须能作废：用户连按 20 次方向键时会有 20 次扫描在飞，
 *     晚到的旧目录结果不能把胶片条刷成上一张图所在的目录（C4 superseded 的同一类问题）。
 *  3. 胶片条默认收起。它是 #stage 的兄弟，展开会改画布尺寸 → previewEdge 变化 →
 *     同一张图的 fit 比例跟着变。baseline 靠窗口尺寸固定才可复现，这条不能破。
 */

function dirOf(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i > 0 ? p.slice(0, i) : p;
}

/**
 * 两个路径是不是同一个文件。
 *
 * 为什么不能直接 `===`（P1-1，两份验收都报了）：清单来自目录扫描（`\` 分隔、原始大小写），
 * 而「打开文件…」的路径来自系统对话框或命令行，分隔符与盘符大小写都可能不同。
 * 比不出来时 idx 就是 -1，状态栏写「— / 12」—— 用户不知道自己在第几张，
 * 而翻页又会从列表里另外一张开始。
 *
 * 只做「同一个盘上同一个文件」需要的最小归一：分隔符统一成 `\`、连续折叠、忽略大小写。
 * 不做 resolve：渲染层没有 path 模块，也不能把 `..` 解释成真实路径（符号链接/8.3 名），
 * 那需要主进程。宁可判不出（退回重扫）也不要猜错。
 */
function samePath(a: string, b: string): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const n = (x: string) => x.replace(/\//g, '\\').replace(/\\{2,}/g, '\\').toLowerCase();
  return n(a) === n(b);
}

/** 扫描代际：每次 open/close 递增，晚到的结果直接丢 */
let filmSeq = 0;
/** 上一次扫过的目录。同一目录换图不需要重扫（见 scanAround 里的短路） */
let scanDirPath = '';
/**
 * 「清单根」（2026-12-07 R9 第 2 条）。
 *
 * 非空 = 当前的 `files` 是这个目录的**递归清单**（`openDirAt` 用 dirTree 扫出来的），
 * 里面可能包含好几层子目录的图。空 = 普通单层清单。
 *
 * 为什么必须有这个变量：`scanDirPath` 只记「图上一次所在的目录」，
 * 递归清单里第一张图往往在某个子目录里，两者不相等，于是 `scanAround` 会
 * 以为「换目录了」→ 重扫那个子目录并把整个清单换掉 ——
 * 表现就是首页「打开文件夹」只显示第一个子文件夹的图。
 */
let listRoot = '';

/** p 是否在 root 这棵树里（含 root 自身）。分隔符与大小写按 Windows 口径拉平 */
function underDir(p: string, root: string): boolean {
  if (!p || !root) return false;
  const n = (x: string): string => x.replace(/\//g, '\\')
    .replace(/\\{2,}/g, '\\').replace(/\\+$/, '').toLowerCase();
  const a = n(p);
  const b = n(root);
  return a === b || a.startsWith(b + '\\');
}

async function scanAround(p: string, opts?: { force?: boolean }): Promise<void> {
  if (!api.scanDir) return;
  /* force = 「盘上刚变过，手上这份不能信」（删除/改名/粘贴之后）。
     两条短路都要跳过；递归清单则按根重扫整棵树。 */
  const force = !!opts?.force;
  const dir = dirOf(p);
  if (force && listRoot && (!p || underDir(p, listRoot))) { await rescanTree(listRoot, p); return; }
  /* 递归清单还管用吗：图在根这棵树里就管用。
     在里面就不用管它在第几层 —— 清单本来就是整棵树，换一张图只是挪 idx。 */
  if (!force && listRoot && underDir(p, listRoot)) {
    const at = files.length ? files.findIndex((f) => samePath(f.path, p)) : -1;
    if (at >= 0) {
      idx = at;
      filmScanAt = performance.now();
      markCurrent();
      updateStatus();
      return;
    }
    /* 清单过期（这张是外部刚放进来的，或者树还没扫完）：按**根**重扫整棵树。
       不能退化成单层扫描 —— 那正是第 2 条的病灶。 */
    await rescanTree(listRoot, p);
    return;
  }
  /* 走到这里说明图不在递归清单里（换了另一棵树/单张打开）：递归清单失效。
     p 为空（没有当前图，比如清空文档时）不动它 —— 那不代表「换了目录」，
     下一次扫描还得靠这个根把整棵树找回来。 */
  if (listRoot && p && !underDir(p, listRoot)) listRoot = '';
  /* 同目录换图不重扫：连翻 20 张会发 20 次 scanDir，每次都在主进程里
     listImages + 写 settings，实测能把某一次首帧顶到 430ms（asar 上出现过）。
     目录没变时只需要在已有列表里找到当前项。 */
  if (!force && dir === scanDirPath && files.length) {
    const at = files.findIndex((f) => samePath(f.path, p));
    /* 目录没变、但这一张不在清单里：清单过期了（外部刚放进来一张），走下面重扫，
       不要停在「idx=-1 但列表还是旧的」这个状态上。 */
    if (at >= 0) {
      idx = at;
      filmScanAt = performance.now();   // 短路也算「清单就位」，否则门禁读到 0 会算出负时间
      markCurrent();
      updateStatus();
      return;
    }
  }
  const seq = ++filmSeq;
  let r: { dir: string; files: FilmFile[] } | null = null;
  try {
    r = await api.scanDir(dir);
  } catch {
    r = null;
  }
  if (seq !== filmSeq) return;              // 已经换到别的图/别的目录了
  filmScanAt = performance.now();
  scanDirPath = r ? dir : '';
  if (!r || !Array.isArray(r.files)) {
    files = [];
    idx = -1;
  } else {
    files = r.files;
    idx = files.findIndex((f) => samePath(f.path, p));
    /* 扫完还找不到：这张图不在这个目录里（从别处打开的单张）。
       旧代码留着旧清单，于是状态栏写「— / 12」、翻页能翻到不相干的图。
       清掉清单是诚实的：没有「相邻的几张」，也就没有翻页。 */
    if (idx < 0) files = [];
  }
  renderFilm();
  updateStatus();
  // 首次打开时 open() 末尾还没有列表，预取被跳过；扫完这里补一次
  schedulePrefetch();
}

/**
 * 递归清单的扫描本身（F2）：与工作台**同一条**扫描（dirTree）。
 *
 * 以前「打开文件夹」走 scanDir（单层）：首页打开一个带子文件夹的目录只有根目录那几张，
 * 把同一个目录加进工作台却是全部 —— 同一个「打开文件夹」，两种结果。
 * 用树而不用「再来一套递归」：深度与节点预算已经在主进程里夹好了，
 * 两处各写一份遍历，迟早又是一处深一处浅。
 * 5000 张封顶：网络盘上一个 10 万张的父目录，进首页不该先卡半分钟。
 */
/** 触顶被截断过的目录（同一个目录只提醒一次，换回来不再重复打扰） */
const treeClippedNoted = new Set<string>();

/** 已经提示过「特别长、建议切宽度」的图（同一张翻回来不再重复弹） */
const longShotNoted = new Set<string>();

/** 清单被 5000 张上限截断时必须说出来 —— 以前是静默截断，
 *  用户看到「1 / 5000」会以为剩下的文件丢了（2026-12-14 场景体检）。 */
/** 本轮扫描被截断的待提示内容。
 *  为什么要「记下来、稍后再弹」：open() 换图成功时会 `showToast('')` 收掉上一条提示
 *  （它说的是上一张的事）。在扫描里直接弹，紧接着打开第一张就被清掉了 —— 实测弹不出来。 */
let pendingClipNote: { dir: string; total: number; shown: number } | null = null;

function noteTreeClipped(dir: string, total: number, shown: number): void {
  const k = pathKey(dir);
  if (treeClippedNoted.has(k)) return;
  treeClippedNoted.add(k);
  pendingClipNote = { dir, total, shown };
}

/** 图开好之后再弹：这时候不会被 open() 里的 showToast('') 收掉。
 *  onlyDir：只认「这一轮扫描的那个目录」。启动/刷新时也可能扫到大目录并留下 pending，
 *  不清掉的话会在用户下一次打开别的文件夹时忽然冒出来（实测：打开 2000 张的目录，
 *  弹的是「阅图」17637 张 —— 那条是启动阶段的残留）。 */
function flushClipNote(onlyDir?: string): void {
  const n = pendingClipNote;
  pendingClipNote = null;
  if (!n) return;
  if (onlyDir && pathKey(n.dir) !== pathKey(onlyDir)) return;
  showToast(`「${baseName(n.dir)}」里一共 ${n.total} 张图，只载入了前 ${n.shown} 张（再多会卡）。要看别的，打开子文件夹就行。`, 5600);
}

/** 树里一共有多少张图。dir:tree 的 budget 只限目录数、不限文件，
 *  所以这个数和 walk 收进清单的数量一比，才知道到底有没有被 5000 截掉。 */
function countTreeFiles(n: LibRawNode): number {
  let c = (n.files ?? []).length;
  for (const ch of n.children ?? []) c += countTreeFiles(ch);
  return c;
}

async function scanTreeRaw(dir: string): Promise<{ list: FilmFile[]; node: LibRawNode | null }> {
  const F2_CAP = 5000;
  const list: FilmFile[] = [];
  /* 深度与节点预算放宽到 16 层 / 1200 节点。用户要求「该文件夹和文件夹下的
     子文件夹图片」全加载 —— 默认的 3 层会在第 4 层断掉，树里有节点、清单里没图。
     上限仍然要有：网络盘上一个几万目录的父目录，打开不该先卡半分钟。 */
  const tree = api.dirTree
    ? await api.dirTree(dir, { keepEmpty: true, maxDepth: 16, budget: 1200 }).catch(() => null)
    : null;
  if (tree && tree.ok && tree.node) {
    const walk = (n: LibRawNode): void => {
      for (const f of n.files ?? []) {
        if (list.length >= F2_CAP) return;
        list.push(f as unknown as FilmFile);
      }
      for (const c of n.children ?? []) {
        if (list.length >= F2_CAP) return;
        walk(c);
      }
    };
    walk(tree.node);
    /* 判据用「树里总数 vs 收进清单数」，不靠 walk 里哪次 return 命中 ——
       最后一层刚好填满 5000 时循环是自然结束的，那一次 return 永远不会走。 */
    const total = countTreeFiles(tree.node);
    if (total > list.length) noteTreeClipped(dir, total, list.length);
    return { list, node: tree.node as LibRawNode };
  }
  if (api.scanDir) {
    const r = await api.scanDir(dir).catch(() => null);
    if (r && Array.isArray(r.files)) {
      if (r.files.length > F2_CAP) {
        list.push(...(r.files.slice(0, F2_CAP) as unknown as FilmFile[]));
        noteTreeClipped(dir, r.files.length, list.length);
      } else {
        list.push(...(r.files as unknown as FilmFile[]));
      }
    }
  }
  return { list, node: null };
}

async function scanTree(dir: string): Promise<FilmFile[]> {
  return (await scanTreeRaw(dir)).list;
}

/**
 * 让主进程把目录监视切到 dir 上，**不要**它返回的清单（R9 第 2 条）。
 *
 * 目录监视是 `scan:dir` 的副作用（见 main.js 的 watchCurrentDir）。递归清单走的是
 * dirTree，压根不经过 scan:dir —— 于是「外部删掉一张图」这条事件没人发，
 * 界面就一直停在已经不存在的图上。这里显式打一次，只为了那一个副作用；
 * 结果直接丢掉（清单已经由 dirTree 扫好了）。
 */
function watchDirQuietly(dir: string): void {
  if (!api.scanDir || !dir) return;
  void api.scanDir(dir).catch(() => null);
}

/** 按递归清单的根重扫整棵树，尽量停在 keepPath 上（R9 第 2 条） */
async function rescanTree(root: string, keepPath?: string): Promise<void> {
  const seq = ++filmSeq;
  const keep = keepPath || currentPath();
  const list = await scanTree(root);
  if (seq !== filmSeq) return;              // 期间又换了图/目录，晚到的结果丢掉
  filmScanAt = performance.now();
  listRoot = list.length ? root : '';
  scanDirPath = root;
  watchDirQuietly(root);
  files = list;
  idx = keep ? files.findIndex((f) => samePath(f.path, keep)) : -1;
  renderFilm();
  updateStatus();
  flushClipNote;                          //：刷新目录时也把截断提示说出来
  schedulePrefetch();
}

/* 缩略图懒加载：只给滚进视口的格子发 IPC。
   285 张的目录一次全要，等于 285 次 260px 解码排队，滚轮会顿。 */
const thumbIO = typeof IntersectionObserver === 'function'
  ? new IntersectionObserver((rows) => {
    for (const row of rows) {
      if (!row.isIntersecting) continue;
      const cell = row.target as HTMLElement;
      // 回调里不能直接引用 thumbIO：它在自己的初始化表达式里，TS 视为可能是 null
      const io = thumbIO;
      if (io) io.unobserve(cell);
      void loadThumb(cell);
    }
  }, { root: null, rootMargin: '160px' })
  : null;

/* 渲染层缩略图缓存（dataURL）。
 *
 * **必须有上限**：P1-60 的第②条判据就是「缓存不许单调涨」。一张 240px 的 dataURL
 * 约 10–20KB，一个 5000 张的目录全缓存下来就是 50–100MB，而且它跟着页面活到关窗 ——
 * 典型表现是「越浏览越吃内存，但永远不崩」，正好被「没崩」这条判据放过。
 *
 * 用 Map 的插入顺序当 LRU：命中时删了再 set（挪到末尾），超上限从头部淘汰。
 * 上限取 600：一屏 6×4=24 格，600 张≈25 屏，正常翻页足够热；按 15KB/张约 9MB。 */
const THUMB_CACHE_MAX = 600;
const thumbCache = new Map<string, string | null>();
function cacheThumb(p: string, url: string): void {
  if (thumbCache.has(p)) thumbCache.delete(p);
  thumbCache.set(p, url);
  while (thumbCache.size > THUMB_CACHE_MAX) {
    const oldest = thumbCache.keys().next();
    if (oldest.done) break;
    thumbCache.delete(oldest.value);
  }
}
/** 诊断：最近若干次 thumbGet 的耗时与是否命中渲染层缓存。首屏慢了要能看出是哪一段 */
const thumbTimes: Array<{ ms: number; hit: boolean }> = [];

async function loadThumb(cell: HTMLElement): Promise<void> {
  const p = cell.dataset.path || '';
  if (!p || !api.thumbGet) return;
  /* 幂等：视口内的格子会被「渲染完立即加载」和 IntersectionObserver 两条路各叫一次，
     不挡住就会每张图发两次 IPC。 */
  if (cell.dataset.l === '1') return;
  cell.dataset.l = '1';
  let url = thumbCache.get(p);
  if (url === undefined) {
    const t0 = performance.now();
    try {
      url = await api.thumbGet(p);
    } catch {
      url = null;
    }
    if (thumbTimes.length < 64) thumbTimes.push({ ms: performance.now() - t0, hit: false });
    // 只缓存命中，失败的留在 null 但不再重试：坏图反复重算会拖死胶片条
    if (url) cacheThumb(p, url);
  } else {
    // 命中也要挪到末尾：否则常用的先被淘汰，LRU 退化成 FIFO
    thumbCache.delete(p);
    thumbCache.set(p, url);
    if (thumbTimes.length < 64) thumbTimes.push({ ms: 0, hit: true });
  }
  if (!url) { cell.classList.add('bad'); return; }
  const img = document.createElement('img');
  img.src = url;
  img.alt = cell.title;
  img.draggable = false;
  cell.appendChild(img);
  /* 打点用 decode() 而不是 appendChild：dataURL 的解码是异步的，
     append 完到真能看见还差一次解码。门禁的「首屏」必须以看得见为准。 */
  void img.decode().then(() => {
    const now = performance.now();
    filmThumbAt = now;
    if (!filmFirstThumbAt) filmFirstThumbAt = now;
  }, () => { /* 坏图留给 bad 标记 */ });
}

/* 胶片条是**虚拟滚动**：只渲染视口附近的格子。
 *
 * 为什么必须虚拟化：2000 张时全量建 DOM 实测 2.9s（预算 300ms），
 * 而且一条 136000px 宽的横向 flex 会让 Chromium 为整条分配 paint 内存，
 * 连开 200 张后的 priv 直接抬到 640MB（空载 205）。这不是「优化」，是不做就过不了验收。
 *
 * 位置换算：格宽 62 + gap 6 = 68。两侧用 .pad 占位撑出总宽度，
 * 保证滚动条长度和真实张数一致，滚到底不会突然变短。
 */
const CELL_W = 70;
const CELL_STEP = 76;         // 70 宽 + 6 gap
const FILM_OVERSCAN = 6;      // 视口两侧各多渲染 6 格，滚动时看不出空白

let filmStart = -1;
let filmEnd = -1;
let filmRaf = 0;
/* 打点：扫描落地 / 首屏窗口建好 / 最后一张缩略图插入。
   门禁靠这三个时间戳判「首屏」，不靠主线程轮询 —— 22 张缩略图解码时
   setTimeout 会被推迟 200ms 以上，轮询测出来的数字是排队时间，不是渲染时间。 */
let filmScanAt = 0;
let filmBuildAt = 0;
let filmThumbAt = 0;
/** 第一张缩略图真正能看见的时间：这是用户感知的「胶片条出来了」 */
let filmFirstThumbAt = 0;

function filmWindow(): { start: number; end: number } {
  const box = $('film');
  const n = files.length;
  if (!n) return { start: 0, end: 0 };
  const vw = box.clientWidth || 1200;
  const left = box.scrollLeft || 0;
  const start = Math.max(0, Math.floor(left / CELL_STEP) - FILM_OVERSCAN);
  const end = Math.min(n, Math.ceil((left + vw) / CELL_STEP) + FILM_OVERSCAN);
  return { start, end: Math.max(start, end) };
}

/** 只动窗口：范围没变就不碰 DOM，否则翻一张图要重建几十个节点 */
function renderFilmRange(force = false): void {
  const rail = $('filmRail');
  const box = $('film');
  const n = files.length;
  if (!n || isHidden(box)) {
    /* 不要在这里把 box.hidden 设成 true：用户刚展开胶片条、还没打开图时会被立刻收起，
       打开新目录后也不再生效（门禁实测 film 全程渲染 0 个格子）。
       空态的指引交给 filmBtn（updateStatus 里按 files.length 控制）。 */
    if (rail.childElementCount) {
      for (const c of Array.from(rail.children) as HTMLElement[]) if (thumbIO) thumbIO.unobserve(c);
      rail.textContent = '';
    }
    filmStart = -1; filmEnd = -1;
    return;
  }
  const w = filmWindow();
  if (!force && w.start === filmStart && w.end === filmEnd) return;
  filmStart = w.start;
  filmEnd = w.end;

  /* 先解除观察、再清空子节点。顺序反了（先 textContent='' 再遍历 children）时
     遍历到的是空数组，旧节点会永远留在 observer 里 —— 每次换图都漏一批。 */
  for (const c of Array.from(rail.children) as HTMLElement[]) {
    if (thumbIO) thumbIO.unobserve(c);
  }
  rail.textContent = '';

  const pad = (wpx: number) => {
    const d = document.createElement('div');
    d.className = 'pad';
    d.style.width = Math.max(0, wpx) + 'px';
    return d;
  };
  rail.appendChild(pad(w.start * CELL_STEP));

  for (let i = w.start; i < w.end; i++) {
    const f = files[i];
    const cell = document.createElement('div');
    cell.className = 'cell' + (i === idx ? ' cur' : '');
    cell.title = f.name;
    cell.dataset.path = f.path;
    cell.dataset.i = String(i);
    const tag = document.createElement('span');
    tag.className = 'idx';
    tag.textContent = String(i + 1);
    cell.appendChild(tag);
    cell.addEventListener('click', () => {
      if (i === idx) return;
      void goTo(i);
    });
    rail.appendChild(cell);
    if (thumbIO) thumbIO.observe(cell); else void loadThumb(cell);
  }

  rail.appendChild(pad((n - w.end) * CELL_STEP));
  filmBuildAt = performance.now();

  /* 视口内的缩略图**立即**发起，不等 IntersectionObserver。
     IO 的回调是分批投递的（实测一批 4 个），22 张要 6 批 ≈ 340ms，
     而主进程本来能 8 路并发。IO 只留着管滚动时的增量加载。 */
  const vw = box.clientWidth || 0;
  const left = box.scrollLeft || 0;
  for (let i = w.start; i < w.end; i++) {
    const cellLeft = i * CELL_STEP;
    if (cellLeft + CELL_W <= left || cellLeft >= left + vw) continue;
    const el = rail.querySelector(`.cell[data-i="${i}"]`) as HTMLElement | null;
    if (el) void loadThumb(el);
  }
}

function renderFilm(): void {
  /* 清单变了（新目录 / 删空 / 重扫）：先处理「该收起来」这一半。
     展开那一半交给 applyFilm —— 每次换图都 fitCanvas 会把用户手上的缩放
     和位置抹掉，而换图本来就有自己的落位逻辑。 */
  const box = $('film');
  if (!files.length && !box.hidden) {
    box.hidden = true;
    fitCanvas();
    syncFilmBtn();
  }
  filmStart = -1;
  filmEnd = -1;
  filmFirstThumbAt = 0;   // 新一轮首屏重新计「第一张」
  renderFilmRange(true);
  markCurrent();
}

/** 滚动时重算窗口。rAF 节流：scroll 事件一次滚轮能给几十个 */
function onFilmScroll(): void {
  if (filmRaf) return;
  filmRaf = requestAnimationFrame(() => {
    filmRaf = 0;
    renderFilmRange();
  });
}

/** 当前格滚进视野。翻到窗口外（点胶片条跳转）时必须跟上，否则高亮看不到 */
function revealFilmCurrent(): void {
  const box = $('film');
  if (isHidden(box) || idx < 0) return;
  const vw = box.clientWidth || 0;
  const left = idx * CELL_STEP;
  if (left < box.scrollLeft) {
    box.scrollLeft = Math.max(0, left - CELL_STEP * 2);
  } else if (left + CELL_W > box.scrollLeft + vw) {
    box.scrollLeft = Math.max(0, left - vw + CELL_STEP * 2);
  }
}

/** 只改高亮，不重建 DOM：重建会让已经加载好的缩略图全部重来一遍 */
function markCurrent(): void {
  const rail = $('filmRail');
  for (const el of Array.from(rail.children) as HTMLElement[]) {
    el.classList.toggle('cur', Number(el.dataset.i) === idx);
  }
  /* 不用 scrollIntoView：它会把整条轨道横移，滚动过程中窗口反复重算，
     连续翻页时胶片条会抖。直接算目标 scrollLeft 更可控，也少一次 layout 冒泡。 */
  revealFilmCurrent();
}

/**
 * ---- 胶片条（P1-03，2026-12-06 用户拍板重新上线）----
 *
 * 之前把「在哪些界面出现」和「怎么出现」混成了一句「三态」，谁都定不下来，
 * 于是整条被 `display:none` 压死。拆开之后是两件事：
 *
 * **A. 哪些界面出现**：单张要（扫图时得知道在第几张、后面几张长什么样）、
 *    工作台永不（它自己就是缩略图墙）、编辑永不。
 * **B. 怎么出现**：单张可手动开合、默认收起且不记忆；编辑态按钮禁用。
 *    **不用悬停** —— 悬停会让底部在 96 和 0 之间跳，鼠标划过边缘图片就上下位移，
 *    这是看图软件最容易让人燥的点，比少 96px 画布严重得多。
 *
 * 所以是「一个开关 + 两个恒假」：
 *   - 单张：`filmPref`（会话内开关，默认 false，不记忆）
 *   - 工作台：恒 false（按钮也置灰）
 *   - 编辑：恒 false
 */
/* （2026-12-11 用户）：胶片条**默认关闭，而且不记忆**。
   以前 localStorage 里存 `pv.film`，上次开着这次一启动就少 96px 画布；
   现在只保留会话内开关：打开软件是收起的，离开单张浏览自动收起。 */
let filmPref = false;
/* 清掉旧版本留下的偏好键：新版不再读写它，留着只会在排查时误导。 */
try { localStorage.removeItem('pv.film'); } catch { /* 隐私模式 */ }

function filmWant(): boolean {
  if (gridMode) return false;
  /* 编辑面板开着 = 编辑态，胶片条一律禁用。
     以前编辑态还留一个 filmEditOpen 的临时开关，面板一开按钮仍能点开带子；
     用户要的是「胶条和编辑面板互斥」，所以这里直接封死，退出编辑再按默认关闭。 */
  if (editingLocked()) return false;
  return filmPref;
}

/** 只同步按钮：updateStatus 每换一张图都会跑，这里不能做重排 */
function syncFilmBtn(): void {  const btn = $('filmBtn') as HTMLButtonElement | null;
  if (!btn) return;
  const on = !isHidden($('film'));
  const lock = editingLocked();
  btn.disabled = gridMode || lock;
  btn.classList.toggle('on', on);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.title = gridMode
    ? '工作台本身就是缩略图墙，不显示胶片条'
    : lock ? '编辑时收起胶片条'
      : on ? '收起胶片条（L）' : '展开胶片条（L）';
}

/**
 * 左右切图热区（P2-01）的显隐。
 *
 * 只在「单张 + 适应窗口 + 非编辑 + 有前后张」时给：
 *   · 放大态（`mode !== 'fit'`）的边缘是**继续拖**的手势区 —— 用户把图往边上推，
 *     还想再看一点，这时候翻页是最恼人的打断；
 *   · 编辑态的左右边缘常常正是手柄/描边的位置，热区会把拖拽变成翻页；
 *   · 首张不给左、末张不给右：翻页本身是首尾相接的，但「第一张再往左」绕到最后一张
 *     不是用户在左边缘点击时想要的。
 */
function syncEdges(): void {
  const p = $('edgePrev') as HTMLButtonElement | null;
  const n = $('edgeNext') as HTMLButtonElement | null;
  if (!p || !n) return;
  /* R9：「宽度」档也出热区。宽度档横向已经铺满、没有可拖的余地，
     热区不会和「拖到边缘再看一点」打架；「1:1」「填满」仍然隐藏 ——
     那两档真的要左右拖，热区盖上去会抢走起手点。

     第 1 条（用户）：**首尾也显示**，点了只提示「已经是第一张/最后一张」。
     顺手修掉了「点快一点按钮就消失」：原来判据里有 `!!cur` 与首尾两条，
     翻页的瞬间 `cur` 会短暂为空 → 两颗热区一起 hidden → 第二下落在画布上，
     变成双击「切 1:1 / 适应窗口」（用户看到的就是「图突然放大了一下」）。
     现在显隐只由「单张浏览 + 非编辑 + 有清单 + 这两档」决定，翻页过程中不会抖。 */
  const ok = !gridMode && !editingLocked()
    && files.length > 0 && idx >= 0
    && (view.mode === 'fit' || view.mode === 'width');
  p.hidden = !ok;
  n.hidden = !ok;
}

/** 真正改显隐。会变 #stage 高度，所以要重排一次画布 */
function applyFilm(): void {
  const box = $('film');
  const want = filmWant() && files.length > 0;
  const was = !isHidden(box);
  if (was === want) {
    syncFilmBtn();
    if (want) renderFilmRange();
    return;
  }
  box.hidden = !want;
  /* 展开/收起都改 #stage 的高度。fitCanvas 是「中心不动」的实现（C5 里改过），
     重排不会把视野甩到左上角。 */
  fitCanvas({ animate: true });
  /* 再量一次：`hidden` 刚生效时，某些时序下 getBoundingClientRect 仍返回旧高度
     （2026-12-07 探针在无焦点窗口实测：进透视时胶片条收起，画布从 734 变 830，
     但 fit 的目标按 734 算完就定住了，ty 停在 8.87 而不是 68.8）。
     下一拍布局一定稳定；尺寸没变时 fitCanvas 自己会早退，不会白算。 */
  window.setTimeout(() => fitCanvas({ animate: true }), 0);
  if (want) {
    renderFilm();
  } else {
    /* 收起时把格子放掉：22 个 img 留着白占内存，下次展开 renderFilm 会 force 重建 */
    const rail = $('filmRail');
    for (const c of Array.from(rail.children) as HTMLElement[]) {
      if (thumbIO) thumbIO.unobserve(c);
    }
    rail.textContent = '';
    filmStart = -1;
    filmEnd = -1;
  }
  syncFilmBtn();
}

/** 展开/收起。`force` 由 `__pv.setFilm` 与 L 键传 */
function toggleFilm(force?: boolean): void {
  if (gridMode) return;                  // 工作台没有出口（按钮也是 disabled 的）
  /* 编辑面板开着时按钮是灰的，键盘 L 也不能绕过去。 */
  if (editingLocked()) { syncFilmBtn(); return; }
  const cur = filmWant();
  const next = force === undefined ? !cur : !!force;
  if (next === cur) { syncFilmBtn(); return; }
  filmPref = next;
  applyFilm();
}

/** 编辑态进出时补一次。挂在 draw 上而不是六个面板的 open/close 里：
    面板开关路径太多（toggle* / closeOtherTools / 快捷键 / Esc），
    漏一个就会出现「进了编辑态胶片条还在」或「退出了它还是收着」。 */
let filmLockMemo = false;
function filmTick(): void {
  const lock = editingLocked();
  /* 工具态的光标语言：画布先显示准星；#cv 上的裁剪/抠图/透视行内 cursor 优先。
     这一段放在 memo 早退之前，首次进入/退出也能立即切过来。 */
  const stageEl = $('stage');
  if (stageEl) stageEl.classList.toggle('editing', lock);
  if (lock === filmLockMemo) return;
  filmLockMemo = lock;
  /* 进编辑就把单张的开关关掉：编辑态禁用带子，退出编辑后也保持默认收起，
     不出现「关掉面板它自己又弹回来」。 */
  if (lock) filmPref = false;
  applyFilm();
}

/** HTMLElement.hidden 在 DOM 类型里是 boolean | "until-found"，这里统一成 boolean */
function isHidden(el: HTMLElement): boolean {
  return !!el.hidden;
}

/**
 * 空状态（2026-12-04）。两份验收都判了同一条 P0：
 * 全新启动是一整块黑屏，没有一个字、没有一个入口，底部还写着「这个文件夹里没有图片」
 * —— 而从没打开过文件夹，这句话本身就是错的。
 *
 * 这里只管「显示什么形态」：有图 / 网格 / 从没打开过 / 打开的是空目录。
 * 文案分开是本条的一半价值：两种空状态说的不是一件事。
 */
let everOpened = false;
function updateEmpty(): void {
  const box = $('empty');
  if (!box) return;
  const show = !cur && !gridMode && openBusy === 0;
  box.hidden = !show;
  if (!show) return;
  const t = $('emptyTitle');
  if (t) t.textContent = everOpened ? '这个文件夹里没有图片' : '打开一张图片开始';
}
/** 状态栏「窗口 W × H」这一格（R3）。
 *  量的是 #stage 的盒子，不是 window.innerWidth：左栏与右侧工具面板都会压画布，
 *  而「26%」的分母正是这块可用区。窗口变宽 200px、但左栏同时撑开 200px 时，
 *  图一点没变大 —— 报 innerWidth 就成了「窗口变大了，图怎么没变」。
 *  单独成一个函数是因为拖动窗口时只有它需要重写：updateStatus 会顺带重算尺寸、
 *  体积、按钮可用性，那些与窗口大小无关。 */
function winSizeLabel(): string {
  const stg = $('stage');
  return stg ? `窗口 ${stg.clientWidth} × ${stg.clientHeight}` : '';
}

function updateWinLabel(): void {
  const el = $('stWin');
  if (el) el.textContent = gridMode ? '' : winSizeLabel();
}

/**
 * 面板让位后重排画布（2026-12-06）。
 *
 * **不能只靠 ResizeObserver**：窗口没有焦点、或被系统判为不可见时，渲染帧不产生，
 * RO 的回调就不投递 —— 于是 `--dock` 从 0 变成 320 之后，canvas 的 backing store
 * 还停在旧宽度，而 CSS 已经把它摁进窄盒子。后果是 `(clientX-left)*dpr` 换算出来的
 * 像素偏左，旋转面板的吸管取到隔壁色带（gate 的 rotchk/picker：发 570 收 570，
 * 实取 #20b040 应 #2040d0）。
 *
 * 用「读一次 --dock，变了就重排」兜底：updateStatus 是每条面板开关都会走的路，
 * 一次 getComputedStyle 比监听八处开关便宜，也不会漏掉新加的面板。
 */
let dockMemo = '';
let libMemo = '';
function syncDock(): void {
  const v = getComputedStyle(document.body).getPropertyValue('--dock').trim() || '0px';
  /* 左栏 `--libly` 和右侧 `--dock` 一样会改变可用画布宽度。
     以前只盯 --dock，工作台收起那一帧 fit 用的还是 1270px 的旧宽度，
     于是「胶片条开着 → 工作台双击 → 回单张」偶尔整张图偏左。 */
  const l = getComputedStyle(document.body).getPropertyValue('--libly').trim() || '0px';
  if (v === dockMemo && l === libMemo) return;
  dockMemo = v;
  libMemo = l;
  /* animate：面板开合会改变画布尺寸，但这里**不能**再走插值 ——
     用户第 15 条：从旋转/裁剪切回编辑时，画面会先画在右边再动画跳回左边。
     面板让位本来就是一步到位的布局变化，直接重排；窗口 resize 仍走即时路径。 */
  fitCanvas({ animate: false });
}

function updateStatus(): void {
  /* 面板让位/还位之后画布必须跟着变宽窄（见 syncDock 的注释）。放最前面：
     后面几段读的都是「这一帧的盒子」，晚一步会把旧尺寸写进状态栏。 */
  syncDock();
  /* 页签摘要（框多大 / 转几度）挂在状态刷新里：拖动框、敲角度都不经过 ctSync，
     只有 updateStatus 是每条路都会走的。 */
  ctSummary();
  /* 角度只是一个 pending 量，尺寸仍报源文档尺寸、角度跟在后面。 */
  const rs = rot.state();
  const psx = ps.state();
  let extra = '';
  if (psx) extra = ` · 透视 ${psx.check.ok ? `${psx.out.w}×${psx.out.h}` : '四角不合法'}`;
  else if (rs && !rs.identity) extra = ` · 旋转 ${fmtAngle(rs.angle)}`;
  /* 标注不是几何变换，但它改了「存下来会是什么」，所以也进状态栏。
     面板收起后仍然显示 —— 场景是常驻的。 */
  const anCount = an.state().count;
  if (anCount) extra += ` · 标注 ${anCount} 个`;
  /* 调色同理：面板收起后参数还在，状态栏得说一声 ——
     否则「存下来为什么偏黄」只能靠打开面板才发现。 */
  if (toneOn()) extra += ` · 调色 ${toneSummary()}`;
  $('stSize').textContent = !failName && cur ? `${srcW} × ${srcH}${extra}` : '';
  /* 窗口尺寸（R3）：这一格是「26%」的分母。取 #stage 的盒子而不是 window.innerWidth ——
     左栏（--libly）与右侧工具面板（--dock）都会压缩画布，用户看到的是那块可用区。 */
  $('stWin').textContent = winSizeLabel();
  /* 位置：有列表时写「第 3 / 12 张」，没有列表就空着。
     以前写 `${idx+1 or '—'} / ${files.length}`：打开的是目录外的单张时就是「— / 12」，
     用户不知道自己在第几张，也不知道翻页会翻到哪儿。现在——没有列表就不显示这一节。
     **工作台不写这一格**：那边由 updateGridStatus() 写「已选 N」，
     两处都写会让「切到工作台再翻一张」把选中数冲成「第 7 / 56 张」。
     P2-16：两处都收进 syncIndexLabel()，按 gridMode 分派，不再抢同一个节点。 */
  syncIndexLabel();
  /* 顶栏翻页胶囊（R3）：文案与显隐都跟着「有没有列表」走。
     只有一张时不显示 —— 一颗永远灰着的 ‹ › 只会让人以为翻页坏了。 */
  $('stPage').textContent = files.length && idx >= 0 && !failName ? `${idx + 1} / ${files.length}` : '';
  const pg = $('pager');
  if (pg) pg.hidden = gridMode || !(files.length > 1 && idx >= 0 && !failName);
  /* 体积：用户挑图、发图时最先看的就是它，而之前只有属性面板里有 */
  $('stBytes').textContent = !failName && cur && last && last.bytes ? fmtBytes(last.bytes) : '';
  /* 文件夹：可牺牲的一项（省略号 + 右对齐省略），它是「这是哪儿」的补充 */
  const dpath = scanDirPath || (last ? dirOf(last.path) : '');
  /* 打开失败时写成「打不开：xxx.jpg」：那时候画面上是上一张，尺寸/体积/第几张
     全都不属于用户刚点的那个文件 —— 继续显示就成了「解码失败 6000 × 4000」，
     读起来像「这张坏图是 6000×4000」（验收报告点名的误导）。 */
  $('stPath').textContent = failName ? `打不开：${failName}` : (cur ? dpath : '');
  $('stPath').title = failName ? failName : dpath;
  /* 脏标记（P1）：改了但没保存时文件名旁一个圆点。
     扫描/调色都是「参数化编辑」，面板一关画面还是改过的样子，而之前没有任何提示 ——
     用户以为原图坏了。 */
  const dr = $('dirty');
  if (dr) dr.classList.toggle('on', hasUnsavedChanges());
  /* 无文档时「保存/导出」必须按不了：它们的外观之前和可用时一模一样。
     两者条件不同：保存必须有「正在看的这一张」，导出只要列表里还有图就能批量 ——
     网格态把导出一起灰掉，等于把批量导出锁在门外。 */
  const hasDoc = !!cur && !gridMode;
  const canExport = hasDoc || files.length > 0;
  syncUndoButtons();
  const sb = $('saveBtn') as HTMLButtonElement | null;
  if (sb) sb.disabled = !hasDoc;
  const eb = $('exBtn') as HTMLButtonElement | null;
  if (eb) eb.disabled = !canExport;
  /* 工作台态只报「哪个库、多少张、选了几张」：尺寸 / 体积 / 路径都属于「当前这一张」，
     而工作台没有「当前这一张」（cur 可能还是切过去之前那张）——
     继续显示就变成「网格里 56 张，状态栏却写着 6000 × 4000」。 */
  if (gridMode) {
    $('stSize').textContent = '';
    $('stWin').textContent = '';
    $('stBytes').textContent = '';
    $('stPath').textContent = '';
  }
  updateEmpty();

  /* 画布对读屏器是一个空盒子（canvas 没有可读内容）。把「现在看的是哪个文件、
     多大、第几张」写进 aria-label，读屏用户按 Tab 到画布时才知道自己在看什么（P1-59）。
     不写 role="img" 之外的东西：拖拽/缩放这些交互靠快捷键，读屏里解释不了也不必解释。 */
  const cvEl = $('cv');
  if (cvEl) {
    const f = cur && files.length && idx >= 0 ? files[idx] : null;
    const fname = f ? (f.name || f.path.replace(/^.*[\\/]/, '')) : '';
    cvEl.setAttribute('aria-label', cur
      ? `查看区：${fname || '当前图片'}，${srcW} × ${srcH}${files.length ? `，第 ${idx + 1} 张，共 ${files.length} 张` : ''}`
      : '查看区：未打开图片');
  }
  const p = $('prev') as HTMLButtonElement;
  const n = $('next') as HTMLButtonElement;
  /* 首尾相接之后，边界不再是「不可用」而是「绕到另一头」。
     只有不到 2 张时才真的没得翻（单张翻自己 = 重新解码同一张，纯损耗）。 */
  const canStep = files.length > 1 && idx >= 0;
  p.disabled = !canStep;
  n.disabled = !canStep;
  /* 胶片条开关（P1-03）：只同步亮/灭与文案，**不动显隐** ——
     这里每换一张图都会跑，重排画布不能挂在这条路上（显隐由 applyFilm 负责）。 */
  syncFilmBtn();
  /* 左右切图热区（P2-01）：随「第几张 / 是不是适应窗口 / 有没有进编辑」变 */
  syncEdges();
  /* 「编辑 ▾」亮着 = 有一个编辑面板正开着。为什么在这一处点：
     所有面板的开关最后都会走到 updateStatus（各 toggle/exit 都调它），
     一处比八个面板各点一次自己的按钮可靠 —— 也不会再出现「按 C 开了裁剪、
     但按钮没亮」那种两套状态。 */
  const toolOn = editingLocked();
  $('editBtn').classList.toggle('on', toolOn);
  /* 编辑期间不许换图（2026-12-05 R2 通用 24）：
     面板开着的时候「打开」和「工作台」置灰 —— 换一张图，当前这张没保存的编辑
     就跟着没了，而用户点的时候未必意识到这一点。退出面板（按 Esc / 点完成）才恢复。
     `#openMore` 是同一个菜单的第二个入口，必须一起灰，只灰一个是假锁。 */
  const lockPick = toolOn;
  for (const id of ['open', 'openMore', 'libBtn']) {
    const b = document.getElementById(id) as HTMLButtonElement | null;
    if (b) b.disabled = lockPick;
  }
  /* 2026-12-09（用户第 5 条）：编辑期间缩放档位与滚轮开关一起置灰 ——
     编辑态下缩放由画布手势接管，顶栏这几颗按下去只会和面板读数打架。 */
  for (const id of ['zfit', 'zwidth', 'zfill', 'z100', 'zlock', 'wheel']) {
    const b = document.getElementById(id) as HTMLButtonElement | null;
    if (b) b.disabled = lockPick;
  }
  /* 2026-12-09（用户第 3 条）：「张数」= 「编辑」左边那颗翻页胶囊（‹ 3/6 ›）。
     编辑中不许换图，它也得跟着灰 —— 只灰按钮不灰张数等于假锁。 */
  const pager = document.getElementById('pager');
  if (pager) {
    pager.classList.toggle('off', lockPick);
    pager.style.opacity = lockPick ? '0.45' : '';
    pager.style.pointerEvents = lockPick ? 'none' : '';
    for (const id of ['prev', 'next']) {
      const b = document.getElementById(id) as HTMLButtonElement | null;
      if (b && lockPick) b.disabled = true;
    }
  }
  /* 进入编辑页（裁剪/旋转/透视/标注/调色/扫描/抠图）自动退出全屏。
     放在 updateStatus 的统一出口，菜单、快捷键、API 三条入口都覆盖。 */
  if (toolOn) leaveFullscreenForEdit();
  document.body.classList.toggle('editing', toolOn);
}

/** 有编辑面板开着（= 当前这张图处于编辑态）。
 *  2026-12-05 R2 通用 24：这个状态要「锁住换图」—— 顶栏两颗按钮置灰、F9/Ctrl+O 拦下来。
 *  写成函数是因为 updateStatus 与快捷键两条路都要问同一个问题，
 *  两处各写一遍表达式，迟早出现「按钮灰了但按 F9 还能开工作台」。 */
function editingLocked(): boolean {
  return !!crop.state() || rot.active() || ps.active() || an.active()
    || !isHidden($('tn')) || !!scanCtl?.active() || !!matteCtl?.active();
}

/** 目标文件还在不在。翻页要跳过被删掉的那几张（B1 类「文件已不在」） */
async function exists(p: string): Promise<boolean> {
  if (!api.statPath) return true;
  try {
    const r = await api.statPath(p);
    return !!r && !(r as { dir?: boolean }).dir;
  } catch {
    return false;
  }
}

/**
 * 翻页的导航状态。
 *
 * 为什么不是「一次点击 = 一次 open」：用户按住方向键会在一帧里连发十几次，
 * 每次都真的解码一张，队列排到几百毫秒后，画面看起来像卡住。
 * 旧壳靠超时 + superseded 丢掉中间的，效果是「最后一张赢」。
 * 这里用同一个思路但更直接：连击只把 navTarget 往后推，真正的 open 只对最终目标做一次。
 */
let navTarget = -1;
let navRunning = false;

/** 列表还没扫完时先等它：open 是先出图后扫描，紧接着按方向键会读到空列表 */
async function ensureList(): Promise<boolean> {
  if (files.length) return true;
  if (!last || !last.path) return false;
  await scanAround(last.path);
  return files.length > 0;
}

/** 跳到指定下标（胶片条点击、Home/End 用）。目标被删就往后找第一张还在的 */
async function goTo(i: number): Promise<Timings | null> {
  if (!(await ensureList())) return null;
  if (i < 0) i = 0;
  if (i >= files.length) i = files.length - 1;
  for (let j = i; j < files.length; j++) {
    if (await exists(files[j].path)) {
      idx = j;
      const t = await open(files[j].path, { keepView: lock, why: 'nav' });
      if (!t.error) { markCurrent(); updateStatus(); }
      return t;
    }
  }
  return null;
}

/** 把任意下标折回 [0, n)。负数也要对：`-1 % 5` 在 JS 里是 -1，多了这一步才是 4 */
const wrapIdx = (i: number, n: number): number => ((i % n) + n) % n;

/**
 * 翻一张。dir = +1 下一张，-1 上一张。
 *
 * **到边界回绕**（P0 原文「文件夹内循环」，旧壳 `step()` 是 `(i + delta + n) % n`）。
 * 这一版之前写成「到边界就停」，理由是「绕回是意外行为」——但那是 F1 自己加的判断，
 * 和 P0 与旧壳都不一致，用户已定：按 P0 收口，不做成设置项。
 *
 * 已删除的条目沿同方向跳过；**最多找一圈**，全被删了就停住，不能死循环。
 * 只有一张时两个方向都是 no-op —— 不能「翻到自己」再重新解码一遍。
 */
async function goStep(dir: number): Promise<Timings | null> {
  if (!(await ensureList())) return null;
  const n = files.length;
  if (idx < 0 || n <= 1) return null;

  // 上一次导航还没完成时，把目标接着往后推（回绕后推进），不另起一次 open
  const from = navTarget >= 0 ? navTarget : idx;
  navTarget = wrapIdx(from + dir, n);
  if (navRunning) return null;

  navRunning = true;
  let out: Timings | null = null;
  try {
    while (navTarget >= 0) {
      let goal = navTarget;
      navTarget = -1;                 // 取走当前目标；等待期间的新点击会再把它设回来
      let found = false;
      for (let i = 0; i < n; i++) {   // 一圈的预算：全删了就自然停
        if (await exists(files[goal].path)) { found = true; break; }
        goal = wrapIdx(goal + dir, n);
      }
      if (!found) break;
      const t = await open(files[goal].path, { keepView: lock, why: 'nav' });
      if (t.error) break;
      idx = goal;
      markCurrent();
      updateStatus();
      out = t;
    }
  } finally {
    navRunning = false;
    navTarget = -1;
  }
  return out;
}

/* ---------------- 打开 ---------------- */

/**
 * 目标长边：视口 × dpr，上限是用户选的档（默认 2000）。
 *
 * 为什么上限可改：2000 是 S4 实测出来的默认值（解码是瓶颈，再大也不更快），
 * 但内存紧张的机器上 1600 能把预览位图从 16MB 压到 6.8MB —— 这是用户该自己能选的档。
 * 三档的合法性在主进程夹取（SET.PREVIEW_EDGES），这里只负责用。
 */
let prefEdge = PREVIEW_MAX_EDGE;
function previewEdge(forced: number): number {
  if (forced > 0) return forced;
  const v = Math.max(cv.clientWidth, cv.clientHeight) * dpr();
  return Math.min(prefEdge, Math.max(800, Math.ceil(v)));
}

/* ---------------- 快捷键表（F11） ----------------
 * 键位由主进程下发（settings.shortcuts），这里是「规范键位 → 动作」的反查表。
 *
 * 为什么不在这里写死 if (k === 'c')：那样用户改不了键，也做不了冲突检测 ——
 * 冲突检测的前提是「所有键位都在一张表里比较」。散落的 if 链做不到这件事，
 * 而它能带来的唯一好处是「少一次 Map 查询」。
 *
 * Ctrl 与 Meta 在匹配时都算 Ctrl：Windows 上没有 Cmd，Mac 上用户习惯 Cmd+S。
 * settings 里 Meta 与 Ctrl 是两个不同的键（用户可以把某个动作绑到 Meta+X），
 * 但从**事件**侧永远不会解析出 Meta —— Mac 上按 Cmd 会被当成 Ctrl，
 * 于是默认的 Ctrl+S 在 Mac 上仍然能保存。这个取舍写在 P1-37 里。 */
let keymap: Record<string, string> = {};
let keyRev = new Map<string, string>();

function setKeymap(m: Record<string, string>): void {
  keymap = { ...m };
  keyRev = new Map();
  for (const id of Object.keys(keymap)) {
    const c = canonicalKey(keymap[id]);
    /* 撞车时先到先得：主进程迁移已经把撞车解掉了，这里只是不让自己崩 */
    if (c && !keyRev.has(c)) keyRev.set(c, id);
  }
}

/** 事件 → 规范键位。认不出来返回 null（修饰键单独按、输入法键等） */
function specOfEvent(e: KeyboardEvent): string | null {
  const single = canonicalKey(e.key);
  if (!single) return null;
  const mods: string[] = [];
  if (e.ctrlKey || e.metaKey) mods.push('Ctrl');
  if (e.shiftKey) mods.push('Shift');
  if (e.altKey) mods.push('Alt');
  return [...mods, single].join('+');
}

function actionOf(e: KeyboardEvent): string | null {
  if (!keyRev.size) return null;
  const spec = specOfEvent(e);
  return spec ? (keyRev.get(spec) || null) : null;
}

/**
 * 按长边算缩放，且不放大。
 * 同时传 resizeWidth + resizeHeight：只传一个时另一边按原比例推，长图会失控。
 */
function previewDims(w: number, h: number, maxEdge: number) {
  const long = Math.max(w, h);
  const scale = long > 0 ? Math.min(1, maxEdge / long) : 1;
  return {
    w: Math.max(1, Math.round(w * scale)),
    h: Math.max(1, Math.round(h * scale)),
    scale
  };
}

/**
 * 把「已经按 EXIF 转正的位图」还原成「文件里真实存的像素方向」（P1-12）。
 *
 * **为什么不能靠 `createImageBitmap(blob, { imageOrientation: 'none' })`**：
 * 本机 Chromium 150 实测三种取值（不传 / 'none' / 'from-image'）对方向 6 的图
 * 全部返回 240×320（转正后），也就是规范里的 'none' 在实现里被当成默认值忽略了。
 * 探针见 docs/f4-exif-orient-2026-12-01.md §2。字典成员取值非法/不支持时是**静默忽略**，
 * 所以这条路只能自己走：解完再反向变回来。
 *
 * 参数 o 是**文件里写的**方向（1..8）。八种变换里 2/3/4/5/7 是自逆的（做两次回原样），
 * 6 与 8 互为逆 —— 所以「还原」就是把同一个方向再作用一次。
 * 只在整数平移 + 90° 旋转下工作，不经过重采样，关掉平滑即可保证逐像素一致。
 */
function unorient(src: ImageBitmap, o: number): ImageBitmap {
  if (!o || o < 2 || o > 8) return src;
  const sw = src.width;
  const sh = src.height;
  const swap = o >= 5 && o <= 8;      // 5~8 会有一次宽高互换
  const dw = swap ? sh : sw;
  const dh = swap ? sw : sh;
  let oc: OffscreenCanvas;
  try { oc = new OffscreenCanvas(dw, dh); } catch { return src; }
  const c = oc.getContext('2d', { alpha: true });
  if (!c) return src;
  c.save();
  switch (o) {
    case 2: c.translate(dw, 0); c.scale(-1, 1); break;              // 水平镜像
    case 3: c.translate(dw, dh); c.rotate(Math.PI); break;          // 180°
    case 4: c.translate(0, dh); c.scale(1, -1); break;              // 垂直镜像
    case 5: c.transform(0, 1, 1, 0, 0, 0); break;                   // 沿主对角线转置
    /* 6 与 8 是八种里**唯一一对互逆**的（其余六种自逆），所以这里最容易写反 ——
       第一版就是把这两个对调了：方向 2/3/4/5/7 全绿，只有 6 四角变成「黄蓝绿红」
       （正好是 180° 的结果），一眼看不出是"转多了"还是"转少了"。
       记法：6 = 显示时顺时针 90，还原就**逆**时针 90（左上角落到左下角）。 */
    case 6: c.translate(0, dh); c.rotate(-Math.PI / 2); break;      // 顺时针 90 的逆
    case 7: c.transform(0, -1, -1, 0, dw, dh); break;               // 沿反对角线转置
    case 8: c.translate(dw, 0); c.rotate(Math.PI / 2); break;       // 逆时针 90 的逆
    default: c.restore(); return src;
  }
  c.imageSmoothingEnabled = false;    // 只搬像素，不做任何重采样
  c.drawImage(src, 0, 0);
  c.restore();
  return oc.transferToImageBitmap();
}

/**
 * 解码后是否需要还原、要还原成哪个方向。0 = 不需要。
 *
 * 只有「开关关掉」且「文件里真有方向」才需要。开关开着时 Chromium 已经按 EXIF 转好了，
 * 而且那正是用户要的。
 */
function unorientOf(exifRaw: number): number {
  return !prefExifOrient && exifRaw >= 2 && exifRaw <= 8 ? exifRaw : 0;
}

/**
 * 还原前要按**转正后的尺寸**去解码。
 *
 * 方向 6 的源 320×240，Chromium 交回来的是 240×320。若照 srcW/srcH（关掉时是原始 320×240）
 * 去 resize，会先把 240×320 压成 320×240，再逆变换回 240×320 —— 尺寸对、内容糊，
 * 而且这类"糊"在缩略图上根本看不出来。所以 5~8 要换一次宽高。
 */
function decodeDimsFor(sw: number, sh: number, exifRaw: number, unO: number): { w: number; h: number } {
  return unO && exifRaw >= 5 ? { w: sh, h: sw } : { w: sw, h: sh };
}

/** 文件头解析不出尺寸时的兜底：先全解，再用 OffscreenCanvas 按长边缩一次。
 *  不做方向还原 —— 那一步统一在 open() 里做一次，理由见调用处的注释。 */
async function decodeUnknownSize(blob: Blob, maxEdge: number): Promise<ImageBitmap> {
  const full = await createImageBitmap(blob);
  const long = Math.max(full.width, full.height);
  if (long <= maxEdge) return full;
  const d = previewDims(full.width, full.height, maxEdge);
  try {
    const oc = new OffscreenCanvas(d.w, d.h);
    const octx = oc.getContext('2d', { alpha: true })!;
    octx.imageSmoothingQuality = 'low';
    octx.drawImage(full, 0, 0, d.w, d.h);
    full.close();
    return oc.transferToImageBitmap();
  } catch {
    // 连 OffscreenCanvas 都没有（极老内核）：退回按宽缩放，至少别 0 尺寸
    full.close();
    return createImageBitmap(blob, { resizeWidth: maxEdge, resizeQuality: PREVIEW_RESIZE_QUALITY });
  }
}

/* 调用 open 的次数。qa 用它判「只有一张时按翻页，是不是又解了一遍同一张」——
   时序和像素都看不出来（画面本来就一样），只有计数能证明它是 no-op。 */
let openCount = 0;
/* 最近几次 open 的来源。只在 superseded 时回读，正常路径不受影响（一个 8 元素数组的 push）。 */
const openLog: Array<{ at: number; path: string; why: string }> = [];

/** 在途 open 的计数。只给 onDirChanged 用：外部变化想「重开同一张」时，
 *  如果这张正在打开，重开等于把它自己顶掉（d72 的 format/tif/open 就这么红的：
 *  trace 里 tif 的 gate 打开与 dirdiff 重开只差 110ms，后者把前者判成 superseded）。
 *  用计数而不是布尔，是因为并发打开时最后一个退出才归零。 */
let openBusy = 0;

async function open(p: string, opts?: { maxEdge?: number; keepView?: boolean; why?: string; flat?: boolean }): Promise<Timings> {
  openBusy++;
  /* B1：先收掉首页再解码。`cur` 要等位图解码完才赋值，6000×4000 要几十到几百毫秒，
     这段时间以前 `show` 为 true —— 用户双击一张图，先闪一下「打开一张图片开始」。
     用 openBusy 而不是新加一个开关：它本来就在数「有多少次打开还没落地」。 */
  updateEmpty();
  try {
    return await openImpl(p, opts);
  } finally {
    openBusy--;
    /* 失败时 cur 仍是 null，这里把空态放回来；成功时是 no-op */
    if (openBusy === 0) {
      updateEmpty();
      /* 清单换了（新目录 / 空目录）：胶片条要跟着出入。applyFilm 只在
         显隐真的变了时才重排画布，这里不会跟 openImpl 自己的 fit 打架。 */
      applyFilm();
    }
  }
}

async function openImpl(p: string, opts?: { maxEdge?: number; keepView?: boolean; why?: string; flat?: boolean }): Promise<Timings> {
  openCount++;
  const seq = ++reqSeq;
  const t0 = performance.now();
  lastOpenAt = t0;
  openLog.push({ at: t0, path: p, why: (opts && opts.why) || 'ui' });
  if (openLog.length > 8) openLog.shift();
  /* 打开图片必须回到「这一层」的清单。
     如果上一份是递归清单（listRoot），scanAround 会因为「图在树里」直接短路，
     胶片条继续挂着子文件夹的图 —— 用户要的是「只加载同一文件夹的图」。
     清掉三个标记里最关键的 idx：openImpl 只有在 idx<0 时才会真的重扫；
     只清 listRoot/scanDirPath 的话，这一张正好在递归清单里，扫描根本不会发生。 */
  if (opts?.flat) { listRoot = ''; scanDirPath = ''; idx = -1; }
  /* 目录扫描与首帧并行：扫描 160ms、首帧 120ms，串起来就白丢 160ms。
     扫描只影响胶片条与计数，不影响「图能不能看」，提前发起不会伤害首帧 ——
     实测它只是让缩略图预热早 120ms 开始（那 4 个 worker 的启动成本正好被盖住）。 */
  if (idx < 0 || !files.length || (files[idx] && !samePath(files[idx].path, p))) void scanAround(p);
  /* 翻页时按「上一张的档位」落位（lock 打开时）。只沿用档位不沿用 tx/ty：
     两张图尺寸不同，沿用像素偏移会落到画面外面。 */
  const keepMode = opts && opts.keepView ? view.mode : null;
  // 换图前先把上一张的编辑档放掉，否则新图会继承旧图的全分辨率位图（P0 复测 N3）
  if (editPath && editPath !== p) exitEdit();
  /** 被顶掉时返回 superseded，不要把上一次的帧/错误当成这次的结果 */
  const superseded = (): Timings => ({
    path: p, bytes: 0, srcW: 0, srcH: 0, orient: 1, maxEdge: 0, zoomOut: 1,
    firstFrame: 0, preview: 0, read: 0, blob: 0, decode: 0, present: 0, bmpW: 0, bmpH: 0,
    via: 'chromium', sharpMs: 0, sharpErr: '', error: 'superseded',
    trace: openLog.slice(-3).map((x) => ({ ...x, dt: Math.round((t0 - x.at) * 10) / 10 }))
  });

  $('phase').textContent = '读取…';
  // 打不开时要把标题栏恢复回去：否则图还是上一张，名字却换成了打不开的那个文件，
  // 用户会以为「已经切过去了，只是画面没变」。这种情况在损坏文件、非图片上都会出现。
  const prevName = $('name').textContent;
  const prevTitle = $('name').title;
  $('name').textContent = p.split(/[\\/]/).pop() || p;
  /* 全路径进 tooltip：顶栏只有 38vw 给文件名，长名字必然省略 ——
     而「我到底打开的是哪个目录里那张同名的图」只能靠路径回答（用户视角验收 P2-8）。 */
  $('name').title = p;

  const forced = opts && opts.maxEdge ? opts.maxEdge
    : Number(new URLSearchParams(location.search).get('edge') || 0);
  const maxEdge = previewEdge(forced);

  /* 预览解码走哪条路：
     sharp    = 主进程解出 <=2000px 的 JPEG（48MP 约 214ms），渲染层只解一张小图。
                Chromium 的全尺寸 arena（192MB，close 后不还 OS）就被绕开了。
     chromium = 老路径：把原文件整块交给 createImageBitmap(resizeWidth)，由它全解再缩。
     两道防线：preview 返回 off（非 JPEG / 没装 sharp / A-B 开关关掉）、或直接抛错。 */
  let via: 'sharp' | 'chromium' = 'chromium';
  let pv: PreviewResult | null = null;
  let sharpErr = '';
  if (api.preview) {
    try {
      pv = await api.preview(p, { maxEdge });
    } catch (e) {
      sharpErr = String((e as Error).message || e);
    }
  }
  const t1 = performance.now();
  if (seq !== reqSeq) return superseded();

  /* 预取命中：位图已经解好，这一帧只剩绘制。
     取走即出表 —— 一张位图只能给一次，之后由 cur.close() 释放。 */
  const hit = pre.get(p) || null;
  if (hit) pre.delete(p);

  /* t0 用墙钟传给主进程：它算出的 queue 才能回答「冷启动这一秒是在排队还是在读盘」。
     只在这一条 IPC 上带，其它调用不需要 —— 多传一个字段就多一处维护面。 */
  const r = hit || (pv && pv.ok && pv.data) ? null : await api.readFile(p, { t0: Date.now() });
  if (seq !== reqSeq) {
    // 被顶掉了：命中项放回表里，下一次还能用；没命中就按普通路径丢掉
    if (hit) pre.set(p, hit);
    return superseded();
  }
  const tRead = performance.now();

  const useSharp = !hit && !!(pv && pv.ok && pv.data);
  if (useSharp) via = 'sharp';
  else if (pv && pv.error && !pv.off) sharpErr = pv.error;
  /* 主进程可能把长边封在便宜档（>32MP 时 1600）。上报必须用实际生效的那个，
     否则「预览长边 == maxEdge」这条门禁会先红一次，再被人用放宽阈值糊过去。 */
  const edgeUsed = useSharp ? (pv!.edge || maxEdge) : maxEdge;

  if (!hit && !useSharp && (!r || !r.ok || !r.data)) {
    const err = (r && r.error) || '读取失败';
    const t: Timings = {
      path: p, bytes: 0, srcW: 0, srcH: 0, orient: 1, maxEdge: 0, zoomOut: 1,
      firstFrame: tRead - t0, preview: t1 - t0, read: tRead - t1, blob: 0, decode: 0, present: 0,
      bmpW: 0, bmpH: 0, error: err, via: 'chromium', sharpMs: 0, sharpErr,
      foreign: !!(r && r.foreign), io: (r && r.io) || undefined
    };
    $('phase').textContent = '打开失败：' + err;
    $('name').textContent = prevName;
    $('name').title = prevTitle;
    failName = baseName(p);
    showToast(`打不开「${baseName(p)}」：${err}`, 3600);
    updateStatus();
    /* **不要**把 last 换成这条失败记录（2026-12-02 功能巡检抓出来的）。
       last 是「当前文档」的身份证：saveDoc / exportCtl / scanCtl / docDirty 全拿
       last.path 当源文件。把它换成打不开的路径，画面还是上一张，保存却去打那个文件：
         · 轻则报「Input file contains unsupported image format」，用户的编辑存不下去；
         · 重则——如果那个文件只是「这次读失败」（被占用/权限/一过性 IO），
           保存会拿上一张图的像素覆盖掉一个**用户没打算改**的文件。
       失败信息由返回值 t 带走（门禁读的就是它），openLog 也留了痕，不需要动 last。 */
    return t;
  }

  const bytes = hit ? hit.bytes : useSharp ? (pv!.size || 0) : (r!.size || 0);
  // 源尺寸：两条路都以主进程解析的文件头为准（已按 EXIF 转正），拿不到就等解码后回填
  let sw = hit ? hit.srcW : useSharp ? (pv!.srcW || 0) : (r!.srcW || 0);
  let sh = hit ? hit.srcH : useSharp ? (pv!.srcH || 0) : (r!.srcH || 0);
  const orient = hit ? hit.orient : useSharp ? (pv!.orient || 1) : (r!.orient || 1);

  const blob = hit ? null : useSharp
    ? new Blob([pv!.data as ArrayBuffer], { type: 'image/jpeg' })
    : (() => {
        const raw = r!.data!;
        const buf = raw instanceof ArrayBuffer ? raw
          : (raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer);
        // 外来格式（TIFF/HEIC）主进程已解成 PNG，尺寸以它报的为准
        return new Blob([buf], r!.foreign ? { type: 'image/png' } : undefined);
      })();
  const tBlob = performance.now();

  // sharp 出来的已经是目标尺寸，不再让 Chromium 缩一次（那会再走一遍全解路径）
  /* 关掉摆正时：Chromium 仍然会按 EXIF 转正（'none' 被忽略，见 unorient 的注释），
     所以解完要自己还原。命中预取的位图已经还原过，不再动。 */
  const exifRaw = hit ? (hit.exifRaw || 1)
    : useSharp ? (pv!.exifOrientation || 1)
      : (r!.exifOrientation || 1);
  const unO = hit ? 0 : unorientOf(exifRaw);
  const dd = decodeDimsFor(sw, sh, exifRaw, unO);
  const dims = !hit && !useSharp && dd.w && dd.h ? previewDims(dd.w, dd.h, maxEdge) : null;

  let bmp: ImageBitmap;
  try {
    bmp = hit ? hit.bmp
      : useSharp
      /* sharp 已经按同一个开关处理过方向（它读的是主进程那份设置），
         返回的 JPEG 里也不带方向标记。所以这里一律 none：
         让浏览器再解释一次 EXIF 就是「转两次」，方向 6 的图会变成反的。 */
      ? await createImageBitmap(blob!, { imageOrientation: 'none' })
      : dims
        ? await createImageBitmap(blob!, {
            /* 显式写 from-image，与 P1-12 之前的调用参数**逐字一致**：
               关掉摆正不靠这个选项（实测被 Chromium 忽略），而靠解完之后逆变换。
               保留它只是为了不在首帧路径上多一个变量 —— 48MP 的 p95 本来就贴着 430 的线，
               任何一处参数变化都会让"这次是不是我改慢了"变成一个要花一轮去排除的问题。 */
            imageOrientation: 'from-image',
            resizeWidth: dims.w,
            resizeHeight: dims.h,
            resizeQuality: PREVIEW_RESIZE_QUALITY
          })
        : await decodeUnknownSize(blob!, maxEdge);
  } catch (e) {
    const t: Timings = {
      path: p, bytes, srcW: sw, srcH: sh, orient, maxEdge,
      zoomOut: 1, firstFrame: performance.now() - t0, preview: t1 - t0, read: tRead - t1,
      blob: tBlob - tRead, decode: performance.now() - tBlob, present: 0,
      bmpW: 0, bmpH: 0, error: '图片无法解码（文件可能已损坏）', via,
      sharpMs: useSharp ? (pv!.ms || 0) : 0, sharpErr,
      foreign: !!(r && r.foreign), io: (r && r.io) || undefined
    };
    $('phase').textContent = '打开失败：图片无法解码';
    $('name').textContent = prevName;   // 同读取失败：画面没换，标题也不能换
    $('name').title = prevTitle;
    failName = baseName(p);
    showToast(`打不开「${baseName(p)}」：图片无法解码，文件可能已损坏。`, 3600);
    updateStatus();
    /* 同上面那条：画面没换，last 也不能换（换了等于让保存去打一个解不开的文件）。
       解码失败时位图可能已经分配过，t 里没有 bmp 引用，这里没有要释放的东西。 */
    return t;
  }
  const t2 = performance.now();

  /* 关掉摆正时的方向还原（P1-12）：Chromium 会照 EXIF 转正（'none' 被忽略，
     见 unorient 的注释），所以这里把像素变回文件里真实存的那个方向。
     放在 try **外面**统一做一次：dims 分支、尺寸未知兜底分支、sharp 分支各有各的
     解码写法，写在每一处里必然有一处漏 —— 而漏的那处就是"某个尺寸范围下方向不对"，
     不报错、不红、只有人眼能发现。 */
  if (unO) {
    const fixed = unorient(bmp, unO);
    if (fixed !== bmp) { bmp.close(); bmp = fixed; }
  }

  if (seq !== reqSeq) { bmp.close(); return superseded(); }

  // 拿不到文件头尺寸时，用解码结果的宽高比反推源尺寸（比例是对的，绝对像素只能取位图）
  if (!sw || !sh) { sw = bmp.width; sh = bmp.height; }

  if (cur) cur.close();
  cur = bmp;
  srcW = sw;
  srcH = sh;
  /* `everOpened` 原来只声明、从不置位 —— 于是「这个文件夹里没有图片」那半句
     永远不出现（删完最后一张、或打开一个空目录时，标题还写着「打开一张图片开始」）。
     在「真的换上过一张图」这一刻置位，与 updateEmpty 的语义对齐。 */
  everOpened = true;
  failName = '';   // 这次真的换上了：上一次的失败提示必须收掉
  /* 落在「真的换上去了」这一刻，而不是 open 开头：打开失败时画面上还是上一张，
     这时候改 alphaImg 会让上一张的透明区凭空多出（或消失）一层棋盘。 */
  const dot = p.lastIndexOf('.');
  alphaImg = ALPHA_EXT.has(dot >= 0 ? p.slice(dot).toLowerCase() : '');
  // 换图了：上一张若还停在编辑档，让像素进程把它的全分辨率缓冲放掉。
  // 不放在 open() 开头是有意的——解码失败时要保留当前图和它的编辑档（N4 的语义）。
  if (editPath && editPath !== p) exitEdit();
  // 换图必须把工具退回浏览档：旧壳的框/遮罩会带到下一张（B4 换图残留）
  tool = 'browse';
  if (keepMode === 'actual') applyActual();
  else if (keepMode === 'fill') applyFill();
  else if (keepMode === 'width') applyWidth();
  else applyFit();
  draw();
  updateZoomLabel();
  /* 换图：裁剪框按新图重置（D6）。不退出裁剪态 —— 连裁几张是常见动作，
     每次都退出面板等于每次都要重新点一次「裁剪」。 */
  if (crop.state()) crop.setDoc({ path: p, width: sw, height: sh, orientation: 1 });
  /* 旋转/拉平是「对这张图的动作」，换图就收起并清掉角度：把上一张的角度带到下一张，
     正是 B4「换图后旧状态还在」那一类。同时丢掉撤销槽 —— 它存的是上一张的位图。 */
  if (ps.active()) ps.close();
  if (rot.state()) { rot.reset(); rot.close(); }
  clearGeoHistory();
  /* 几何链跟着文档走：换图/关文档还留着 op，下次导出会拿它去重放别人的源文件 */
  resetDocOps();
  /* 抠图与裁剪同一个语义：面板还开着就按新图重建，**不退出面板** —— 连抠几张和
     连裁几张一样常见。不重建的话 resetDocOps 把蒙版丢掉之后，面板停在「编辑 —」，
     笔刷按下去没有反应，用户只能关掉面板再点一次（门禁 matte/switch-image 红的就是它：
     换图后 sizes 是 null、覆盖 0）。 */
  if (matteCtl && !($('mt') as HTMLElement).hidden) void openMatte();
  /* 换图成功就把上一条提示收掉：它说的是上一张（或上一次操作）的事，
     留在屏幕上会让人以为是在说新打开的这张。 */
  showToast('');
  /* （用户 2026-12-14 场景体检）：特别长的图（1000 × 12000 这种）在「适应」下
     只有 9%，画面上就是一条细线，用户看不出「这是图本身很细长」，会以为打开失败了。
     点一句「切宽度」就够了 —— 不改默认的「适应」：绝大多数图就该整张先看见。 */
  let openTip = '';
  if (!longShotNoted.has(p) && Math.max(sw, sh) >= Math.max(1, Math.min(sw, sh)) * 8) {
    longShotNoted.add(p);
    /* 百分比要和状态栏/缩放标签同一口径：view.scale 是相对位图的比例（超长图位图可能
       只有 157px 宽），乘 cur.width / srcW 才是用户看到的「8%」。 */
    const pct = srcW && cur ? Math.round((view.scale * cur.width / srcW) * 100) : 0;
    openTip = `这张图特别长（${sw} × ${sh}）：按「适应」只到 ${pct}%，点顶栏「宽度」看细节更清楚。`;
  }
  /* 多页 TIFF 只画其中一页（取面积最大的一页），不说明的话用户会以为后面的页丢了。 */
  const multiNote = hit ? (hit.note || '') : ((r && r.note) || '');
  if (multiNote) openTip = openTip ? `${openTip}${multiNote}。` : `${multiNote}。`;
  if (openTip) showToast(openTip, multiNote ? 5600 : 4600);
  await nextFrame();
  const t3 = performance.now();
  /* 首帧已上屏：主进程的缩略图预热在等这个信号。
     不等的话，大图目录里 4 路预热会和这一帧的读盘/解码同时开跑
     （93MB/116MP 的目录实测首帧 1355 → 5257ms，tools/probe-cold-big.js）。 */
  if (api.firstFrame) api.firstFrame();
  /* 动图：首帧上屏之后才问元信息、才解码（P1-01）。
     排在这里而不是 open 开头，是因为它会让主进程再解一遍整包帧 ——
     和首帧抢同一段时间的话，打开一张 60 帧 GIF 的首帧会从 120ms 变成 400ms。
     非动图在这里只多花一次「读文件头」（几毫秒），而且只对可疑扩展名发生。 */
  void anim.start(p);

  const t: Timings = {
    path: p,
    bytes,
    srcW: sw,
    srcH: sh,
    orient,
    maxEdge: edgeUsed,
    zoomOut: hit ? round2(bmp.width / (sw || bmp.width)) : dims ? round2(dims.scale) : 1,
    firstFrame: t3 - t0,
    preview: t1 - t0,
    read: tRead - t1,
    blob: tBlob - tRead,
    decode: t2 - tBlob,
    present: t3 - t2,
    bmpW: bmp.width,
    bmpH: bmp.height,
    via,
    cached: !!hit,
    sharpMs: useSharp ? (pv!.ms || 0) : 0,
    sharpErr,
    /* 主进程用 worker 把 TIFF/HEIC 转成 PNG 时置真。
       这条不是装饰：门禁据此证明「tiff 真走了外来解码」，
       而不是「碰巧 Chromium 也能解」（它不能）。之前这个字段只声明没赋值，
       报告里永远是 false，等于没有证据。 */
    foreign: !!(r && r.foreign),
    note: multiNote || undefined,
    /* 主进程侧拆分：悬停状态栏能看出 1.2s 是排队还是读盘 */
    io: (r && r.io) || undefined
  };
  last = t;

  /* P2-15：这里原来写「就绪」两个字，常驻在状态栏最左，占 24px 宽却什么都没说。
     状态栏的位置留给真正有进度的事（读取/导出 x/y），闲时必须是空串 ——
     门禁 `status/phase-idle` 断言的就是这个。 */
  $('phase').textContent = '';
  const fmt = hit ? hit.fmt : useSharp ? 'JPEG' : (r!.format || '');
  $('info').textContent = `源图 ${sw} × ${sh}` + (fmt ? ' | ' + fmt : '') + ` · 预览 ${bmp.width}×${bmp.height}`;
  /* 两段的含义随 via 变，所以分开写：sharp 时「取」是主进程解码（含读盘），
     渲染层只剩一次小图解码；chromium 时还是原来的读 / 装 / 解。 */
  $('timing').textContent = hit
    ? `首帧 ${t.firstFrame.toFixed(0)}ms（预取命中 / 屏 ${t.present.toFixed(0)}）`
    : useSharp
      ? `首帧 ${t.firstFrame.toFixed(0)}ms（sharp ${t.sharpMs.toFixed(0)} / 解 ${t.decode.toFixed(0)} / 屏 ${t.present.toFixed(0)}）`
      : `首帧 ${t.firstFrame.toFixed(0)}ms（读 ${(t.read + t.blob).toFixed(0)} / 解 ${t.decode.toFixed(0)} / 屏 ${t.present.toFixed(0)}）`;
  /* 「读」这一段的内部拆分只在悬停时给。放正文会把状态栏撑开，
     而它平时没人看 —— 出问题时（首帧异常大）才需要知道排队占多少。 */
  if (t.io) {
    $('timing').title = `主进程侧：排队 ${t.io.queue === null ? '-' : t.io.queue}ms`
      + ` / stat ${t.io.stat}ms / readFile ${t.io.read}ms / 合计 ${t.io.total}ms`
      + `（与上面「读」的差 = 渲染层自己没空处理回调的时间）`;
  } else {
    $('timing').removeAttribute('title');
  }
  /* 首帧异常大时留一条可在 DevTools 里直接复制的诊断。
     2026-11-30：冷启动 1.35MB 的图报「读 1275ms」，1.35MB 冷读不可能 1.27 秒，
     所以真相要么在主进程侧（排队/读盘），要么在渲染层侧（回调被主线程卡住）。
     这条日志把两边的数放在一起，省得下次又靠猜。只在 >800ms 时打，平时零输出。 */
  if (t.firstFrame > 800) {
    console.warn('[slow-open] ' + JSON.stringify({
      firstFrame: Math.round(t.firstFrame),
      preview: Math.round(t.preview),
      read: Math.round(t.read),
      blob: Math.round(t.blob),
      decode: Math.round(t.decode),
      present: Math.round(t.present),
      bytes: t.bytes,
      io: t.io || null,
      via: t.via
    }));
  }
  updateStatus();
  syncLibCurrent();
  /* 扫描已经在 open 开头发起过（与首帧并行），这里不重复。
     显示完再预取邻居，延迟在 schedulePrefetch 内部，这里只负责排队。 */
  schedulePrefetch();
  return t;
}

/* ---------------- 预取实现 ---------------- */

/** 邻居路径；列表没扫完就返回空（预取等下次 open 之后再排）。
 *  必须按回绕算：翻页已经首尾相接，预取不跟着绕的话，首尾两张永远命中不了，
 *  体感就是「从最后一张翻回第一张突然变慢」。 */
function neighborPath(d: number): string {
  const n = files.length;
  if (!n || idx < 0) return '';
  return files[wrapIdx(idx + d, n)].path;
}

/** 全部丢掉（关文档、退出时用）。代际 +1 让在途的解码结果自己作废 */
function dropPrefetch(): void {
  preGen++;
  for (const v of pre.values()) {
    try { v.bmp.close(); } catch { /* 已经关过 */ }
  }
  pre.clear();
  if (preTimer) { clearTimeout(preTimer); preTimer = 0; }
}

/**
 * 排一次预取。
 *
 * delay 默认 120ms：等首帧上屏、状态栏更新完再抢 CPU。
 * 清理也放在回调里做 —— 调用方（open 末尾）还没更新 idx，此刻算邻居会算错。
 */
function schedulePrefetch(delay = 120): void {
  if (preTimer) clearTimeout(preTimer);
  preTimer = window.setTimeout(() => {
    preTimer = 0;
    const keep = new Set([neighborPath(1), neighborPath(-1)].filter(Boolean));
    for (const [k, v] of pre) {
      if (keep.has(k)) continue;
      try { v.bmp.close(); } catch { /* 已经关过 */ }
      pre.delete(k);
    }
    void prefetchNeighbors();
  }, delay);
}

async function prefetchNeighbors(): Promise<void> {
  if (preRunning) return;
  /* 刚翻过页就先不做：连续翻页/连开时预取和下一次 open 抢解码，
     会让「首帧」本身变慢（实测 48MP p50 从 279 涨到 313）。
     让路不是放弃 —— 差额补到下一次定时，停下来 700ms 之后照跑。 */
  const since = performance.now() - lastOpenAt;
  if (since < 700) { schedulePrefetch(Math.ceil(700 - since) + 30); return; }
  preRunning = true;
  const gen = preGen;
  try {
    for (const d of [1, -1]) {
      if (pre.size >= PRE_KEEP) break;
      const p = neighborPath(d);
      if (!p || pre.has(p) || (last && last.path === p)) continue;
      await prefetchOne(p, gen);
    }
    while (pre.size > PRE_KEEP) {
      const k = pre.keys().next().value as string;
      const v = pre.get(k)!;
      try { v.bmp.close(); } catch { /* 已经关过 */ }
      pre.delete(k);
    }
  } finally {
    preRunning = false;
  }
}

/** 解一张邻居。失败静默：预取坏掉只该让翻页退回普通路径，不该影响任何可见行为 */
async function prefetchOne(p: string, gen: number): Promise<boolean> {
  if (!api.readFile) return false;
  /* 先问体积再读：stat 是 1ms，读一张 93MB 是 300ms 起。大图不值得预取（见常数注释）。 */
  if (api.statPath) {
    const st = await api.statPath(p).catch(() => null);
    if (st && !st.dir && (st.size || 0) > PRE_MAX_BYTES) return false;
  }
  const edge = previewEdge(0);
  try {
    const r = await api.readFile(p);
    if (gen !== preGen || !r || !r.ok || !r.data) return false;
    const raw = r.data;
    const buf = raw instanceof ArrayBuffer ? raw
      : (raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer);
    const blob = new Blob([buf], r.foreign ? { type: 'image/png' } : undefined);
    /* 预取与主路径必须走同一套方向语义，否则命中预取时画面方向会与现解的不同 ——
       这种 bug 只在"第二张起"出现，第一张永远是对的，最难查。 */
    const exifRaw = r.exifOrientation || 1;
    const unO = unorientOf(exifRaw);
    const dd = decodeDimsFor(r.srcW || 0, r.srcH || 0, exifRaw, unO);
    const dims = dd.w && dd.h ? previewDims(dd.w, dd.h, edge) : null;
    let bmp = dims
      ? await createImageBitmap(blob, {
          resizeWidth: dims.w, resizeHeight: dims.h, resizeQuality: PREVIEW_RESIZE_QUALITY
        })
      : await decodeUnknownSize(blob, edge);
    if (unO) {
      const fixed = unorient(bmp, unO);
      if (fixed !== bmp) { bmp.close(); bmp = fixed; }
    }
    if (gen !== preGen) { bmp.close(); return false; }
    if (pre.has(p)) { bmp.close(); return false; }
    pre.set(p, {
      bmp,
      bytes: r.size || 0,
      srcW: r.srcW || bmp.width,
      srcH: r.srcH || bmp.height,
      orient: r.orient || 1,
      exifRaw,
      fmt: r.format || '',
      note: r.note || ''
    });
    return true;
  } catch {
    return false;
  }
}

/* ---------------- 编辑档（内存峰值用） ----------------
 * 分步实测（tools/probe-mem3.js）：
 *   预览档 1600           WS 386MB  (renderer priv 67MB)
 *   + 全分辨率位图         WS 563MB  (priv 243MB)  ← 192MB 位图，符合预期
 *   + 全尺寸 8000×6000 画布 WS 1095MB (priv 226MB)  ← 多出 530MB，且压到 1×1 也不还
 * 结论：整张全尺寸 2D 画布在 Chromium 里的真实代价约为像素数的 2.8 倍，
 * 所以编辑档默认只驻留全分辨率**位图**；'canvas' 档只用于把这条结论量化下来。
 */
let editBmp: ImageBitmap | null = null;
let editCanvas: HTMLCanvasElement | null = null;
/**
 * 默认档：全分辨率像素放在 utility 进程里，渲染层只记尺寸与归属。
 *
 * 为什么不在渲染进程里驻留位图了：关文档后 ImageBitmap.close() 只能让 WorkingSet 掉一点，
 * 真 exe 实测关完还有 618MB（峰值 821MB）。utility 进程退出时 OS 必然归还，
 * spike 实测释放 215–220MB、残留 <6MB、无孤儿。
 */
let editWorker: { path: string; w: number; h: number; ch: number; pid?: number } | null = null;
/**
 * 编辑档位图当前归属哪个文件。
 * 没有这个字段时，在 A 上进编辑档、打开 B、再进编辑档，B 会直接拿到 A 的全分辨率像素
 * 且 ms=0（P0 复测 N3）——用户会在 B 上编辑 A 的内容，肉眼极难发现。
 */
let editPath = '';

async function enterEdit(kind: 'worker' | 'bitmap' | 'canvas' = 'worker'): Promise<{ ok: boolean; w: number; h: number; ms: number; kind: string; cached?: boolean; error?: string }> {
  const t0 = performance.now();
  if (!last || !last.path) return { ok: false, w: 0, h: 0, ms: 0, kind, error: 'no-image' };
  // 换图了就先把上一张的编辑档放掉，避免串图
  if (editPath && editPath !== last.path) exitEdit();

  if (kind === 'worker') {
    if (editWorker && editWorker.path === last.path) {
      return { ok: true, w: editWorker.w, h: editWorker.h, ms: 0, kind, cached: true };
    }
    if (!api.pixelOpen) {
      return { ok: false, w: 0, h: 0, ms: performance.now() - t0, kind, error: 'no-pixel-api' };
    }
    const r = await api.pixelOpen(last.path);
    if (r.error) {
      return { ok: false, w: 0, h: 0, ms: performance.now() - t0, kind, error: r.error };
    }
    editWorker = { path: last.path, w: r.w, h: r.h, ch: r.ch, pid: r.pid };
    editPath = last.path;
    // 尺寸来自 utility 的真实解码结果，不是预览位图，也不是文件头——编辑档的坐标要按它算
    return { ok: true, w: r.w, h: r.h, ms: performance.now() - t0, kind, cached: !!r.cached };
  }

  const cached = kind === 'canvas' ? editCanvas : editBmp;
  if (cached) return { ok: true, w: cached.width, h: cached.height, ms: 0, kind, cached: true };

  let bmp: ImageBitmap;
  try {
    // 编辑档要的是全分辨率像素，不是预览位图——这正是 48MP 的内存代价所在
    const r = await api.readFile(last.path, { maxEdge: 0 });
    if (!r.ok || !r.data) throw new Error(r.error || '读取失败');
    /* 这一处最容易漏：编辑档是抠图/调色/标注的**源**，如果它是转正的
       而预览是不转的，用户在预览里圈的位置落到编辑档上就差 90°。
       P1-12 落地时五处解码必须同进同退（这是第五处）。 */
    bmp = await createImageBitmap(new Blob([r.data as ArrayBuffer]));
    const unO = unorientOf(r.exifOrientation || 1);
    if (unO) {
      const fixed = unorient(bmp, unO);
      if (fixed !== bmp) { bmp.close(); bmp = fixed; }
    }
  } catch (e) {
    return { ok: false, w: 0, h: 0, ms: performance.now() - t0, kind, error: String((e as Error).message || e) };
  }

  if (kind === 'bitmap') {
    editBmp = bmp;
    editPath = last.path;
    return { ok: true, w: bmp.width, h: bmp.height, ms: performance.now() - t0, kind };
  }

  editCanvas = document.createElement('canvas');
  editCanvas.width = bmp.width;
  editCanvas.height = bmp.height;
  editCanvas.getContext('2d', { alpha: true })!.drawImage(bmp, 0, 0);
  bmp.close();
  editPath = last.path;
  return { ok: true, w: editCanvas.width, h: editCanvas.height, ms: performance.now() - t0, kind };
}

function exitEdit(): void {
  if (editWorker) {
    /*
     * 只释放像素、不杀进程：用户「退出编辑 → 再进编辑」不该重新 fork + 重解码 48MP。
     * 进程的销毁交给 close()（关文档）——那才是内存必须归还的时刻。
     */
    if (api.pixelClose) void api.pixelClose().catch(() => { /* 进程可能已崩，忽略 */ });
    editWorker = null;
  }
  if (editBmp) { editBmp.close(); editBmp = null; }
  if (editCanvas) {
    // 先压到 1×1：Chromium 在这一步就该释放画布的 backing store。
    // 实测共享内存仍被 GPU 进程留着（详见上方注释），所以「回落」只能看私有内存。
    editCanvas.width = 1;
    editCanvas.height = 1;
    editCanvas = null;
  }
  editPath = '';
}

/* ---------------- 关闭文档 ---------------- */

/** 放掉预览位图并清屏。用于「关文档后内存回落」的验收，也是 F1 关闭单张的基础 */
function close(): void {
  // 动图先放掉：它手里是十几张解码好的位图（几十 MB），回收时机不该比 cur 晚
  anim.dispose();
  // 必须先退编辑档：从编辑档直接关文档时，只放预览位图会留下约 183MB 全分辨率位图
  // 一直挂到下一次打开（P0 复测 N4），而且还会被下一个 enterEdit 直接复用。
  exitEdit();
  // 裁剪/旋转态与撤销位图一起退：位图是 ImageBitmap，不 close 就是一张常驻的预览图
  if (crop.state()) crop.close();
  if (ps.active()) ps.close();
  if (rot.state()) { rot.reset(); rot.close(); }
  clearGeoHistory();
  /* 几何链跟着文档走：换图/关文档还留着 op，下次导出会拿它去重放别人的源文件 */
  resetDocOps();
  /*
   * worker 档光「释放像素」不够：进程还在，WorkingSet 只是掉一点（实测 618→约 400）。
   * 必须销毁进程，OS 才真的归还——这是这套架构存在的全部理由。
   * 幂等，重复调用安全；不 await 是故意的：关文档不该被进程回收拖住，门禁 1.2s 后取样。
   */
  if (api.pixelShutdown) void api.pixelShutdown().catch(() => { /* 进程可能已退 */ });
  if (cur) { cur.close(); cur = null; }
  alphaImg = false;
  dropPrefetch();
  srcW = 0;
  srcH = 0;
  last = null;
  failName = '';
  // 关文档要把列表一起清掉：留着的话胶片条会一直挂着上一个目录，点进去还能翻
  filmSeq++;
  scanDirPath = '';
  listRoot = '';
  files = [];
  idx = -1;
  /* 缩略图缓存也要清：dataURL 是每张 5-10KB 的常驻字符串，2000 张目录滚一圈能攒几十 MB。
     清掉不影响体验 —— 重新打开时主进程有磁盘缓存，一次 readFile 就回来。
     顺带把打点归零：否则下次首屏指标会读上一次的值（门禁实测过 141ms 的假首屏）。 */
  thumbCache.clear();
  filmThumbAt = 0;
  filmFirstThumbAt = 0;
  filmScanAt = 0;
  filmBuildAt = 0;
  tool = 'browse';
  renderFilm();
  updateStatus();
  /* 清屏必须用主题色：写死 #131418 的话，浅色主题下顶栏/状态栏都变白了，
     中间那块画布还是一片黑 —— 看起来像渲染失败（三份报告都点了这一条）。 */
  ctx.fillStyle = stageColor();
  ctx.fillRect(0, 0, cv.width, cv.height);
  /* 同上：空态也不写占位词，见上面 10032 那条注释 */
  $('phase').textContent = '';
  $('name').textContent = '未打开文件';
  $('name').title = '';
  $('info').textContent = '';
  $('timing').textContent = '';
  updateZoomLabel();
}

/**
 * 清单变空（删掉最后一张、外部把目录清空）时的收尾。
 *
 * 为什么不能只写 `files = []; renderFilm(); updateStatus();`：state() 只看 cur，
 * 位图不放就一直是「有画面」。表现是胶片条 0 格、状态栏却还写着 1 / 1，
 * 画面里留着一张磁盘上已经不存在的图 —— 用户看到的是「删了但没删掉」。
 * close() 已经把「释放位图 + 清屏 + 清清单 + 清缩略图缓存」做全了，复用它，
 * 只把提示换成具体原因（默认那句「就绪」会让人以为还能按方向键翻）。
 */
function closeEmpty(reason?: string): void {
  close();
  if (reason) $('phase').textContent = reason;
}

/* ---------------- 平移压测 ----------------
 *
 * P0 复测发现的关键缺陷：之前的实现用 `span = cur.width - cv.width`，
 * 在「1600×1200 预览 + 1828×938 画布」下横向 span 为 0，60 帧画的都是同一块像素，
 * 而门禁只看「有没有 60 个 draw 样本」，于是「平移 0.1ms」通过了 —— 典型的假绿。
 *
 * 现在：两个轴分别算可移动距离，返回 moved/spanX/spanY/txs，
 * 让门禁能断言「真的动了」，动不了就如实报 moved=false。
 */

interface Sweep {
  frame: number[];
  draw: number[];
  txs: number[];
  spanX: number;
  spanY: number;
}

async function sweep(n: number, quality: ImageSmoothingQuality, smoothing?: boolean): Promise<Sweep> {
  const w = cur!.width * view.scale;
  const h = cur!.height * view.scale;
  const spanX = Math.max(0, Math.round(w - cv.width));
  const spanY = Math.max(0, Math.round(h - cv.height));
  const sx = spanX / Math.max(1, n);
  const sy = spanY / Math.max(1, n);

  // 从左上角开始，向右下推进：每帧都比上一帧多露出一点新区域
  view.tx = 0;
  view.ty = 0;
  clampView();
  drawWith(quality, smoothing);

  const frame: number[] = [];
  const drawMs: number[] = [];
  const txs: number[] = [];
  let prev = 0;
  for (let i = 0; i < n; i++) {
    await new Promise<void>((res) => requestAnimationFrame((t) => {
      if (prev) frame.push(t - prev);
      prev = t;
      res();
    }));
    const t0 = performance.now();
    drawWith(quality, smoothing);
    drawMs.push(performance.now() - t0);
    txs.push(Math.round(view.tx));
    view.tx = Math.max(cv.width - w, view.tx - sx);
    view.ty = Math.max(cv.height - h, view.ty - sy);
  }
  drawWith('high');   // 扫描结束把画质找回来
  return { frame, draw: drawMs, txs, spanX, spanY };
}

async function pan(steps = 60, opts?: { zoom?: number }): Promise<PanResult> {
  if (!cur) {
    return { steps: 0, draw: [], frame: [], spanX: 0, spanY: 0, moved: false, txs: [], error: 'no-image' };
  }
  if (opts && opts.zoom && opts.zoom > 0) {
    view.scale = fitScale() * opts.zoom;
    clampView();
    view.mode = 'free';
  } else if (view.mode === 'fit') {
    applyActual();
  }
  // 压测按「正在动」的路径测：smoothing 关掉。开着时 1.56× 会多吃一个 vsync（见 draw 注释）
  const s = await sweep(steps, 'low', false);
  // 第三版复测 M6：pan 改了 view.scale 却没刷新标签，钩子跑完后界面仍停在 20%，
  // 而 state.percent 已经是 31%。两个百分比来源必须一致，否则用户看到的就是错的。
  updateZoomLabel();
  return {
    steps,
    draw: s.draw.map(round2),
    frame: s.frame.map(round2),
    spanX: s.spanX,
    spanY: s.spanY,
    moved: s.spanX > 0 || s.spanY > 0,
    txs: s.txs
  };
}

/**
 * 把视图钉在「指定缩放倍数 + 指定平移量」，供门禁做截图对比。
 *
 * 为什么要有这个入口：验证「平移真的动了」，最硬的证据是同一构图下前后两张截图不同。
 * 但如果两张截图分别取自 1:1 和 2×，差异里混了缩放，证明不了平移。
 * 所以门禁先用它把视图钉到 2× 的起点截一张，再 pan 到终点截一张，两次只差 tx/ty。
 */
function setView(opts: { zoom?: number; tx?: number; ty?: number }): ViewState | null {
  if (!cur) return null;
  view.scale = fitScale() * (opts.zoom && opts.zoom > 0 ? opts.zoom : 1);
  view.tx = opts.tx || 0;
  view.ty = opts.ty || 0;
  view.mode = 'free';
  clampView();
  draw();
  updateZoomLabel();
  return state();
}

/**
 * 编辑档位图读回探针。
 *
 * 为什么需要它：WorkingSet 增量不足以证明 192MB 全分辨率位图真的在渲染进程里常驻
 * （可能落在 GPU 或惰性分配上）。这里从位图的三个位置各 draw 出 1×1 并读回像素：
 * 位图被 close 了、或者从来没真正分配，这里要么抛错，要么读到全透明。
 */
/** IPC 回来的二进制可能是 Uint8Array，也可能被序列化成 {type:'Buffer',data:[]} */
function bytesOf(b: unknown): Uint8Array {
  if (b instanceof Uint8Array) return b;
  const o = b as { type?: string; data?: number[]; buffer?: ArrayBuffer; byteOffset?: number; byteLength?: number } | null;
  if (o && o.type === 'Buffer' && Array.isArray(o.data)) return new Uint8Array(o.data);
  if (o && o.buffer instanceof ArrayBuffer) return new Uint8Array(o.buffer, o.byteOffset || 0, o.byteLength || 0);
  return new Uint8Array(0);
}

async function editProbe(): Promise<{
  ok: boolean; w: number; h: number; kind: string; error?: string;
  samples: Array<{ x: number; y: number; r: number; g: number; b: number; alpha: number }>;
}> {
  /* worker 档：按源坐标取 3 个 1×1 像素。
     这比「量 WorkingSet 增量」硬得多——如果 utility 里没有真的解出全分辨率，
     这里要么报错，要么读回全 0/全透明。 */
  if (editWorker) {
    const { w, h } = editWorker;
    const pts: Array<[number, number]> = [
      [0, 0],
      [Math.floor(w / 2), Math.floor(h / 2)],
      [w - 1, h - 1]
    ];
    const samples = [];
    try {
      for (const [x, y] of pts) {
        if (!api.pixelTile) return { ok: false, w, h, kind: 'worker', error: 'no-pixel-api', samples: [] };
        const t = await api.pixelTile({ x, y, w: 1, h: 1 });
        if (t.error) return { ok: false, w, h, kind: 'worker', error: t.error, samples };
        const b = bytesOf(t.buf);
        if (b.length < 4) return { ok: false, w, h, kind: 'worker', error: 'empty-tile:' + b.length, samples };
        samples.push({ x, y, r: b[0], g: b[1], b: b[2], alpha: b[3] });
      }
    } catch (e) {
      return { ok: false, w, h, kind: 'worker', error: String((e as Error).message || e), samples };
    }
    return { ok: true, w, h, kind: 'worker', samples };
  }

  const bmp: ImageBitmap | HTMLCanvasElement | null = editBmp || editCanvas;
  if (!bmp) return { ok: false, w: 0, h: 0, kind: 'none', error: 'no-edit-bitmap', samples: [] };
  const pts: Array<[number, number]> = [
    [0, 0],
    [Math.floor(bmp.width / 2), Math.floor(bmp.height / 2)],
    [bmp.width - 1, bmp.height - 1]
  ];
  const samples = [];
  try {
    for (const [x, y] of pts) {
      const oc = new OffscreenCanvas(1, 1);
      const c = oc.getContext('2d', { willReadFrequently: true })!;
      // 源区域用 1×1：drawImage 会强制真正取像素，位图没驻留时这里就露馅
      c.drawImage(bmp as CanvasImageSource, x, y, 1, 1, 0, 0, 1, 1);
      const d = c.getImageData(0, 0, 1, 1).data;
      samples.push({ x, y, r: d[0], g: d[1], b: d[2], alpha: d[3] });
    }
  } catch (e) {
    return { ok: false, w: bmp.width, h: bmp.height, kind: editBmp ? 'bitmap' : 'canvas', error: String((e as Error).message || e), samples };
  }
  return { ok: true, w: bmp.width, h: bmp.height, kind: editBmp ? 'bitmap' : 'canvas', samples };
}

/** 只等 rAF 不绘制：用来把「刷新率上限」与「我们的绘制成本」分开 */
async function rAFProbe(n = 60): Promise<number[]> {
  const out: number[] = [];
  let prev = 0;
  for (let i = 0; i < n; i++) {
    await new Promise<void>((res) => requestAnimationFrame((t) => {
      if (prev) out.push(t - prev);
      prev = t;
      res();
    }));
  }
  return out.map(round2);
}

/** 诊断用：指定缩放与质量重复 sweep，不改变产品状态（结束后回到 fit） */
async function drawProbe(scale: number, quality: 'low' | 'high', n = 60, smoothing?: boolean): Promise<PanResult> {
  if (!cur) {
    return { steps: 0, draw: [], frame: [], spanX: 0, spanY: 0, moved: false, txs: [], error: 'no-image' };
  }
  const keep = { ...view };
  view.scale = scale;
  clampView();
  const s = await sweep(n, quality, smoothing);
  view.scale = keep.scale;
  view.tx = keep.tx;
  view.ty = keep.ty;
  view.mode = keep.mode as 'fit' | 'actual' | 'free';
  draw(false);
  return {
    steps: n,
    draw: s.draw.map(round2),
    frame: s.frame.map(round2),
    spanX: s.spanX,
    spanY: s.spanY,
    moved: s.spanX > 0 || s.spanY > 0,
    txs: s.txs
  };
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/* ---------------- 主题：切换与生效 ---------------- */

/** 画布底色缓存：drawWith 每帧都要 fillRect，不能每帧 getComputedStyle */
let stageFill = '';
function stageColor(): string {
  if (!stageFill) {
    const cs = getComputedStyle(document.documentElement);
    stageFill = cs.getPropertyValue('--stage-a').trim() || '#131418';
  }
  return stageFill;
}

/**
 * 把主题套到 <html> 上，并让所有「从 CSS 变量缓存下来的东西」失效。
 * 缓存清单（漏一个就会看到上一套主题的残留）：
 *   1. 画布底色 stageFill（drawWith 每帧用）
 *   2. 棋盘格 CanvasPattern chkPat（两格颜色来自变量，不重建就还是旧色）
 *   3. 已经画好的那一帧（不重画的话画布仍停在旧底色上）
 */
function applyTheme(name: string): ThemeName {
  const t = normTheme(name);
  document.documentElement.dataset.theme = t;
  stageFill = '';
  resetChecker();
  /* 没有文档时也要清一次屏：否则空状态下切主题，舞台还停在上一个底色上，
     和「整块画布不跟主题」是同一个观感问题。 */
  if (cur) draw(); else { ctx.fillStyle = stageColor(); ctx.fillRect(0, 0, cv.width, cv.height); }
  return t;
}

/**
 * 用户主动切主题：先让界面立刻变（不等 IPC 写盘），再把主题落到主进程。
 * 写盘失败不回滚 —— 这次看着是浅色，下次启动回到深灰，比「点了没反应」好解释。
 */
async function setTheme(name: string): Promise<ThemeName> {
  const t = applyTheme(name);
  /* 2026-12-12 用户第 5 条：点了「浅色」界面变了，但设置里的选中态还停在深灰。
     renderPrefs 从 documentElement.dataset.theme 读当前值，所以主题一换就要重画按钮；
     snap 也同步一下，避免下一次打开设置又按旧快照画回去。 */
  if (snap) snap.theme = t;
  renderPrefs();
  if (api.setTheme) { try { await api.setTheme(t); } catch { /* 忽略 */ } }
  return t;
}

/* ---------------- 设置快照（F11） ----------------
 * 渲染层持有的那份「当前设置」只在这里更新，面板从它读、不自己猜。
 *
 * 为什么不让面板每次打开都去问主进程：面板要显示的东西里有「缓存大小」这种要扫目录的，
 * 也有「键位」「预览档」这种纯状态。前者必须现问，后者问一次就够 ——
 * 分开之后「打开设置」「每改一项」都不会顺手触发一次目录扫描。 */
let snap: SettingsSnap | null = null;

/** 应用版本（app:info 给的），设置面板右上角显示它 */
let appVer = '';
/** 设置迁移提示是否已弹过：只提示一次，别每次开设置都弹 */
let migToastDone = false;

/** 是否按 EXIF 摆正（P1-12）。
 *  渲染层只在**解码**时用它（createImageBitmap 的 imageOrientation）；
 *  主进程侧（预览档/导出/缩略图）自己读设置，不依赖这个变量 ——
 *  两处都从同一个键取，但活在不同进程，只能各自读同一份真相。 */
let prefExifOrient = true;

/** 把快照应用到运行态：主题、预览长边、键位表、摆正开关。四样都必须**立刻**生效，
 *  否则用户改完预览档要重启才看见效果，会以为没保存。 */
function applySettingsSnap(s: SettingsSnap): void {
  snap = s;
  applyTheme(s.theme);
  prefEdge = (s.previewEdge === 1600 || s.previewEdge === 2560) ? s.previewEdge : PREVIEW_MAX_EDGE;
  prefExifOrient = s.exifOrient !== false;
  setKeymap(s.shortcuts || {});
  /* 调色预设（P1-26 A4）跟着设置快照走。为什么不只在启动时读一次：
     任何一次 setTonePresets 的返回里都带完整 value（主进程的 settingsSnapshot），
     走这里就等于「写盘成功之后界面一定与盘一致」—— 少一条「两边各自维护」的路。
     洗一遍再进内存：IPC 边界上的东西不可信（丢字段/NaN 都可能）。 */
  if (Array.isArray(s.tonePresets)) {
    myPre = normalizeMyPresets(s.tonePresets).list;
    renderMyPresets();
  }
}

/* ---------------- 右键菜单（F1 / A3） ----------------
 *
 * 最小集：打开文件 / 打开文件夹 / 在文件夹中显示 / 复制路径 / 全屏 / 外观主题 / 属性。
 *
 * 刻意不含写操作（重命名 / 删除 / 移动 / 复制粘贴）：它们依赖 F2 的选择模型与批量语义，
 * 现在做一遍，F2 一到就得整块重写（旧壳那张菜单 14 项里 9 项是写操作，就是这么长的）。
 *
 * 用 DOM 而不是 Electron 的 Menu，两个理由：
 *   1. 原生菜单在 Windows 上跟系统主题走，浅色主题里会冒出一块深色菜单；
 *   2. 原生菜单的内容对渲染层不可见，门禁只能靠截图看，等于没法验。
 */
const THEME_LABEL: Record<ThemeName, string> = {
  dark: '深灰', midnight: '午夜蓝', warm: '暖夜', light: '浅色'
};

/* ================= 文件操作（F2 ⑤） =================
 * 三层分工，别混：
 *   shared/names.ts   能不能叫这个名字（20 条边界，node 里判）
 *   main.js           真的去 fs.rename / trashItem，校验用同一份 validateName
 *   这里               把「用户点了哪一项」翻译成一次调用，并把失败说清楚
 * 渲染层**不自己拼路径、不自己判存在**：名字清单来自 grid，落盘交给主进程，
 * 这样 UI 与门禁走的是同一条路径。
 */

/** 剪贴板：只存路径与是否剪切，不复制字节（复制目录里的文件不该占双倍空间） */
let clip: { paths: string[]; cut: boolean } = { paths: [], cut: false };
/** 正在改名的文件（弹窗打开时记下，确定时用） */
let renameFrom = '';
/**
 * 这个改名框这次在改什么：
 *   · 'disk'   = 改磁盘上的文件名（工作台 F2、单张右键「重命名」）
 *   · 'export' = 只给**这次导出**起名，不动源文件 —— 从导出面板的「改名…」进来
 * 两者共用同一个框（一个输入框 + 校验 + 建议名），但提交目标完全不同：
 * 做成两套 UI 才是错的 —— 用户看到的是同一个动作「给它起个名字」。
 */
let renameFor: 'disk' | 'export' = 'disk';

const baseOf = (p: string): string => p.split(/[\\/]/).pop() || '';

/** 两个目录是不是同一个。Windows 上 `C:\A\` `c:/a` `C:\A` 都是同一个目录，
 *  而主进程回报的 dir 与用户拖进来的字符串不一定同形 —— 用 === 会漏事件。 */
function sameDir(a: string, b: string): boolean {
  const norm = (p: string): string => p.replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
  return !!a && !!b && norm(a) === norm(b);
}
/** p 是不是在 dir 里面（含 dir 本身）。删文件夹前用它判断当前图/网格是否被这次删除波及。 */
function pathInDir(p: string, dir: string): boolean {
  if (!p || !dir) return false;
  const a = p.replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
  const b = dir.replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
  return a === b || a.startsWith(b + '\\');
}
/** R57 第 4 条：工作台最近一次操作状态（已复制/已剪切/已粘贴），显示在「已选 N 张」后的括号里。
 *  用户改变选中项时清空，避免「已选 1 张（已复制）」其实选的是另一张。 */
let gridOpNote = '';
/** R57 第 8 条：多选开关（等效按住 Ctrl）。 */
let gridMultiOn = false;
/** R57 第 7 条：右键「移动到文件夹」上一次选过的目的目录。
 *  只存内存变量，关闭软件自然丢弃，不写 settings。 */
let moveToLastDir = '';
/** 测试钩子：门禁/探针可在页面里替换「选择文件夹」的系统对话框（原生对话框不在渲染进程内）。 */
let openFolderOverride: ((opts: unknown) => Promise<string | null>) | null = null;
const dirOfPath = (p: string): string => {
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  return i > 0 ? p.slice(0, i) : p;
};

/** 右键的目标：网格里是选中的那些（右键的那张若没被选中则只它一张），单张里是当前这张 */
function menuTargets(fallbackPath: string): string[] {
  if (gridMode) {
    const st = gridView.sel.state();
    if (st.set.length) {
      const all = gridView.all();
      const picked = st.set.map((i) => all[i]).filter(Boolean).map((f) => f.path);
      /* 右键点在「没选中」的格子上时，资源管理器的行为是只操作这一张。
         spec S24 已经把「右键不塌陷选择」定死，所以选择状态不动，只是这次操作的范围变小。 */
      if (fallbackPath && !picked.includes(fallbackPath)) return [fallbackPath];
      return picked;
    }
  }
  return fallbackPath ? [fallbackPath] : [];
}

/**
 * 键盘剪贴板的目标（R9 第 11 条）。
 *
 * 和 menuTargets 分开：后者服务右键菜单，语义是「右键点了哪一格就操作哪一格」。
 * 键盘上没有「右键点中」这回事，只有「选中了什么」——混用会让 Ctrl+C
 * 复制到一张用户没选中的图（实测就是「已复制 1 张」）。
 */
function clipTargets(): string[] {
  if (gridMode) {
    const st = gridView.sel.state();
    if (st.set.length) {
      const all = gridView.all();
      return st.set.map((i) => all[i]).filter(Boolean).map((f) => f.path);
    }
  }
  const p = currentPath();
  return p ? [p] : [];
}

/** 同一目录里已有的名字（小写）：冲突判定用它，省掉每个候选名一次 stat 往返 */
function siblingNames(self: string): Set<string> {
  const src = gridMode ? gridView.all() : files;
  const out = new Set<string>();
  for (const f of src) {
    const n = String(f.name || '').toLowerCase();
    if (n && n !== self.toLowerCase()) out.add(n);
  }
  return out;
}

/**
 * 改名：校验 → 落盘。**不碰 DOM**，所以弹窗和门禁都能直接调。
 * 返回的 code 是 NameCode（或 'io'），界面据此显示不同的话。
 */
async function performRename(from: string, raw: string): Promise<FsRename> {
  const self = baseOf(from);
  const dir = dirOfPath(from);
  const sib = siblingNames(self);
  /* 校验放渲染层是为了「边打字边提示」，但落盘前主进程会再校一遍 ——
     两道都有不是重复：渲染层这份带了 UI 语义（建议名、两步改名），
     主进程那份是安全边界（直调 IPC 也绕不过去）。 */
  const v: NameVerdict = validateName(raw, {
    dir,
    self,
    exists: (full) => sib.has(baseOf(full).toLowerCase())
  });
  if (!v.ok) {
    /* P2-19（用户报「批量重命名误报不合法」，两轮都没复现）：把判断依据留在 console。
       没有这行，下次再出现只能猜「是重名判定把合法名误判了，还是并发抢名」；
       有了它，原名 / 新名 / 冲突码 / 建议名一次就够定位。
       放在这里而不是弹窗的提交函数里：弹窗和门禁钩子走的是同一条校验路径。 */
    console.warn('[rename] 校验失败', {
      from: self, to: raw, normalized: v.normalized, dir, code: v.code, msg: v.msg, suggestion: v.suggestion
    });
    return { ok: false, code: v.code, msg: v.msg, suggestion: v.suggestion };
  }
  if (v.code === 'noop') return { ok: true, code: 'noop', path: from, unchanged: true };
  if (!api.rename) return { ok: false, code: 'io', error: '这个壳没有改名能力' };
  const r = await api.rename(from, v.normalized);
  /* 落盘失败是另一类现场（权限 / 被占用 / 目标已存在），一起留档 —— 用户看不到
     console，但下次把日志给我就能分清「判重误报」还是「真写不进去」。 */
  if (r && !r.ok) {
    console.warn('[rename] 落盘失败', { from: self, to: v.normalized, code: r.code, error: r.error, msg: r.msg });
  }
  return r || { ok: false, code: 'io', error: '主进程没有返回' };
}

/** 文件操作之后刷新清单：目录内容变了，缓存的那份 files 不能再信 */
/**
 * 工作台视图的刷新（F9）：清单不在目录里，而在树上，所以 scanDirPath 那套用不了。
 *
 * 「留在原地」的要求和普通模式一样：删掉/移走一张之后，不该把用户正在看的那张换掉。
 * 所以这里先按 keepPath 在新清单里找回索引，找不到才落到第一张。
 */
async function refreshLibraryView(keepPath?: string): Promise<void> {
  let picked = libView.selected();
  /* R57 第 3 条：多根工作台里在 A 剪切、到 B 粘贴后，A 的树计数与网格都要更新。
     旧代码只 refresh(picked) 重扫当前节点所在的根，源根 A 是旧缓存；
     改为不传参重扫所有根，再按当前选中节点重铺网格（刷新按钮/右键刷新也走这里）。 */
  await libView.refresh();
  if (picked && !libView.nodeAt(picked)) picked = '';
  const node = libView.nodeAt(picked);
  const list = libView.filesFor(picked);
  if (!list.length) { await showLibraryFiles([], node); return; }

  if (gridMode) {
    /* 工作台里删/改名/移动之后，单张清单同步成这份，别留已删除的旧路径。 */
    applySingleListFromLib(list, node ? node.path : '', keepPath);
    /* R9（第 5 / 20 条）：树在上面那行已经**重扫过磁盘**了，网格的清单就是 list。
       以前这里无条件 openList —— 两个毛病：
         · 改名之后 openList 拿到的是新清单没错，但它走 `again()` 只读内存树
           的旧副本（这就是「提示改名成功、显示还是旧名字」）；
         · openList 第 790 行把 scrollTop 归零（这就是「删一张图就跳回顶部」）。
       同一节点下改走 refresh({selectPath})：保滚动、按路径重映射选择，
       而 again() 这次读到的是刚重扫出来的新名字。 */
    const label = node ? node.path : '全部文件夹';
    if ((gridView.stat().dir || '') === label) {
      await gridView.refresh({ selectPath: keepPath });
      /* refresh 保住了搜索词（它不清 tokens），这里不用补；补一次也无害 —— 但
         setQuery 会重铺，反而把刚保住的 scrollTop 又归零一次，所以只在有词时补。 */
      updateGridStatus();
      syncFindPanel();
      return;
    }
    await gridView.openList(
      list as unknown as GridFile[],
      label,
      async () => libView.filesFor(picked) as unknown as GridFile[]
    );
    /* openList 会把搜索词一起清掉（它先 close() 再铺）。刷新不该丢掉用户正在搜的东西，
       这里补回去 —— 注意用 gQuery 而不是 stat().query，后者已经被清成空串了。 */
    if (gQuery) await gridView.setQuery(gQuery);
    updateGridStatus();
    syncFindPanel();
    return;
  }

  const keep = keepPath || currentPath();
  files = list as unknown as FilmFile[];
  scanDirPath = node ? node.path : '';
  const at = keep ? files.findIndex((f) => samePath(f.path, keep)) : -1;
  if (at >= 0) {
    idx = at;
    renderFilm();
    updateStatus();
    updateEmpty();
    return;
  }
  idx = -1;
  await open(list[0].path, { why: 'lib' });
  updateZoomLabel();
}

/** R57 第 3 条：左栏「刷新」按钮 / 右键菜单刷新都要重扫所有根并重铺工作台网格。
 *  以前只 libView.refresh() 更新树计数，网格仍拿着旧清单（源文件夹里剪走的图还在）。 */
async function libRefreshAllNow(): Promise<void> {
  if (libOpen) await refreshLibraryView();
  else await libView.refresh();
  showToast('已刷新', 1600);
}

/* 第 8 条：改成 async 并**返回一个真的 Promise**。
   粘贴后要把刚写出来的那几张设为选中，而选中必须等清单换完 —— 以前这里是 fire-and-forget，
   调用方只能 setTimeout 猜时间（批量改名就是那样，260ms 的经验值）。 */
async function refreshAfterFs(keepPath?: string): Promise<void> {
  /* 工作台里：清单来自树，不能走下面的 scanDirPath 分支（它可能是子目录，也可能为空）。
     R9（第 5 条）：**不再要求 `selected()` 非空**。工作台默认停在「全部文件夹」，
     那时 selected() 是空串，被这条挡掉之后就落到下面的 gridMode 分支，
     而那条走的是内存里的旧树 —— 表现就是「批量改名提示成功，显示还是旧名字，
     退出重进才对」。refreshLibraryView 自己会处理「全部」这一档。 */
  if (libOpen) {
    await refreshLibraryView(keepPath);
    return;
  }
  const dir = scanDirPath;
  if (gridMode) {
    /* 外部增删改走 refresh（保滚动位置与选择）；自己刚做完的文件操作也走同一条 ——
       用户刚删了一张，网格跳回顶部同样是「被踢了一脚」。
       keepPath 传进去当「改完名之后应该选中哪个」。 */
    await gridView.refresh({ selectPath: keepPath });
    updateGridStatus();
    return;
  }
  if (!dir) return;
  /* 单张浏览：把 scanDirPath 清掉强制重扫，然后**留在原来那张**。
     原来这里不传 keepPath，等于「重扫完落到第一张」—— 删一个不相干的文件、
     甚至回收站失败什么都没删，用户正在看的那张也会被换掉；更糟的是接着 open()
     会清掉刚弹的失败提示（open 成功时收 toast），用户看到的是「画面闪一下、提示也没了」。
     没有当前图时 keep 为空，走 scanAround('') 的老路径，不额外加分支。 */
  const cur = currentPath();
  const keep = keepPath || cur;
  /* force：盘上刚变过（这就是本函数存在的理由），两条短路都不能走 ——
     其中「递归清单里能找到这张图」那条最要命：文件已经删了，可手上这份清单里还有它。 */
  await scanAround(keep, { force: true });
  const next = keep && files.some((f) => f.path === keep)
    ? keep
    : (files[0] ? files[0].path : '');
  /* 画面没变就不重开：重开要重新解码（24MP 约 300ms），纯属白花 */
  if (next && next === cur) { updateStatus(); return; }
  if (next) { await open(next, { why: 'afterfs' }); updateZoomLabel(); return; }
  /* 一张都不剩：必须连画面一起清。这里是「删掉目录里最后一张」唯一走到的分支 */
  closeEmpty('这个文件夹里没有图片');
}

/**
 * 外部增删改（F2 ⑥）—— 主进程 watch 到当前目录变化后推过来。
 *
 * 三条约束，都是踩过才知道的：
 *   1. 目录对不上一律忽略：主进程只 watch 当前目录，但用户可能刚切到别处，
 *      迟到的推送不能把新目录的清单改回旧目录的；
 *   2. 网格走 refresh、不走 open：外部删一张图就让用户跳回顶部，等于被踢一脚；
 *   3. 只改内容（同名覆盖）时 `added/removed` 都是空，必须靠 `changed` 记住那张图 ——
 *      渲染层的缩略图缓存只按 path，不删缓存就永远显示旧图。
 */
async function onDirChanged(e: { dir: string; added: string[]; removed: string[]; changed: string[] }): Promise<void> {
  if (!e || !e.dir) return;
  /* 严格相等，不是「scanDirPath 非空时才比」。d66 全量红在 format/tif/open
     （`打开失败：superseded`）就是这条写松了：wrap 用例把目录全删之后 scanDirPath 是空的，
     此时任何目录的一条迟到事件都能进来，走完 `still !== cur`（cur 为空）就自己调了一次
     open(files[0])，把用户/门禁正在开的那张顶掉 —— 表现是「打开失败：superseded」。
     没有当前目录就没有该刷新的东西；不是当前目录的变化也不该管。

     但「当前目录」在两种视图里不是同一个变量：单张浏览用 scanDirPath，网格用自己的
     `gridView.stat().dir`（网格不经过 scanAround，scanDirPath 根本不会设）。
     d67 第一版就只认 scanDirPath，结果网格模式下所有事件被丢掉（watch/add 红）。
     比较还要忽略大小写与结尾分隔符 —— 用户拖进来的路径和主进程回报的不一定同形。 */
  const curDir = gridMode ? (gridView.stat().dir || scanDirPath) : scanDirPath;
  if (!curDir || !sameDir(e.dir, curDir)) return;
  const tag = `外部变化：+${e.added.length} / -${e.removed.length} / ~${e.changed.length}`;

  if (gridMode) {
    await gridView.refresh({ changed: e.changed });
    updateGridStatus();
    showToast(tag);
    return;
  }

  const cur = idx >= 0 && files[idx] ? files[idx].path : '';
  /* 没有「正在看的这张」时，外部变化不该打开任何东西。
     d70 format/tiff/open 报 superseded 就是这条写漏了：cur 为空时 still 落到 files[0]，
     于是「刷新清单」变成了「换一张图」，把门禁/用户正在打开的那张顶掉。
     没有当前图就没有要保住的东西 —— 重扫也没有意义，直接返回。 */
  if (!cur) return;
  await scanAround(cur, { force: true });
  if (!files.length) { closeEmpty('这个文件夹里没有图片'); return; }
  const still = cur && files.some((f) => f.path === cur) ? cur : files[0].path;
  /* 当前这张还在、也没被改：只重画胶片条，不重新解码 —— 重新 open 会白闪一下 */
  const touched = still === cur && e.changed.some((n) => baseOf(cur) === n);
  /* 正在打开这张图时不要重开：外部事件与「用户刚点的这张」撞在同一个窗口里很常见
     （d72 的 format/tif/open：tif 的 gate 打开与 dirdiff 重开只差 110ms，后者把前者顶成
     superseded，界面报「打开失败」而图其实好好的）。在途的那次 open 本来就会读到最新内容，
     重开没有信息增益；这里只把清单与计数刷新，等下一次事件或用户操作再补。 */
  if (openBusy === 0 && (still !== cur || touched)) {
    void open(still, { why: 'dirdiff' }).then(updateZoomLabel);
  } else {
    idx = files.findIndex((f) => samePath(f.path, cur));
    renderFilm();
    updateStatus();
  }
  /* 第 2 条（用户）：单张浏览里**不再弹**「外部变化：+0 / -1 / ~0」。
     那串数字是给网格排查用的，在单张里既看不懂也没有动作可做；用户
     在资源管理器里删了一张，回到软件只看到一条没人能解释的提示。
     单张该做的是「静静地把清单对齐、别把正在看的这张换掉」，上面已经做了。
     工作台那条仍然保留：那里一次删/加几十张，用户需要知道发生了什么。 */
}

async function doRename(p: string): Promise<void> {
  if (!p) return;
  renameFor = 'disk';
  renameFrom = p;
  const box = $('rename');
  box.hidden = false;
  dimOverlay(true);
  const inp = $('renameInput') as HTMLInputElement;
  const name = baseOf(p);
  inp.value = name;
  setRenameError('');
  inp.focus();
  /* 只选中主名（不含扩展名），和资源管理器一致：多数改名是改主名，
     全选之后用户一敲键盘就把 .jpg 删了，这是最常见的误操作。 */
  const dot = name.lastIndexOf('.');
  inp.setSelectionRange(0, dot > 0 ? dot : name.length);
  /* G1：弹窗要能拖。改名框压在图上，用户经常想把它挪开看背后的文件名对照，
     而它以前一动不动（只有批量重命名/裁剪预设/导出挂过拖拽）。 */
  attachDrag(box.querySelector('.rnbox')).reset();
}

function setRenameError(msg: string): void {
  const el = $('renameErr');
  el.textContent = msg;
  el.hidden = !msg;
}

function closeRename(): void {
  $('rename').hidden = true;
  dimOverlay(false);
  renameFrom = '';
  /* 标题与按钮文案在导出模式下被改过，关掉时恢复成「重命名」——
     否则下一次从工作台按 F2 打开，会看到「导出文件名 / 使用这个名字」。 */
  const t = $('rnTitle');
  if (t) t.textContent = '重命名';
  const ok = $('renameOk') as HTMLButtonElement | null;
  if (ok) ok.textContent = '重命名';
  renameFor = 'disk';
}

/** （用户 2026-12-14 场景体检）：换了图、换了目录，上一批的改名弹窗必须收起来。
 *  实测：导出 9 张时打开「导出文件名」弹窗，接着打开一个 5000 张的目录，
 *  弹窗还盖在新画面上、内容还是那 9 张的 —— 用户以为在给新这批改名。
 *  只剩 #rename（一张的名字）：旧的「多张模板」弹窗整块删了。 */
function closeNameDialogs(): void {
  const rn = $('rename');
  if (rn && !rn.hidden) closeRename();
}

/** 剥掉末尾的图片扩展名：导出弹窗里用户可能把 `a.jpg` 整个写进来 */
function stripImgExt(name: string): string {
  const s = String(name || '').trim();
  const m = /\.[^./\\]+$/.exec(s);
  if (!m) return s;
  const known = ['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.ico', '.pdf', '.tif', '.tiff', '.gif', '.avif'];
  return known.indexOf(m[0].toLowerCase()) >= 0 ? s.slice(0, m.index) : s;
}

/**
 * 导出面板「改名…」在数量 = 1 时的弹窗。
 * 复用 #rename 那一盒：一个输入框、边打字边校验、有建议名。
 * 区别只有两个：标题写「导出文件名」，提交只写进 exportStems，**不碰磁盘**。
 */
function openExportNameDialog(): void {
  if (!exportTargets.length || !exportCtl) return;
  const set = exportCtl.settingsFor(exportTargets[0]);
  const ext = fmtToExt(set.fmt !== 'auto' ? set.fmt : exportCtl.effFmtFor(exportTargets[0], set));
  const cur = String(exportStems[0] ?? '').trim() || stemOf(exportTargets[0]);
  renameFor = 'export';
  /* renameFrom 在导出模式下只当「有没有打开」的哨兵用（commitRename 会判空） */
  renameFrom = exportTargets[0];
  const box = $('rename');
  box.hidden = false;
  dimOverlay(true);
  const t = $('rnTitle');
  if (t) t.textContent = '导出文件名';
  const ok = $('renameOk') as HTMLButtonElement | null;
  if (ok) ok.textContent = '使用这个名字';
  const inp = $('renameInput') as HTMLInputElement;
  inp.value = `${cur}.${ext}`;
  setRenameError('');
  inp.focus();
  /* 只选中主名（不含扩展名）：与工作台改名同一个手感，改扩展名的人很少 */
  inp.setSelectionRange(0, cur.length);
  attachDrag(box.querySelector('.rnbox')).reset();
}

async function commitRename(): Promise<boolean> {
  if (!renameFrom) return false;
  const inp = $('renameInput') as HTMLInputElement;
  /* 导出模式：不落盘，只把名字记进 exportStems ——
     「导出时改文件名」不该把源文件改名，那是两件事。 */
  if (renameFor === 'export') {
    const src = exportTargets[0];
    const set = exportCtl && src ? exportCtl.settingsFor(src) : null;
    const fmt = set ? (set.fmt !== 'auto' ? set.fmt : exportCtl!.effFmtFor(src, set)) : 'jpeg';
    const ext = exportCtl ? fmtToExt(fmt) : 'jpg';
    const stem = stripImgExt(inp.value);
    /* 校验用的是「这一批之外有没有同名文件」以外的那几条：非法字符、结尾点、保留名。
       撞名不拦 —— 导出会自动加 (2)，那是用户预期内的结果。 */
    const v = validateName(`${stem}.${ext}`, { dir: exportDest, exists: () => false });
    if (!v.ok) { setRenameError(v.msg || '这个名字不能用'); return false; }
    exportStems = [stem];
    closeRename();
    exportCtl?.set({});
    return true;
  }
  const from = renameFrom;
  const r = await performRename(from, inp.value);
  if (!r.ok) {
    setRenameError((r.error || r.msg || '改名失败') + (r.suggestion ? `（可以用「${r.suggestion}」）` : ''));
    return false;
  }
  closeRename();
  refreshAfterFs(r.path || from);
  return true;
}

/* ---------------- 多页 PDF（F10 补，2026-12-02） ----------------
 * 场景：把一批图拼成一个 PDF（发合同附件、扫描件归档、给客户看样张）。
 *
 * 为什么不走「一张一张另存为 PDF 再合并」：那要外部工具，而且每张都会丢一次 JPEG 重编码。
 * 这里一次编一次套页，页数 = 文件数。
 *
 * 边界（必须写在界面能看见的地方）：**这一版多页 PDF 不带编辑**。
 * 网格里本来就没有文档，也没有 op 链；把「一批各自的编辑链」这个模型做出来是下一步。
 * 所以在导出菜单里它叫「导出原图为多页 PDF」，不叫「导出」。
 */
async function runMultiPDF(paths: string[], dest: string, quality = 92): Promise<{
  ok: boolean; pages?: number; bytes?: number; canceled?: boolean;
  failed?: Array<{ path: string; error: string }>; error?: string;
}> {
  const list = (paths || []).filter(Boolean);
  if (!list.length) return { ok: false, error: '没有要导出的图片' };
  if (!api.pdfMulti) return { ok: false, error: '当前壳没有多页 PDF 通道（请用安装版）' };
  const r = await api.pdfMulti({ files: list, dest, quality });
  if (!r) return { ok: false, error: '主进程没有返回' };
  if (!r.ok) return { ok: false, error: r.error || '导出失败', failed: r.failed };
  if (r.failed && r.failed.length) {
    /* 少页必须说：产物是好的 PDF，但用户拿去用的时候才知道少了两张就晚了 */
    showToast(`已导出 ${r.pages} 页，${r.failed.length} 张没能编进来：${r.failed[0].error}`, 5200);
  } else {
    const mb = Math.max(0.1, Math.round(((r.bytes || 0) / 1048576) * 10) / 10);
    showToast(`已导出 ${r.pages} 页 PDF（${mb}MB）`);
  }
  return r;
}

/* ---------------- 批量重命名（F2 补，2026-12-02） ----------------
 *
 * 为什么不照搬旧壳那条「点一张、输入、Enter 跳下一张」：
 *   那条路改一张要一次输入，200 张就是 200 次；而真实场景（相机/手机拷出来的一批）
 *   几乎都是「统一前缀 + 递增编号」。模板一次算完，而且提交前能看到**每一行**结果。
 *   逐张改的需求没消失 —— 单张的 F2 那条路完全没动。
 *
 * 三条不变量：
 *   1. 模板/序号/位数任何一处变化都重算预览，提交用的是**预览这一份**（brenameOps），
 *      不是提交时再算一遍。否则会出现「看到 38 行全绿、实际按另一套规则改」。
 *   2. 只要有一行不合法，整批不动（planBatch 的原子性）。旧壳 B6「转了一半」就是反例：
 *      用户面对「一半新名一半旧名」，比整批不动难收拾得多。
 *   3. 改完 last.path 必须跟着换。P1-68 的教训：last 是「当前文档身份证」，
 *      存盘/导出都拿它当源文件，留旧名就是往一个不存在的路径写。
 */

/** 打开面板时锁定的那一批（绝对路径，顺序 = 用户看到的顺序） */
let brenameTargets: string[] = [];
/** 最近一次预览的计划。提交只认它 —— 与屏幕上那 38 行严格同源 */
let brenameOps: BatchOp[] = [];
/**
 * 按格填：下标 → 用户手填的整名（含扩展名）。undefined = 这一行跟模板走。
 *
 * 为什么按**下标**存而不是按原文件名：一张图可能在面板开着的过程中被外部改名/删除
 * （外部变化会重扫目录），按文件名存会在重扫后错位到另一张图上 —— 那时用户看到的是
 * 「我改的那一格变成了别的名字」。
 */
let brenameGiven: Array<string | undefined> = [];
/** 上一次提交的原始结果（改了几张 / 失败原因 / 提交了几行）。只给 __pv 读，产品界面不用 ——
 *  用来回答 P1-75 那个「只改了 1 张」到底是范围掉了还是 renameMany 失败了几行。 */
let brenameLast: { pairs: number; done: number; failed: string[]; at: number } | null = null;

function brnEl(id: string): HTMLInputElement {
  return document.getElementById(id) as HTMLInputElement;
}

/** 目录 + 名字。渲染层没有 path 模块（沙箱里只有 ipc），这里只做 Windows 拼接 */
function joinDir(dir: string, name: string): string {
  if (!dir) return name;
  return dir.replace(/[\\/]+$/, '') + '\\' + name;
}

/** 目录比较用的键：反斜杠统一、去尾斜杠、小写（Windows 语义） */
function dirKey(dir: string): string {
  return String(dir || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/**
 * 批量改名的校验上下文。
 *
 * 第 3 条：**不再假设「一批全在同一个目录」**。
 * 以前 exist 只查第一个目标所在目录的兄弟名字，跨目录时：
 *   · 冲突判定会把「A 目录里有个同名文件」当成 B 目录的冲突（假红，整批改不动）；
 *   · 反过来真正撞上 B 目录里的同名文件又看不见（漏拦，改名会覆盖）。
 * 现在按目录分组收集，`exists` 按传入的完整路径去**它自己的目录**里查。
 */
function brenameCtx(): { dir: string; dirs: string[]; exists: (full: string) => boolean } {
  /* 导出模式：这批不是要落在各自目录，而是**全部写到 exportDest**。
     同名也不拦 —— 导出会自己加 (2)，那是用户预期内的结果（与「覆盖源文件」无关）。 */
  if (brnPurpose === 'export') {
    const d = exportDest || '';
    return { dir: d, dirs: brenameTargets.map(() => d), exists: () => false };
  }
  const dirs = brenameTargets.map((p) => dirOfPath(p));
  const dir = dirs[0] || '';
  /* 这批自己的名字要「当作不存在」：a↔b 互换在文件系统里必须两步走，
     renameMany 已经用 .pvrnm- 临时名做了；预览若把 b.jpg 判成冲突，
     用户会看到一个根本不会发生的错误。真正该拦的是「撞上这批之外的文件」。
     排除键按**完整路径**算（不是按名字）：跨目录时 A\a.jpg 与 B\a.jpg 是两张不同的图。 */
  const mine = new Set(brenameTargets.map((p) => dirKey(dirOfPath(p)) + '\u0000' + baseOf(p).toLowerCase()));
  const sib = siblingNamesExceptPerDir(mine);
  return {
    dir,
    dirs,
    exists: (full) => {
      const s = sib.get(dirKey(dirOfPath(full)));
      return !!s && s.has(baseOf(full).toLowerCase());
    }
  };
}

/** 兄弟文件名，按目录分组：键 = dirKey，值 = 该目录下的小写文件名集合。
 *  `exclude` 的条目是「目录键 + \\0 + 小写名」—— 跨目录批量时同名文件互不影响。 */
function siblingNamesExceptPerDir(exclude: Set<string>): Map<string, Set<string>> {
  const src = gridMode ? gridView.all() : files;
  const out = new Map<string, Set<string>>();
  for (const f of src) {
    const p = String((f as { path?: string }).path || '');
    const n = String((f as { name?: string }).name || baseOf(p));
    if (!p || !n) continue;
    const dk = dirKey(dirOfPath(p));
    if (exclude.has(dk + '\u0000' + n.toLowerCase())) continue;
    let set = out.get(dk);
    if (!set) { set = new Set<string>(); out.set(dk, set); }
    set.add(n.toLowerCase());
  }
  return out;
}

function brenameNumbers(): { start: number; pad: number } {
  const s = Number(brnEl('brnStart').value);
  const p = Number(brnEl('brnPad').value);
  return {
    start: Number.isFinite(s) ? Math.max(0, Math.min(99999, Math.floor(s))) : 1,
    pad: Number.isFinite(p) ? Math.max(0, Math.min(8, Math.floor(p))) : 0
  };
}

/** 只重算，不碰 DOM 之外的任何状态（门禁直接调它拿结果） */
function batchPlan(): { ops: BatchOp[]; blocked: boolean } {
  /* 模板永远是「结构化字段的函数」，不读盘上那份可能过期的 value ——
     否则门禁直接调 batchPlan() 时会拿到上一次输入的模板。 */
  const tplEl = brnEl('brnTpl');
  const tpl = brnEffectiveTpl();
  if (tplEl) tplEl.value = tpl;
  /* 导出模式：清单里的旧名/占位名要用**这次真正会写出的名字**。
     源文件是 png、导出选 PDF 时，如果这里还显示 .png，用户会以为改名没生效，
     也会把“文件名顺序”看错。磁盘改名仍然用源文件名。 */
  const names = brenameTargets.map((p, i) => {
    if (brnPurpose === 'export') {
      const cur = exportImageNamesAll().names[i];
      if (cur) return cur;
    }
    return baseOf(p);
  });
  const { start, pad } = brenameNumbers();
  return planBatch(names, tpl || '{name}_{n}', { ...brenameCtx(), start, pad, renames: brenameGiven });
}

/* ---------------- 批量重命名：两种模式（2026-12-05 重做） ----------------
 * 用户原话：「做成两种模式吧。第一种：由你直接做成符合格式的输入框，有几个部分就做几个
 * 输入框，用户不需要注意格式；第二种：弹出来的重命名弹窗，下面显示缩略图和可手写的框。
 * 再加一个清空按钮」。
 *
 * 实现上仍然只有一条提交路径：结构化字段 → 模板字符串（#brnTpl，hidden）→ planBatch。
 * 不在下面再写一套「按字段生成名字」的逻辑 —— 两份规则一定会有一天对不上。
 */
/*（2026-12-05 R2 通用 1）`brnMode` 已删：两个页签合并成一页，没有「模式」可言。*/
/** 门禁/探针直接设的模板（null = 由结构化字段推导）。用户一改输入框就清空。 */
let brnTplManual: string | null = null;
/** 列表缩略图缓存（路径 → data URL）。面板关掉不清：同一批再开还是这些图 */
const brnThumbs = new Map<string, string>();

/** 名称里出现花括号会把模板占位符弄乱（用户打「封面{n}」会变成序号）。直接去掉。 */
function brnNameClean(s: string): string {
  return String(s || '').replace(/[{}]/g, '').trim();
}

/** 结构化字段 → 模板。seq 关掉就只有名字；名字留空就用原名。 */
function brnTemplate(): string {
  const name = brnNameClean(brnEl('brnName').value);
  const seq = brnEl('brnSeq').checked;
  const base = name || '{name}';
  return seq ? `${base}_{n}` : base;
}

/**
 * 真正交给 planBatch 的模板。
 *
 * 两处调用者（预览、提交）都走这里，保证「屏幕上看到的」与「要写盘的」永远同源。
 * 优先级：探针手设 > 结构化字段。用户一动输入框，brnTplManual 就被清掉（见 bindInteractions），
 * 所以正常使用时永远是结构化字段说了算。
 */
function brnEffectiveTpl(): string {
  return brnTplManual != null ? brnTplManual : brnTemplate();
}

/** 渲染缩略图（异步补）：先出列表，图到了再换上去，不挡整块面板。 */
function paintBrnThumb(img: HTMLImageElement, path: string): void {
  const hit = brnThumbs.get(path);
  if (hit) { img.src = hit; return; }
  if (!api.thumbGet) return;
  void api.thumbGet(path).then((url) => {
    if (!url) return;
    brnThumbs.set(path, url);
    img.src = url;
  }).catch(() => { /* 单张失败就留灰块 */ });
}

function renderBatchPreview(): void {
  if (!brenameTargets.length) return;
  /* 先把结构化字段翻译成模板 —— 这个函数是「字段 → 模板」的唯一入口，
     change 事件、模式切换、提交前重算都调它。 */
  const tplEl = brnEl('brnTpl');
  if (tplEl) tplEl.value = brnEffectiveTpl();

  const list = $('brnList');
  const { ops } = batchPlan();
  brenameOps = ops;

  /* 手填的名字一律保留（2026-12-05 R2 通用 1）：没有「模式」了，
     所以不存在「切模式把手填冲掉」这件事 —— 用户写的名字就是他想要的。 */

  const MAX = 90;
  const parts: string[] = [];
  for (let i = 0; i < Math.min(ops.length, MAX); i++) {
    const op = ops[i];
    const given = brenameGiven[i];
    const pinned = given != null;
    const target = brenameTargets[i] || '';
    /* 2026-12-05 R2 通用 1：只剩这一种行 —— 缩略图 + 原名 + 新名输入框。
       「按模板」和「逐张填写」原本是两页签，用户说冗余：模板本来就可以边填边覆盖。
       新名输入框**默认空着**，模板算出来的名字放进 placeholder —— 空 = 跟模板走，
       写了字 = 这一行单独用你写的。这样「整批改名」和「挑几张改」在同一个界面里完成。 */
    parts.push(`<div class="brnitem withth${op.ok ? '' : ' bad'}${pinned ? ' pinned' : ''}" data-i="${i}">`
      + `<img class="th" alt="" data-p="${escapeHtml(target)}">`
      + '<span class="col">'
      + `<span class="old" title="${escapeHtml(op.from)}">${escapeHtml(op.from)}</span>`
      + `<input class="newname" data-i="${i}" type="text" spellcheck="false" autocomplete="off" `
      + `aria-label="第 ${i + 1} 行的新名字（留空则用上面的规则：${escapeHtml(op.to)}）" `
      + `placeholder="${escapeHtml(op.to)}" value="${pinned ? escapeHtml(String(given)) : ''}">`
      + '</span>'
      + `<span class="pin"${pinned ? '' : ' hidden'}>手改</span>`
      + `<button type="button" class="unpin" data-i="${i}" title="恢复为模板算出来的名字"${pinned ? '' : ' hidden'}>↺</button>`
      + `<span class="why">${escapeHtml(batchWhy(op))}</span>`
      + '</div>');
  }
  if (ops.length > MAX) parts.push(`<div class="brnmore">… 还有 ${ops.length - MAX} 行（前 ${MAX} 行才能逐张填）</div>`);
  list.innerHTML = parts.join('');
  for (const img of Array.from(list.querySelectorAll('img.th')) as HTMLImageElement[]) {
    const p = img.dataset.p || '';
    if (p) paintBrnThumb(img, p);
  }
  updateBatchFooter();
}

/** 一行右边那句话：错误说原因，没错误就说「不变 / 跳过」 */
function batchWhy(op: BatchOp): string {
  if (!op.ok) return op.msg || op.code;
  if (op.code === 'noop') return '不变';
  if (op.code === 'skipped') return '跳过';
  return '';
}

/**
 * 只刷新「与合法性有关的东西」：行的红/绿、右边那句、底部错误条、按钮文案。
 *
 * 为什么不直接重画整个列表：用户在格子里打字时重画会把 input 换成新的，
 * 光标跳到末尾、正在输入的字符被上一次的值覆盖 —— 每敲一个字都跳一次，根本没法填。
 */
function updateBatchFooter(): void {
  const ops = brenameOps;
  const rows = Array.from($('brnList').querySelectorAll('.brnitem')) as HTMLElement[];
  rows.forEach((row, i) => {
    const op = ops[i];
    if (!op) return;
    row.classList.toggle('bad', !op.ok);
    const why = row.querySelector('.why') as HTMLElement | null;
    if (why) why.textContent = batchWhy(op);
    const inp = row.querySelector('input.newname') as HTMLInputElement | null;
    /* 只回写「跟模板走」的那一行，而且不碰正在输入的那一格：
       手填的内容哪怕不合法也留着（用户要看见自己写了什么才知道怎么改）。 */
    const pinned = brenameGiven[i] != null;
    row.classList.toggle('pinned', pinned);
    const pin = row.querySelector('.pin') as HTMLElement | null;
    if (pin) pin.hidden = !pinned;
    const unpin = row.querySelector('.unpin') as HTMLElement | null;
    if (unpin) unpin.hidden = !pinned;
    if (inp) {
      /* 2026-12-05 R2 通用 1：输入框空着（跟模板走），模板算出的名字放 placeholder。
         所以这里只刷 placeholder；正在输入的那一格不碰。 */
      inp.placeholder = op.to;
    }
  });

  /* 有一条不合法就整批拦。错误条必须说清「不是这一行有问题，是整批不动」，
     否则用户会以为只有红那行被跳过、其余照改。 */
  const badN = ops.filter((o) => !o.ok).length;
  const err = $('brnErr');
  if (badN) {
    const dup = ops.some((o) => !o.ok && o.code === 'dup');
    err.textContent = dup
      ? `有 ${badN} 行不合法（含重名：两行不能改成同一个名字），整批不会执行 —— 改到全部通过再提交`
      : `有 ${badN} 行不合法，整批不会执行 —— 改到全部通过再提交（批量是原子的，不会改一半）`;
    err.hidden = false;
  } else {
    err.hidden = true;
    err.textContent = '';
  }
  const okBtn = $('brnOk') as HTMLButtonElement;
  const real = ops.filter((o) => o.ok && o.write && o.from !== o.to).length;
  /* 导出模式下「名字和原名一样」也是合法结果（用户就是真要保留原名），
     所以只按「有没有不合法的行」判禁用；改名模式仍要求至少有一行真的变了。 */
  if (brnPurpose === 'export') {
    okBtn.disabled = badN > 0 || ops.length === 0;
    okBtn.textContent = `使用 ${ops.length} 个名字`;
  } else {
    okBtn.disabled = badN > 0 || real === 0;
    okBtn.textContent = real > 0 ? `重命名 ${real} 张` : '重命名';
  }
}

function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c
  ));
}

/**
 * 这一批改名是「改磁盘」还是「只给导出起名」。
 * 同一套面板、同一套模板/手写/序号，只有两个地方不同：
 *   · 校验上下文：导出的目标目录是 exportDest（同名不拦，导出会自动加 (2)）；
 *   · 提交动作：写 exportStems 并刷新导出面板，不调 renameMany。
 */
let brnPurpose: 'disk' | 'export' = 'disk';

function openBatchRename(paths: string[], purpose: 'disk' | 'export' = 'disk'): boolean {
  const list = (paths || []).slice();
  if (!list.length) return false;
  /* 第 3 条：**取消同目录限制**。
     以前这里会把跨目录的那几张剔掉并提示「只能在同一批里做」—— 而工作台的
     「全部图片」一视图下，选中几张经常就是跨目录的，用户被告知「做不到」时
     没有任何可操作的下一步（他不可能记住哪几张在哪个文件夹）。
     现在整批一起改：逐行的目录与冲突判定按各自目录算（见 brenameCtx / planBatch.dirs），
     序号全批连续（用户 2026-12-07 拍板：全批 1–5，不是每个目录各从 1 开始）。 */
  brenameTargets = list;
  brenameOps = [];
  brnPurpose = purpose;
  /* 标题要说清这次改的是谁：同一个面板、同一套模板，
     但导出模式**不碰磁盘上的源文件** —— 用户看着「批量重命名」四个字会以为源文件被改名了。 */
  const ttl = $('brnTitleTxt');
  if (ttl) ttl.textContent = purpose === 'export' ? '导出文件名' : '批量重命名';
  /* 新开一次就是新的一批：上一批手填的名字不能跟过来（行号对得上，语义完全不对）。
     导出模式也不回填 exportStems：那是「上一次算出来的结果」，不是「用户写下的规则」，
     回填等于把每一行都变成手写，序号直接停摆。 */
  /* 上一批被探针压过的模板也不能跟过来 —— 新批次必须从结构化字段重新推导。 */
  brnTplManual = null;
  $('brnCount').textContent = `（${list.length} 张）`;
  $('brename').hidden = false;
  dimOverlay(true);
  /* 可拖动（2026-12-05 R2 通用 3）：用户报这个弹窗「无法拖动，有时角度不对，用起来很难受」。
     和改名弹窗共用一份实现；每次打开先归位，免得开在上次拖去的角落。 */
  attachDrag(document.querySelector('#brename .brnbox')).reset();
  renderBatchPreview();
  /* 焦点落在「名称」而不是隐藏的模板框：用户一打开就能开始打字。 */
  const nm = brnEl('brnName');
  if (nm) {
    nm.focus();
    nm.setSelectionRange(0, nm.value.length);
  }
  return true;
}

function closeBatchRename(): void {
  $('brename').hidden = true;
  dimOverlay(false);
  brenameTargets = [];
  brenameOps = [];
  brenameGiven = [];
  /* 标题文案恢复（导出模式改过它）：下次从工作台按 F2 打开，还得是「批量重命名」 */
  const ttl = $('brnTitleTxt');
  if (ttl) ttl.textContent = '批量重命名';
}

/** 网格里按路径重选（改名后保持那批被选中，用户能接着做批量导出/删除） */
function selectGridPaths(paths: string[]): void {
  if (!gridMode || !paths.length) return;
  const all = gridView.all();
  const want = new Set(paths.map((p) => p.toLowerCase()));
  gridView.sel.clear();
  let first = true;
  all.forEach((f, i) => {
    if (!want.has(f.path.toLowerCase())) return;
    gridView.sel.click(i, { ctrl: !first });
    first = false;
  });
}

async function commitBatchRename(): Promise<boolean> {
  if (!brenameTargets.length) return false;
  if (!api.renameMany) { showToast('这个壳没有批量改名能力'); return false; }
  /* 提交前再算一次预览：万一 input 的 change 事件被吞（输入法、粘贴后立刻按回车），
     brenameOps 会是上一帧的。重算一遍代价是微秒级，比改错 200 个文件便宜太多。 */
  renderBatchPreview();
  const ops = brenameOps;
  const blocked = ops.some((o) => !o.ok);
  if (blocked) {
    /* P2-19：整批被拦时同样留证据 —— 用户说的「批量重命名报不合法」多半落在这里，
        而现场最需要知道的正是「哪一行的新名撞上了谁」。 */
    console.warn('[batch-rename] 整批被拦', ops.filter((o) => !o.ok).map((o) => ({
      from: o.from, to: o.to, code: o.code, msg: o.msg
    })));
    return false;
  }
  /* 导出模式：只把这套名字交给导出面板，不落盘。
     提交的是「预览这一份」（ops），与屏幕上那 N 行严格同源 —— 与改名模式同一条不变量。 */
  if (brnPurpose === 'export') {
    exportStems = ops.map((o) => stripImgExt(o.to));
    closeBatchRename();
    exportCtl?.set({});
    showToast(`导出文件名已更新：${exportStems.length} 个`, 2200);
    return true;
  }
  /* 第 3 条：每行按**它自己**的目录拼路径。
     ops 与 brenameTargets 同序（planBatch 就是按这个顺序算的），所以下标可以直接对上。 */
  const todo = ops
    .map((o, k) => ({ o, k }))
    .filter(({ o }) => o.ok && o.write && o.from !== o.to);
  if (!todo.length) {
    closeBatchRename();
    showToast('没有需要改的名字');
    return true;
  }
  const pairs = todo.map(({ o, k }) => ({
    from: joinDir(dirOfPath(brenameTargets[k] || ''), o.from),
    to: joinDir(dirOfPath(brenameTargets[k] || ''), o.to)
  }));
  const r = await api.renameMany(pairs);
  /* 留下原始结果：`commit` 只回 boolean，而「改了 1 张、失败 2 张」也是 true。
     没有这一行，门禁只能看到磁盘上少了两个名字，看不到为什么。 */
  brenameLast = {
    pairs: pairs.length,
    done: r && Array.isArray(r.done) ? r.done.length : -1,
    failed: r && Array.isArray(r.failed) ? r.failed.map((f) => f.error) : ['（主进程没返回）'],
    at: Date.now()
  };
  if (!r) { showToast('批量改名失败：主进程没有返回'); return false; }
  if (r.failed.length) {
    /* 落盘失败是另一类现场（权限 / 被占用 / 目标已存在），一起留档：
       用户看不到 console，但下次把日志给我就能分清是「判重误报」还是「真写不进去」。 */
    console.warn('[batch-rename] 落盘失败', r.failed);
    /* 主进程是「尽量做完」，所以失败时通常已经改了一部分。如实说清数量，
       不要把「改了 12 张、3 张失败」说成「失败」。 */
    const n = r.done.length;
    showToast(`改了 ${n} 张，${r.failed.length} 张失败：${r.failed[0].error}`, 5000);
  } else {
    showToast(`已重命名 ${r.done.length} 张`);
  }

  /* last 换身份证：必须在 refresh 之前 —— refreshAfterFs 用 last.path 当「留在哪张」，
     晚一步就会去重开一个刚被改掉名字的路径（表现为「打开失败」+ 画面空白）。 */
  const map = new Map(pairs.map((p) => [p.from.toLowerCase(), p.to]));
  if (last && map.has(last.path.toLowerCase())) {
    last.path = map.get(last.path.toLowerCase()) as string;
  }
  /* 这台机器上的清单直接改，省一次重扫；refreshAfterFs 之后还会以它为准 */
  for (const f of files) {
    const to = map.get(f.path.toLowerCase());
    if (to) { f.path = to; f.name = baseOf(to); }
  }
  if (clip.paths.length) {
    clip.paths = clip.paths.map((p) => map.get(p.toLowerCase()) || p);
  }

  const news = r.done.slice();
  closeBatchRename();
  refreshAfterFs(news[0] || (last ? last.path : ''));
  /* refresh 是异步的，选中要等它把清单换掉之后再落。一帧之后再设，
     比在 refresh 内部加一个「改完选哪些」的参数改动面小。 */
  if (gridMode && news.length) {
    setTimeout(() => {
      selectGridPaths(news);
      updateGridStatus();
    }, 260);
  }
  return true;
}

/* ---------------- 批量旋转（P1-12 补） ----------------
 *
 * 与「旋转面板」的分工：面板是「对当前这一张，边看边调」；这里是「对这 N 张，
 * 一视同仁地转同一个角度」。所以这里没有预览 —— 有预览反而会让人以为能逐张微调。
 * 代价是它会**原地改写文件**，所以：能转哪些先摆出来（不支持的当场列成「跳过」）、
 * 提交前问一句、主进程整批原子（一张失败就一张都不动）。
 */

/** 能原地旋转的扩展名。必须和主进程的 ROT_ENC 同一份名单：
    两边不一致时，界面说「能转」、主进程整批拒，用户只会看到「一张都没转」。 */
const BROT_OK = /\.(png|jpe?g|webp|tiff?)$/i;

let brotTargets: string[] = [];

function brotEl(id: string): HTMLInputElement {
  return $(id) as HTMLInputElement;
}

function renderBatchRotate(): void {
  const list = $('brotList');
  const ok = brotTargets.filter((p) => BROT_OK.test(p));
  const skip = brotTargets.filter((p) => !BROT_OK.test(p));
  const MAX = 80;
  const rows: string[] = [];
  for (const p of brotTargets.slice(0, MAX)) {
    const good = BROT_OK.test(p);
    rows.push(`<div class="brnitem${good ? '' : ' bad'}">`
      + `<span class="old">${escapeHtml(baseOf(p))}</span>`
      + `<span class="arrow">·</span>`
      + `<span class="new">${good ? '会旋转' : '跳过'}</span>`
      + (good ? '' : '<span class="why">原地旋转只支持 PNG / JPG / WebP / TIFF</span>')
      + `</div>`);
  }
  if (brotTargets.length > MAX) rows.push(`<div class="brnmore">… 还有 ${brotTargets.length - MAX} 张</div>`);
  list.innerHTML = rows.join('');

  const err = $('brotErr');
  if (skip.length) {
    /* 跳过的不是错误，但必须写在**提交前**：用户按下去之后才发现少转了几张，
       而原地旋转没有「撤销上一批」这种后悔药。 */
    err.textContent = `${ok.length} 张会旋转，${skip.length} 张跳过（格式不支持原地改写，请先导出成 PNG/JPG 再转）`;
    err.hidden = false;
  } else {
    err.hidden = true;
    err.textContent = '';
  }
  $('brotCount').textContent = `（${ok.length} 张）`;
  const btn = $('brotOk') as HTMLButtonElement;
  const a = Number(brotEl('brotAngle').value);
  btn.disabled = !ok.length || !Number.isFinite(a) || Math.abs(a) > 360 || a % 360 === 0;
  btn.textContent = ok.length ? `旋转 ${ok.length} 张` : '旋转';
}

function openBatchRotate(paths: string[]): boolean {
  const list = (paths || []).slice();
  if (!list.length) return false;
  if (!list.some((p) => BROT_OK.test(p))) {
    showToast('选中的都不是能原地旋转的格式（PNG / JPG / WebP / TIFF）', 3600);
    return false;
  }
  brotTargets = list;
  $('brot').hidden = false;
  renderBatchRotate();
  /* G4：和改名框一样要能拖。批量旋转的列表里常要对照「哪几张被跳过了」，
     而弹窗正好压在网格上 —— 拖不动就只能关掉再开。 */
  attachDrag($('brot').querySelector('.brnbox')).reset();
  const a = brotEl('brotAngle');
  a.focus();
  a.select();
  return true;
}

function closeBatchRotate(): void {
  $('brot').hidden = true;
  brotTargets = [];
}

async function commitBatchRotate(): Promise<boolean> {
  if (!brotTargets.length) return false;
  if (!api.rotateMany) { showToast('这个壳没有批量旋转能力'); return false; }
  const ok = brotTargets.filter((p) => BROT_OK.test(p));
  const angle = Number(brotEl('brotAngle').value);
  if (!ok.length) return false;
  if (!Number.isFinite(angle) || Math.abs(angle) > 360 || angle % 360 === 0) {
    showToast('角度要在 -360° 到 360° 之间，且不能是 0°', 3200);
    return false;
  }
  const bg = /^#[0-9a-f]{6}$/i.test(brotEl('brotBg').value) ? brotEl('brotBg').value : '#ffffff';
  const yes = await askConfirm({
    title: `原地旋转 ${ok.length} 张？`,
    msg: `会用转好的图替换这 ${ok.length} 个原文件。主进程整批原子：有一张失败就一张都不动。`,
    hint: 'JPG 会重新编码（有轻微损失）；EXIF 方向会被写正，其余元数据被清掉。',
    okText: `旋转并覆盖 ${ok.length} 张`
  });
  if (!yes) return false;

  const btn = $('brotOk') as HTMLButtonElement;
  btn.disabled = true;
  const was = btn.textContent;
  btn.textContent = '旋转中…';
  let r: { ok?: boolean; rotated?: string[]; failed?: { path: string; error: string }[]; error?: string } | null = null;
  try {
    r = await api.rotateMany({ paths: ok.slice(), angle, bg });
  } finally {
    btn.disabled = false;
    btn.textContent = was;
  }
  if (!r) { showToast('批量旋转失败：主进程没有返回', 4000); return false; }
  if (!r.ok) {
    const e = $('brotErr');
    e.textContent = r.error || '批量旋转失败';
    e.hidden = false;
    showToast(r.error || '批量旋转失败', 5000);
    return false;
  }
  const done = r.rotated || [];
  closeBatchRotate();
  showToast(`已旋转 ${done.length} 张（${angle > 0 ? '+' : ''}${angle}°）`, 3200);

  /* 内容变了、路径没变：缓存与当前画面都得跟着变，否则用户会看到「转完了还是歪的」。
     网格的清缓存靠 changed 名单（grid.refresh 里按 path 删 dataURL）；
     单张浏览则必须真重开 —— refreshAfterFs 遇到「还是同一张」会跳过重开。 */
  if (gridMode) {
    void gridView.refresh({ changed: done }).then(updateGridStatus);
  } else {
    const cur = currentPath();
    if (cur && done.some((p) => p.toLowerCase() === cur.toLowerCase())) {
      void open(cur, { why: 'rotbatch' }).then(updateZoomLabel);
    }
  }
  return true;
}

async function doCopyOrCut(paths: string[], cut: boolean): Promise<void> {
  if (!paths.length) return;
  clip = { paths: paths.slice(), cut };
  gridOpNote = cut ? '已剪切' : '已复制';
  updateGridStatus();
  showToast(`${cut ? '已剪切' : '已复制'} ${paths.length} 张`);
}

/**
 * 把「移动/剪切成功」的结果对回源路径 → 目标路径。
 *
 * 为什么不能按下标对：主进程的 `done` 只装成功的那些，中间失败一个下标就全错位了。
 * 所以按文件名对：先找同名的，再找 `名字 (2).ext`（同名冲突时 uniqueTarget 的产物）。
 * 每条目标只用一次，两个源同名时不会都指到同一个文件。
 */
function mapMoved(srcs: string[], done: string[]): Map<string, string> {
  const pool = (done || []).slice();
  const out = new Map<string, string>();
  const take = (pred: (base: string) => boolean): string => {
    const i = pool.findIndex((p) => pred(baseOf(p).toLowerCase()));
    return i >= 0 ? pool.splice(i, 1)[0] : '';
  };
  for (const s of srcs) {
    const b = baseOf(s).toLowerCase();
    const stem = b.replace(/\.[^.]+$/, '');
    let to = take((x) => x === b);
    if (!to) to = take((x) => x.replace(/\.[^.]+$/, '') === stem || x.startsWith(stem + ' ('));
    if (to && !samePath(to, s)) out.set(s.toLowerCase(), to);
  }
  return out;
}

/** 剪切之后把「浏览中」的位置跟着搬到新路径，返回新的当前路径。
 *  第 10 条：浏览标记按路径匹配，旧路径已经不存在 —— 不重映射的话，
 *  用户刚剪切走的那张在新位置就不亮了，看起来像「移到别处就丢了浏览状态」。 */
function remapMovedPaths(map: Map<string, string>): string {
  if (!map.size) return '';
  const fix = (p: string): string => (p ? map.get(p.toLowerCase()) || p : p);
  for (const f of files) f.path = fix(f.path);
  if (last) last.path = fix(last.path);
  if (editPath) editPath = fix(editPath);
  const cur = currentPath();
  if (gridMode && cur) gridView.setCurrent(cur);
  return cur;
}

async function doPaste(destDir: string): Promise<void> {
  if (!clip.paths.length || !destDir) return;
  const srcs = clip.paths.slice();
  const wasCut = clip.cut;
  const job = wasCut ? api.moveFiles : api.copyFiles;
  if (!job) return;
  const r = await job(srcs, destDir);
  if (!r) { showToast('粘贴失败：主进程没有返回'); return; }
  const n = r.done.length;
  if (r.failed.length) {
    showToast(`粘贴 ${n} 张，${r.failed.length} 张失败：${r.failed[0].error}`);
  } else {
    showToast(`${wasCut ? '移动' : '复制'}了 ${n} 张`);
  }
  /* 剪切成功就清空剪贴板：否则再按一次粘贴会去搬一批已经不存在的路径 */
  let keep = '';
  if (wasCut && n) {
    keep = remapMovedPaths(mapMoved(srcs, r.done));
    clip = { paths: [], cut: false };
  }
  /* 复制不带 keep：新文件是新路径，原来那张继续亮着 —— 这正是用户要的
     「复制是增加一张，浏览的还是原来的那张」。 */
  await refreshAfterFs(keep || undefined);
  /* R57 第 5 条：粘贴后跳到粘贴的图片处。
     如果粘贴目标不在当前左栏选中的节点下（例如在左栏右键另一个文件夹→「粘贴到这里」），
     先把工作台切到目标文件夹，等新文件出现在网格里，再选中、滚到可视区并闪一下。 */
  if (gridMode && r.done.length) {
    const picked = libView.selected();
    const targetNode = libView.nodeAt(destDir);
    if (targetNode && !(picked === '' || pathInDir(destDir, picked))) {
      libView.select(targetNode.path);
      await waitInGrid(r.done[0], 1200);
    }
    /* 只选网格里确实存在的（目标节点可能被搜索词/过滤挡住）；全找不到时保留空选，不硬塞旧下标。 */
    const present = r.done.filter((p) => findInGrid(p) >= 0);
    if (present.length) {
      selectGridPaths(present);
      const at = findInGrid(present[0]);
      if (at >= 0) {
        gridView.scrollTo(at);
        /* scrollTo 只改 scrollTop；虚拟滚动要等下一帧 scroll 事件才把目标行挂进 DOM，
           立即 flash 会找不到格子。等一帧（略加余量）再闪，用户才看得到定位反馈。 */
        await new Promise<void>((res) => { setTimeout(res, 90); });
        gridView.flash(at);
      }
    }
    /* 第 4 条：粘贴后的操作状态显示在「已选 N 张」后的括号里。
       selectGridPaths 会触发 onSelect 清空旧状态，所以必须在它之后写。 */
    gridOpNote = '已粘贴';
    updateGridStatus();
  }
}

/**
 * 「移动到文件夹…」：走系统对话框选目标（顺带能在那里新建目录）。
 *
 * 为什么不复用工作台的树：用户可能想把图挪到一个还没加进工作台的目录，
 * 逼他先「添加文件夹」再回来，是这个动作里最没必要的一步。
 */
async function moveToPickedFolder(paths: string[]): Promise<void> {
  if (!paths.length) return;
  if (!api.openFolder || !api.moveFiles) { showToast('这个壳没有移动能力'); return; }
  /* R57 第 7 条：本次会话记住上次「移动到…」选过的目的目录，只存在内存里，
     关闭软件即丢弃；不传 remember 给主进程，避免污染 settings.lastDir。 */
  const opts: Record<string, unknown> = { title: '移动到…', remember: false };
  if (moveToLastDir) opts.defaultPath = moveToLastDir;
  const dest = openFolderOverride
    ? await openFolderOverride(opts).catch(() => null)
    : await api.openFolder(opts).catch(() => null);
  if (!dest) return;
  moveToLastDir = dest;
  const r = await api.moveFiles(paths, dest).catch(() => null);
  if (!r) { showToast('移动失败：主进程没有返回'); return; }
  if (!r.done.length) {
    showToast('没有移动成功：' + ((r.failed[0] && r.failed[0].error) || '目标文件夹不可写'), 4200);
    return;
  }
  showToast(`已移动 ${r.done.length} 张到「${baseOf(dest)}」`, 2400);
  refreshAfterFs();
}

/** 批量删除超过这个数就先问一句（2026-12-02 用户裁决：>20 张确认） */
const TRASH_CONFIRM_OVER = 20;

/**
 * 通用确认框。true = 用户点了确认。
 *
 * 三个决定都有理由，不是随手写的：
 *  · 不用 window.confirm —— 阻塞渲染进程，且按钮只会是「确定/取消」。
 *    删除要去哪必须写在按钮上（「删除到回收站」），否则用户按完还不确定文件在哪。
 *  · 键盘在**捕获阶段**拦截 —— 批量删 200 张时，焦点在框上按 Delete / d 会走全局快捷键，
 *    等于在「对话框」上又排一次删除。stopPropagation 让全局 handler 收不到。
 *  · 默认焦点给「取消」而不是确认 —— 危险动作不该是「回车就过」。
 *    也不提供「不再提示」：批量删除每次都该拦。
 */
function askConfirm(o: { title: string; msg: string; hint?: string; okText: string }): Promise<boolean> {
  return new Promise((resolve) => {
    const box = $('confirm');
    const okBtn = $('cfOk') as HTMLButtonElement;
    const cancelBtn = $('cfCancel') as HTMLButtonElement;
    const hint = $('cfHint');
    const prev = document.activeElement as HTMLElement | null;

    $('cfTitle').textContent = o.title;
    $('cfMsg').textContent = o.msg;
    hint.textContent = o.hint || '';
    hint.hidden = !o.hint;
    okBtn.textContent = o.okText;
    okBtn.className = 'danger';
    /* 两选一的调用方一定要把第三颗按钮收掉：它是上一个三选一留下的，
       留着会有一颗写着「保存并切换」的按钮去干「确定」的事。 */
    const altBtn = $('cfAlt') as HTMLButtonElement;
    altBtn.hidden = true;
    box.hidden = false;

    let done = false;
    const finish = (v: boolean): void => {
      if (done) return;
      done = true;
      box.hidden = true;
      document.removeEventListener('keydown', onKey, true);
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      if (prev && prev.focus) prev.focus();
      resolve(v);
    };
    const onOk = (): void => finish(true);
    const onCancel = (): void => finish(false);
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); return; }
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); finish(true); return; }
      if (e.key === 'Tab') {
        /* 只在两个按钮之间转：不能让焦点跑到背后的网格上（aria-modal 的语义） */
        e.preventDefault();
        (document.activeElement === okBtn ? cancelBtn : okBtn).focus();
        return;
      }
      /* 其余键全部吞掉：框开着时它们不属于任何工具 */
      e.stopPropagation();
    };
    /* 点遮罩不再关闭（2026-12-05 R2 通用 16），按下留给拖动（17）。 */
    const drag = attachDrag(box.querySelector('.rnbox'));

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    document.addEventListener('keydown', onKey, true);
    drag.reset();
    cancelBtn.focus();
  });
}

/**
 * 三选一：保存 / 不保存（放弃） / 取消。
 *
 * 为什么不套两层两选一弹窗：「要不要保存？」→「确定不保存？」——用户要按两次，
 * 而且第二次的措辞永远比第一次更像在质问他。一个框把三条路摆出来就够。
 *
 * 复用 #confirm：它的键盘语义（捕获阶段拦 keydown、Tab 只在按钮间转、点遮罩不关）
 * 已经在几十条判据里钉住了，另造一个 DOM 只会让那套保证再写一遍。
 *
 * 按钮顺序固定为「取消 · 保存 · 放弃」：危险的「放弃」永远在最右，
 * 而且**回车落在保存**上（放弃不该是回车就过）。
 */
function askChoice(o: {
  title: string; msg: string; hint?: string;
  saveText: string; discardText: string; cancelText?: string;
}): Promise<'save' | 'discard' | 'cancel'> {
  return new Promise((resolve) => {
    const box = $('confirm');
    const saveBtn = $('cfAlt') as HTMLButtonElement;
    const dropBtn = $('cfOk') as HTMLButtonElement;
    const cancelBtn = $('cfCancel') as HTMLButtonElement;
    const hint = $('cfHint');
    const title = $('cfTitle');
    const msg = $('cfMsg');
    const prev = document.activeElement as HTMLElement | null;

    /* 记下改之前的样子：这个框是共用的，退出时还原成 askConfirm 认的初始态，
       否则下一条 askConfirm 会看到「保存并切换」的残影。 */
    const wasTitle = title.textContent;
    const wasMsg = msg.textContent;
    const wasHint = hint.textContent;
    const wasHintHidden = hint.hidden;
    const wasOk = dropBtn.textContent;
    const wasOkCls = dropBtn.className;
    const wasCancel = cancelBtn.textContent;

    title.textContent = o.title;
    msg.textContent = o.msg;
    hint.textContent = o.hint || '';
    hint.hidden = !o.hint;
    saveBtn.textContent = o.saveText;
    saveBtn.hidden = false;
    saveBtn.className = 'primary';
    dropBtn.textContent = o.discardText;
    dropBtn.className = 'danger';
    cancelBtn.textContent = o.cancelText || '取消';
    box.hidden = false;

    let done = false;
    const restore = (): void => {
      title.textContent = wasTitle || '';
      msg.textContent = wasMsg || '';
      hint.textContent = wasHint || '';
      hint.hidden = wasHintHidden;
      dropBtn.textContent = wasOk;
      dropBtn.className = wasOkCls;
      cancelBtn.textContent = wasCancel;
      saveBtn.hidden = true;
    };
    const finish = (v: 'save' | 'discard' | 'cancel'): void => {
      if (done) return;
      done = true;
      box.hidden = true;
      document.removeEventListener('keydown', onKey, true);
      saveBtn.removeEventListener('click', onSave);
      dropBtn.removeEventListener('click', onDrop);
      cancelBtn.removeEventListener('click', onCancel);
      restore();
      if (prev && prev.focus) prev.focus();
      resolve(v);
    };
    const onSave = (): void => finish('save');
    const onDrop = (): void => finish('discard');
    const onCancel = (): void => finish('cancel');
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish('cancel'); return; }
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); finish('save'); return; }
      if (e.key === 'Tab') {
        e.preventDefault();
        const ring = [cancelBtn, saveBtn, dropBtn];
        const i = ring.indexOf(document.activeElement as HTMLButtonElement);
        ring[(i + 1) % ring.length].focus();
        return;
      }
      e.stopPropagation();
    };
    const drag = attachDrag(box.querySelector('.rnbox, .cfbox'));

    saveBtn.addEventListener('click', onSave);
    dropBtn.addEventListener('click', onDrop);
    cancelBtn.addEventListener('click', onCancel);
    document.addEventListener('keydown', onKey, true);
    drag.reset();
    cancelBtn.focus();
  });
}

async function doTrash(paths: string[]): Promise<void> {
  if (!paths.length || !api.trash) return;
  /* 少量删除不拦（单击一张就弹框是骚扰）；超过 20 张一定拦 —— 这时误触的代价
     是「一批照片没了」，而回收站虽然能恢复，用户往往先被吓一跳。 */
  if (paths.length > TRASH_CONFIRM_OVER) {
    const yes = await askConfirm({
      title: `删除 ${paths.length} 张图片？`,
      msg: `这 ${paths.length} 张会移到回收站。`,
      hint: '可以在回收站里恢复；清空回收站之后不可恢复。',
      okText: '删除到回收站'
    });
    if (!yes) return;
  }
  const r = await api.trash(paths);
  if (!r) { showToast('删除失败：主进程没有返回'); return; }
  if (r.failed.length) {
    /* 一张都没删掉时不要写「删除 0 张」——用户读起来像「删了但没删动」，
       实际是「没动，图还在，可以再试」。 */
    const head = r.done.length
      ? `删除 ${r.done.length} 张，${r.failed.length} 张失败：`
      : `删除失败（${r.failed.length} 张）：`;
    showToast(head + r.failed[0].error);
  } else {
    showToast(`已移到回收站：${r.done.length} 张`);
  }
  /* 第 3 条（用户：删掉的那张没了，就不该再有别的图被选中）：
     这里原来会把「原位置的下一个」交给 refreshAfterFs 选中（R9 第 20 条，
     为的是「接着按 Delete 连删」）。用户现在的口径更直接：被选中的图已经删了，
     选中框就该落在空处 —— 删完还亮着下一张，像是「我删的是它」。
     于是不再指定 keepPath：grid.refresh 会按 path 重映射选择，
     被删的那些自然出局；一次删三张里的两张，剩下的那张仍然选中（它本来就在选区里）。
     滚动位置照旧由 refresh 保住，不会跳回顶部。 */
  await refreshAfterFs();
}

/** 普通菜单项（竖排那一列里的一行） */
type MenuItem = {
  label: string; hint?: string; act?: () => void;
  disabled?: boolean; theme?: ThemeName; checked?: boolean;
  /* 可勾选项（编辑菜单的八个工具）：勾 = 那个面板现在开着。
     和 theme 一样用 menuitemradio —— 它们本就互斥，勾一个另一个自动灭。 */
  radio?: boolean;
  /* 横排图标组的图标名（见 MENU_ICONS）。只给 `row` 里的项用 */
  icon?: string;
};

type MenuEntry =
  | { sep: true }
  | { head: string }
  | MenuItem
  /* 横向图标组（R9）：Windows 11 右键顶部那一排「剪切 复制 重命名 导出 删除」。
     竖排一列放 5 个高频动作要点开两层菜单才找得到，横排一行扫一眼就够。
     组内项仍是 button.mi，↑↓ 照旧能走。 */
  | { row: MenuItem[] }
  /* （用户第 4 条）：可展开项（「编辑 ▸」）。悬停/聚焦时在右侧弹出二级菜单，
     与 Windows 右键的级联菜单一致。 */
  | { sub: { label: string; hint?: string; disabled?: boolean; items: MenuItem[] } };

/** 横排图标组的内联 SVG（16×16，细线，和顶栏的 .bi 同一套语言）。
 *  不引外部资源：右键菜单要在没有网、没有额外文件的机器上也能画出来。 */
const MENU_ICONS: Record<string, string> = {
  cut: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="4.4" cy="12" r="2.1"/><circle cx="11.6" cy="12" r="2.1"/><path d="M5.9 10.3L12 2M10.1 10.3L4 2"/></svg>',
  copy: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="5.6" y="5.6" width="8.2" height="8.2" rx="1.5"/><path d="M10.4 5.6V3.9c0-.7-.5-1.2-1.2-1.2H3.9c-.7 0-1.2.5-1.2 1.2v5.3c0 .7.5 1.2 1.2 1.2h1.7"/></svg>',
  rename: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.4 13.6h3.1L13.4 5.7a1.7 1.7 0 0 0 0-2.4l-.7-.7a1.7 1.7 0 0 0-2.4 0L2.4 10.5z"/><path d="M9.6 3.8l2.6 2.6"/></svg>',
  export: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2v7.4"/><path d="M5.2 6.8L8 9.6l2.8-2.8"/><path d="M2.6 11.4v1.4c0 .7.5 1.2 1.2 1.2h8.4c.7 0 1.2-.5 1.2-1.2v-1.4"/></svg>',
  trash: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.8 4.4h10.4"/><path d="M6.2 4.4V3.1c0-.5.4-.9.9-.9h1.8c.5 0 .9.4.9.9v1.3"/><path d="M4.4 4.4l.6 8.6c0 .6.5 1.1 1.1 1.1h3.8c.6 0 1.1-.5 1.1-1.1l.6-8.6"/><path d="M6.7 7v4.4M9.3 7v4.4"/></svg>',
  /* 补三个（标注右键的再制/清空 + Windows 样式的粘贴）：
     虚线那一个 = 副本（再制出来的东西），实线 = 原件。 */
  dup: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="5.2" y="5.2" width="8.4" height="8.4" rx="1.4"/><rect x="2.4" y="2.4" width="8.4" height="8.4" rx="1.4" stroke-dasharray="2 1.7"/></svg>',
  clear: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6.4 13.4h7"/><path d="M3 9.8l6.6-6.6a1.6 1.6 0 0 1 2.3 0l1.3 1.3a1.6 1.6 0 0 1 0 2.3L7.8 12.2H5.2z"/><path d="M6 6.8l4.2 4.2"/></svg>',
  paste: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="3.6" y="2.8" width="8.8" height="10.8" rx="1.5"/><path d="M6 2.8v-.6c0-.4.3-.7.7-.7h2.6c.4 0 .7.3.7.7v.6"/><rect x="5.8" y="7.2" width="4.4" height="3.8" rx=".7"/></svg>'
};

let menuEl: HTMLElement | null = null;
let menuOff: ((e: Event) => void) | null = null;
let menuPath = '';
/** 打开这个菜单的按钮（目前只有「编辑 ▾」）。键盘关掉时要还焦点给它 */
let menuOpener: HTMLElement | null = null;
const MENU_EVENTS = ['pointerdown', 'mousedown', 'wheel', 'contextmenu'] as const;

function closeMenu(refocus = false): void {
  /* 用键盘关掉菜单时，焦点要回到打开它的那个按钮：不回的话焦点掉到 body，
     键盘用户按 Esc 之后得从文档开头重新 Tab 一遍才能回到「编辑 ▾」。
     鼠标点菜单项（refocus=false）不要抢焦点 —— 那时用户是在用鼠标。 */
  const opener = menuOpener;
  menuOpener = null;
  if (menuOff) {
    for (const ev of MENU_EVENTS) document.removeEventListener(ev, menuOff, true);
    window.removeEventListener('blur', menuOff);
    menuOff = null;
  }
  /* 只隐藏、不 remove：#menu 是 index.html 里的单例节点（样式与 role 都在那儿），
     移除之后 $('menu') 就是 null，下一次右键会直接抛错。 */
  if (menuEl) { menuEl.hidden = true; menuEl = null; }
  menuAnchor = null;
  const el = document.getElementById('menu');
  if (el) el.hidden = true;
  /* 二级菜单跟着主菜单一起收，展开态也一并清 */
  const sub = document.getElementById('submenu');
  if (sub) { sub.hidden = true; sub.textContent = ''; }
  for (const b of Array.from(document.querySelectorAll('#menu .mi-sub.open'))) b.classList.remove('open');
  /* 菜单关了就把「编辑 ▾」的展开态收回：aria-expanded 停在 true 会让读屏器
     一直以为菜单还开着，用户按 Esc 之后听到的还是「已展开」。 */
  document.getElementById('editBtn')?.setAttribute('aria-expanded', 'false');
  if (refocus && opener && opener.isConnected) opener.focus();
}

/** 当前该操作哪个文件：优先列表里的当前项，其次最近一次打开过的 */
function currentPath(): string {
  if (idx >= 0 && files[idx]) return files[idx].path;
  return last ? last.path : '';
}

/* ---------------- 右键菜单：五个位置，各管一档 ----------------
 *
 * R9 用户把三个位置的菜单逐条写了出来，所以这里拆成五个小函数，而不是继续在
 * 一个大函数里加 `if (gridMode)` + `if (explicit)`：那两层的组合已经有四种，
 * 再加「左栏 / 右区」就要在同一个函数里判五个维度，改一次错一次。
 *
 *   单张浏览（舞台/胶片条）        → menuSingle
 *   工作台·右区·点中某张图          → menuGridOnTile
 *   工作台·右区·空白                → menuGridBlank
 *   工作台·左栏·文件夹行            → openLibMenu（在 library 那一侧，见下）
 *   工作台·左栏·空白                → openLibMenu(null)
 */

/** 单张浏览的右键（用户第 17 条）：5 组，横排只放最高频的三个动作。
 *  保存 / 另存为 / 复制 / 剪切 / 粘贴 都不在这里 —— 它们有 Ctrl+S / Ctrl+C/X/V
 *  和「编辑 ▾」两条路，挤在右键里会把「重命名 / 导出 / 删除」推下去。 */
/** （用户第 4/5 条）：「编辑 ▸」二级菜单的六项。
 *  浏览态与工作台单选共用一份 —— 两个位置的要求都是「编辑里的功能可用」。 */
function editSubItems(p: string): MenuItem[] {
  const go = (tool: 'crop' | 'persp' | 'annot' | 'tone' | 'scan' | 'matte') => () => { void openToolFor(p, tool); };
  return [
    { label: '裁剪旋转', act: go('crop') },
    { label: '透视矫正', act: go('persp') },
    { label: '标注', act: go('annot') },
    { label: '调色', act: go('tone') },
    { label: '扫描件', act: go('scan') },
    { label: '抠图', act: go('matte') }
  ];
}

/** 打开某个文件再进具体工具。工作台是「没有正在看的那一张」的，
 *  所以先把这张图打开（已经在看就直接进），再走各工具原来的入口。 */
async function openToolFor(p: string, tool: 'crop' | 'persp' | 'annot' | 'tone' | 'scan' | 'matte'): Promise<void> {
  if (p && currentPath() !== p) await open(p, { keepView: true });
  if (!cur) { showToast('先打开一张图片', 1800); return; }
  if (tool === 'crop') { await openCrop(); return; }
  if (tool === 'persp') { togglePersp(); return; }
  if (tool === 'annot') { toggleAnnot(); return; }
  if (tool === 'tone') { toggleTone(); return; }
  if (tool === 'scan') { toggleScan(); return; }
  toggleMatte();
}

function menuSingle(target?: string): MenuEntry[] {
  const p = target || currentPath();
  const has = !!p;
  return [
    {
      row: [
        { label: '重命名', icon: 'rename', hint: has ? 'F2' : '', disabled: !has, act: () => { if (p) void doRename(p); } },
        { label: '导出', icon: 'export', disabled: !cur, act: () => { toggleExport(); } },
        { label: '删除', icon: 'trash', hint: has ? 'Del' : '', disabled: !has, act: () => { if (p) void doTrash([p]); } }
      ]
    },
    { label: '', sep: true },
    /* R54-1：单张浏览右键 —— 「进入全屏」改叫「全屏」，下面加「工作台」（和全屏同组）。
       hint 照 F11 / F9 写；工作台这一项和 F9 走同一条门（编辑中不能换图）。 */
    {
      label: fsOn ? '退出全屏' : '全屏', hint: fsOn ? 'Esc' : 'F11',
      act: () => { void toggleFs(); }
    },
    {
      label: '工作台', hint: 'F9',
      act: () => {
        if (editingLocked()) { showToast('编辑中不能换图：先点「完成」或按 Esc 退出编辑', 2400); return; }
        void setLibOpen(true);
      }
    },
    { label: '', sep: true },
    /* （用户第 4 条）顺序：【编辑、在文件夹中打开、移动到文件夹、复制路径】 */
    { sub: { label: '编辑', disabled: !has, items: editSubItems(p) } },
    { label: '在文件夹中打开', disabled: !has, act: () => { if (p) void api.reveal?.(p); } },
    { label: '移动到文件夹…', disabled: !has, act: () => { if (p) void moveToPickedFolder([p]); } },
    { label: '复制路径', hint: 'Ctrl+Shift+C', disabled: !has, act: () => { if (p) void api.copyText?.(p); } },
    { label: '', sep: true },
    { label: '打开图片…', hint: 'Ctrl+O', act: () => { void pickFiles(); } },
    { label: '打开文件夹…', hint: 'Ctrl+Shift+O', act: () => { void pickFolder(); } },
    { label: '', sep: true },
    { label: '属性…', disabled: !has, act: () => { if (has) void showProps(p); } }
  ];
}

/** 工作台右区·点中某张图（用户第 18c / 18d 条）。
 *  选中 1 张 = 单张动作，≥2 张 = 批量动作，**标签不带「批量」二字** ——
 *  用户原话：「是否批量，可根据选中的数量判断」。 */
function menuGridOnTile(path: string): MenuEntry[] {
  const targets = menuTargets(path);
  const n = targets.length;
  const one = n <= 1;
  /* 「从工作台移除」对一个图片没有意义（工作台是活目录的镜像，删掉的是文件夹节点）。
     所以它作用于**这张图所在的文件夹节点**：右键一张 2024 里的图 → 移除「2024」。 */
  const hostDir = path ? dirOf(path) : '';
  const hostNode = hostDir ? libView.nodeAt(hostDir) : null;
  const removeItem: MenuEntry = {
    label: hostNode ? `从工作台移除「${hostNode.name}」` : '从工作台移除',
    disabled: !hostNode,
    act: () => {
      if (!hostNode) return;
      void libView.removeNode(hostNode.path).then(() => {
        showToast(`已从工作台移除「${hostNode.name}」`, 2000);
        void refreshLibraryView();
      });
    }
  };
  const selItems: MenuEntry[] = [
    { label: '全选', hint: 'Ctrl+A', act: () => { gridView.sel.all(); updateGridStatus(); } },
    { label: '反选', act: () => { gridView.sel.invert(); updateGridStatus(); } }
  ];
  const row: MenuEntry = {
    row: [
      { label: '剪切', icon: 'cut', act: () => { void doCopyOrCut(targets, true); } },
      { label: '复制', icon: 'copy', act: () => { void doCopyOrCut(targets, false); } },
      { label: '重命名', icon: 'rename', hint: one ? 'F2' : '', disabled: !n, act: () => { if (one) { if (targets[0]) void doRename(targets[0]); } else openBatchRename(targets); } },
      { label: '导出', icon: 'export', disabled: !n, act: () => { openExportFor(targets); } },
      { label: '删除', icon: 'trash', hint: 'Del', disabled: !n, act: () => { void doTrash(targets); } }
    ]
  };

  /* （用户第 5 条）：单选顺序
     【编辑、在文件夹中打开、移动到文件夹、复制路径】/【属性】/【全选、反选】/【从工作台移除】 */
  /* （用户第 3 条）：工作台单选**不给**「编辑」——工作台里没有「正在看的这一张」，
     点开只会被各 open* 拦住，留着是死入口。 */
  if (one) {
    return [
      row,
      { label: '', sep: true },
      { label: '在文件夹中打开', disabled: !path, act: () => { if (path) void api.reveal?.(path); } },
      { label: '移动到文件夹…', disabled: !n, act: () => { void moveToPickedFolder(targets); } },
      { label: '复制路径', hint: 'Ctrl+Shift+C', disabled: !path, act: () => { if (path) void api.copyText?.(path); } },
      { label: '', sep: true },
      { label: '属性…', disabled: !path, act: () => { if (path) void showProps(path); } },
      { label: '', sep: true },
      ...selItems,
      { label: '', sep: true },
      removeItem
    ];
  }
  /* （用户第 6 条）：多选顺序
     移动到文件夹、全选、反选、从工作台移除；**删掉属性**（多张没法在一个属性里看）。
     （用户第 3 条，2026-12-10 二次确认）：多选里的「编辑」也一并删掉 ——
     理由同单选：工作台没有「正在看的这一张」，编辑入口在这里点不动。 */
  return [
    row,
    { label: '', sep: true },
    { label: '移动到文件夹…', disabled: !n, act: () => { void moveToPickedFolder(targets); } },
    { label: '', sep: true },
    ...selItems,
    { label: '', sep: true },
    removeItem
  ];
}

/** 工作台右区·空白（用户第 18e 条）。
 *  「粘贴」只在有剪贴板时出现 —— 无值时留一条灰的，用户会以为「复制没成功」。 */
function menuGridBlank(): MenuEntry[] {
  const clipN = clip.paths.length;
  const dir = gridPasteDir();
  return [
    /* 对齐 Windows 资源管理器的习惯，剪贴板有内容且左栏选中了真实节点时，
       「粘贴」是首项；没有内容或没有选中节点都整项不出现，不留灰色占位。 */
    ...(clipN && dir ? [{
      label: `粘贴 ${clipN} 张`, hint: 'Ctrl+V',
      act: () => { if (dir) void doPaste(dir); }
    }] as MenuEntry[] : []),
    { label: '刷新', hint: 'F5', act: () => { void refreshLibraryView(); } },
    { label: '添加文件夹…', act: () => { void libAddFolders(); } },
    { label: '', sep: true },
    { label: '全选', hint: 'Ctrl+A', act: () => { gridView.sel.all(); updateGridStatus(); } },
    { label: '反选', act: () => { gridView.sel.invert(); updateGridStatus(); } },
    { label: '', sep: true },
    { label: '收起工作台', hint: 'F9', act: () => { void setLibOpen(false); } },
    { label: '', sep: true },
    { label: '清空工作台', act: () => { void clearWorkbench(); } }
  ];
}

/** 兼容入口：外部（`__pv.menu`、门禁）仍按「位置 + 有没有明确目标」取一份菜单。
 *  真正的分支在上面三个函数里，这里只做分派。 */
function menuEntries(path: string, explicit = false): MenuEntry[] {
  /* path 要传进去：胶片格/舞台右键带的是「这一张」，不限 gridMode。
     以前 menuSingle 自己取 currentPath()，于是「右键另一张 → 复制路径」
     复制的还是正在看的那张（gate: menu/copy-path 抓到的就是这个）。 */
  if (!gridMode) return menuSingle(path);
  return explicit ? menuGridOnTile(path) : menuGridBlank();
}

function openMenuAt(x: number, y: number, path?: string): MenuState {
  /* explicit：这次右键**点中了某个具体文件**吗。
     网格态据此分两套菜单（见 menuEntries 的注释）：点中缩略图 → 文件菜单，
     点在空白处 → 工作台菜单。不传 path 的老调用点（舞台、胶片条之外的那些）
     保持原样：它们本来就落在「没有明确目标」这一档。 */
  const explicit = path !== undefined;
  menuPath = explicit ? path : currentPath();
  return renderMenu(menuEntries(menuPath, explicit), x, y);
}

/** 键位表里的当前键（用户可能改过）。菜单里的 C/R/T/P/A/U/S/M 提示都从这里取，
 *  照抄默认值的话，用户把「裁剪」改到 Q 之后菜单还在教他按 C。 */
function keyHint(id: string): string {
  const cur = snap ? snap.shortcuts || {} : {};
  const raw = cur[id] || (SHORTCUT_ACTIONS.find((a) => a.id === id) || { def: '' }).def;
  return raw ? keyLabelKey(raw) : '';
}

/**
 * 「编辑 ▾」菜单：八个工具收进来之后，顶栏只留打开/文件夹/全部/保存/导出与缩放组。
 *
 * 为什么勾位（radio）不是每个都勾：这八个是**互斥**的（开一个就关别的，见各 open*），
 * 所以任何时刻最多一个勾。勾位读的是各面板自己的状态，不是菜单里记的变量 ——
 * 用户按 C 键开的裁剪，下次拉开菜单也必须显示「✓ 裁剪」。
 */
function editMenuEntries(): MenuEntry[] {
  /* 网格里没有「正在看的这一张」，这八个都无从下手（各 open* 都会 toast 同一句话）。
     菜单里直接置灰，比让用户点一下再读一条提示更省事。 */
  const noDoc = !cur || gridMode;
  /* R9（用户第 15 条）：导出和八个编辑工具不是同一个前提 ——
     编辑要「一张打开的图」，导出只要「有东西可导」（工作台里选中的那几张也行）。
     以前两者共用一个 noDoc，工作台里导出跟着一起灰，用户只能先双击进单张再导。 */
  const noExport = gridMode ? gridView.sel.state().set.length === 0 : (!cur && !files.length);
  const why = gridMode ? '网格里没有「正在看的这一张」' : '先打开一张图片';
  const selN = gridView.sel.state().set.length;
  return [
    /* 2026-12-05 R2 通用 19：这里的「完成 / 另存为 / 撤销 / 重做」四项全撤了。
       撤销与完成已经搬进每个面板标题栏（就近、知道自己在编辑哪张），
       下拉菜单里再放一遍就是两套入口抢同一件事；「另存为」并进导出面板。
       菜单里只留一条导出 —— 它是唯一一个「不在面板里」的动作。 */
    /* R9：工作台里有选中时这条是亮的 —— 标签跟着数量走，点下去就是「导出这 N 张」。 */
    {
      label: gridMode && selN > 1 ? `导出…（已选 ${selN} 张）` : '导出 / 另存为…',
      hint: keyHint('export'),
      disabled: noExport,
      act: () => { toggleExport(); }
    },
    { label: '', sep: true },
    { head: '编辑当前这张' },
    /* 2026-12-08（用户第 17 条）：裁剪与旋转合并成一个入口。
       勾位只要任一段开着就亮；再点一次（取消勾选）走退出编辑，和其它面板的 × 同路。 */
    {
      label: '裁剪旋转', hint: keyHint('crop'), disabled: noDoc, radio: true,
      checked: !!crop.state() || rot.active(),
      act: () => {
        if (crop.state() || rot.active()) void exitEditing();
        else if (rot.active()) exitRotate();
        else void openCrop();
      }
    },
    { label: '透视矫正', hint: keyHint('persp'), disabled: noDoc, radio: true, checked: ps.active(), act: () => { if (ps.active()) void exitEditing(); else togglePersp(); } },
    { label: '', sep: true },
    { label: '标注', hint: keyHint('annot'), disabled: noDoc, radio: true, checked: an.active(), act: () => { if (an.active()) void exitEditing(); else toggleAnnot(); } },
    /* 调色的勾**不能**读 toneOn()：那个判的是「参数翻了任何一格」，调完一次就永远为真，
       于是进别的面板时菜单里还挂着「✓ 调色」（用户报的那条）。勾位只表示「这块面板开着」。 */
    { label: '调色', hint: keyHint('tone'), disabled: noDoc, radio: true, checked: !isHidden($('tn')), act: () => { if (!isHidden($('tn'))) void exitEditing(); else toggleTone(); } },
    { label: '', sep: true },
    { label: '扫描件', hint: keyHint('scan'), disabled: noDoc, radio: true, checked: !!scanCtl?.active(), act: () => { if (scanCtl?.active()) void exitEditing(); else toggleScan(); } },
    { label: '抠图', hint: keyHint('matte'), disabled: noDoc, radio: true, checked: !!matteCtl?.active(), act: () => { if (matteCtl?.active()) void exitEditing(); else toggleMatte(); } },
    { label: '', sep: true },
    /* 工程文件（P1-22 第三轮）：存的是**编辑步骤**而不是画面像素 ——
       标题里就这么写，免得用户以为「存了工程就有备份图」。 */
    { label: '保存工程…', disabled: noDoc, act: () => { void saveProj(); } },
    { label: '打开工程…', act: () => { void openProj(); } },
    /* 置灰时补一句为什么：只有标题写着「编辑当前这张」还不够，用户可能确实开着网格。 */
    ...(noDoc ? [{ sep: true } as MenuEntry, { head: why } as MenuEntry] : [])
  ];
}

/** 「打开 ▾」（2026-12-05）：两个对象，两条已有的流程。 */
function openOpenMenu(): MenuState {
  const btn = $('open');
  const r = btn.getBoundingClientRect();
  const st = renderMenu([
    { label: '打开图片…', hint: 'Ctrl+O', act: () => { void pickFiles(); } },
    { label: '打开文件夹…', hint: 'Ctrl+Shift+O', act: () => { void pickFolder(); } }
  ], Math.round(r.left), Math.round(r.bottom + 4));
  menuOpener = btn;
  btn.setAttribute('aria-expanded', 'true');
  return st;
}

/** 从「编辑 ▾」按钮正下方展开。位置不用鼠标坐标：这是按钮，不是右键。 */
function openEditMenu(): MenuState {
  menuPath = currentPath();
  const btn = $('editBtn');
  const r = btn.getBoundingClientRect();
  /* 第 7 条（用户）：菜单要**在按钮正下方**、左边缘对齐。
     以前按 `r.right - 248` 右对齐（怕 240px 宽的菜单伸到窗口外），
     但按钮右边只剩「设置」一颗，菜单就从按钮左侧展开，看起来像从「页码」那边掉下来的。
     placeMenu 本来就会把菜单夹在窗口内（见下面），所以左对齐不会溢出。 */
  const st = renderMenu(editMenuEntries(), Math.round(r.left), Math.round(r.bottom + 4));
  /* 锚点用按钮自己的矩形重算（而不是记死坐标）：窗口一改宽度，
     按钮跟着移动，菜单也要跟着移过去（R9 第 12 条）。 */
  menuAnchor = () => {
    const b = btn.getBoundingClientRect();
    return { x: Math.round(b.left), y: Math.round(b.bottom + 4) };
  };
  /* 放在 renderMenu 之后：它开头会 closeMenu()，那里会把 opener 与锚点清空。 */
  menuOpener = btn;
  btn.setAttribute('aria-expanded', 'true');
  return st;
}

/**
 * 「完成 ▾」：同一个入口的另一半。
 *
 * 顶栏从「保存 + 导出」两个按钮合成一组之后，主按钮保持单一含义（保存 = 写回原文件），
 * 导出/另存为/批量收进这个小箭头。三者都是「把这张图交出去」，但只有保存是高频动作，
 * 平铺成三个按钮会挤掉右边的缩放组（130% 档实测过）。
 */
function openDoneMenu(): MenuState {
  const btn = $('exBtn');
  const r = btn.getBoundingClientRect();
  const st = renderMenu([
    /* R9：批量与单张合并成一颗「导出」—— 数量由面板自己显示，这里不再分两条 */
    { label: '导出 / 另存为…', hint: 'E', act: () => { toggleExport(); } }
  ], Math.max(8, Math.round(r.right - 208)), Math.round(r.bottom + 4));
  menuAnchor = () => {
    const b = btn.getBoundingClientRect();
    return { x: Math.max(8, Math.round(b.right - 208)), y: Math.round(b.bottom + 4) };
  };
  menuOpener = btn;
  btn.setAttribute('aria-expanded', 'true');
  return st;
}

/** 外观主题（顶栏）：四项单选，选中项带 ✓ 与 aria-checked。 */
function openThemeMenu(): MenuState {
  const btn = $('themeBtn');
  const r = btn.getBoundingClientRect();
  const now = normTheme(document.documentElement.dataset.theme);
  const st = renderMenu(THEME_NAMES.map((t) => ({
    label: THEME_LABEL[t], theme: t, checked: now === t,
    act: () => { void setTheme(t); }
  })), Math.max(8, Math.round(r.right - 168)), Math.round(r.bottom + 4));
  menuAnchor = () => {
    const b = btn.getBoundingClientRect();
    return { x: Math.max(8, Math.round(b.right - 168)), y: Math.round(b.bottom + 4) };
  };
  menuOpener = btn;
  btn.setAttribute('aria-expanded', 'true');
  return st;
}

/**
 * 菜单的锚点（R9 第 12 条）：窗口尺寸变了之后，菜单要**跟着按钮走**。
 *
 * 以前只在打开那一刻把 `getBoundingClientRect()` 算成 left/top 写死，
 * 拖一下窗边菜单就停在原地 —— 要么浮在半空，要么被切掉一半。
 * 现在记一个「每次要位置时重新算」的函数，resize 时重算一次即可。
 */
let menuAnchor: (() => { x: number; y: number }) | null = null;

/** 把菜单摆到 (x, y)，并夹在窗口内。不重建 DOM —— 焦点与 hover 都不会丢 */
function placeMenu(x: number, y: number): void {
  const el = $('menu');
  if (!el || el.hidden) return;
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  el.style.left = Math.min(Math.max(6, x), Math.max(6, vw - w - 8)) + 'px';
  el.style.top = Math.min(Math.max(6, y), Math.max(6, vh - h - 8)) + 'px';
}

/** 把一份菜单列表填进某个容器（主菜单与二级菜单共用同一套渲染）。
 *  抽出来只是为了二级菜单复用，不改变任何一项的读法。 */
function fillMenuList(el: HTMLElement, list: MenuEntry[]): void {
  el.textContent = '';

  for (const it of list) {
    if ('sep' in it) {
      const s = document.createElement('div');
      s.className = 'sep';
      s.setAttribute('role', 'separator');
      el.appendChild(s);
      continue;
    }
    if ('head' in it) {
      const h = document.createElement('div');
      h.className = 'mh';
      h.textContent = it.head;
      el.appendChild(h);
      continue;
    }
    /* （用户第 4 条）：「编辑 ▸」这种可展开项。整行点一下也展开（键盘/触屏可用），
       鼠标悬停就展开（与 Windows 一致）。 */
    if ('sub' in it) {
      const s = it.sub;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mi mi-sub';
      b.dataset.label = s.label;
      b.setAttribute('role', 'menuitem');
      b.setAttribute('aria-haspopup', 'menu');
      if (s.disabled) b.disabled = true;
      /* （用户第 1 条）：「编辑」的文字必须和普通项对齐。
         普通项前面有一个 12px 的 tick 占位（勾位），子菜单项以前没有，
         文字就比别的项左移 20px（实测 767 vs 787）。补一个空占位。 */
      const tk = document.createElement('span');
      tk.className = 'tick';
      b.appendChild(tk);
      const tx = document.createElement('span');
      tx.textContent = s.label;
      b.appendChild(tx);
      const ar = document.createElement('span');
      ar.className = 'arrow';
      ar.textContent = '›';
      b.appendChild(ar);
      b.addEventListener('mouseenter', () => { clearTimeout(subHideTimer); if (!s.disabled) showSub(s, b); });
      /* （用户第 2 条）：离开就收（延迟 240ms，给斜向移动留路） */
      b.addEventListener('mouseleave', () => {
        if (s.disabled) return;
        clearTimeout(subHideTimer);
        subHideTimer = window.setTimeout(() => { hideSub(); }, 240);
      });
      b.addEventListener('focus', () => { clearTimeout(subHideTimer); if (!s.disabled) showSub(s, b); });
      b.addEventListener('click', () => { if (!s.disabled) showSub(s, b); });
      el.appendChild(b);
      continue;
    }
    /* 横排图标组（R9）：一行 5 个「图标在上、文字在下」的方块。
       鼠标瞄准面积比竖排小，所以这组只放**最高频**的五个；其余仍在下面的竖排里。 */
    if ('row' in it) {
      const row = document.createElement('div');
      row.className = 'mrow';
      row.setAttribute('role', 'group');
      for (const r of it.row) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'mi mrowb';
        b.dataset.label = r.label;
        b.setAttribute('role', 'menuitem');
        if (r.disabled) b.disabled = true;
        b.title = r.hint ? `${r.label}（${r.hint}）` : r.label;
        const ic = document.createElement('span');
        ic.className = 'mrowi';
        ic.innerHTML = MENU_ICONS[r.icon || ''] || '';
        b.appendChild(ic);
        const tx = document.createElement('span');
        tx.className = 'mrowt';
        tx.textContent = r.label;
        b.appendChild(tx);
        b.addEventListener('click', () => { closeMenu(); if (r.act) r.act(); });
        row.appendChild(b);
      }
      el.appendChild(row);
      continue;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mi';
    b.dataset.label = it.label;
    /* 主题与工具都是「一组里只选一个」，所以都是 menuitemradio：
       aria-checked 让读屏器报「已选中 / 未选中」，比只靠一个 ✓ 字形可靠。 */
    const pick = !!(it.theme || it.radio);
    b.setAttribute('role', pick ? 'menuitemradio' : 'menuitem');
    if (pick) b.setAttribute('aria-checked', it.checked ? 'true' : 'false');
    if (it.disabled) b.disabled = true;
    /* 每项都留一个固定宽度的勾位：只有主题项会打勾，但文字必须从同一列开始，
       否则「深灰」比「复制路径」右缩 12px，扫一眼会以为是两级菜单。 */
    const tick = document.createElement('span');
    tick.className = 'tick';
    tick.textContent = it.checked ? '✓' : '';
    b.appendChild(tick);
    const tx = document.createElement('span');
    tx.textContent = it.label;
    b.appendChild(tx);
    if (it.hint) {
      const k = document.createElement('span');
      k.className = 'k';
      k.textContent = it.hint;
      b.appendChild(k);
    }
    b.addEventListener('click', () => { closeMenu(); if (it.act) it.act(); });
    el.appendChild(b);
  }
}

/** 展开二级菜单。位置贴着主项右缘（放不下就翻到左侧），垂直与主项顶对齐。 */
/** （用户第 2 条）：鼠标离开「编辑」就收起二级菜单，和 Windows 一致。
 *  留 240ms 缓冲：从「编辑」斜着移向二级菜单时会先划过别的项，
 *  立刻收会让用户够不到二级菜单里的项。 */
let subHideTimer = 0;
function hideSub(): void {
  const el = $('submenu');
  if (!el.hidden) el.hidden = true;
  for (const b of Array.from(document.querySelectorAll('#menu .mi-sub.open'))) b.classList.remove('open');
}

function showSub(sub: { label: string; items: MenuItem[] }, btn: HTMLElement): void {
  const el = $('submenu');
  /* 鼠标进了二级菜单就取消收起（只绑一次）。离开二级菜单再收。 */
  if (!el.dataset.wired) {
    el.dataset.wired = '1';
    el.addEventListener('mouseenter', () => { clearTimeout(subHideTimer); });
    el.addEventListener('mouseleave', () => {
      clearTimeout(subHideTimer);
      subHideTimer = window.setTimeout(() => { hideSub(); }, 240);
    });
  }
  fillMenuList(el, sub.items);
  el.hidden = false;
  el.style.left = '0px';
  el.style.top = '0px';
  const r = btn.getBoundingClientRect();
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  let x = Math.round(r.right - 4);
  if (x + w > window.innerWidth - 8) x = Math.max(8, Math.round(r.left - w + 4));
  let y = Math.round(r.top - 5);
  if (y + h > window.innerHeight - 8) y = Math.max(8, window.innerHeight - h - 8);
  el.style.left = x + 'px';
  el.style.top = y + 'px';
  for (const b of Array.from(document.querySelectorAll('#menu .mi-sub.open'))) b.classList.remove('open');
  btn.classList.add('open');
}

function renderMenu(list: MenuEntry[], x: number, y: number): MenuState {
  closeMenu();
  const el = $('menu');
  fillMenuList(el, list);

  el.hidden = false;
  /* 先放在左上角量尺寸，再摆到鼠标位置：先摆再量会在鼠标处闪一下再跳走 */
  el.style.left = '0px';
  el.style.top = '0px';
  placeMenu(x, y);
  menuEl = el;
  /* 没有专门给锚点的菜单（右键、尺寸档）就用「鼠标那一点」当锚：
     窗口一缩，夹取逻辑会把它推回可见范围，菜单不会跑到屏幕外去。 */
  if (!menuAnchor) menuAnchor = () => ({ x, y });

  /* 焦点给第一项：菜单能用键盘走（↑↓ 换项、Enter 触发、Esc 关）。
     没有这一步的话菜单只是「看得见」，键盘用户仍然只能用鼠标。 */
  const first = el.querySelector('button.mi:not(:disabled)') as HTMLButtonElement | null;
  if (first) first.focus();

  el.onkeydown = (e) => {
    const btns = Array.from(el.querySelectorAll('button.mi:not(:disabled)')) as HTMLButtonElement[];
    if (!btns.length) return;
    const i = btns.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); btns[(i + 1 + btns.length) % btns.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); btns[(i - 1 + btns.length) % btns.length].focus(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeMenu(true); }
  };

  /* 点别处关掉。用 setTimeout 0 而不是立刻绑定：打开菜单的那次右键还在派发中，
     立刻绑 capture 监听会被它自己关掉（旧壳踩过这个坑）。 */
  setTimeout(() => {
    if (!menuEl) return;
    menuOff = (ev: Event) => {
      if (!menuEl) { closeMenu(); return; }
      if (ev.type === 'pointerdown' || ev.type === 'mousedown') {
        const me = ev as MouseEvent;
        if (me.button != null && me.button !== 0 && me.button !== 2) return;
      }
      /* window 的 blur 事件 target 是 window，不是 Node —— 直接 contains() 会抛
         「parameter 1 is not of type 'Node'」，菜单反而关不掉。 */
      const tgt = ev.target as Node | null;
      /* 点「编辑 ▾」本身不在这里关：那个按钮的 click 负责开关（再点一次 = 收起）。
         交给 pointerdown 关的话，等 click 派发到按钮时 menuEl 已经是 null，
         于是「关一下又立刻开」——用户看到的是按钮点不动。 */
      const el0 = tgt as Element | null;
      if (el0 && el0.nodeType === 1 && typeof el0.closest === 'function' && el0.closest('#editBtn')) return;
      /* 点在二级菜单里不算「点别处」—— 它在 #menu 之外，但仍是这个菜单的一部分 */
      const sub = document.getElementById('submenu');
      if (sub && !sub.hidden && tgt && sub.contains(tgt)) return;
      if (!tgt || !tgt.nodeType || !menuEl.contains(tgt)) closeMenu();
    };
    for (const ev of MENU_EVENTS) document.addEventListener(ev, menuOff, true);
    window.addEventListener('blur', menuOff);
  }, 0);

  return menuState();
}

function menuState(): MenuState {
  const el = $('menu');
  const open = !!el && !el.hidden;
  const items: MenuState['items'] = [];
  if (open) {
    for (const n of Array.from(el.children)) {
      const b = n as HTMLElement;
      /* 横排图标组（R9）：一组五个按钮，对读的人来说是五个菜单项 ——
         摊平上报，门禁的「项与顺序」判据才和用户看到的一致。
         不摊平的话这一组在门禁里是一行空 label，等于「这五项不存在」。 */
      if (b.classList.contains('mrow')) {
        for (const rb of Array.from(b.querySelectorAll('button'))) {
          const r = rb as HTMLButtonElement;
          items.push({
            label: r.dataset.label || '', disabled: r.disabled, checked: false,
            sep: false, head: false, row: true
          });
        }
        continue;
      }
      items.push({
        label: b.dataset.label || '',
        disabled: b instanceof HTMLButtonElement ? b.disabled : false,
        checked: b.getAttribute('aria-checked') === 'true',
        sep: b.classList.contains('sep'),
        head: b.classList.contains('mh')
      });
    }
  }
  const r = open ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
  return {
    open,
    x: Math.round(r.left), y: Math.round(r.top),
    w: Math.round(r.width), h: Math.round(r.height),
    inside: open && r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
    path: menuPath,
    theme: normTheme(document.documentElement.dataset.theme),
    items
  };
}

/** 按标签点一项（门禁与快捷键共用；label 必须完全匹配，不用前缀猜） */
function menuPick(label: string): boolean {
  const els = [document.getElementById('menu'), document.getElementById('submenu')];
  for (const el of els) {
    if (!el || el.hidden) continue;
    const b = Array.from(el.querySelectorAll('button.mi'))
      .find((n) => (n as HTMLElement).dataset.label === label) as HTMLButtonElement | undefined;
    if (b && !b.disabled) { b.click(); return true; }
  }
  return false;
}

/* ---------------- 属性弹窗 ----------------
 * 只读：名称 / 位置 / 尺寸 / 格式 / 体积 / 修改时间 / 完整路径。
 * 数值不在这里算：尺寸来自主进程读文件头（image:size），体积与时间来自 stat，
 * 渲染层只做单位换算 —— 免得同一张图在属性里和状态栏里显示两个尺寸。
 */
function fmtBytes(n: number): string {
  if (!n) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  /* GB 档是 F11 加的：缩略图缓存清一次就占几百 MB，用户看 '1536.0 MB' 还得自己换算 */
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}
function fmtTime(ms?: number): string {
  if (!ms) return '—';
  const d = new Date(ms);
  const p = (v: number) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function baseName(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i >= 0 ? p.slice(i + 1) : p;
}

async function showProps(path: string): Promise<void> {
  const box = $('props');
  const body = box.querySelector('.body') as HTMLElement;
  const title = box.querySelector('.title') as HTMLElement;
  body.textContent = '';
  title.textContent = '属性';
  box.hidden = false;

  const st = api.statPath ? await api.statPath(path).catch(() => null) : null;
  const sz = await api.imgSize?.(path).catch(() => null);
  const rows: Array<[string, string]> = [
    ['名称', (st && st.name) || baseName(path)],
    ['位置', dirOf(path) || '—'],
    ['尺寸', sz && sz.ok && sz.w ? `${sz.w} × ${sz.h}` : '读不出（格式不支持）'],
    ['格式', (path.match(/\.([^.\\/]+)$/)?.[1] || '—').toUpperCase()],
    ['体积', fmtBytes((st && st.size) || 0)],
    ['修改时间', fmtTime(st && st.mtime != null ? st.mtime : undefined)],
    ['完整路径', path]
  ];
  title.textContent = `属性 · ${rows[0][1]}`;
  for (const [k, v] of rows) {
    const r = document.createElement('div');
    r.className = 'row';
    const a = document.createElement('span');
    a.textContent = k;
    const b = document.createElement('b');
    b.textContent = v;
    b.title = v;
    r.appendChild(a);
    r.appendChild(b);
    body.appendChild(r);
  }
}

function hideProps(): void {
  $('props').hidden = true;
}

/** 门禁读属性：行内容全部来自上面的 rows，不额外维护一份 */
function propsState(): { open: boolean; title: string; rows: Array<[string, string]> } | null {
  const box = $('props');
  if (!box) return null;
  const rows = Array.from(box.querySelectorAll('.body .row')).map((r) => [
    (r.querySelector('span')?.textContent || ''),
    (r.querySelector('b')?.textContent || '')
  ] as [string, string]);
  return { open: !box.hidden, title: (box.querySelector('.title')?.textContent || ''), rows };
}

/* ---------------- 入口：全屏 / 打开文件夹 / 拖放 ----------------
 *
 * 这三件事在 P0 里都是「有入口就成立」的功能，共同点是**入口本身容易做漏**：
 * 主进程的 IPC 早就有了（win:fullscreen、dialog:open-folder），但 preload 没暴露、
 * 渲染层没接线，用户在界面上就是找不到。所以这里不只是加按钮，还要有门禁能验的钩子。
 */

/** 是否处于全屏（真实窗口状态，不是「按钮点没点过」） */
let fsOn = false;
/** 全屏提示的淡出定时器：连按 F11 时不能被上一次的定时器提前收掉 */
let fsHintTimer = 0;

/**
 * 全屏时收起工具栏与状态栏。
 *
 * 只切窗口全屏、不收起界面的话，「全屏」等于只去掉了标题栏 —— 图一点没变大，
 * 用户按 F11 会以为没生效。收起后画布尺寸变了，必须 fitCanvas() 重排，
 * 否则 fit 档还按旧高度算，图会偏。
 */
function setFsChrome(on: boolean): void {
  if (fsOn === on) return;
  fsOn = on;
  document.body.classList.toggle('fs', on);
  /* 进入全屏先收起胶片条。全屏是「只看这张图」的场景，
     带子留在底下既占高度又抢点击；退出全屏也不自动恢复（默认关闭口径）。 */
  if (on) { filmPref = false; applyFilm(); }
  const hint = document.getElementById('fshint');
  if (hint) {
    clearTimeout(fsHintTimer);
    if (on) {
      hint.classList.add('show');
      fsHintTimer = window.setTimeout(() => hint.classList.remove('show'), 1800);
    } else {
      hint.classList.remove('show');
    }
  }
  fitCanvas();
  draw();
  updateZoomLabel();
}

async function toggleFs(): Promise<boolean> {
  if (!api.toggleFullscreen) return false;
  /* 工作台开着时不许全屏（2026-12-04 用户要求）。这里拦在入口而不是只把菜单项藏起来：
     F11 与快捷键也是同一个入口，否则「菜单里没有、按 F11 却能进」。 */
  if (libOpen) {
    showToast('工作台开着时不能全屏：按 F9 收起工作台再全屏', 2600);
    return false;
  }
  const on = !!(await api.toggleFullscreen().catch(() => false));
  // 先用返回值乐观更新（主进程的 enter/leave 事件是异步到的，门禁读状态会读到旧值），
  // 真值随后由 onFullscreen 推回来纠正（Esc / 系统手势只有那条路能知道）
  setFsChrome(on);
  return on;
}

/** 只要进入任一编辑页，就退出全屏。
 *  全屏是「只看这张图」，编辑需要顶栏/面板与更大的操作空间；两者同时开着时
 *  Esc 的含义也会打架（退全屏还是收面板）。这里在 updateStatus 的统一出口里做，
 *  菜单、快捷键、API 三条入口都会经过它，不用在每个 openXxx 里各写一遍。 */
let fsExitForEditPending = false;
function leaveFullscreenForEdit(): void {
  if (!fsOn || fsExitForEditPending) return;
  fsExitForEditPending = true;
  Promise.resolve()
    .then(() => toggleFs())
    .catch(() => { /* 主进程拒绝退全屏时保持现状；不阻断编辑入口 */ })
    .finally(() => { fsExitForEditPending = false; });
}

/**
 * 打开一个目录并显示第一张。
 *
 * 扫描结果直接写进 `files` / `scanDirPath`，让 open() 里的 scanAround 走「同目录短路」，
 * 不再扫第二遍 —— 2000 张的目录扫一次 60ms，白扫一次就是白等一次。
 */

/**
 * 认识哪些扩展名 = 能「先信一次」去解码。只用来拦明显不是图片的拖放
 * （.txt / .zip / .mp4），能不能真解开仍以主进程为准。
 * 与 main.js 的 IMG_EXT 是同一份清单：那边决定「目录里哪些算图片」，
 * 这边决定「拖进来的这个值不值得试」。少列一个只会多试一次，不会挡掉好图。
 */
const IMG_EXT = new Set([
  '.jpg', '.jpeg', '.jfif', '.png', '.webp', '.bmp', '.gif', '.ico', '.avif',
  '.tif', '.tiff', '.heic', '.heif'
]);

let toastTimer = 0;
/**
 * 底部提示条。传空串立刻收起。
 *
 * 为什么必须有：拖一个 .txt 进来时画面什么都不变，以前只在状态栏最左边
 * 多一行 12px 小字。用户看到的结论是「没拖过去」，不会想到是「格式不支持」——
 * 这两件事下一步该做什么完全相反。
 *
 * 不用模态弹窗：失败时画面本来就没换，再要用户点一次「确定」只是多一步。
 */
/* ---------------- 设置面板（F11） ----------------
 *
 * 四块：预览长边 / 缩略图缓存 / 快捷键 / 数据目录。
 *
 * 为什么入口放在「⋯」菜单而不是顶栏：顶栏已经 18 个按钮，980px 下要收 padding 才放得下
 * （见 shell.css 的 bar-narrow 段）。再加第 19 个会把刚修好的溢出重新弄回来 ——
 * 「功能找不到」可以通过菜单与 F1 解决，「按钮被裁掉」没法解决。
 *
 * 改键的交互刻意做成「点一下 → 按新键」而不是弹出输入框让用户打字：
 * 键位是「按」出来的，不是「写」出来的。输入框还得自己解析 Ctrl+Shift+S 这种文本，
 * 用户写成 "ctrl + s" 又要容错，最后还是要回到规范化 —— 不如直接收键盘事件。
 */
let prefOpen = false;

/** 正在等用户按键的动作 id。null = 没在捕获 */
let keyCapture: { id: string; btn: HTMLButtonElement } | null = null;

function prefShown(): boolean { return !!$('pref') && !$('pref').hidden; }

async function refreshCache(): Promise<void> {
  const b = $('pfCache');
  if (!b) return;
  if (!api.cacheStat) { b.textContent = '—'; return; }
  try {
    const s = await api.cacheStat();
    if (!s) { b.textContent = '—'; return; }
    b.textContent = `${s.files} 张 · ${fmtBytes(s.bytes)}`;
    const d = $('pfCacheDir');
    if (d) { d.textContent = s.dir; d.title = s.dir; }
  } catch { b.textContent = '—'; }
}

/** 画一遍快捷键表：按 group 分段，每行「动作 —— 键帽」 */
function renderKeys(): void {
  const box = $('pfKeys');
  if (!box || !snap) return;
  box.textContent = '';
  const acts = snap.actions || [];
  let lastGroup = '';
  for (const a of acts) {
    if (a.group !== lastGroup) {
      lastGroup = a.group;
      const g = document.createElement('div');
      g.className = 'pfg';
      g.textContent = a.group;
      box.appendChild(g);
    }
    const row = document.createElement('div');
    row.className = 'pfrow';
    const nm = document.createElement('span');
    nm.textContent = a.label;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.act = a.id;
    btn.textContent = keyLabelKey((snap.shortcuts || {})[a.id] || a.def);
    if ((snap.shortcuts || {})[a.id] !== a.def) btn.classList.add('on');
    btn.title = '点一下，然后按新的键（Esc 取消）';
    btn.addEventListener('click', () => beginCapture(a.id, btn));
    row.appendChild(nm);
    row.appendChild(btn);
    box.appendChild(row);
  }
}

/** 键帽显示：方向键用箭头，其余保持 Ctrl+S 这种写法 */
function keyLabelKey(spec: string): string {
  return keyLabel(spec);
}

/**
 * 转为便携模式（P1-38）。
 *
 * 三件事必须说清，否则用户不敢按：
 *   · 只**复制**，原目录不动（失败也不用「恢复」）；
 *   · 搬到程序旁的 data\，之后整个文件夹可以拷走；
 *   · 重启后才完全生效（本次运行仍用原目录，避免半路换目录把缓存写散）。
 */
async function convertPortable(): Promise<void> {
  if (!api.portableConvert) { showToast('当前壳没有便携模式转换能力（请用安装版）', 3200); return; }
  const ok = await askConfirm({
    title: '转为便携模式',
    msg: '把设置、缩略图缓存与未保存的编辑快照复制到程序旁边的 data\ 目录。'
      + '原目录不会被删除，转换失败也不会留下半成品。',
    hint: '转换后需要重启才完全生效。之后整个程序文件夹可以拷到别的机器或 U 盘，设置跟着走。',
    okText: '开始转换'
  });
  if (!ok) return;
  const r = await api.portableConvert();
  if (!r || !r.ok) {
    showToast('转换失败：' + ((r && r.error) || '未知原因'), 6000);
    return;
  }
  showToast(`已复制到 ${r.to}（${(r.items || []).length} 项）。重启后生效，原目录未改动`, 6000);
  if (api.getSettings) {
    try {
      const sn = await api.getSettings();
      if (sn) applySettingsSnap(sn as SettingsSnap);
    } catch { /* 读不到就保持旧显示，不影响已完成的事实 */ }
  }
  renderPrefs();
}

/* ---------------- 自动更新（2026-12-16 用户第 5 条） ----------------
 * 一条常驻但不抢焦点的小条：有新版才出现，忽略后就地收起（本次运行不再提）。
 * 为什么不用弹窗：弹窗必须点「确定」才能继续看图，用户正在编辑时最烦这个。
 * 为什么按钮只有两个：能做的事只有「下」和「以后再说」，多一个「打开页面」就多一条歧路。
 */
type UpdateInfo = { ver: string; size: number; name: string; page?: string; notes?: string };
let updInfo: UpdateInfo | null = null;
let updPath = '';
let updBusy = false;
let updIgnored = false;
let updUnsub: (() => void) | null = null;

function updBar(): HTMLElement {
  let el = document.getElementById('updBar');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'updBar';
  el.hidden = true;
  el.innerHTML =
    '<span class="updt" id="updTxt"></span>'
    + '<span class="upda"><button type="button" id="updGo" class="primary">下载并安装</button>'
    + '<button type="button" id="updLater">以后再说</button></span>';
  document.body.appendChild(el);
  (el.querySelector('#updLater') as HTMLButtonElement).addEventListener('click', () => {
    updIgnored = true;
    el!.hidden = true;
  });
  (el.querySelector('#updGo') as HTMLButtonElement).addEventListener('click', () => { void updAct(); });
  return el;
}

function updPaint(text: string): void {
  const el = updBar();
  el.hidden = false;
  const t = el.querySelector('#updTxt') as HTMLElement | null;
  if (t) t.textContent = text;
  const go = el.querySelector('#updGo') as HTMLButtonElement | null;
  if (go) {
    go.disabled = updBusy;
    go.textContent = updPath ? '安装并重启' : (updBusy ? '正在下载…' : '下载并安装');
  }
}

function showUpdateBar(i: UpdateInfo): void {
  if (updIgnored) return;
  updInfo = i;
  updPaint(`发现新版本 ${i.ver}（${fmtMB(i.size)}）· 当前 ${appVer || '?'}`);
}

async function updAct(): Promise<void> {
  if (updBusy) return;
  if (updPath) { void api.updateInstall?.(updPath); return; }
  if (!api.updateDownload) return;
  updBusy = true;
  updPaint('正在下载更新…（断了可以再点一次）');
  if (api.onUpdateProgress) {
    updUnsub = api.onUpdateProgress((p: { got: number; total: number; pct: number }) => {
      updPaint(`正在下载更新 ${p.pct}% · ${fmtMB(p.got)} / ${fmtMB(p.total)}`);
    });
  }
  try {
    const r = await api.updateDownload() as { ok: boolean; ver?: string; path?: string; err?: string };
    if (r && r.ok && r.path) {
      updPath = r.path;
      updPaint(`新版本 ${r.ver} 已下好，点「安装并重启」完成升级`);
      showToast('更新已下载，点小条上的「安装并重启」', 3200);
    } else {
      updPaint(`下载失败：${(r && r.err) || '未知原因'} · 可以再点一次`);
    }
  } finally {
    if (updUnsub) { updUnsub(); updUnsub = null; }
    updBusy = false;
    const go = document.getElementById('updGo') as HTMLButtonElement | null;
    if (go) go.disabled = false;
  }
}

/** 手动检查（设置面板右上角的版本号就是入口）：点一下，有/没有/查不到各给一句话 */
async function updCheckNow(): Promise<void> {
  if (!api.updateCheck) { showToast('这个版本不带更新检查', 2200); return; }
  const r = await api.updateCheck() as { ok: boolean; current?: string; ver?: string; size?: number; name?: string; page?: string; notes?: string; newer?: boolean; err?: string };
  if (!r || !r.ok) { showToast('检查更新失败：' + ((r && r.err) || '网络不通'), 3200); return; }
  if (!r.newer) { showToast(`已是最新版本 v${r.current}`, 2200); return; }
  showUpdateBar({ ver: r.ver || '', size: r.size || 0, name: r.name || '', page: r.page, notes: r.notes });
  showToast(`发现新版本 ${r.ver}`, 2400);
}

function renderPrefs(): void {
  const st = $('pfStage');
  /* 显示真实应用版本。schemaVersion 藏在 title 里 —— 排障时能看，用户不会把它当版本号。 */
  if (st) {
    st.textContent = appVer ? `v${appVer}` : '—';
    st.title = `${snap ? `应用版本 ${appVer || '未知'}（配置结构 v${snap.schemaVersion}）` : '应用版本'} · 点一下检查更新`;
    st.classList.add('pfver');
  }
  /* 预览档：选中的高亮。snap 里没有就按默认 2000 画，不要让三档全灭 */
  const edge = snap ? snap.previewEdge : PREVIEW_MAX_EDGE;
  const box = $('pfEdge');
  if (box) {
    for (const b of Array.from(box.querySelectorAll('button'))) {
      const v = Number((b as HTMLElement).dataset.edge);
      (b as HTMLElement).classList.toggle('on', v === edge);
      (b as HTMLElement).setAttribute('aria-pressed', v === edge ? 'true' : 'false');
    }
  }
  /* 界面缩放（P1-59）：与预览档同一套画法 —— 选中态 + aria-pressed 两处都要给，
     只给 class 的话读屏读不出「现在是哪一档」。 */
  const zBox = $('pfZoom');
  if (zBox) {
    const cur = snap ? zoomNow() : 1;
    for (const b of Array.from(zBox.querySelectorAll('button'))) {
      const v = Number((b as HTMLElement).dataset.zoom);
      const on = Math.abs(v - cur) < 0.001;
      (b as HTMLElement).classList.toggle('on', on);
      (b as HTMLElement).setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }
  renderKeys();
  /* 外观主题（2026-12-05）：和缩放同一套画法，选中态 + aria-pressed 都给。 */
  const thBox = $('pfTheme');
  if (thBox) {
    const cur = normTheme(document.documentElement.dataset.theme);
    for (const b of Array.from(thBox.querySelectorAll<HTMLElement>('button[data-theme]'))) {
      const on = b.dataset.theme === cur;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }
  /* 摆正开关：同样是「选中态」表达当前值。snap 缺字段时按 true 画（与主进程默认一致） */
  const oBox = $('pfOrient');
  if (oBox) {
    const on = snap ? snap.exifOrient !== false : true;
    for (const b of Array.from(oBox.querySelectorAll('button'))) {
      const v = (b as HTMLElement).dataset.orient === '1';
      (b as HTMLElement).classList.toggle('on', v === on);
      (b as HTMLElement).setAttribute('aria-pressed', v === on ? 'true' : 'false');
    }
  }
  /* 便携模式（P1-38）：显示当前数据在哪，并给出「转为便携」入口。
     按钮的禁用条件是「已经是便携」而不是「开发态」—— 开发态下主进程会拒绝并说明原因，
     前端藏起来反而让人找不到「为什么按钮是灰的」。 */
  const pbox = $('pfPortable');
  if (pbox) {
    const pp = snap ? snap.portable : null;
    pbox.textContent = !pp
      ? '—'
      : (pp.on ? '已启用：数据在程序旁的 data\\' : '未启用：数据在用户目录')
        + (pp.dir ? `\n${pp.dir}` : '');
    const go = $('pfPortableGo') as HTMLButtonElement | null;
    if (go) {
      go.disabled = !pp || !!pp.on;
      go.textContent = pp && pp.on ? '已是便携模式' : '转为便携模式…';
    }
  }
  /* 数据与缓存放在哪（2026-12-05）：用户在设置里要能一眼看到当前路径，
     否则「改到 D 盘」成功与否只能靠猜。 */
  const ddir = $('pfDataDir');
  if (ddir) {
    const d = snap ? (snap.dataDir || '') : '';
    const custom = !!(snap && snap.dataDirCustom);
    ddir.textContent = d ? `当前：${d}${custom ? '（自定义）' : '（默认位置）'}` : '当前：默认位置';
    ddir.title = d;
  }
  const note = $('pfNote');
  if (note) {
    const pp = snap ? snap.portable : null;
    const dir = pp && pp.dir ? pp.dir : '';
    const pm = pp && pp.on ? '便携模式（数据在程序目录的 data\\）' : '安装模式（数据在用户目录）';
    note.textContent = dir ? `数据目录：${pm}\n${dir}` : pm;
    note.title = dir;
  }
  /* 迁移说明：**原文是给开发看的**（「v0（没有版本号）→ v2：补版本号与新键默认值」），
     直接弹给用户等于把内部日志糊在脸上。这里只留一句人话，且一次会话只提示一次 ——
     renderPrefs 每开一次设置都会走到，不设闸就是「每次打开都弹一遍」。
     原文进日志，排障照样查得到。 */
  if (snap && snap.notes && snap.notes.length && !migToastDone) {
    migToastDone = true;
    /* 读不动与升级必须分开说：坏掉的设置文件按默认值启动，这时提示「已升级、选择都保留」
       是在骗用户。notes 的原文照旧进日志。 */
    const unreadable = snap.notes.some((x) => /读不动/.test(x));
    /* 读不动时直接把主进程给的说明弹出来：备份是否成功决定文案（「已备份」/「保留未动」）。 */
    const badNote = unreadable ? (snap.notes.find((x) => /读不动/.test(x)) || '设置文件读不动，已按默认值启动') : '';
    showToast(unreadable ? badNote : '设置已升级，原有选择都保留着', unreadable ? 4600 : 3600);
    try { console.info('[settings] 迁移说明：', snap.notes.join(' / ')); } catch { /* 忽略 */ }
  }
}

async function openPrefs(): Promise<void> {
  if (prefOpen) { closePrefs(); return; }
  /* 设置是居中弹窗，不再挤占右侧编辑面板，也不退出编辑态。
     以前这里 closeOtherTools('pref') 会把标注/调色一起收掉 —— 用户只是来改个设置，
     回来发现正在编辑的框没了。只关同样是弹窗的导出，避免两个遮罩叠在一起。 */
  if ($('ex') && !$('ex').hidden) exitExport();
  prefOpen = true;
  if (!snap && api.getSettings) {
    try { const s = await api.getSettings(); if (s) applySettingsSnap(s as SettingsSnap); } catch { /* 忽略 */ }
  }
  renderPrefs();
  $('pref').hidden = false;
  void refreshCache();
}

function closePrefs(): void {
  prefOpen = false;
  endCapture();
  $('pref').hidden = true;
}

/** F1：快捷键一览 = 打开设置面板。不另做一个只读列表 ——
 *  用户看到「C 是裁剪」的下一秒往往就想改成别的，一个能改的列表比两个列表有用。 */
function showShortcuts(): void {
  if (!prefShown()) void openPrefs();
  $('pfKeys')?.scrollIntoView({ block: 'nearest' });
}

function beginCapture(id: string, btn: HTMLButtonElement): void {
  /* 2026-12-05 R2 通用 10 的根因就在这里：
     上一项还在捕获态时，endCapture() 会调 renderKeys() **重建整排按钮**，
     传进来的 btn 当场变成游离节点 —— 接着把「按新键…」写到它身上，
     用户看不到任何变化，之后每一颗按钮点下去都对着一个已经不在文档里的元素改字。
     所以重绘之后再按 data-act 取一次「活的那个」，取不到才退回原引用。 */
  endCapture();
  const live = document.querySelector(`#pfKeys button[data-act="${id}"]`) as HTMLButtonElement | null;
  const target = live || btn;
  keyCapture = { id, btn: target };
  target.classList.add('cap');
  target.textContent = '按新键…';
}

function endCapture(): void {
  if (!keyCapture) return;
  keyCapture.btn.classList.remove('cap');
  keyCapture = null;
  renderKeys();
}

/**
 * 捕获一次按键并尝试写入。
 * 返回 true 表示这次事件被改键流程吃掉了，全局快捷键不该再处理它。
 */
function consumeCapture(e: KeyboardEvent): boolean {
  if (!keyCapture) return false;
  e.preventDefault();
  e.stopPropagation();
  const { id, btn } = keyCapture;
  if (e.key === 'Escape') { endCapture(); return true; }
  const spec = specOfEvent(e);
  if (!spec) { btn.textContent = '这个键不行'; return true; }
  void (async () => {
    if (!api.setShortcut) { endCapture(); return; }
    const r = await api.setShortcut(id, spec);
    if (r && r.value) applySettingsSnap(r.value as SettingsSnap);
    endCapture();
    if (r && !r.ok) {
      btn.classList.add('bad');
      /* 冲突要把「被谁占了」说清楚，否则用户只会看到「改不了」 */
      const who = r.conflict ? ((snap?.actions || []).find((a) => a.id === r.conflict) || { label: r.conflict }).label : '';
      showToast(who ? `${spec} 已经被「${who}」占用，请先改那个` : (r.error || '没改成'), 3600);
      window.setTimeout(() => btn.classList.remove('bad'), 2400);
    } else {
      showToast(`「${(snap?.actions || []).find((a) => a.id === id)?.label || id}」现在是 ${spec}`, 2000);
    }
  })();
  return true;
}

/**
 * 切换 EXIF 摆正（P1-12）。
 *
 * **必须立刻重新解码当前图**：这个开关改的就是解码方式。只写设置的话画面纹丝不动，
 * 用户会以为没生效，等翻到下一张才发现方向变了 —— 那时更懵。
 *
 * 但**有改动的文档不重开**：open() 会重置 docOps 与全部面板，用户的裁剪/调色/标注
 * 一次就没了。一个设置项不该有能力删掉用户的工作。所以那种情况只写设置，
 * 并把「什么时候生效」说清楚（下一张 / 保存后重开），而不是弹个框问「要丢吗」——
 * 问「要不要丢掉你的编辑」这种问题本身就不该由切开关触发。
 */
/* ---------------- 界面缩放（P1-59） ----------------
 *
 * 口径（2026-12-01 用户拍板）：**整体界面缩放**，四档 100/115/130/150，
 * 入口是设置面板 + Ctrl+= / Ctrl+- / Ctrl+0。
 *
 * 为什么不「只放大文字」：全站 49 处 font-size 是 px 硬写，按钮/状态栏高度也是 px。
 * 把字号乘上去而高度不动，12px→18px 的文字立刻被 24px 的按钮裁掉；
 * 要做得对得逐处补 min-height，那是另一轮的量。zoom 连布局一起放，
 * 与浏览器 Ctrl+= 和系统「放大显示」是同一种行为，也不会裁切。
 *
 * 状态存在主进程 settings.zoom 里，渲染层只是镜子：这样重启还是这个大小。
 */

/** 当前生效档位。快照还没到就按 100%（不能按 0，那会让界面缩成一团） */
function zoomNow(): number {
  const z = snap ? Number((snap as SettingsSnap).zoom) : 1;
  return (ZOOM_STEPS as readonly number[]).includes(z) ? z : 1;
}

/** 朝某个方向走一档。到顶/到底就停在原档，**不循环** ——
 *  循环会让人连按两下 Ctrl+= 从 150% 弹回 100%，那不是「放大」该有的手感。 */
function stepZoom(dir: number): number {
  const steps = ZOOM_STEPS as readonly number[];
  let i = steps.indexOf(zoomNow());
  if (i < 0) i = 0;
  i = Math.max(0, Math.min(steps.length - 1, i + (dir > 0 ? 1 : -1)));
  return steps[i];
}

async function applyZoom(v: number): Promise<void> {
  const fn = api.setZoom;
  if (!fn) { showToast('这个外壳不支持界面缩放', 2400); return; }
  const next = Number(v);
  if (next === zoomNow()) return;      // 已经在那一档：不写盘、不弹提示
  const r = await fn(next);
  if (!r || r.ok === false) { showToast((r && r.error) || '没改成', 2600); return; }
  if (r.value) applySettingsSnap(r.value as SettingsSnap);
  renderPrefs();
  showToast(`界面 ${Math.round(zoomNow() * 100)}%`, 1400);
}

async function applyExifOrient(on: boolean): Promise<void> {
  const fn = api.setExifOrient;
  if (!fn) return;
  const r = await fn(on);
  if (!r || r.ok === false) { showToast((r && r.error) || '没改成', 2600); return; }
  if (r.value) applySettingsSnap(r.value as SettingsSnap);
  renderPrefs();
  void refreshCache();
  const removed = Number(r.removed) || 0;
  const cleared = removed > 0 ? `，清掉 ${removed} 张旧缩略图` : '';
  /* 预取缓存里躺着的是按**旧方向**解好的位图。不清的话重开当前图会命中它，
     画面纹丝不动 —— 而设置明明改了，用户只会觉得这个开关是坏的。 */
  dropPrefetch();
  /* 编辑档是第三份按旧方向解出来的像素（全分辨率）。它的失效判据是「路径变了」，
     而这里路径没变、内容变了 —— 不显式释放就会一直用旧的那份，
     抠图/调色的源与预览差 90°，且看不出为什么。 */
  if (editPath) exitEdit();
  /* 渲染层还留着一份缩略图 dataURL 的内存缓存。主进程清了盘上的文件，
     但网格里已经挂上的 <img> 用的是这份内存串 —— 不清的话，用户切了开关、
     磁盘也清了，屏幕上那张图纹丝不动，只有滚动到没加载过的格子才会变。
     那种"局部生效"最容易被当成开关坏了。 */
  thumbCache.clear();
  if (!last || gridMode) { showToast(`已切换${cleared}`, 2400); return; }
  if (docDirty()) {
    showToast(`已切换${cleared}；当前图有未保存的编辑，方向从下一张起生效`, 4200);
    return;
  }
  await open(last.path, { why: 'exif-switch' });
  showToast(`方向已按${on ? 'EXIF 记录' : '原始像素'}重新载入${cleared}`, 2800);
}

function bindPrefs(): void {
  $('prefMask').addEventListener('click', () => closePrefs());
  $('pfClose').addEventListener('click', () => closePrefs());
  /* 第 8 条（用户）：鼠标点一下「在状态栏显示性能指标」这颗勾选框，再按空格
     想切图 —— 空格被那颗**还带着焦点**的勾选框吃掉，于是勾选框反复开关，图不动。
     根因是全局快捷键里 `typing` 把所有 HTMLInputElement（含 checkbox）都当成
     「正在编辑文本」提前 return 了，而原生空格激活照样生效。
     修法不动快捷键的口径（输入框里确实不该翻页）：设置里的控件都是「点一下就走」
     的开关，鼠标点完把焦点交还给页面即可。
     `detail > 0` 只认鼠标点击：键盘 Tab 过来按空格的用户不受影响，焦点该在哪还在哪。 */
  $('pref').addEventListener('click', (e) => {
    if (e.detail <= 0) return;
    const t = e.target as HTMLElement | null;
    const ctl = t ? t.closest('button, input') as HTMLElement | null : null;
    if (ctl && ctl.closest('#pref')) ctl.blur();
  });
  /* A3：诊断开关。以前这个复选框只存在于 DOM 里 —— 全项目没有一行代码读它，
     勾上之后 `body.diag` 不变、`#timing` 永远 display:none，用户以为「性能指标坏了」。
     存 localStorage 而不是设置文件：它是排障开关，跨机器同步没有意义，
     而且不该让「换一台电脑」把别人的诊断条带过来。 */
  const wheelCb = $('pfWheel') as HTMLInputElement | null;
  if (wheelCb) {
    wheelCb.checked = wheelZoomOn;
    wheelCb.addEventListener('change', () => setWheelZoom(wheelCb.checked));
  }
  const diagCb = $('pfDiag') as HTMLInputElement | null;
  if (diagCb) {
    const on = localStorage.getItem('pv.diag') === '1';
    diagCb.checked = on;
    document.body.classList.toggle('diag', on);
    diagCb.addEventListener('change', () => {
      const v = diagCb.checked;
      document.body.classList.toggle('diag', v);
      localStorage.setItem('pv.diag', v ? '1' : '0');
      /* 立刻重写一次状态栏：`#timing` 的文案是 updateStatus 写的，打开开关时
         它可能还停在上一帧的「空」。不重写的话用户会以为开关没生效。 */
      updateStatus();
    });
  }
  $('pfOrient')?.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('button[data-orient]') as HTMLButtonElement | null;
    if (!b) return;
    const on = b.dataset.orient === '1';
    /* 点的是当前已经选中的那档：什么都不做。否则每次误点都会重开一次当前图 ——
       有改动的文档虽然不重开，但仍会白清一次缩略图缓存。 */
    if (on === prefExifOrient) return;
    void applyExifOrient(on);
  });
  $('pfEdge')?.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('button[data-edge]') as HTMLButtonElement | null;
    const fn = api.setPreviewEdge;
    if (!b || !fn) return;
    void (async () => {
      const r = await fn(Number(b.dataset.edge));
      if (r && r.value) { applySettingsSnap(r.value as SettingsSnap); renderPrefs(); }
      else if (r && !r.ok) showToast(r.error || '没改成', 2600);
    })();
  });
  $('pfZoom')?.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('button[data-zoom]') as HTMLButtonElement | null;
    if (!b) return;
    void applyZoom(Number(b.dataset.zoom));
  });
  /* 外观主题（2026-12-05）：从顶栏并进设置。选中态由 renderPrefs 画。 */
  $('pfTheme')?.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('button[data-theme]') as HTMLButtonElement | null;
    if (!b || !b.dataset.theme) return;
    void setTheme(b.dataset.theme as never);
  });
  $('pfClear')?.addEventListener('click', () => {
    void (async () => {
      if (!api.cacheClear) return;
      const r = await api.cacheClear();
      await refreshCache();
      showToast(r ? `清掉 ${r.removed} 张缩略图（原图没动）` : '清空失败', 2600);
    })();
  });
  /* 便携模式转换（P1-38）。绑定放在这里而不是 bindInteractions：
     它属于设置面板，和缓存按钮同一处，改面板时不容易漏。 */
  $('pfPortableGo')?.addEventListener('click', () => { void convertPortable(); });
  $('pfShow')?.addEventListener('click', () => {
    void (async () => {
      const s = await api.cacheStat?.();
      /* 2026-12-05 修：以前走 reveal（showItemInFolder），缓存目录可能还不存在，
         用户点了「打开目录」一点反应都没有。现在走 open-dir：先建再打开。 */
      if (s?.dir && api.openDirPath) {
        const r = await api.openDirPath(s.dir).catch(() => null);
        if (r && r.ok === false) showToast(r.error || '打不开缓存目录', 2600);
      }
    })();
  });
  /* 数据与缓存位置（2026-12-05）：让用户把缓存挪出 C 盘。
     选完立刻搬家（设置 + 缩略图），失败就留在原处并说明原因。 */
  $('pfDataOpen')?.addEventListener('click', () => {
    const dir = snap?.dataDir || '';
    if (!dir || !api.openDirPath) return;
    void api.openDirPath(dir).catch(() => null);
  });
  $('pfDataGo')?.addEventListener('click', () => {
    void (async () => {
      if (!api.openFolder || !api.setDataDir) { showToast('这个壳没有选择目录的能力'); return; }
      const dir = await api.openFolder({ title: '选择数据与缓存的存放位置' }).catch(() => null);
      if (!dir) return;
      const r = await api.setDataDir(dir).catch(() => null);
      if (!r || !r.ok) { showToast((r && r.error) || '没有改成', 3200); return; }
      if (r.value) applySettingsSnap(r.value);
      renderPrefs();
      await refreshCache();
      showToast(`数据与缓存已移到 ${dir}`, 3600);
    })();
  });
  $('pfReset')?.addEventListener('click', () => {
    void (async () => {
      if (!api.resetShortcuts) return;
      const r = await api.resetShortcuts();
      if (r && r.value) applySettingsSnap(r.value as SettingsSnap);
      renderKeys();
      showToast('键位已恢复默认', 2000);
    })();
  });
  $('pref')?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !keyCapture) { e.preventDefault(); e.stopPropagation(); closePrefs(); }
  });
}

function showToast(msg: string, ms = 2600): void {
  const el = document.getElementById('toast');
  if (!el) return;
  window.clearTimeout(toastTimer);
  if (!msg) { el.classList.remove('show'); el.textContent = ''; return; }
  el.textContent = msg;
  el.hidden = false;
  /* 先摘 show 再强制 reflow：连续两次提示时，只改 textContent 不会重播过渡，
     提示条会「闪都不闪」地换字，看着像没反应。 */
  el.classList.remove('show');
  void el.offsetWidth;
  el.classList.add('show');
  toastTimer = window.setTimeout(() => el.classList.remove('show'), ms);
}

/* ---------------- 后台服务异常（P1-45） ----------------
 * 这些失败不会崩程序，只会让功能悄悄变差（编辑档不刷新 / 胶片条变慢 / 外部改动不刷新）。
 * 所以界面必须说一句，而且要说**人话**：文案由主进程出（health.cjs 里一份），
 * 这边只负责显示 + 留一份给判据读。
 *
 * 为什么留 lastService：判据不能去解析 toast 的文本（文案一改判据就假红），
 * 也不能只看 toast 是否可见（2.6 秒后就没了，门禁正好错过）。
 */
let lastService: (ServiceInfo & { at: number }) | null = null;

function onServiceNotice(info: ServiceInfo): void {
  if (!info || !info.message) return;
  lastService = { ...info, at: Date.now() };
  /* 降级要多停一会儿：那句里带着「怎么办」，4 秒读不完。
     其余 4.2 秒：比默认 2.6 长，因为它出现在用户没在操作的时候（突然冒出来）。 */
  showToast(String(info.message), info.state === 'degraded' ? 7000 : 4200);
}

async function openDirAt(dir: string): Promise<boolean> {
  if (!dir) return false;
  closeNameDialogs;                       //：换目录了，上一批的改名弹窗不能留
  pendingClipNote = null;                   //：只认这次扫描的截断，别把上一次的残留弹出来
  $('phase').textContent = '扫描文件夹…';
  /* 递归清单（F2）：扫描本身在 scanTree 里，与工作台走同一条通路。
     顺手把同一棵树交给工作台 —— 「打开文件夹」= 顶掉旧内容，
     树里有父子关系与空文件夹，清单里是整棵树的所有图片。 */
  const { list, node } = await scanTreeRaw(dir);
  /* 目录扫过了 —— 不管有没有图，用户「打开过文件夹」，空态文案该说「这个文件夹里没有图片」 */
  everOpened = true;
  /* 即使目录里没有图片也要换掉工作台：用户打开的是一个空文件夹，
     工作台就该显示这个空文件夹（可以在里面新建/拖图），而不是留着上一个目录。 */
  await primeLibraryFolder(dir, node);
  if (!list.length) {
    // 空目录不静默：用户点了「文件夹」/拖了个目录进来，画面什么都不变，
    // 会以为按钮坏了或者拖放没生效。状态栏一行小字太容易被漏掉。
    $('phase').textContent = '这个文件夹里没有图片';
    showToast(`「${baseName(dir)}」里没有可显示的图片。支持 jpg / png / webp / gif / bmp / tif / heic。`);
    /* 文案要在画面上真的换成「这个文件夹里没有图片」（everOpened 已在扫描后置位） */
    updateEmpty();
    /* 工作台开着时「打开文件夹」也留在工作台里，空目录就显示空网格。 */
    if (libOpen) {
      setGridMode(true);
      await showLibraryFiles([], null);
    }
    return false;
  }
  /* （2026-12-11 用户）：在工作台里打开文件夹，只换工作台与网格，不跳单张。
     单张的清单由 showLibraryFiles 同步，等用户收起工作台时再按网格当前项落位。 */
  if (libOpen) {
    setGridMode(true);
    await showLibraryFiles(libView.filesFor(''), null);
    updateZoomLabel();
    flushClipNote(dir);                     //：工作台里打开也是同一套清单，提示不能少
    return true;
  }
  /* 「文件夹」按钮的语义是「看这个目录的第一张」，属于单张浏览 → 先退出工作台 */
  leaveWorkbenchForSingle();
  files = list;
  scanDirPath = dir;
  /* 关键一步（R9 第 2 条）：记下「这是根目录的递归清单」。
     没有它，下面 open() 里的 scanAround 会因为「第一张图在子目录里、
     和 scanDirPath 不相等」而重扫那个子目录，把这份清单整个换掉 ——
     用户看到的就是「打开文件夹只显示第一个子文件夹的图」。 */
  listRoot = dir;
  idx = -1;
  /* 递归清单不走 scan:dir，所以目录监视要在这里显式挂上（见 watchDirQuietly） */
  watchDirQuietly(dir);
  const t = await open(list[0].path, { why: 'dir' });
  /* 图已经上屏，不会被 open 的清提示动作顶掉了，这时候说「只载入了前 5000 张」 */
  if (!t.error) flushClipNote(dir);
  updateZoomLabel();
  /* 这里不再 addFolders。打开文件夹的语义是「重新打开」——
     工作台里上一批根必须被这一棵树顶掉（用户原话：「且会顶掉已经打开的内容」）。 */
  return !t.error;
}

/**
 * 拖放 / 命令行的统一落点。目录就先扫再开第一张，文件直接开。
 *
 * 多文件拖动：清单来自**第一个文件所在的目录**，所以拖 5 张同目录的图与拖 1 张等价。
 * 跨目录时不合并（合并成分散的虚拟清单会破坏「胶片条 = 一个目录」这个前提，
 * 翻页、删除、改名全都要重定义），但必须**说出来** —— 原来跨目录拖动是静默丢掉其余文件，
 * 用户以为拖丢了。F2 ⑥ 的「拖放多文件」判的就是这条：同目录全收、跨目录明示。
 */
async function handlePaths(paths: string[], opts?: { from?: 'drop' | 'open' }): Promise<boolean> {
  /* 来源必须分开（2026-12-07 R9 第 7 条）：
     · 'drop' = 从资源管理器拖进来 → 工作台开着时是「加进工作台」（2026-12-05 的老需求）；
     · 'open' = 外部双击 / 命令行 / 从资源管理器「打开方式」→ 用户明确说「我要看这张」，
       优先级高于当前任何界面状态，必须真的打开，不能只是把它所在的文件夹加进工作台。
     以前只有一个入口，后者被前者的分支 return 掉了 —— 工作台态下双击永远打不开。 */
  const from = opts?.from || 'drop';
  const first = paths.find((p) => !!p);
  if (!first) {
    $('phase').textContent = '没识别到文件路径';
    /* 合成 DragEvent 拿不到真实路径，所以这种「有 Files 但一个路径都没有」的情况
       在真机上只有一个来源：UIPI（程序以管理员身份运行，资源管理器是普通权限）。 */
    showToast('没识别到文件路径。如果程序是「以管理员身份运行」的，Windows 会拦掉来自资源管理器的拖放，请用普通权限启动。', 4200);
    return false;
  }
  const st = api.statPath ? await api.statPath(first).catch(() => null) : null;
  /* null = 不存在 / 没权限。以前会继续往下走，最后报一句「读不到文件：ENOENT」，
     用户看不出是路径没了还是解码失败。 */
  if (st === null) {
    $('phase').textContent = '文件打不开';
    showToast(`打不开「${baseName(first)}」：文件不存在，或者没有读取权限（网络盘断开也会这样）。`);
    return false;
  }
  if (st.dir) {
    closeNameDialogs;                     //：换目录/加目录前先收掉上一批的改名弹窗
    /* 编辑态下从外面拖/双击一个文件夹，同样先问「是否退出编辑」。 */
    if (editingLocked()) {
      if ((await leaveEditAsk()) === 'cancel') return false;
      closeEditPanels();
      exitEdit();
      closeOtherTools('');
    }
    /* （你拍板的口径）：工作台开着时，从外面双击/拖入文件夹 = 「添加文件夹」，
       原有根保留；工作台没开 = 「打开文件夹」，整体换掉。
       以前 `from==='open'` 一律 add + setLibOpen(true)，即使工作台没开也只是
       「加进去」，用户看到的是旧内容还在 —— 正是这一轮要纠正的入口错用。 */
    if (libOpen) {
      const added = await libView.addFolders([first]);
      /* 添加（外部双击/拖入目录）保留当前选中，不自动跳到新根。 */
      if (added) showToast(`已把「${baseName(first)}」加进工作台`, 2000);
      return true;
    }
    return await openDirAt(first);
  }
  /* 明显不是图片的（.txt / .zip / .mp4）在解码前就拦掉：
     主进程会回一句英文的 libvips 错误，用户看到「打开失败：unsupported image format」
     既不知道错在哪，也不知道能不能解决。
     位置在「退工作台」之前：外部双击一个 .txt 不该把工作台关掉再报错。 */
  const ext = ((st as { ext?: string }).ext || '').toLowerCase();
  /* PDF 不再被当成「不是图片」拒掉。用应用内的 PDF 查看窗口打开；
     不要把 PDF 塞进 setLibOpen/胶片条 —— 整条浏览链路都按图片清单和缩略图设计。 */
  if (ext === '.pdf') {
    if (!api.openPdf) {
      showToast('当前壳没有 PDF 查看通道（请用 next 壳启动）', 3600);
      return false;
    }
    const name = (st as { name?: string }).name || baseName(first);
    $('phase').textContent = '正在打开 PDF…';
    const r = await api.openPdf(first).catch((err) => ({ ok: false, error: String((err as Error)?.message || err) }));
    if (r && r.ok) {
      $('phase').textContent = 'PDF 已打开';
      showToast(`已在 PDF 查看窗口打开「${name}」`, 2200);
      return true;
    }
    $('phase').textContent = 'PDF 打不开';
    showToast(`打不开「${name}」：${r?.error || '未知错误'}`, 3600);
    return false;
  }
  if (ext && !IMG_EXT.has(ext)) {
    const name = (st as { name?: string }).name || baseName(first);
    $('phase').textContent = `不支持 ${ext}`;
    showToast(`「${name}」不是图片（${ext}）。可以拖图片，或者拖一个装着图片的文件夹。`, 3600);
    return false;
  }
  /* （用户 2026-12-14）：编辑态下从外面双击/拖进一张图，先问「是否退出编辑」。
     以前 from==='open' 只在真有未应用的裁剪/透视时才问，其余静默退出；
     从资源管理器拖进来更糟 —— 直接走 open()，面板还开着就换了图，坐标系还是上一张的。
     双击/拖入的就是正在编辑的这张 → 什么都不做（放回图片看一眼而已，别把编辑态弄丢）。 */
  const sameAsEdit = !!editPath && samePath(editPath, first);
  if (sameAsEdit) { updateZoomLabel(); return true; }
  closeNameDialogs;                       //：换图前先收掉上一张/上一批的改名弹窗
  if (editingLocked()) {
    if ((await leaveEditAsk()) === 'cancel') return false;
  }
  if (from === 'open') {
    if (editingLocked()) closeEditPanels();
    if (editPath) exitEdit();
    closeOtherTools('');
    if (libOpen) await setLibOpen(false);
    else if (gridMode) setGridMode(false);
  } else if (editingLocked()) {
    /* 拖进来的：同样要清场，否则新图在编辑面板里打开、角度/标注还是上一张的 */
    closeEditPanels();
    exitEdit();
    closeOtherTools('');
  }
  /* 工作台开着时拖进来的是「要加进工作台的图」（2026-12-05 用户报：
     往工作台里拖图，面板一直是空的）。这里不走单张打开 —— 那会退出工作台，
     用户看到的是「拖进去的图把工作台关了」。加目录 → 选中它 → 网格里就是这批图。
     只对拖拽成立：外部双击已经在上面走掉了。 */
  if (libOpen && from === 'drop') {
    const home = dirOfPath(first);
    if (home) {
      const added = await libView.addFolders([home]);
      libView.select(home);
      if (added) showToast(`已把「${baseName(home)}」加进工作台`, 2000);
      return true;
    }
  }
  const t = await open(first, { why: 'paths', flat: true });
  updateZoomLabel();
  /* 打开图片 = 工作台整体换成这张图所在的文件夹（平铺、标签「图片」）。
     以前这里是 `addFolders`，开过 A 再双击 B，工作台里 A 还在；现在按你定的
     「重新打开」语义顶掉。注意：上面 `libOpen && from==='drop'` 的那条已经 return，
     工作台开着时拖图进来仍然是「加进工作台」，不进这条。 */
  if (!t.error) await primeLibraryImage(first);
  /* 跨目录拖动：其余文件夹的图不会被显示，但用户必须知道「没丢，只是没进来」 */
  if (paths.length > 1) {
    const home = dirOfPath(first);
    const others = new Set(paths.filter((p) => p && dirOfPath(p) !== home).map(dirOfPath));
    if (others.size) {
      const mine = paths.filter((p) => p && dirOfPath(p) === home).length;
      showToast(`拖入 ${paths.length} 个文件，来自 ${others.size + 1} 个文件夹：`
        + `一次只显示一个文件夹（已打开「${baseName(home)}」的 ${mine} 张）。`, 3800);
    }
  }
  return !t.error;
}

/** 选图对话框回来之后的完整动作。单独拆出来是为了让探针走同一条路：
 *  「打开图片」= 只这一层 + 顶掉工作台旧内容，这两件事必须一起发生。 */
async function openPickedImage(p: string): Promise<boolean> {
  if (!p) return false;
  closeNameDialogs;                       //：选了新图，上一批的改名弹窗不能留
  /* （2026-12-11 用户）：工作台开着时「打开图片」不跳单张浏览，
     只把工作台整体换成这张图所在的同一层，并在网格里选中它。 */
  if (libOpen) {
    await primeLibraryImage(p);
    setGridMode(true);
    await showLibraryFiles(libView.filesFor(''), null);
    const at = gridView.all().findIndex((f) => samePath(f.path, p));
    if (at >= 0) {
      gridView.sel.click(at);
      gridView.setCurrent(p);
      updateGridStatus();
      syncLibCurrent();
    }
    updateZoomLabel();
    return true;
  }
  leaveWorkbenchForSingle();
  /* flat 让 openImpl 丢掉上一份递归清单；prime 让左栏换成该文件夹、标签变「图片」。 */
  const t = await open(p, { why: 'pick', flat: true });
  if (!t.error) await primeLibraryImage(p);
  updateZoomLabel();
  return !t.error;
}

/** 系统选图对话框。Ctrl+O 与「打开」按钮共用一条 */
async function pickFiles(): Promise<void> {
  const r = await api.openImages({ multiple: false });
  const p = Array.isArray(r) ? r[0] : r && !r.canceled && r.paths && r.paths[0];
  if (p) await openPickedImage(p);
  else updateZoomLabel();
}

/** 系统选目录对话框。Ctrl+Shift+O 与「文件夹」按钮共用一条 */
async function pickFolder(): Promise<void> {
  if (!api.openFolder) return;
  const dir = await api.openFolder().catch(() => null);
  if (dir) await openDirAt(dir);
}

/**
 * 拖放监听。
 *
 * 三个细节缺一不可：
 *  1. dragover 必须 preventDefault，否则浏览器不认这是合法落点，drop 根本不触发；
 *  2. dragenter/dragleave 成对计数 —— 移到子元素上会先 leave 再 enter，
 *     只看 leave 会把遮罩闪掉；
 *  3. 只处理带 Files 的拖动，页面内拖选文字不该弹「松开以打开」。
 */
function bindDrop(): void {
  if (!api.pathForFile) return;
  const ov = document.getElementById('drop');
  const withFiles = (e: DragEvent): boolean => {
    const t = e.dataTransfer;
    return !!t && Array.from(t.types || []).indexOf('Files') >= 0;
  };
  let depth = 0;

  window.addEventListener('dragenter', (e) => {
    if (!withFiles(e)) return;
    e.preventDefault();
    depth++;
    if (ov) ov.hidden = false;
  });
  window.addEventListener('dragover', (e) => {
    if (!withFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', (e) => {
    if (!withFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (!depth && ov) ov.hidden = true;
  });
  window.addEventListener('drop', (e) => {
    if (!withFiles(e)) return;
    e.preventDefault();
    depth = 0;
    if (ov) ov.hidden = true;
    const paths: string[] = [];
    for (const f of Array.from(e.dataTransfer!.files)) {
      try { const p = api.pathForFile!(f); if (p) paths.push(p); } catch { /* 取不到路径就跳过 */ }
    }
    void handlePaths(paths);
  });
}

/* ---------------- 启动 ---------------- */

async function boot(): Promise<void> {
  /* 手形光标必须在第一帧之前就位：等图片打开再装，用户会先看到系统 grab 闪一下。 */
  installCursorVars();
  installHandCursor();
  fitCanvas();
  /* 窗口宽度一变，网格的列数也得跟着变：它只在 open 时算一次列数，
     不重排的话窄窗口会在右边留一片空白（或者裁掉半列）。 */
  window.addEventListener('resize', () => {
    fitCanvas();
    updateWinLabel();
    if (gridMode) gridView.relayout();
    /* 菜单开着时跟着按钮重摆（R9 第 12 条）：只改 left/top，不重建 DOM ——
       重建会丢焦点，用户正按 ↑↓ 走着走着菜单就回到第一项了。 */
    if (menuEl && menuAnchor) {
      const a = menuAnchor();
      placeMenu(a.x, a.y);
    }
  });
  /* 画布尺寸必须跟着 **#stage 的盒子** 走，不能只听 window.resize。
   *
   * 2026-12-04 用户报的三条（图被挤扁 / 鼠标落点和操作点不一致 / 放大后拖不动）
   * 是同一个 bug：右侧工具面板让位（`--dock:320px`）、工作台左栏让位（`--libly`）、
   * 胶片条显隐都会改 #stage 的宽度，但窗口尺寸没变，于是没有任何 resize 事件 ——
   * 画布 backing store 还是旧宽度，CSS 又把位图摁进新盒子里（`width:100%`），
   * 两个后果同时发生：
   *   ① 位图被横向拉伸/压缩 → 图看着被挤扁；
   *   ② 指针换算 `(clientX-left)*dpr` 得到的是**新盒子**的坐标，而 view 与命中测试
   *      都在**旧位图**的坐标系里 → 越靠右偏得越多（裁剪手柄点不中、标注落点错、
   *      透视手柄拖不动、预设框跑位全是它）。
   * 所以盯盒子本身。ResizeObserver 在面板显隐、栏宽变化、窗口缩放时都会触发。
   * 用 rAF 合帧：拖窗口时一次布局会连发多条通知，不必每一条都重算一次 fit。 */
  const stageBox = $('stage');
  /* 2026-12-06：回调里**不再套 requestAnimationFrame**。
     原来的 rAF 合帧有两个后果，第二个是真 bug：
       ① 拖窗口时同一帧的多次通知本来就已被 RO 合并，rAF 只是多等一帧；
       ② **窗口不可见 / 被降频时 rAF 不跑**，于是面板让位（--dock）之后
          canvas 的 backing store 停在旧宽度，而 CSS 已经把位图摁进新盒子 ——
          `(clientX-left)*dpr` 换算出的像素偏左，吸管取色取到隔壁色带
          （gate 的 rotchk/picker 稳定红：发 570 收 570，实取 #20b040 应 #2040d0）。
      RO 回调本身就在「布局已变、脚本可读」的时刻投递，直接 measure 即可。 */
  const ro = new ResizeObserver(() => {    fitCanvas();
    /* 左栏开合、工具面板滑出都会改 #stage 的宽度但不触发 window.resize ——
       状态栏那格「窗口 W × H」如果只听 resize，就会一直报旧值。 */
    updateWinLabel();
    if (gridMode) gridView.relayout();
  });
  ro.observe(stageBox);
  /* 空格 = 临时平移。capture 阶段记状态，不拦事件本身：
     按键的业务含义仍归快捷键表（浏览态翻页 / 编辑态让位给平移）。 */
  const setSpace = (on: boolean): void => {
    if (spaceDown === on) return;
    spaceDown = on;
    stageBox.classList.toggle('spacepan', on);
  };
  window.addEventListener('keydown', (e) => {
    if (e.code !== 'Space') return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    setSpace(true);
  }, true);
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') setSpace(false);
  }, true);
  /* 切窗口回来时空格可能已经松开，但 keyup 收不到 —— 不清就会一直「粘」在平移态 */
  window.addEventListener('blur', () => setSpace(false));
  document.addEventListener('visibilitychange', () => { if (document.hidden) setSpace(false); });
  bindInteractions();

  /* 打开（2026-12-05）：一个入口两件事。主按钮与右侧小箭头都开同一张菜单 ——
     用户说「"打开"里面有两个选项"图片""文件夹"」，点的就是那颗按钮本身。 */
  $('open').addEventListener('click', () => { openOpenMenu(); });
  $('openMore')?.addEventListener('click', () => { openOpenMenu(); });
  $('openDir').addEventListener('click', () => { void pickFolder(); });
  /* 工作台（F9）：开合左栏 + 添加/刷新/新建/在资源管理器打开。
     所有入口都走同一组函数 —— 旧的「文件夹」按钮行为不变（打开并看第一张）。 */
  $('libBtn').addEventListener('click', () => { void setLibOpen(!libOpen); });
  $('libClose').addEventListener('click', () => { void setLibOpen(false); });

  /* ---------------- 网格操作条（2026-12-04 合并后新增） ----------------
   * 这一排按钮和右键菜单**共用同一套动作**（menuTargets / doCopyOrCut / doTrash …）：
   * 两条路各写一遍的话，右键里改了「删除要不要二次确认」，操作条就会不同步。
   * 目标一律取 `menuTargets('')` = 当前选中的那些；没选中时按钮是灰的（见 updateGridStatus）。 */
  $('gMulti').addEventListener('click', () => {
    gridMultiOn = !gridMultiOn;
    syncGridMultiUi();
  });
  $('gAll').addEventListener('click', () => {
    /* 2026-12-05 修：以前是「有选中就清空」，于是「选了一张 → 点全选」得到的是
       取消选择（用户报的那条「没有全选的效果」）。正确语义：没全选就全选，
       已经全选了才清空 —— 和资源管理器 / WPS 一致。 */
    const st = gridView.sel.state();
    const n = gridView.stat().n;
    if (n > 0 && st.set.length === n) gridView.sel.clear();
    else gridView.sel.all();
    updateGridStatus();
  });
  $('gCopy').addEventListener('click', () => {
    const t = menuTargets('');
    if (t.length) void doCopyOrCut(t, false);
  });
  $('gCut').addEventListener('click', () => {
    const t = menuTargets('');
    if (t.length) void doCopyOrCut(t, true);
  });
  $('gPaste').addEventListener('click', () => {
    const dir = gridPasteDir();
    if (dir && clip.paths.length) void doPaste(dir);
  });
  $('gRen').addEventListener('click', () => {
    const t = menuTargets('');
    if (t.length === 1) void doRename(t[0]);
    else if (t.length > 1) openBatchRename(t);
  });
  $('gDel').addEventListener('click', () => {
    const t = menuTargets('');
    if (t.length) void doTrash(t);
  });
  /* 工具栏右端的刷新已删（R9 用户要求 a）：它和左栏那个 ⟳ 做的是同一件事，
     而左栏那颗就在文件夹树头上，位置更对（刷新是「对文件夹」的动作）。
     F5 也能刷新（见键盘区），少一颗按钮不丢能力。 */
  /* ---------------- 搜索框 ----------------
   * 输入用 180ms 防抖：网格重铺一次要重算行数、重建可视行、清选择，
   * 每敲一个字母都做一遍的话，连续输入会明显掉字。180ms 是「打字停顿」的量级，
   * 比 requestAnimationFrame 慢、比人眼察觉快 —— 与设置面板里的搜索同一个手感。
   * 中文输入法必须等 compositionend 再筛：拼音阶段的 "zh"/"zho" 也会触发 input，
   * 每一下都筛一次的话，用户还没上屏就已经看到「没有找到『zho』」闪了几次。 */
  let gComposing = false;
  const armFind = (delay = 180): void => {
    if (gFindTimer) clearTimeout(gFindTimer);
    gFindTimer = window.setTimeout(() => { gFindTimer = 0; void setFind(gQuery); }, delay);
  };
  gSearchEl()?.addEventListener('compositionstart', () => { gComposing = true; });
  gSearchEl()?.addEventListener('compositionend', () => {
    gComposing = false;
    gQuery = (gSearchEl() as HTMLInputElement).value;
    syncFindUi();
    armFind(0);
  });
  gSearchEl()?.addEventListener('input', (e) => {
    gQuery = (e.target as HTMLInputElement).value;
    syncFindUi();
    if (gComposing) return;
    armFind();
  });
  /* 键盘全在输入框自己身上处理并 stopPropagation：
     window 那一层（翻页/网格方向键/F9）拿到这些键就会做别的事 ——
     在搜索框里按 ← 不该移动网格焦点，按 Esc 不该直接退出工作台。 */
  gSearchEl()?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      if (gQuery) void setFind('');
      else (e.target as HTMLInputElement).blur();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault(); e.stopPropagation();
      if (gFindTimer) { clearTimeout(gFindTimer); gFindTimer = 0; }
      void setFind(gQuery).then(() => { gSearchEl()?.blur(); });
      return;
    }
  });
  $('gSearchClear').addEventListener('click', () => {
    void setFind('').then(() => { gSearchEl()?.focus(); });
  });
  /* 尺寸档（2026-12-04 四颗常驻；R9 折成一颗「中 ▾」）：
     常驻那排把搜索框挤没了，而「缩略图多大」是低频偏好，不是每屏都要点的动作。
     `#gSizes` 里的四颗仍然生成（整块 hidden）——门禁与 ui-accept 按
     `#gSizes button[data-tile]` 点它们，程序化 click 不看可见性，删掉要改四处判据。 */
  const gSizes = $('gSizes');
  if (gSizes) {
    const names = TILE_NAMES;
    TILE_SIZES.forEach((px, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = names[i] || String(px);
      b.title = `缩略图 ${px}px`;
      b.dataset.tile = String(px);
      b.setAttribute('aria-pressed', px === tilePx ? 'true' : 'false');
      if (px === tilePx) b.classList.add('on');
      b.addEventListener('click', () => { applyTile(px); });
      gSizes.appendChild(b);
    });
  }
  $('gSizeBtn').addEventListener('click', () => { openSizeMenu(); });
  /* Ctrl+滚轮 = 缩略图四档（P1 第 8 条）。 */
  const gScrollEl = $('gridScroll');
  gScrollEl?.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    const i = Math.max(0, TILE_SIZES.indexOf(tilePx as (typeof TILE_SIZES)[number]));
    const n = Math.max(0, Math.min(TILE_SIZES.length - 1, i + (e.deltaY > 0 ? -1 : 1)));
    if (n !== i) applyTile(TILE_SIZES[n]);
  }, { passive: false });
  $('gFocus').addEventListener('click', () => { void focusCurrentInGrid(); });
  $('libAdd').addEventListener('click', () => { void libAddFolders(); });
  $('libEmptyAdd').addEventListener('click', () => { void libAddFolders(); });
  $('libRefresh').addEventListener('click', () => {
    void libRefreshAllNow();
  });
  $('libNew').addEventListener('click', () => { void libNewFolder(); });
  $('libReveal').addEventListener('click', () => {
    const p = libView.selected() || libView.roots()[0]?.path;
    if (!p) { showToast('先添加一个文件夹'); return; }
    void openInExplorer(p);
  });
  /* 空状态的两个入口（2026-12-04）：第一次打开软件时，顶栏那六个按钮猜不出用途，
     而空状态里没有任何可点的地方。这两个按钮必须和顶栏走同一条函数，
     否则「从空状态打开」会少掉「先显示第一张 / 记住上次目录」这些行为。 */
  $('emptyOpen').addEventListener('click', () => { void pickFiles(); });
  $('emptyDir').addEventListener('click', () => { void pickFolder(); });
  /* 顶栏设置按钮：以前设置只能右键 → 设置，或按 F1（一个隐藏技能）。
     验收原话「入口太深。F1 是隐藏技能，朋友不会知道」。 */
  $('prefBtn').addEventListener('click', () => { void openPrefs(); });
  /* 面板右上角的 × ：十个面板共用一个监听（事件委托）。
     编辑工具（裁剪/透视/标注/调色/扫描/抠图）的 × 是「退出编辑」——
     有未保存改动会先问；导出/设置这类非编辑面板仍然是「收起」。 */
  document.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement | null)?.closest('[data-x]') as HTMLElement | null;
    if (!b) return;
    const id = b.dataset.x || '';
    if (!id) return;
    if (id === 'crop' || id === 'ps' || id === 'an' || id === 'tn' || id === 'sc' || id === 'mt') {
      void exitEditing();
    } else {
      cancelTool(id);
    }
  });
  /* 标题栏「完成」= 先落当前步，再保存（写回原文件），面板留着。
     底部「应用」仍只应用、不保存（见 cropApply / psApply / mtDone 的绑定）。
     两件事共用一个入口，但不再共用「收起」这个副作用。 */
  document.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement | null)?.closest('.cpdone') as HTMLElement | null;
    if (!b) return;
    if (b.closest('.cpdm')) return; /* 下拉里的保存/另存为不是「完成」 */
    void completePanel(b.dataset.done || '', 'save');
  });
  /* 「完成 ▾」的下拉：保存 / 另存为 / 放弃更改 */
  document.addEventListener('click', (e) => {
    const t = e.target as HTMLElement | null;
    const dd = t?.closest('[data-drop]') as HTMLElement | null;
    if (dd) {
      const wrap = dd.closest('.cpdw') as HTMLElement | null;
      const menu = wrap?.querySelector('.cpdm') as HTMLElement | null;
      if (menu) {
        const willShow = menu.hidden;
        closeDoneMenus();
        menu.hidden = !willShow;
        dd.setAttribute('aria-expanded', willShow ? 'true' : 'false');
      }
      e.stopPropagation();
      return;
    }
    const sv = t?.closest('[data-save]') as HTMLElement | null;
    if (sv) {
      const wrap = sv.closest('.cpdw') as HTMLElement | null;
      const done = wrap?.querySelector('.cpdone') as HTMLElement | null;
      closeDoneMenus();
      if (done) void completePanel(done.dataset.done || '', (sv.dataset.save || 'save') as 'save' | 'as' | 'discard');
      e.stopPropagation();
      return;
    }
    closeDoneMenus();
  });
  /* 给除 crop 外的编辑面板补「完成 ▾」；crop 的标题栏 HTML 里已经有 */
  installDoneMenus();
  /* 面板滚轮只滚面板，不冒泡到画布缩放（P0 第 4 条）。 */
  for (const id of ['crop', 'ps', 'an', 'tn', 'sc', 'mt', 'ex', 'pref']) {
    $(id)?.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });
  }
  /* 编辑面板也可以拖动/双击回位（P2 第 11 条）。 */ 
  for (const id of ['crop', 'ps', 'an', 'tn', 'sc', 'mt']) attachDrag($(id), '.cph');
  /* 裁剪旋转的两个页签（2026-12-05 合并）。点没开的那一段 = 切过去（会做一次落地），
     点已经开着的那一段 = 把身子收起来只看图 —— 底部操作条留在原处，仍然能应用。 */
  const tabCrop = $('ctHdCrop');
  const tabRot = $('ctHdRot');
  if (tabCrop) {
    tabCrop.addEventListener('click', () => {
      if (ctCropOn()) { ($('secCrop') as HTMLElement).hidden = true; ctSync(); return; }
      void openCrop();
    });
  }
  if (tabRot) {
    tabRot.addEventListener('click', () => {
      if (ctRotOn()) { ($('rot') as HTMLElement).hidden = true; ctSync(); return; }
      /* 页签也是「切段」：裁剪有未应用的框时同样要问（R2 通用 23） */
      void openRotateAsk();
    });
  }
  /* 标题栏的撤销组（R2 通用 21）：↶ / ▾ / ↷ 三个都挂在这一个委托上。
     为什么不按面板各绑一次：撤销本质是「这张图的编辑历史」，
     七个面板共用同一份栈（doUndo 自己按当前打开的面板分派），分开绑只会分叉。 */
  document.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement | null)?.closest('[data-und]') as HTMLElement | null;
    if (!b) return;
    const kind = b.dataset.und;
    if (kind === 'undo') { if (canUndoAny()) void doUndo(); return; }
    if (kind === 'redo') { void doRedo(); return; }
    if (kind === 'more') openUndoMenu(b);
  });
  /* P0-08 遮罩：它只负责**挡住**下面那层（画布、胶片条、左栏），不负责关闭。
     第 11 条（用户）：点导出框以外的区域不该把它关掉 —— 用户在面板上改到一半，
     手一抖点到旁边，格式/尺寸/命名全没了，还得从「编辑 ▾ → 导出」重新走一遍。
     于是这条 `pointerdown → close` 监听整条删掉；关面板只剩两条：
     右上角 × 与 Esc（底部那颗 `#exCancel` 从 2026-12-04 起就被 CSS 收起来了，
     「取消」的语义搬到了 × 上，`cancelTool('ex')` 会替用户点它一下）。
     遮罩本身留着：没有它，点空白会点到画布上，那才是真出事。 */
  bindDrop();
  bindPrefs();
  /* 工作台先画一次空态（左栏默认收着，但用户按 F9 时要立刻有内容，
     不能等一次 IPC 回来才从空白变成「还没有打开文件夹」） */
  libView.render();
  /* 保存的裁剪形状（2026-12-05）：面板第一次打开就要有内容，不能等用户点一次才去读盘 */
  void loadCropShapes();
  /* 全屏状态以主进程推送为准：Esc、系统手势改了全屏，界面也得跟着收起/还原 */
  if (api.onFullscreen) api.onFullscreen((on) => setFsChrome(on));

  /* 应用信息（版本号等）：只取一次 */
  if (api.info) {
    try {
      const inf = await api.info() as { version?: string } | null;
      /* 应用版本：设置面板右上角显示的是**这个**，不是配置 schema 号。
         验收里「v2」被当成版本号读，而应用其实是 3.0.0 —— 内部编号不该出现在界面上。 */
      if (inf && typeof inf.version === 'string') appVer = inf.version;
      renderPrefs();
    } catch { /* 拿不到就不显示最近 */ }
  }
  /* 自动更新（用户第 5 条）：主进程查到新版推过来才画那条小条；
     设置面板右上角的版本号是手动检查的入口（点一下就知道有没有新版）。 */
  if (api.onUpdateAvailable) {
    api.onUpdateAvailable((i: UpdateInfo) => { try { showUpdateBar(i); } catch { /* 画不出就不打扰 */ } });
  }
  $('pfStage')?.addEventListener('click', () => { void updCheckNow(); });
  updateStatus();
  window.__pv.ready = true;

  /* 主题：bootTheme 来自命令行（第一帧就已就位），这里再拿磁盘上的值确认一次。
     两者不一致只可能是设置被外部改了（或者上次写盘失败），以磁盘为准。 */
  if (api.getSettings) {
    try {
      const s = await api.getSettings();
      if (s) applySettingsSnap(s as SettingsSnap);
    } catch { /* 读不到就用 bootTheme 与默认键位 */ }
  }

  // 主进程关窗前会问一句「有没有未保存的」（R2 通用 9/25）。
  // 不接的话窗口要等 12s 兜底才能关，用户会以为卡死。
  if (api.onRequestClose && api.closeNow) {
    api.onRequestClose(() => { void requestClose(); });
  }

  // 命令行/双击文件传入的路径（主进程在 ready 后可能才送到）
  /* 必须走 handlePaths 而不是 open()：参数可能是个**文件夹**（拖一个目录、命令行传目录、
     双击文件夹启动）。open() 只会当图片读，遇到目录直接 EISDIR，
     表现是「状态栏显示文件夹名、画布空白、胶片条 0 张」—— 正是手工验收抓到的那个。 */
  /* from: 'open' —— 外部双击/命令行是「我要看这张」，不是「把它加进工作台」（R9 第 7 条） */
  api.onOpenPath((p) => { void handlePaths([p], { from: 'open' }).then(updateZoomLabel); });
  /* 外部增删改（F2 ⑥）：主进程对当前目录起了 fs.watch，防抖 300ms 后推一次差集。
     没有这个订阅，`createWatcher` 就是一段没人接的代码。 */
  if (api.onDirChanged) api.onDirChanged((e) => { void onDirChanged(e); });
  /* 后台服务异常（P1-45）：没有这个订阅，主进程那句「已重启」就没人接 ——
     用户仍然只能感觉到「刚才卡了一下」，与不做这一层没有区别。 */
  if (api.onService) api.onService(onServiceNotice);
  const pend = await api.pending().catch(() => null);
  if (pend) { await handlePaths([pend], { from: 'open' }); updateZoomLabel(); }

  /* （2026-12-11 用户）：**崩溃记录停用，不再恢复**。
     正常启动不再做恢复快照与提示：没有定时快照、没有启动提示条。
     旧版本可能已经留下 `.pvrecover`，启动时直接丢掉，避免下一次被任何入口读出来。
     恢复的测试契约仍保留（__pv.recover.*），只服务于判据，不参与正常启动。 */
  $('recDo').addEventListener('click', () => { void restoreRecover(); });
  $('recNo').addEventListener('click', () => { void dropRecover(); });
  if (api.recoverDrop) void api.recoverDrop().catch(() => null);

  window.__pv.bootedAt = performance.now();
}

// gate 驱动入口：必须在 boot 之前挂好，避免竞态
const timings: Timings[] = [];
window.__pv = {
  /* 自动更新（2026-12-16 用户第 5 条）：判据只碰 UI，不真的去下 91MB。
     show 走的是主进程事件到达时同一个函数，所以「画出来什么样」与线上一致。 */
  update: {
    show: (i: { ver: string; size: number }) => { showUpdateBar({ ver: String(i.ver), size: Number(i.size) || 0, name: '' }); return true; },
    state: () => {
      const el = document.getElementById('updBar');
      const txt = document.getElementById('updTxt');
      return {
        hidden: el ? el.hidden : null,
        text: txt ? txt.textContent : '',
        path: updPath, busy: updBusy,
        btn: (document.getElementById('updGo') || {}).textContent || ''
      };
    },
    hide: () => { const el = document.getElementById('updBar'); if (el) el.hidden = true; return true; }
  },
  /* 滚轮缩放开关（R3）：get/set 都是绝对状态，判据不必靠 click 取反 ——
     取反会读到上一轮跑剩下的持久化值，判据就成了「看上次怎么收场」。 */
  wheel: {
    get: () => wheelZoomOn,
    set: (on: boolean) => setWheelZoom(on),
    /* R9：语义是「滚轮此刻干什么」，判据据此断言，不要再去猜布尔值的方向。 */
    mode: () => (wheelZoomOn ? 'zoom' : 'flip')
  },
  /* 缩略图缓存（P1-60 判据②）：size 必须在上限内，且浏览上千张后不再涨。
     只报 size 不够 —— max 一起报，才能证明「有上限」不是「恰好只有这么多」。 */
  thumbStats: {
    cache: () => ({ size: thumbCache.size, max: THUMB_CACHE_MAX }),
    times: () => thumbTimes.slice()
  },
  /* 后台服务健康（P1-45）：两条一起用才判得准 ——
     last 证明「渲染层收到了并显示了」，snap 证明「主进程那边真的记了账」。 */
  service: {
    last: () => lastService,
    snap: () => (api.services ? api.services() : Promise.resolve({}))
  },
  /* ---- 设置（F11）：门禁用的窄入口 ----
     为什么门禁不直接调 api.*：门禁要验的是「面板与运行态一起变了」。
     调 api 只能证明主进程写进去了，证明不了 prefEdge / keymap 有没有跟着改 ——
     而「改了设置没生效」正是这类功能最常见的 bug。 */
  prefs: {
    open: () => openPrefs(),
    close: () => closePrefs(),
    shown: () => prefShown(),
    snap: () => snap,
    /** 当前生效的预览长边上限（不是设置里的值 —— 是真正会被用来解码的那个数） */
    edge: () => prefEdge,
    /** 当前生效的键位表（动作 → 键位） */
    keys: () => ({ ...keymap }),
    /** 面板上那一行键帽的文字，验「冲突时没写入」时看它 */
    label: (id: string) => {
      const b = document.querySelector(`#pfKeys button[data-act="${id}"]`) as HTMLElement | null;
      return b ? b.textContent || '' : '';
    },
    /** 走同一条写入路径改键（门禁不造假 KeyboardEvent；真指针的按键路径由 probe-* 验） */
    capture: (id: string, spec: string) => {
      const fn = api.setShortcut;
      if (!fn) return Promise.resolve(null);
      return fn(id, spec).then((r) => {
        if (r && r.value) applySettingsSnap(r.value as SettingsSnap);
        renderKeys();
        return r;
      });
    },
    cache: () => (api.cacheStat ? api.cacheStat() : Promise.resolve(null)),
    clearCache: () => (api.cacheClear ? api.cacheClear() : Promise.resolve(null)),
    /* 这两条必须和面板走同一条路：写完**立刻**应用到运行态。
       只调 api 的话主进程确实存了，但 prefEdge / keymap 没变 —— 门禁第一次跑
       就是在这里抓到「盘上有、用不上」，而面板那条路是对的（它自己调了 applySettingsSnap）。
       钩子与面板两条路必须等价，否则门禁验的不是用户走的那条路。 */
    setEdge: (n: number) => (api.setPreviewEdge
      ? api.setPreviewEdge(n).then((r) => { if (r && r.value) applySettingsSnap(r.value as SettingsSnap); renderPrefs(); return r; })
      : Promise.resolve(null)),
    /** 是否按 EXIF 摆正 —— 报的是**解码时真的会用的那个值**（prefExifOrient），
     *  不是快照里的值。两者不一致就说明 applySettingsSnap 没跑，那是 bug。 */
    exifOrient: () => prefExifOrient,
    /** 走面板同一条路（applyExifOrient：写盘 + 清缩略图 + 重开当前图）。
     *  门禁要验的正是这条路 —— 单独调 api.setExifOrient 证明不了画面跟着变。 */
    setExifOrient: (on: boolean) => applyExifOrient(!!on).then(() => prefExifOrient),
    reset: () => (api.resetShortcuts
      ? api.resetShortcuts().then((r) => { if (r && r.value) applySettingsSnap(r.value as SettingsSnap); renderKeys(); return r; })
      : Promise.resolve(null))
  },
  ready: false,
  bootedAt: 0,
  last: () => (timings.length ? timings[timings.length - 1] : null),
  openCount: () => openCount,
  /** 预取诊断：门禁判「首尾回绕有没有命中」时，光看 cached:false 分不清是
   *  「没排预取」「排了但还没解完」「解了但键不对」——这三个的修法完全不同。 */
  pre() {
    return {
      keys: Array.from(pre.keys()).map(baseOf),
      size: pre.size,
      running: preRunning,
      gen: preGen,
      wantNext: (() => { const p = neighborPath(1); return p ? baseOf(p) : ''; })(),
      wantPrev: (() => { const p = neighborPath(-1); return p ? baseOf(p) : ''; })(),
      lastOpenMsAgo: Math.round(performance.now() - lastOpenAt)
    };
  },
  state,
  /** 视图的平移与缩放（设备像素）。探针判「这一下有没有把画面拖走」要用 */
  viewPos() { return cur ? { tx: view.tx, ty: view.ty, scale: view.scale } : null; },
  /** 缩略图字节（dataURL）。门禁判「缩略图的方向对不对」时用 ——
   *  走产品同一条 thumb:get 通道，量到的就是网格里那张图，不是另找一个路径去猜。
   *  为什么不读磁盘上的缓存目录：便携模式让 dataDir 在中途可能变，
   *  而缩略图目录只在启动时算一次（thumbDirReady），两者会分叉，判据就量到空目录。 */
  async thumb(p: string): Promise<string | null> {
    if (!api.thumbGet) return null;
    try { return await api.thumbGet(p); } catch { return null; }
  },
  setZoom(m: 'fit' | 'fill' | 'width' | 'actual') {
    if (m === 'fit') applyFit();
    else if (m === 'fill') applyFill();
    else if (m === 'width') applyWidth();
    else applyActual();
    draw();
    // 之前这里不刷新标签：直接调钩子后界面还停在上一个百分比，看起来像算错了
    updateZoomLabel();
    return state();
  },
  /** 设工具档。F2 之前只有 'browse' 有实际行为，其余只记状态：
   *  记下来才能验「换图后工具必须回 browse」（B4）——不用等工具真的实现。 */
  setTool(t: string) {
    tool = t || 'browse';
    return tool;
  },
  /** 翻页/胶片条 */
  next() { return goStep(1); },
  prev() { return goStep(-1); },
  goTo(i: number) { return goTo(i); },
  /** 展开/收起胶片条（门禁验「展开后 fit 会按新视口重算」） */
  setFilm(on: boolean) { toggleFilm(on); return { hidden: isHidden($('film')), count: files.length, idx }; },
  setLock(on: boolean) { lock = !!on; return lock; },
  /* 动图（P1-01）。门禁读这里的读数，不读 DOM —— 与其它面板同一个原则：
     面板文案会变，状态不会。 */
  anim: {
    state() { return anim.state(); },
    async open(p: string, ms = 4000) {
      await open(p);
      /* 等解码落地：整包解码是异步的（300 帧实测 1.2s），盲等固定毫秒会随机器漂，
         所以轮询到「有结果」或超时为止。超时也返回读数，让判据自己判红。 */
      const t0 = performance.now();
      for (;;) {
        const s = anim.state();
        if (s.error || (s.on && !s.loading) || performance.now() - t0 > ms) return s;
        await new Promise((r) => setTimeout(r, 40));
      }
    },
    toggle() { return anim.toggle(); },
    seek(i: number) { anim.seek(i); return anim.state(); },
    /** 现在画面是不是由动图帧占着（= draw() 里 anim.current() 非空）。
     *  判「进编辑就退回首帧」用这条：比取画布像素准 —— 裁剪遮罩会把像素压暗，
     *  靠颜色比对判不准（第一版就是这么误红的）。 */
    onAir() { return anim.current() !== null; },
    /** 直接量**解码帧自己的 alpha**（合成到画布之前）。
     *  为什么不读画布：画布上的透明区露的是主题棋盘格，深浅两套主题下差 200 多个灰阶，
     *  任何"不许是黑的"阈值都会在某个主题下误判。这里画到离屏 canvas 上读原始 RGBA。 */
    alphaAt(dx = 0, dy = 0) {
      const b = anim.current();
      if (!b) return null;
      const c = document.createElement('canvas');
      c.width = b.width; c.height = b.height;
      const g = c.getContext('2d');
      if (!g) return null;
      g.clearRect(0, 0, c.width, c.height);
      g.drawImage(b as unknown as CanvasImageSource, 0, 0);
      const x = Math.max(0, Math.min(c.width - 1, Math.round(c.width / 2 + dx)));
      const y = Math.max(0, Math.min(c.height - 1, Math.round(c.height / 2 + dy)));
      const d = g.getImageData(x, y, 1, 1).data;
      return [d[0], d[1], d[2], d[3]];
    },
    pixel(dx = 0, dy = 0) {
      if (!cur) return null;
      const x = Math.max(0, Math.min(cv.width - 1, Math.round(cv.width / 2 + dx)));
      const y = Math.max(0, Math.min(cv.height - 1, Math.round(cv.height / 2 + dy)));
      const d = ctx.getImageData(x, y, 1, 1).data;
      return [d[0], d[1], d[2], d[3]];
    }
  },
  /* 导出（F10 最小版）：门禁要能「打开图 → 转 → 存到临时目录 → 读回来比像素」。
     dest 省略时走真正的「保存」（覆盖原文件 + 清链），门禁不用那条 —— 它不该改夹具。 */
  save(dest?: string) { return dest ? saveDocTo(dest) : saveDoc(false); },
  /** 当前几何链 + 链尾的标注 op（导出要重放的东西）。空数组 = 没有改动可存 */
  ops() { return opsForExport().map((o) => ({ ...o })); },
  /** 预取池状态。门禁用它证明「翻页快」是命中，不是碰巧 */
  preStat() { return { n: pre.size, paths: Array.from(pre.keys()), running: preRunning }; },
  /* 网格：open 会切到网格视图（门禁不需要点按钮），close 回画布。
     stat 的 rendered 是虚拟化的证据 —— 它必须小于 n，否则「只渲染可视行」是假的。 */
  grid: {
    async open(dir: string) { return (await openGridAt(dir)) || (gridView.stat()); },
    close() { setGridMode(false); return true; },
    stat() { return gridView.stat(); },
    selDom() { return gridView.selDom(); },
    scroll(i: number) { gridView.scrollTo(i); },
    refresh(opts?: { changed?: string[]; selectPath?: string }) { return gridView.refresh(opts); },
    file(i: number) { return gridView.file(i); },
    tile(px: number) { gridView.setTile(px); updateGridStatus(); return gridView.stat().tile; },
    /** 摆到某个滚动位置，返回实际落到哪（R2 通用 6） */
    setScrollTop(top: number) { gridView.setScrollTop(top); return gridView.scrollTop(); },
    /** 走真实的 Enter 键那条路打开当前选中项（= 双击打开） */
    openLead() {
      const lead = gridView.sel.state().lead;
      if (lead == null) return false;
      gridView.handleKey(new KeyboardEvent('keydown', { key: 'Enter' }));
      return true;
    }
  },
  /* 工作台（F9）。合并之后它和网格是同一件事，所以这里只暴露「开/关/刷新/选中」——
     门禁要验的是「进工作台就有网格」，不该靠点 DOM 按钮（那样验的是按钮绑没绑）。 */
  lib: {
    async open() { await setLibOpen(true); return libView.stat(); },
    async close() { await setLibOpen(false); return libView.stat(); },
    async pick(path: string) {
      libView.select(path);
      await showLibraryFiles(libView.filesFor(path), libView.nodeAt(path));
      return { grid: gridMode, n: gridView.stat().n };
    },
    async add(paths: string[]) { return libView.addFolders(paths); },
    /** 走「添加文件夹」按钮对话框回来之后的同一段（传 paths 跳过系统对话框）。 */
    async addKeep(paths: string[]) { await libAddFolders(paths); return libView.stat(); },
    /* 工作台的「上下文」与「被谁顶掉」都要能被判据读到，
       只读 DOM 文案不够 —— 文案对、根没换，是这一轮最要防的假绿。 */
    mode() { return libView.mode(); },
    label() { return libView.label(); },
    async replace(paths: string[], mode: 'folder' | 'image') { return libView.replacePaths(paths, mode); },
    /** 搜索（2026-12-06）。走的是输入框那条路（setFind），返回过滤后的 stat：
     *  门禁要能断言「命中数 / 总数 / 组的顺序」，而不是靠点数缩略图。 */
    async search(q: string) { await setFind(q); return gridView.stat(); },
    has(path: string) { return !!libView.nodeAt(path); },
    async drop(path: string) { await libView.removeNode(path); return libView.stat(); },
    async reload() {
      await libView.load();
      await showLibraryFiles(libView.filesFor(libView.selected()), libView.nodeAt(libView.selected()));
      return libView.stat();
    },
    async refresh() {
      await libView.refresh();
      await showLibraryFiles(libView.filesFor(libView.selected()), libView.nodeAt(libView.selected()));
      return libView.stat();
    },
    stat() { return libView.stat(); },
    /** 读回当前蓝色标记的源文件；探针用它区分「蓝了」和「蓝对了」 */
    active() { return libView.activeFiles(); },
    syncCurrent() { syncLibCurrent(); return libView.activeFiles(); },
    files(path?: string) { return libView.filesFor(path === undefined ? libView.selected() : path).length; }
  },
  /* 选择：全部动作都走 shared/selection.ts，网格只负责画。
     这样 spec 在 node 里测的和用户在窗口里点的是同一份实现。 */
  sel: {
    state() { return gridView.sel.state(); },
    clear() { return gridView.sel.clear(); },
    click(i: number, mod?: { ctrl?: boolean; shift?: boolean }) { return gridView.sel.click(i, mod); },
    key(k: SelKey, mod?: { shift?: boolean; cols?: number }) { return gridView.sel.key(k, mod); },
    box(from: number, to: number, mod?: { ctrl?: boolean }) { return gridView.sel.box(from, to, mod); },
    context(i: number) { return gridView.sel.context(i); },
    all() { return gridView.sel.all(); },
    invert() { return gridView.sel.invert(); }
  },
  /* 切工具 / 关窗的拦截（R2 通用 23 / 9 / 25） */
  guard: {
    dirty() { return dirtyTool(); },
    openRaw(id: 'crop' | 'rot' | 'persp' | 'annot' | 'tone' | 'scan' | 'matte') {
      const go: Record<string, (() => Promise<void> | void) | undefined> = {
        crop: () => openCrop(),
        rot: () => openRotate(),
        persp: () => openPersp(),
        annot: () => openAnnot(),
        tone: () => openTone(),
        scan: () => openScan(),
        matte: () => openMatte()
      };
      const fn = go[id];
      if (!fn) return Promise.resolve(false);
      return Promise.resolve(fn()).then(() => true, () => false);
    },
    dialog() {
      const box = $('confirm');
      const btn = (id: string): HTMLButtonElement | null =>
        document.getElementById(id) as HTMLButtonElement | null;
      const save = btn('cfAlt');
      const drop = btn('cfOk');
      const cancel = btn('cfCancel');
      return {
        shown: !!box && !box.hidden,
        title: ($('cfTitle')?.textContent || ''),
        save: save && !save.hidden ? (save.textContent || '') : '',
        discard: drop ? (drop.textContent || '') : '',
        cancel: cancel ? (cancel.textContent || '') : ''
      };
    },
    answer(which: 'save' | 'discard' | 'cancel') {
      const id = which === 'save' ? 'cfAlt' : which === 'discard' ? 'cfOk' : 'cfCancel';
      const b = document.getElementById(id) as HTMLButtonElement | null;
      if (!b) return false;
      b.click();
      return true;
    },
    closeAsk() { return closeDecision(); }
  },
  /* 编辑内容恢复（F11 第三轮）。全部转发到产品自己的函数：
     门禁不另写一份序列化，否则验的是「判据自己那套」而不是产品那套。 */
  recover: {
    dirty() { return docDirty(); },
    state() {
      const rs = rot.state();
      return {
        src: last ? last.path : '',
        docW: srcW,
        docH: srcH,
        geo: docOps.length,
        tone: toneOn(),
        scan: !!(scanCtl && scanCtl.p()),
        scene: an.items().length,
        matte: !!(matteCtl && matteCtl.engaged()),
        rotate: rs && !rs.identity ? rs.angle : 0,
        rotateMode: rs && !rs.identity ? rs.mode : ''
      };
    },
    build() { return buildRecoverSnap(); },
    write() { return writeRecover(); },
    peek() { return api.recoverPeek ? api.recoverPeek() : Promise.resolve(null); },
    bar() {
      const el = $('rec');
      const t = $('recText');
      return { shown: !!el && !el.hidden, text: t ? t.textContent || '' : '' };
    },
    async arm() {
      await bootRecover();
      const el = $('rec');
      const t = $('recText');
      return { shown: !!el && !el.hidden, text: t ? t.textContent || '' : '' };
    },
    async restore() {
      /* 没 arm 过就先走一遍启动那条路：门禁不该靠「先调 arm 再调 restore」的次序假设，
         而用户那边这两步本来就是同一条链（启动读快照 → 点恢复）。 */
      if (!recPending) await bootRecover();
      return restoreRecover();
    },
    discard() { return dropRecover(); },
    interval() { return REC_INTERVAL; },
    timerOn() { return recTimer !== 0; }
  },
  /* 文件操作驱动（F2 ⑤ 门禁）。这里故意**不经过弹窗**：
     门禁要判的是「校验 + 落盘」这条真路径，弹窗只是它的一个调用方。
     点弹窗另有一条 sel 风格的用例（F2 改名走界面要等 ⑥ 的外部刷新一起做）。 */
  files: {
    rename(from: string, name: string) { return performRename(from, name); },
    /* 批量重命名（F2 补）。钩子不自己算名字 —— 它调的就是面板调的那两个函数
       （batchPlan / commitBatchRename），所以绿了等价于「用户在面板上按也对」。
       门禁要判的三件事：预览算得对、有一条不合法时整批拦住、提交后清单与 last 都换了。 */
    batchRename: {
      open(paths?: string[]) {
        const list = paths && paths.length ? paths : menuTargets(currentPath());
        const ok = openBatchRename(list);
        return { ok, count: brenameTargets.length, shown: !$('brename').hidden };
      },
      close() { closeBatchRename(); return !$('brename').hidden; },
      shown() { return !$('brename').hidden; },
      tpl(v?: string) {
        /* 探针/门禁直接给模板时，压过结构化字段（brnTplManual）；
           用户一动输入框就解除压制（见 bindInteractions 里 brnField 的绑定）。 */
        if (v != null) { brnTplManual = v; brnEl('brnTpl').value = v; renderBatchPreview(); }
        return brnEl('brnTpl').value;
      },
      nums(start?: number, pad?: number) {
        if (start != null) brnEl('brnStart').value = String(start);
        if (pad != null) brnEl('brnPad').value = String(pad);
        if (start != null || pad != null) renderBatchPreview();
        return brenameNumbers();
      },
      plan() {
        const p = batchPlan();
        return { blocked: p.blocked, ops: p.ops.map((o) => ({ ...o })) };
      },
      /** 面板上真实显示的行数 + 标红的行数：判「预览和算出来的是一回事」 */
      rows() {
        const list = $('brnList');
        return {
          total: list.querySelectorAll('.brnitem').length,
          bad: list.querySelectorAll('.brnitem.bad').length,
          err: $('brnErr').hidden ? '' : ($('brnErr').textContent || ''),
          okDisabled: ($('brnOk') as HTMLButtonElement).disabled,
          okLabel: $('brnOk').textContent || ''
        };
      },
      /* 按格填：读写一格。写的时候派发真实 input 事件 —— 直接改 brenameGiven 的话，
         「面板上的输入框有没有接上」这件事就测不到了（那正是最容易漏的一环）。 */
      cell(i: number, v?: string) {
        const inp = $('brnList').querySelector(`input.newname[data-i="${i}"]`) as HTMLInputElement | null;
        if (!inp) return '';
        if (v != null) {
          inp.value = v;
          inp.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return inp.value;
      },
      pinned() { return brenameGiven.filter((x) => x != null).length; },
      /** 这一行「最终会叫什么」：新名框空着就用 placeholder 里模板算出的名字。
       *  2026-12-05 R2 之后输入框默认是空的，直接读 value 只能读到 ''，
       *  判「预览对不对」会全绿（空对空）—— 所以要有一个读「显示值」的口子。 */
      cellShown(i: number) {
        const inp = $('brnList').querySelector(`input.newname[data-i="${i}"]`) as HTMLInputElement | null;
        if (!inp) return '';
        return inp.value || inp.placeholder || '';
      },
      commit() { return commitBatchRename(); },
      /** 上一次提交里主进程到底改了几张、失败的原因是什么（P1-75）。
       *  `commit()` 只回 true/false —— 主进程是「尽量做完」，改 1 张、失败 2 张也回 true，
       *  原因只印在 toast 上，门禁读不到。P1-75 复发三次都停在「磁盘只变了 1 张」这一层，
       *  分不清是被占着（EPERM/EBUSY）、还是路径没了（ENOENT）。这里把原始 errno 留下来。 */
      last() { return brenameLast; }
    },
    /* 批量旋转（P1-12 补）：open→angle→commit 是用户的三步。
       commit 会走一次确认框（原地覆盖是不可逆的），门禁要跟着点掉它 ——
       只测「跳过确认的路径」等于没测用户真正按的那条。 */
    rotateMany: {
      open(paths?: string[]): { ok: boolean; count: number; shown: boolean } {
        const list = paths && paths.length ? paths : menuTargets(currentPath());
        const ok = openBatchRotate(list);
        return { ok, count: brotTargets.length, shown: !$('brot').hidden };
      },
      close() { closeBatchRotate(); return !$('brot').hidden; },
      shown() { return !$('brot').hidden; },
      angle(v?: number) {
        if (v != null) { brotEl('brotAngle').value = String(v); renderBatchRotate(); }
        return Number(brotEl('brotAngle').value);
      },
      bg(v?: string) {
        if (v != null) { brotEl('brotBg').value = v; renderBatchRotate(); }
        return brotEl('brotBg').value;
      },
      rows() {
        const list = $('brotList');
        return {
          total: list.querySelectorAll('.brnitem').length,
          skip: list.querySelectorAll('.brnitem.bad').length,
          err: $('brotErr').hidden ? '' : ($('brotErr').textContent || ''),
          okDisabled: ($('brotOk') as HTMLButtonElement).disabled,
          okLabel: $('brotOk').textContent || ''
        };
      },
      commit() { return commitBatchRotate(); }
    },
    trash(paths: string[]) { return doTrash(paths); },
    /* copy / cut 都是「放进剪贴板」，真正落盘在 paste。
       门禁按用户的两步来调（先复制再粘贴），才能发现「复制没真拷」这类错。 */
    async copy(paths: string[], destDir: string) {
      await doCopyOrCut(paths, false);
      await doPaste(destDir);
      return { paths, destDir };
    },
    async cut(paths: string[], destDir: string) {
      await doCopyOrCut(paths, true);
      await doPaste(destDir);
      return { paths, destDir };
    },
    paste(destDir: string) { return doPaste(destDir); },
    clip() { return { paths: clip.paths.slice(), cut: clip.cut }; },
    /* R57 第 7 条：右键「移动到文件夹」测试入口；openFolder 用系统原生对话框，
       探针用 setOpenFolder 注入一个返回目标目录的替身并记录传入的 opts。 */
    movePick(paths: string[]) { return moveToPickedFolder(paths); },
    setOpenFolder(fn: ((opts: unknown) => Promise<string | null>) | null) { openFolderOverride = typeof fn === 'function' ? fn : null; },
    /* 弹窗三件套：门禁能像用户那样「开弹窗 → 填名字 → 回车」 */
    openRename(path: string) { void doRename(path); return !$('rename').hidden; },
    input(v: string) { ($('renameInput') as HTMLInputElement).value = v; },
    commit() { return commitRename(); },
    error() { return $('renameErr').hidden ? '' : $('renameErr').textContent || ''; },
    /* 传了 path 就是「右键点中了这一张」→ 文件菜单那一套（网格态下也照给：
       批量重命名/删除/复制剪切粘贴只在文件菜单里）。不传才是工作台空白处。 */
    menu(path?: string) {
      /* 横排图标组（R9 第 17 条）要摊平：门禁问的是「用户点得到哪些动作」，
         而 `{ row: [...] }` 在数据结构里是一条，在屏幕上却是三个按钮。
         不摊平的话门禁读到的是空 label，会以为「重命名/导出/删除 都不见了」。 */
      const out: string[] = [];
      for (const it of menuEntries(path || '', !!path)) {
        if ('row' in it) for (const r of it.row) out.push(r.label);
        else if ('label' in it) out.push(it.label);
        else out.push('');
      }
      return out;
    }
  },
  /* 多页 PDF（F10 补）：给显式 dest，跳过「另存为」对话框。
     为什么要这条：门禁不能点系统对话框（它不在渲染进程里），
     而这条要验的恰恰是「编码 → 套页 → 落盘」这整段，不是对话框。
     界面走的是同一个 runMultiPDF —— 钩子不另写一份合成逻辑。 */
  pdf: {
    multi(paths: string[], dest: string, quality?: number) { return runMultiPDF(paths, dest, quality); }
  },
  /** 诊断：删除/改名/刷新之后「清单、位图、两个视图各自的目录」是什么状态。
     空态红过之后补的 —— 当时只看到 n=1 与 0 格同时成立，判断不出是哪一处没清。 */
  diag(): { gridMode: boolean; dir: string; gridDir: string; files: string[]; idx: number; cur: string; lastPath: string; stateNull: boolean } {
    return {
      gridMode,
      dir: scanDirPath,
      gridDir: gridView.stat().dir || '',
      files: files.map((f) => baseOf(f.path)),
      idx,
      cur: cur ? `${cur.width}x${cur.height}` : '',
      lastPath: last ? last.path : '',
      stateNull: state() === null
    };
  },

  /* 裁剪驱动（F3 门禁）。
     故意不走真实鼠标：门禁要验的是「几何 + 文档替换 + 面板同步」，
     造 pointer 事件得先把设备坐标算对 —— 那等于在门禁里写第二份几何实现，
     而第二份几何正是 F3 要消灭的东西。真鼠标那条路由 ③ 的手柄用例覆盖。 */
  crop: {
    /* 有未导出的旋转时要先烘一次才有 crop 坐标系，所以这里是 async：
       门禁与探针都用 `await __pv.crop.open()`，返回值仍是 crop 状态。 */
    async open() { await pvOpen(() => openCrop()); return crop.state(); },
    close() { exitCrop(); return true; },
    state() { return crop.state(); },
    ratio(v: number) { crop.setRatio(v); return crop.state(); },
    preset(id: string) { crop.setPreset(id); return crop.state(); },
    shape(id: string) { crop.setShape(id as CropShape | 'poly'); return crop.state(); },
    /** 双击画面：矩形态进入任意形状；已是任意形状时打在边上 = 加一个顶点 */
    dblclick(x: number, y: number) { return crop.dblclick(x, y); },
    handles() { return crop.handles(); },
    down(x: number, y: number) { return crop.pointerDown(x, y); },
    move(x: number, y: number) { return crop.pointerMove(x, y); },
    up() { crop.pointerUp(); },
    upscale(on: boolean) { crop.setUpscale(on); return crop.state(); },
    sharpen(on: boolean) { crop.setSharpen(on); return crop.state(); },
    size(text: string) {
      const r = crop.setSize(text);
      return { ...r, state: crop.state() };
    },
    reset() { crop.reset(); return crop.state(); },
    nudge(key: string, shift?: boolean) { crop.nudge(key, !!shift); return crop.state(); },
    /** 框在设备像素里的位置：门禁据此取「框外一点」验暗化 */
    box() { return crop.deviceRect(); },
    async apply() {
      const t0 = performance.now();
      const ok = crop.apply();
      if (cropApplying) await cropApplying;
      const wallMs = Math.round(performance.now() - t0);
      return {
        ok,
        geometryMs: cropMs,
        wallMs,
        doc: { w: srcW, h: srcH },
        bmp: cur ? { w: cur.width, h: cur.height } : null,
        state: crop.state()
      };
    },
    undo() {
      const ok = undoGeo();
      return { ok, doc: { w: srcW, h: srcH } };
    }
  },

  /* 旋转驱动（F4 门禁）。input() 走数字框的真实提交路径：
     直接把 value 塞进去再 blur，和用户打完字点别处是同一条代码。 */
  rotate: {
    async open() { pvOpenSync(() => openRotate()); return rot.state(); },
    close() { exitRotate(); return true; },
    state() { return rot.state(); },
    angle(a: number) { return rot.setAngle(a); },
    input(text: string) {
      const el = document.getElementById('rotAngle') as HTMLInputElement | null;
      if (el) {
        el.value = text;
        el.dispatchEvent(new Event('blur'));
      }
      return { state: rot.state(), toast: (window.__pv.toast() || { text: '' }).text };
    },
    mirror(axis: 'h' | 'v') { return rot.toggleMirror(axis); },
    auto(on: boolean) { return rot.setAuto(on); },
    /** 辅助线：已撤（R2 旋转 6），留着当空操作，老调用不炸。 */
    guide(on?: boolean) { return rot.setGuide(on); },
    /** 「拉线」开关（R2 旋转 3/4）：默认关；开着才让 dragStart 接管拖动。 */
    lineOn(on?: boolean) { return rot.setLineOn(on); },
    bake() { return flushRotate(); },
    dragStart(sx: number, sy: number) { return rot.dragStart({ x: sx, y: sy }); },
    dragMove(sx: number, sy: number) { rot.dragMove({ x: sx, y: sy }); },
    dragEnd() { return rot.dragEnd(); },
    straighten(x1: number, y1: number, x2: number, y2: number) {
      return rot.setLine({ x: x1, y: y1 }, { x: x2, y: y2 });
    },
    crop(mode: 'out' | 'inset' | 'ratio', ratio: number | null = null) { return rot.setMode(mode, ratio); },
    bg(v: string) { return rot.setBg(v); },
    nudge(key: string, shift?: boolean) { return rot.nudge(key, !!shift); },
    reset() { return rot.reset(); },
    sizes() { return rot.sizes(); },
    async apply() {
      /* 「完成」不再烘像素：只收起面板、把角度留在状态里（见 rotate.ts apply 的注释）。
         返回的 doc 是**结果尺寸**（外接 / 内接），不是位图尺寸 —— 门禁判的是
         「用户会得到多大一张」，位图原地不动反而是现在要守住的不变量（baked:false）。 */
      const t0 = performance.now();
      const ok = rot.apply();
      const wallMs = Math.round(performance.now() - t0);
      const s = rot.state();
      return {
        ok, ms: wallMs, wallMs, baked: false,
        doc: { w: s ? s.final.w : srcW, h: s ? s.final.h : srcH },
        bmp: cur ? { w: cur.width, h: cur.height } : null,
        state: s
      };
    },
    undo() {
      const ok = undoGeo();
      return { ok, doc: { w: srcW, h: srcH } };
    },
    pixels() {
      if (!cur) return null;
      const S = 64;
      const c = document.createElement('canvas');
      c.width = S; c.height = S;
      const g = c.getContext('2d');
      if (!g) return null;
      /* 有未导出的旋转时，指纹必须反映**画面上看到的**（含变换），
         否则「连续 10×90°」判的就只是「位图没被碰过」，那是同义反复。
         变换路径与 paintInto 同一份实现 —— 指纹和预览不可能各画一套。 */
      const s = rot.state();
      const v = s && !s.identity ? fitView(s.final, { w: S, h: S }, 0) : null;
      if (s && v) {
        const out = s.final;
        const scale = v.scale;
        const cx = v.tx + (out.w * scale) / 2;
        const cy = v.ty + (out.h * scale) / 2;
        g.fillStyle = '#000';
        g.fillRect(0, 0, S, S);
        paintInto(g, cur, { w: srcW, h: srcH }, { angle: s.angle, mirror: s.mirror },
          { scale, cx, cy }, s.bg, !isRight(s.angle));
      } else {
        g.imageSmoothingEnabled = false;
        g.drawImage(cur, 0, 0, S, S);
      }
      const d = g.getImageData(0, 0, S, S).data;
      let h = 2166136261 >>> 0;
      for (let i = 0; i < d.length; i++) {
        h ^= d[i];
        h = Math.imul(h, 16777619) >>> 0;
      }
      c.width = 1; c.height = 1;
      return { w: cur.width, h: cur.height, hash: h.toString(16) };
    },
    async fps(ms = 600) {
      const s0 = rot.state();
      if (!s0) return null;
      const saved = s0.angle;
      let n = 0;
      const t0 = performance.now();
      await new Promise<void>((res) => {
        const tick = (): void => {
          n++;
          rot.setAngle(saved + (n % 40) * 0.5);
          if (performance.now() - t0 < ms) requestAnimationFrame(tick);
          else res();
        };
        requestAnimationFrame(tick);
      });
      const dt = performance.now() - t0;
      rot.setAngle(saved);
      return { frames: n, ms: Math.round(dt), fps: +(n / (dt / 1000)).toFixed(1) };
    }
  },
  /* 拉直的兼容入口（原 F5 拉平的门禁走这里）。
   *
   * 2026-12-04 拉平并进旋转之后，角度只有一个来源（rot），但门禁与探针里
   * 大量 `__pv.level.*` 调用还在用「开面板 → 拖线 → 完成」这套词。
   * 与其把几十处断言改写成 rotate 的方言，不如在这里保留同名的薄壳：
   * 它调用的是真正的 rot，不会再出现「第二份角度状态」。
   *
   * `axis()` 和 `auto()` 已经没有对应能力（水平/垂直切换与自动检测被撤掉），
   * 保留成空操作是为了让老调用不炸 —— 新断言不该再依赖它们。 */
  level: {
    async open() { pvOpenSync(() => openRotate()); return rot.state(); },
    close() { exitRotate(); return true; },
    state() { return rot.state(); },
    axis() { return rot.state(); },
    grid(on?: boolean) { return rot.setGuide(on); },
    dragStart(sx: number, sy: number) { return rot.dragStart({ x: sx, y: sy }); },
    dragMove(sx: number, sy: number) { rot.dragMove({ x: sx, y: sy }); },
    dragEnd() { return rot.dragEnd(); },
    angle(a: number) { return rot.setAngle(a); },
    input(text: string) {
      const el = document.getElementById('rotAngle') as HTMLInputElement | null;
      if (el) {
        el.value = text;
        el.dispatchEvent(new Event('blur'));
      }
      return { state: rot.state(), toast: (window.__pv.toast() || { text: '' }).text };
    },
    line(x1: number, y1: number, x2: number, y2: number) {
      return rot.setLine({ x: x1, y: y1 }, { x: x2, y: y2 });
    },
    nudge(key: string, shift?: boolean) { return rot.nudge(key, !!shift); },
    reset() { return rot.reset(); },
    async auto() { return rot.state(); },
    crop(mode: 'out' | 'inset' | 'ratio', ratio: number | null = null) { return rot.setMode(mode, ratio); },
    apply() {
      const ok = rot.apply();
      const rs = rot.state();
      return { ok, doc: rs ? { ...rs.final } : { w: srcW, h: srcH }, rot: rs };
    },
    cancel() { return rot.cancel(); },
    async fps(ms = 600) {
      const s0 = rot.state();
      if (!s0) return null;
      const saved = s0.angle;
      let n = 0;
      const t0 = performance.now();
      await new Promise<void>((res) => {
        const tick = (): void => {
          n++;
          const a = saved + ((n % 20) - 10) * 0.5;
          rot.setAngle(a);
          if (performance.now() - t0 < ms) requestAnimationFrame(tick);
          else res();
        };
        requestAnimationFrame(tick);
      });
      const dt = performance.now() - t0;
      rot.setAngle(saved);
      return { frames: n, ms: Math.round(dt), fps: +(n / (dt / 1000)).toFixed(1) };
    }
  },
  persp: {
    async open() { await pvOpen(() => openPersp()); return ps.state(); },
    close() { exitPersp(); return ps.state(); },
    state() { return ps.state(); },
    corner(i: number, x: number, y: number) { return ps.moveCorner(i, { x, y }); },
    quad(pts: Array<[number, number]>) {
      return ps.setQuad(pts.map(([x, y]) => ({ x, y })) as [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }, { x: number; y: number }]);
    },
    dragStart(sx: number, sy: number) { return ps.dragStart(sx, sy); },
    dragMove(sx: number, sy: number) { ps.dragMove(sx, sy); },
    dragEnd() { ps.dragEnd(); return ps.state(); },
    nudge(key: string, shift?: boolean) { return ps.nudge(key, !!shift); },
    reset() { return ps.reset(); },
    guide(on: boolean) { return ps.setGuide(!!on); },
    async apply() {
      const ok = await ps.commit();
      return { ok, doc: { w: srcW, h: srcH }, ops: docOps.map((o) => ({ ...o })) };
    },
    cancel() { return ps.cancel(); },
    fps(ms = 600) { return ps.fps(ms); },
    gl() { return ps.warper(); },
    screen(x: number, y: number) {
      /* 与 host.toScreen / createCrop.map 同一套系数：文档坐标要乘「位图/源图」比 */
      const k = cur && srcW ? (view.scale * cur.width) / srcW : view.scale;
      return { x: x * k + view.tx, y: y * k + view.ty };
    }
  },
  /* 调色驱动（F7 门禁）。这一组不是测试专用路径 —— 它调的就是面板按钮调的那几个函数，
     所以判据绿了等价于「用户点这个按钮也对」。 */
  tone: {
    async open() { await pvOpen(() => openTone()); return window.__pv.tone.state(); },
    close() { exitTone(); },
    state(): ToneState {
      return {
        active: !($('tn') as HTMLElement).hidden,
        on: toneOn(),
        preset: tonePreset,
        p: cloneTone(toneP),
        backend: toneGl.ok ? toneGl.kind : 'cpu',
        canUndo: toneUndoStack.length > 0,
        hasCv: !!toneCv,
        peek: tonePeek,
        picking: tonePicking,
        pick: tonePickLast ? { ...tonePickLast, at: [...tonePickLast.at] as [number, number], src: [...tonePickLast.src] as [number, number, number] } : null
      };
    },
    set(p: Partial<ToneParams>) {
      pushToneUndo();
      toneP = sanitizeTone({ ...toneP, ...p });
      tonePreset = matchPreset(toneP);
      afterToneChange();
      return window.__pv.tone.state();
    },
    /** 色阶：给完整或部分对象。返回**生效之后**的那一份（不合法时是默认值）——
     *  判据要能分辨「我设了」与「我设的值被拒了」。 */
    levels(p: Partial<Levels>) {
      pushToneUndo();
      const next = cloneTone(toneP);
      next.levels = { ...next.levels, ...p };
      toneP = sanitizeTone(next);
      tonePreset = matchPreset(toneP);
      afterToneChange();
      return { ...toneP.levels };
    },
    /** 曲线：给 ch 与点数组（不给点 = 只读）。返回生效之后的点。 */
    curve(ch: CurveCh, pts?: Array<{ x: number; y: number }>) {
      if (pts) {
        pushToneUndo();
        const next = cloneTone(toneP);
        next.curves[ch] = pts;
        toneP = sanitizeTone(next);
        tonePreset = matchPreset(toneP);
        afterToneChange();
      }
      return toneP.curves[ch].map((q) => ({ x: q.x, y: q.y }));
    },
    /** 当前 lut（768 项，已量化到 0..255）。判据用它判「某个输入值映射到哪」，
     *  不用在门禁里把 toneTables 的算式再抄一遍 —— 抄的那份会漂。 */
    table() { return Array.from(toneT.lut, (v) => Math.round(v * 255)); },
    /** 纯函数出口：门禁可以拿它验「曲线在某个 x 上的值」，与 UI 画的同一条曲线 */
    curveAt(ch: CurveCh, x: number) { return curveEval(toneP.curves[ch], x); },
    /** 当前页签（basic/levels/curve）与切换。判据主要用真鼠标点页签，
     *  这个口子只是让「现在在哪一栏」可读、并给不想发鼠标的检查用。 */
    pane(name?: TonePane) {
      if (name) setTonePane(name);
      return tonePane;
    },
    curvePx(ch: CurveCh, i: number) {
      const c = $('tnCv') as HTMLCanvasElement | null;
      const p = toneP.curves[ch][i];
      if (!c || !p) return null;
      const [x, y] = cvToPx(c.clientWidth || 224, c.clientHeight || 132, p);
      return { x, y };
    },
    preset(id: string) {
      pushToneUndo();
      const one = PRESETS.find((x) => x.id === id);
      toneP = id === 'auto' ? toneAutoParams() : { ...((one && one.p) || TONE0) };
      tonePreset = one ? id : 'none';
      afterToneChange();
      return window.__pv.tone.state();
    },
    reset() {
      pushToneUndo();
      toneP = cloneTone(TONE0);
      tonePreset = 'none';
      afterToneChange();
      return window.__pv.tone.state();
    },
    /* ---- 我的预设 / LUT（P1-26 A4）。与按钮调的是同一组函数 ---- */
    myPresets() {
      return {
        list: myPre.map((x) => ({ id: x.id, name: x.name, p: cloneTone(x.p) })),
        naming: preNaming, max: MY_PRESET_MAX, nameMax: MY_PRESET_NAME_MAX
      };
    },
    savePreset(name?: string) {
      return addMyPreset(name == null ? defaultPreName() : String(name));
    },
    applyMy(id: string) { applyMyPreset(id); return window.__pv.tone.state(); },
    delMy(id: string) { return delMyPreset(id); },
    /** LUT 文本（不写盘）。判据拿它逐格对账 —— 见 tools/gate.js 的 tonecv/lut-grid。
     *  返回 text 而不是数字数组：解析一次几十毫秒，比把 10 万个浮点塞过 JSON 便宜。 */
    lut(size?: number) {
      const text = cubeText(toneP, { size, title: 'probe' });
      return { size: size || CUBE_SIZE, text, lines: cubeLineCount(text) };
    },
    /** 写盘（对话框之后那一段）。门禁用它验白名单与「不写 BOM」，
     *  与面板按钮走的是同一个 writeToneLut —— 见那里的注释 */
    saveLut(dest: string, size?: number) { return writeToneLut(dest, size); },
    exportLut(size?: number) { return exportToneLut(size); },
    /** 批量会附带的那条 op（不给就是不带）。判据用它验「勾了真的进通道」——
     *  批量本身由 out/batch 那几条守（命名/撞车/写出），这里只管这一段接线。 */
    batchOp() {
      return batchToneOn() ? { kind: 'tone' as const, p: cloneTone(toneP) } : null;
    },
    /** 勾/取消「带上当前调色」。返回生效后的状态（面板上的勾也会跟着变） */
    batchWant(on?: boolean) {
      if (on !== undefined) batchToneWant = !!on;
      syncBatchTone();
      const c = $('exTone') as HTMLInputElement | null;
      return { want: batchToneWant, checked: !!c && c.checked, rowShown: !!($('exToneRow') as HTMLElement | null) && !($('exToneRow') as HTMLElement).hidden, on: toneOn() };
    },
    /** 真的跑一遍批量导出（与「批量…」按钮同一个函数），返回计数。
     *  判据要的是**写出来的文件**，不是"我以为会附带的 op" —— 那种自证没有意义。 */
    async batchRun() {
      /* 同 batch()：探针走旧语义，别被面板默认的「当前这张」拦住 */
      const lg: 'sel' | 'all' = gridMode && gridView.sel.state().set.length ? 'sel' : 'all';
      await exportBatch(lg);
      return lastBatch ? { ...lastBatch } : null;
    },
    undo() { return undoTone(); },
    hist() {
      const s = histOfToned();
      return { n: s.n, mean: s.mean, clipHigh: s.clipHigh, clipLow: s.clipLow, p1: s.p1, p99: s.p99 };
    },
    pixels(): string | null {
      const src = shown();
      if (!src) return null;
      const c = document.createElement('canvas');
      c.width = (src as HTMLCanvasElement).width;
      c.height = (src as HTMLCanvasElement).height;
      const g = c.getContext('2d');
      if (!g) return null;
      g.drawImage(src as CanvasImageSource, 0, 0);
      return c.toDataURL('image/png');
    },
    frameMs(n: number) {
      const cnt = Math.max(1, Math.min(120, Math.round(n) || 1));
      const base = toneP.brightness;
      const t0 = performance.now();
      for (let i = 0; i < cnt; i++) {
        /* 每次在**极小范围**内来回：量的是「改一次参数要多久」，
           不是「调到底要多久」。用 base±1 保证参数一直在动（缓存不会把它吃掉）。 */
        toneP = { ...toneP, brightness: base + (i % 2 ? 1 : -1) };
        refreshTone();
        draw(true);
      }
      toneP = { ...toneP, brightness: base };
      refreshTone();
      draw(false);
      return Math.round(((performance.now() - t0) / cnt) * 10) / 10;
    },
    backend() { return toneGl.ok ? toneGl.kind : 'cpu'; },
    peek(on: boolean) {
      tonePeek = !!on;
      draw(false);
      syncTonePanel();
    },
    pick() { startTonePick(); return { picking: tonePicking }; },
    unpick() { stopTonePick(); return { picking: tonePicking }; },
    pickAt(x: number, y: number) {
      tonePickAt(Math.round(x), Math.round(y));
      return window.__pv.tone.state();
    },
    /** 位图像素 → 画布**设备像素**。判据要用它把点击位置算成 CSS 坐标，
     *  否则就得在门禁里把 view 变换再抄一遍 —— 抄的那份一旦和产品漂移，
     *  测的就是门禁自己的算术了。 */
    screen(x: number, y: number) {
      /* 与 host.toScreen / createCrop.map 同一套系数：文档坐标要乘「位图/源图」比 */
      const k = cur && srcW ? (view.scale * cur.width) / srcW : view.scale;
      return { x: x * k + view.tx, y: y * k + view.ty };
    }
  },
  /* 细节层驱动（P1-26 第三轮）。调的就是面板滑杆调的那几个函数
     （setConv + afterToneChange），所以判据绿了等价于「用户拖这条滑杆也对」。 */
  conv: {
    state() {
      return {
        on: convOn(),
        p: cloneConv(convP),
        ms: convMs,
        /* 预览算的是哪张位图、多大 —— 判据要用它把「预览」和「导出」的尺寸关系说清 */
        size: convFor ? { w: convFor.width, h: convFor.height } : null,
        pane: tonePane,
        panel: !!($('tn') as HTMLElement | null) && !($('tn') as HTMLElement).hidden,
        canUndo: toneUndoStack.length > 0
      };
    },
    /** 设参数并**同步**算完（不等下一帧）。判据要的是"设完立刻读像素" */
    set(p: Partial<ConvParams>) {
      pushToneUndo();
      setConv(p);
      afterToneChange();
      return window.__pv.conv.state();
    },
    reset() {
      pushToneUndo();
      setConv(CONV0);
      afterToneChange();
      return window.__pv.conv.state();
    },
    /** 打开调色面板并切到「细节」页签（判据要点真滑杆时用） */
    async open() {
      await pvOpen(() => openTone());
      setTonePane('detail');
      syncTonePanel();
      return window.__pv.conv.state();
    },
    /** 导出链里现在会不会带 conv 这条 op（中性时不该带） */
    op() {
      return convOn() ? { kind: 'conv' as const, p: cloneConv(convP) } : null;
    },
    /** 纯函数出口：门禁可以拿一张自带的小图验「锐化真的让边缘更陡」，
     *  不必依赖夹具的尺寸。与产品走同一个 applyConv。 */
    probe(rgba: number[], w: number, h: number, p: Partial<ConvParams>) {
      const src = new Uint8ClampedArray(rgba);
      const r = applyConv(src, w, h, 4, sanitizeConv({ ...CONV0, ...p }));
      return { data: Array.from(r.data), passes: r.stat.passes };
    }
  },
  scan: {
    async open() {
      await pvOpen(() => openScan());
      if (scanCtl) { scanCtl.flush(); await scanCtl.settled(); }
      return window.__pv.scan.state();
    },
    close() { exitScan(); return window.__pv.scan.state(); },
    active() { return !!scanCtl && scanCtl.active(); },
    state(): {
      active: boolean; on: boolean; p: ScanParams | null; preset: string;
      stats: ScanStats | null; preview: { w: number; h: number } | null;
    } {
      const p = scanCtl ? scanCtl.p() : null;
      const cv = scanCtl ? scanCtl.preview() : null;
      return {
        active: !!scanCtl && scanCtl.active(),
        on: !!p,
        p: p ? { ...p } : null,
        preset: p ? matchScanPreset(p) : '',
        stats: scanCtl ? scanCtl.stats() : null,
        preview: cv ? { w: cv.width, h: cv.height } : null
      };
    },
    /** 设参数并等这一代预览落地（不等 120ms 去抖，但**要等 worker 回来**） */
    async set(p: Partial<ScanParams> | null) {
      if (!scanCtl) return window.__pv.scan.state();
      scanCtl.set(p);
      scanCtl.flush();
      await scanCtl.settled();
      return window.__pv.scan.state();
    },
    async preset(id: string) {
      if (scanCtl) { scanCtl.preset(id); scanCtl.flush(); await scanCtl.settled(); }
      return window.__pv.scan.state();
    },
    async reset() {
      if (scanCtl) { scanCtl.reset(); scanCtl.flush(); await scanCtl.settled(); }
      return window.__pv.scan.state();
    },
    /** 只等（不改参数）：给「已经 request 过、现在想读像素」的调用方用 */
    async settle(): Promise<boolean> {
      return scanCtl ? scanCtl.settled() : false;
    },
    cancel() { scanCtl?.cancelAll(); return window.__pv.scan.state(); },
    /** 当前画面（含扫描与调色）的 PNG data URL */
    pixels(): string | null {
      const src = shown();
      if (!src) return null;
      const c = document.createElement('canvas');
      c.width = src.width;
      c.height = src.height;
      const g = c.getContext('2d');
      if (!g) return null;
      g.drawImage(src as CanvasImageSource, 0, 0);
      return c.toDataURL('image/png');
    },
    /** 预览刷新一次要多久（flush → worker 回来 → 画到画布），量预算用 */
    async refreshMs(): Promise<number> {
      if (!scanCtl) return -1;
      const t0 = performance.now();
      scanCtl.flush();
      /* 以前这里靠「轮询 stats 变没变」猜完成 —— 参数改完 stats 恰好一样
         （比如只动 contrast）就会空等满 5×200ms 才返回，量出来的是超时不是刷新。
         现在有 settled() 了，等的是「这一代真的算完」。 */
      const ok = await scanCtl.settled();
      const ms = Math.round((performance.now() - t0) * 10) / 10;
      return ok ? ms : -ms;
    },
    /** 跑一次真导出（不弹对话框）。dest 由调用方给，用于门禁 */
    async exportTo(dest: string, _kind: 'image' | 'pdf'): Promise<ExportResult | null> {
      if (!last || !cur || !api.exportImage) return { ok: false, error: '没有打开的文档或导出通道' };
      if (!(await flushRotate())) return { ok: false, error: '旋转烘进预览失败' };
      const ops = opsForExport();
      if (!ops.length) return { ok: false, error: '没有需要导出的改动' };
      scanToken = 'sc-test-' + Date.now().toString(36);
      const token = scanToken;
      try {
        return await api.exportImage({
          src: last.path, dest, ops, expect: { w: srcW, h: srcH },
          bg: '#ffffff', quality: 92, token, pdfOrient: 'auto'
        });
      } finally {
        scanToken = '';
      }
    },
    cancelExport() { return cancelScanExport(); },
    /** OCR：返回识别状态（text / lines 数 / 可用性）。真引擎不可用时 error 会说明原因 */
    ocr() { return scanCtl ? scanCtl.ocr() : Promise.resolve(null); },
    ocrHelp() {
      return scanCtl ? scanCtl.ocrHelp() : { shown: false, text: '', btn: '' };
    },
    async reprobe() { if (scanCtl) await scanCtl.reprobe(); },
    fakeAvail(v) { if (scanCtl) scanCtl.fakeAvail(v); },
    ocrState() { return scanCtl ? scanCtl.ocrState() : null; },
    textBack() { return scanCtl ? scanCtl.textBack() : 0; },
    /** 把面板里的识别文本塞回去（测试用：不跑引擎也能验「放回图上」） */
    textBackWith(lines: Array<{ t: string; x: number; y: number; w: number; h: number }>, scale: number) {
      return ocrTextBack(lines, scale);
    },
    /** 扫描 op 是否在导出链里，以及它的位置（判「scan 在 tone 之前」） */
    ops(): string[] { return opsForExport().map((o) => o.kind); }
  },
  /* 导出（F10）驱动：设置 + 估算 + 直接写盘 + 批量。
     写盘那条与「另存为」共用 exportSaveTo，唯一的区别是路径来源。 */
  exportD: {
    async open() { await openExport(); return outStateNow(); },
    /* 第 9 条：探针要走的正是**用户那条路**（打开面板那一刻定对象、单张也给输出目录），
       而 openExport() 只是「把面板摊开」。这两个钩子让探针不必造假点击，
       也不会因为面板打开方式不同而量到另一套状态。 */
    openFor(only?: string[]) { openExportFor(only); return outStateNow(); },
    setDest(d: string) { exportDest = String(d || ''); exportCtl?.set({}); return exportDest; },
    setScope(s: OutScope) { exportCtl?.setScope(s); return outStateNow(); },
    scope() { return exportCtl ? exportCtl.scope() : null; },
    groups() { return exportCtl ? exportCtl.groups() : []; },
    /** 这次导出的名字计划（stem；null = 这一张按原名）。判据读它，不读 DOM 文本。 */
    stems() { return exportStems.slice(); },
    /** 多页 PDF 状态与页序（探针用；产品入口是面板上的「PDF 页序」） */
    pdfBatch() { return exportCtl ? exportCtl.isPdfBatch() : false; },
    multiPdf() { return exportCtl ? exportCtl.isMultiPDF() : false; },
    /** 这一批里最终是 PDF 的张数（其余走普通导出） */
    pdfCount() { return exportCtl ? exportCtl.pdfCount() : 0; },
    pdfOrder(o?: 'workbench' | 'name' | 'each') {
      if (exportCtl && o) exportCtl.setPdfOrder(o);
      return exportCtl ? exportCtl.pdfOrder() : null;
    },
    pdfName(v?: string) {
      if (v != null) {
        setPdfNameValue(v);
        exportCtl?.set({});
      }
      return pdfStemEffective();
    },
    close() { exitExport(); return outStateNow(); },
    state() { return outStateNow(); },
    async set(p) { if (exportCtl) await exportCtl.applyAndEstimate(p || {}); return outStateNow(); },
    save(dest) { return exportSaveTo(dest); },
    async batch() {
      /* 探针走「旧行为」：工作台有选中导选中，否则整目录 ——
         面板默认现在是「当前这张」，跟着它跑会让批量判据空转。 */
      const lg: 'sel' | 'all' = gridMode && gridView.sel.state().set.length ? 'sel' : 'all';
      /* `setDest` 设过的目录必须真的生效。原来这一行调用不带 dest，
         于是探针里「设了输出目录 → 批量」还是写回各自源目录。
         注意不能直接 `exportBatch(lg, exportDest, …)`：exportBatch 见到 destOverride 会走
         「面板路径」，对象取的是打开面板那一刻定下的 exportTargets（单张视图里只有 1 张）——
         而探针 batch 的对象契约是 scope 清单（sel/all）。所以在有 dest 时先把
         exportTargets 摆成这份 scope 清单（与面板分支同一个 10 张上限），再交给同一条路径。 */
      if (exportDest) {
        const src: unknown[] = lg === 'sel'
          ? gridView.sel.state().set.map((i) => gridView.file(i))
          : (gridMode ? gridView.all() : files);
        exportTargets = src
          .map((f) => String((f as { path?: unknown })?.path || f || ''))
          .filter(Boolean)
          .slice(0, 10);
        await exportBatch(undefined, exportDest, exportStems);
      } else {
        await exportBatch(lg, undefined, exportStems);
      }
      return { ...lastBatch };
    },
    /** 上次批量的并发读数（门禁读它，不读 DOM）：并发度 / 同时在飞的最大张数 / 逐张耗时 */
    info() { return { ...batchStat }; },
    /** 改并发度（只给探针量「串行 vs 2 路」用；0=回到默认。产品 UI 不调） */
    conc(n) { batchConcOverride = Math.max(0, Math.min(8, Number(n) || 0)); return batchConcOverride; },
    ops() { return opsForExport().map((o) => o.kind); }
  },
  /* 抠图（F9）驱动。坐标是**图像像素**：门禁不用换算 view，也就不会因为
     「视图被缩到 25%」量出两套数。要模拟真指针时另有 screen() 那条路。 */
  matte: {
    async open() { await pvOpen(() => openMatte()); syncMattePanel(); return matteStateNow(); },
    close() { exitMatte(); return matteStateNow(); },
    state() { return matteStateNow(); },
    set(o) {
      const c = matteCtl;
      if (!c || !o) return matteStateNow();
      if (o.tool) c.setTool(o.tool as MatteTool);
      /* 两组分开设（R2 抠图 3/4）：sel 只动选区工具，act 只动动作。
         sel='none'（或 null）表示回到自由涂抹。 */
      if (o.sel !== undefined) c.setTool(o.sel === 'none' || o.sel === null ? null : (o.sel as MatteTool));
      if (o.act) c.setTool(o.act as MatteTool);
      if (typeof o.radius === 'number') c.setRadius(o.radius);
      if (typeof o.tol === 'number') c.setTolerance(o.tol);
      if (typeof o.feather === 'number') c.setFeather(o.feather);
      if (typeof o.bg === 'string') {
        const v = o.bg;
        if (v === 'transparent') c.setBg({ kind: 'transparent' });
        else if (v === 'white') c.setBg({ kind: 'solid', color: [255, 255, 255] });
        else if (v === 'black') c.setBg({ kind: 'solid', color: [0, 0, 0] });
        else c.setBg({ kind: 'solid', color: mtHexRgb(v) });
      }
      syncMattePanel();
      return matteStateNow();
    },
    stroke(pts, mode) {
      matteCtl?.strokePath((pts || []).map((q) => ({ x: q[0], y: q[1] })), mode);
      syncMattePanel();
      return matteStateNow();
    },
    /* 图像坐标 → 屏幕坐标（view 的逆变换），再交给真实入口。
       用图像坐标是因为门禁不该知道视图缩放了多少 —— 那是界面状态，不是被测的东西。 */
    drag(pts) {
      const c = matteCtl;
      const list = (pts || []).filter((q) => Array.isArray(q) && q.length >= 2);
      if (!c || !list.length) return matteStateNow();
      const k = view.scale || 1;
      c.down(list[0][0] * k + view.tx, list[0][1] * k + view.ty, false);
      for (let i = 1; i < list.length; i++) c.move(list[i][0] * k + view.tx, list[i][1] * k + view.ty);
      c.up();
      syncMattePanel();
      return matteStateNow();
    },
    wand(x, y, invert) {
      matteCtl?.wandAt({ x, y }, invert);
      syncMattePanel();
      return matteStateNow();
    },
    lasso(pts, mode) {
      matteCtl?.lassoPath((pts || []).map((q) => ({ x: q[0], y: q[1] })), mode);
      syncMattePanel();
      return matteStateNow();
    },
    /* 点选套索：`drag([[x,y]])` = 一次「按下即抬起」= 点一个点（走的是真实指针那条路）。 */
    lassoPending() {
      return matteCtl ? matteCtl.lassoPending() : 0;
    },
    lassoClose() {
      const ok = matteCtl ? matteCtl.lassoClose() : false;
      syncMattePanel();
      updateStatus();
      return ok;
    },
    invert() { matteCtl?.invert(); syncMattePanel(); return matteStateNow(); },
    reset() { matteCtl?.reset(); syncMattePanel(); return matteStateNow(); },
    /* 走的是与按钮同一个 matteCtl.undo()，只是不伪造点击 —— 按钮的 disabled 状态
       由 syncMattePanel 从 hist() 推出来，判据读 state().undo 就够了。 */
    undo() { matteCtl?.undo(); syncMattePanel(); updateStatus(); return matteStateNow(); },
    redo() { matteCtl?.redo(); syncMattePanel(); updateStatus(); return matteStateNow(); },
    /* 「取消」那条路：**点界面上那颗按钮**，不直接调 discard()。
       不造假点击的原则是为了让判据走用户同一条路 —— 第一版的 bug 恰恰是
       「两个按钮接了同一个函数」，直调 discard() 的判据永远看不见那种错。 */
    cancel() {
      const b = $('mtCancel') as HTMLElement | null;
      if (b) b.click();
      else matteCtl?.discard();
      syncMattePanel();
      draw(false);
      updateStatus();
      return matteStateNow();
    },
    preview() {
      const cv2 = matteCtl ? matteCtl.preview() : null;
      return cv2 ? cv2.toDataURL('image/png') : null;
    },
    save(dest) { return saveDocTo(dest); },
    ops() { return opsForExport().map((o) => o.kind); }
  },
  /* ---- AI 抠图（P1-30②） ----
   * 不造假点击：status 直接问主进程，ui 读的是**按钮的 hidden 属性**（不是我们自己记的标志），
   * run 调的就是那颗按钮背后的同一个函数。这样「按钮藏了但代码还能跑」和
   * 「代码坏了但按钮还在」两种错都藏不住。 */
  ai: {
    async status() { await aiRefresh(); return aiState as AiStatus; },
    ui() {
      const el = $('mtAiMsg');
      return {
        /* 「有没有 AI 入口」= 可见且可用。只说可见会把「禁用态的占位按钮」算成可用，
           ai/fallback 那条判据就永远绿了。 */
        ai: (() => { const b = $('mtAi') as HTMLButtonElement | null; return !!b && !b.hidden && !b.disabled; })(),
        download: !!($('mtAiDl') as HTMLElement | null)?.hidden === false,
        open: !!($('mtAiOpen') as HTMLElement | null)?.hidden === false,
        msg: el ? el.textContent || '' : '',
        msgWarn: el ? el.classList.contains('warn') : false
      };
    },
    async download() {
      const r = await (window.api.aiDownload ? window.api.aiDownload() : Promise.resolve({ ok: false, kind: 'no-bridge', err: '桥接缺失' }));
      await aiRefresh();
      return r;
    },
    cancel() { return window.api.aiCancel ? window.api.aiCancel() : Promise.resolve({ ok: false }); },
    async run() {
      const sz = matteCtl ? matteCtl.sizes() : null;
      if (!sz) return { ok: false, err: 'panel-closed' };
      const r = await aiDoMatte();
      return r.ok ? { ok: true, ms: r.ms, coverage: r.coverage, ridge: r.ridge, mask: { w: sz.mw, h: sz.mh } } : r;
    }
  },
  /* 工程文件（P1-22 第三轮）。判据用它走「存 → 关 → 开 → 导出」这条链，
     除了"不点原生对话框"以外全是产品同一条路径。 */
  proj: {
    text() { return projText(); },
    save(dest?: string) { return saveProj(dest); },
    open(path?: string) { return openProj(path); },
    parse(raw: unknown) {
      const r = sanitizeProj(raw);
      return r.ok ? { ok: true } : { ok: false, error: r.error };
    }
  },
  /* 标注驱动（F6 门禁）。坐标一律**文档像素**（全分辨率），门禁不用自己换算 view：
     界面上拖 20 个屏幕像素，缩到 25% 时文档里是 80px —— 判据要判的是后者。
     需要模拟真实指针时用 screen() 换一次。 */
  annot: {
    async open() { await pvOpen(() => openAnnot()); return an.state(); },
    close() { exitAnnot(); return an.state(); },
    state() { return an.state(); },
    tool(k: string) {
      anEditKind = k as AnnoKind;
      an.setTool(k as AnnoKind);
      syncAnnotPanel();
      return an.state();
    },
    style(patch: { color?: string; width?: number; alpha?: number; fill?: boolean }) {
      const st = an.state();
      an.setStyle(patch, st.selCount > 1 ? (anEditKind || st.selKind || st.tool) : undefined);
      syncAnnotPanel();
      return an.state();
    },
    styleKind(patch: { color?: string; width?: number; alpha?: number; fill?: boolean }, kind: string) {
      an.setStyle(patch, kind as AnnoKind);
      syncAnnotPanel();
      return an.state();
    },
    selectAll() {
      const ok = an.selectAll();
      syncAnnotPanel();
      return { ok, state: an.state() };
    },
    textStyleKind(patch: { px?: number; align?: 'left' | 'center' | 'right'; maxW?: number; bg?: string; stroke?: string; strokeW?: number; font?: string; lhMul?: number; ls?: number }, kind: string) {
      an.setTextStyle(patch, kind as AnnoKind);
      syncAnnotPanel();
      return an.state();
    },
    /** 新建一个图元（文档坐标）。返回它在场景里的下标 */
    add(kind: string, x1: number, y1: number, x2: number, y2: number) {
      return an.addRaw(kind as AnnoKind, { x: x1, y: y1 }, { x: x2, y: y2 });
    },
    select(i: number) { an.select(i); return an.state(); },
    move(dx: number, dy: number) { return an.nudge(dx, dy); },
    /** 拖手柄改大小：把指定手柄挪到文档坐标 (x,y) */
    resize(h: string, x: number, y: number) {
      const s = an.state();
      if (s.sel < 0) return false;
      const it = an.items()[s.sel];
      if (!it) return false;
      if (it.kind === 'line' || it.kind === 'arrow') {
        const which = h === 'a' ? 'a' : 'b';
        const before = an.items().map((x) => JSON.parse(JSON.stringify(x)));
        setEndpoint(it, which, { x, y });
        an.commitSnapshot(before);
        return true;
      }
      const before = an.items().map((x) => JSON.parse(JSON.stringify(x)));
      if (it.kind === 'pen') resizePen(it as PenItem, h as never, { x, y });
      else if (it.kind === 'text' || it.kind === 'mosaic') return false;
      else resizeTo(it as BoxItem, h as never, { x, y });
      an.commitSnapshot(before);
      return true;
    },
    /* ---- 第二轮新增：画笔 / 文字 / 马赛克 / 高亮 ---- */
    /**
     * 造一条文字并加进场景。**走产品同一条排版路径**（an.makeText → layoutText → 真实
     * canvas 度量），不是判据自己另算一份 —— 否则「预览三行、导出四行」这种错
     * 判据永远抓不到，因为它根本没经过出问题的那段代码。
     */
    text(text: string, x: number, y: number, opts?: { px?: number; align?: string; maxW?: number; bg?: string; stroke?: string; strokeW?: number; seg?: TextSeg[] }) {
      if (opts) {
        an.setTextStyle({
          px: opts.px,
          align: opts.align as never,
          maxW: opts.maxW,
          bg: opts.bg,
          stroke: opts.stroke,
          strokeW: opts.strokeW
        });
      }
      /* seg（富文本，P1-22 第三轮）直接交给排版 —— 与面板上「加粗/换色」提交后
         走的是同一个 makeText，所以判据看到的分段就是用户会看到的那一份 */
      const it = an.makeText(text, { x, y }, opts && opts.seg);
      an.add(it);
      return an.state().sel;
    },
    textStyle(patch: { px?: number; align?: string; maxW?: number; bg?: string; stroke?: string; strokeW?: number }) {
      an.setTextStyle({ ...patch, align: patch.align as never });
      /* 面板上的滑杆改完都会 restyleEditor；探针/门禁直接调这个入口时也要走同一条路，
         否则「编辑中的框不跟字号变」在探针里永远查不出来（P5）。 */
      restyleEditor();
      return an.state();
    },
    /** 改一条已有文字的内容（提交路径，含重排与历史） */
    textCommit(i: number, text: string, seg?: TextSeg[]) {
      const it = an.items()[i];
      if (!it || it.kind !== 'text') return false;
      const out = an.commitText(it as TextItem, text, seg);
      const after = an.items()[i];
      return out && !!after;
    },
    /** 读一条文字的分段（每行每段的文字、行内 x、字重、颜色）与 seg 本体 */
    textSeg(i: number) {
      const it = an.items()[i];
      if (!it || it.kind !== 'text') return null;
      const t = it as TextItem;
      return {
        seg: t.seg ? t.seg.map((x) => ({ ...x })) : null,
        spans: t.spans ? t.spans.map((row) => row.map((x) => ({ ...x }))) : null,
        lines: t.lines.slice(),
        lineW: t.lineW.slice(),
        lw: t.lw
      };
    },
    /** 读断行结果：判据用它验「折行在指定宽度处发生」与「行数两边一致」 */
    textLines(i: number) {
      const it = an.items()[i];
      return it && it.kind === 'text' ? (it as TextItem).lines.slice() : null;
    },
    /* ---- 第三轮：层级 / 复制（P1-22） ---- */
    /** 层级：返回是否真的动了（到顶/到底返回 false，且不留历史） */
    z(op: 'front' | 'back' | 'up' | 'down') { return an.zOp(op); },
    /** 文档坐标 → **视口 CSS 坐标**（真鼠标判据用）。
     *  与下面那个 screen() 的区别：那个给的是画布设备像素（画布内部坐标），
     *  这个给的是 dispatchMouseEvent 要的坐标。两者差一个 rect 原点与 dpr ——
     *  混用一次就是「点在图上、其实点在面板上」，且看起来像产品没响应。 */
    screenCss(x: number, y: number) {
      const r = cv.getBoundingClientRect();
      const d = dpr();
      /* k 必须与绘制用的一致（见 createAnnot 的 view()）：view.scale 是「设备像素 / 位图像素」，
         而预览位图是等比缩小的文档。直接拿 scale 乘文档坐标，48MP 图（位图 1925 / 文档 8000）
         会把点算到 4 倍开外 —— 小图上 k == scale，所以只有大图会露。 */
      const k = cur && srcW ? (view.scale * cur.width) / srcW : view.scale;
      return { x: r.left + (x * k + view.tx) / d, y: r.top + (y * k + view.ty) / d };
    },
    /** 成组/解组/对齐辅助线（P1-22 第二轮 → R2-D7 去吸附） */
    group() { return an.group(); },
    ungroup() { return an.ungroup(); },
    /** 对齐辅助线诊断：返回上一次拖动时亮起的线（文档坐标）与阈值。
     *  位置**不会**被改 —— 判据判的是「线亮没亮」，不是「吸住没有」。 */
    guides() { return an.guides(); },
    /** 实际被选中的下标（含整组）。判据用它分辨「选中了 1 个」与「选中了一组」 */
    selIdx() { return an.selIdx(); },
    /** 画出来的顺序（id 列表，末尾在最上面）。判「置顶真的改了顺序」用它 */
    order() { return an.items().map((it) => it.id); },
    copy() { return an.copySel(); },
    cut() { return an.cut(); },
    paste(x?: number, y?: number) {
      return an.paste(x === undefined || y === undefined ? undefined : { x, y });
    },
    dup() { return an.duplicate(); },
    hasClip() { return an.hasClip(); },
    /** 造一条画笔（点集，文档坐标） */
    pen(pts: Array<[number, number]>) {
      const st = an.state().style;
      an.add({
        id: 'pen' + Date.now().toString(36),
        kind: 'pen',
        style: { ...st },
        pts: pts.map(([x, y]) => ({ x, y }))
      });
      return an.state().sel;
    },
    rotate(deg: number) { return an.rotateSel(deg); },
    del() { return an.removeSel(); },
    clear() { return an.clear(); },
    undo() { return an.undo(); },
    redo() { return an.redo(); },
    items() { return an.scene(); },
    /** 场景 → SVG（和导出走同一个 toSvg）。门禁拿它和导出的像素比形状 */
    svg() { return toSvg(an.items(), { w: srcW, h: srcH }); },
    hit(x: number, y: number) { return an.hit(x, y); },
    /** 选中对象的手柄位置（文档坐标），门禁据此验「8 个手柄在旋转后的框上」 */
    handles() { return an.state().sel >= 0 ? handlesOf(an.items()[an.state().sel]) : []; },
    screen(x: number, y: number) {
      /* 与绘制同一份换算（同 screenCss 的注释）：小图上 k == scale，大图上差一个降采样比 */
      const k = cur && srcW ? (view.scale * cur.width) / srcW : view.scale;
      return { x: x * k + view.tx, y: y * k + view.ty };
    },
    /* 强迫重画一帧并返回耗时。量的是真实 draw() 路径（底图 + 标注层 + 选区），
       不是单独跑一遍 toSvg —— 预算判据关心的是「拖的时候一帧多久」。

       关键在末尾那次 getImageData：Canvas2D 的绘制调用是**入队**，光量
       draw() 返回时间只会得到 0.2ms 这种假数（光栅化还没发生）。
       读一个像素会强制把待提交的绘制全部落盘，这才是用户等的那段。
       取 3 次中位数，避开首帧的纹理上传。 */
    redrawMs() {
      const t: number[] = [];
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        draw();
        ctx.getImageData(0, 0, 1, 1);
        t.push(performance.now() - t0);
      }
      t.sort((a, b) => a - b);
      return Math.round(t[1] * 10) / 10;
    }
  },
  filmStat() {    const rail = $('filmRail');
    const box = $('film');
    const cells = Array.from(rail.children).filter((c) => (c as HTMLElement).classList.contains('cell'));
    /* visible：真正在视口里的格子数。overscan 那几格在视口外，
       IntersectionObserver（rootMargin 160px）不会触发，等它们加载是等不到的 ——
       门禁判「首屏缩略图齐了」必须用这个数，不是渲染窗口大小。 */
    const vw = box.clientWidth || 0;
    const left = box.scrollLeft || 0;
    const vStart = Math.floor(left / CELL_STEP);
    const vEnd = Math.min(files.length, Math.ceil((left + vw) / CELL_STEP));
    return {
      n: files.length, idx, start: filmStart, end: filmEnd,
      nodes: cells.length, hidden: isHidden(box),
      imgs: rail.querySelectorAll('img').length,
      bad: rail.querySelectorAll('.cell.bad').length,
      visible: Math.max(0, vEnd - vStart),
      scanAt: filmScanAt, buildAt: filmBuildAt, thumbAt: filmThumbAt,
      firstThumbAt: filmFirstThumbAt,
      thumbTimes: thumbTimes.slice(-40)
    };
  },
  pan,
  setView,
  editProbe,
  rAFProbe,
  drawProbe,
  enterEdit,
  exitEdit,
  close,
  toggleFs,
  fsState: () => ({ on: fsOn, bodyClass: document.body.classList.contains('fs') }),
  /** 右键菜单：不派发鼠标事件也能验内容（位置/项/勾选/可用性），见 menuState 注释 */
  menu(x = 200, y = 160, path?: string) { return openMenuAt(x, y, path); },
  menuState,
  menuPick,
  closeMenu,
  props: propsState,
  setTheme,
  theme: () => normTheme(document.documentElement.dataset.theme),
  /**
   * 取「图像矩形」四角向内 inset 设备像素的颜色。
   *
   * 为什么不能在门禁里直接读 canvas：图像矩形的位置由 fit/zoom 状态决定
   * （view.tx/ty/scale），外部算一份就是第二份几何实现，迟早和产品走偏。
   *
   * 用途：格式覆盖与 EXIF 八向。夹具四角是四种纯色，
   * 所以一次取色同时证明「解码成功」「宽高没搞反」「方向转正了」——
   * 只看「没报错」的话，镜像那两向（5/7）画反了也照样绿。
   */
  cornerProbe(inset = 6) {
    if (!cur) return null;
    const k = view.scale;
    const dx = Math.round(view.tx);
    const dy = Math.round(view.ty);
    const dw = Math.round(cur.width * k);
    const dh = Math.round(cur.height * k);
    const s = Math.max(1, Math.min(inset, Math.floor(Math.min(dw, dh) / 4)));
    const pick = (x: number, y: number) => {
      const cx = Math.min(cv.width - 1, Math.max(0, Math.round(x)));
      const cy = Math.min(cv.height - 1, Math.max(0, Math.round(y)));
      const d = ctx.getImageData(cx, cy, 1, 1).data;
      return [d[0], d[1], d[2], d[3]];
    };
    /* 有未导出的旋转时，四角不在 view 的矩形上 —— 画面由 rot.draw() 用
       fitView(结果尺寸) 单独摆位。取样点必须跟它算同一套几何：
       把文档四角按 quad() 投到画布，再朝图心内缩 inset 像素。 */
    const rs = rot.state();
    const rv = rs && !rs.identity && !rs.auto ? fitView(rs.final, { w: cv.width, h: cv.height }, 22) : null;
    if (rs && rv) {
      const out = rs.final;
      const v = rv;
      const q = quad({ w: srcW, h: srcH }, rs.angle)
        .map((p) => ({ x: p.x * v.scale + v.tx, y: p.y * v.scale + v.ty }));
      const cx = (q[0].x + q[2].x) / 2;
      const cy = (q[0].y + q[2].y) / 2;
      const inward = (p: { x: number; y: number }) => {
        const dxp = cx - p.x;
        const dyp = cy - p.y;
        const len = Math.hypot(dxp, dyp) || 1;
        const t = Math.min(s / len, 0.45);
        return { x: p.x + dxp * t, y: p.y + dyp * t, px: pick(p.x + dxp * t, p.y + dyp * t) };
      };
      /* 四个取样点按**画布位置**命名，而不是按「原图第几个角」：
         门禁判的是「左上角现在是什么颜色」，转 90° 之后原图 TL 跑到画布右上去了。
         用 x+y / x−y 定象限，45° 那种四角重合的情况本来就不走这里（auto/任意角由 canvasPixel 判）。 */
      const pts = q.map(inward);
      const bySum = [...pts].sort((a, b) => (a.x + a.y) - (b.x + b.y));
      const byDif = [...pts].sort((a, b) => (a.x - a.y) - (b.x - b.y));
      return {
        srcW, srcH, bmpW: cur.width, bmpH: cur.height,
        dw: Math.round(out.w * v.scale), dh: Math.round(out.h * v.scale), inset: s,
        TL: bySum[0].px, BR: bySum[3].px,
        TR: byDif[3].px, BL: byDif[0].px
      };
    }
    return {
      srcW, srcH, bmpW: cur.width, bmpH: cur.height, dw, dh, inset: s,
      TL: pick(dx + s, dy + s),
      TR: pick(dx + dw - 1 - s, dy + s),
      BL: pick(dx + s, dy + dh - 1 - s),
      BR: pick(dx + dw - 1 - s, dy + dh - 1 - s)
    };
  },
  openDirAt,
  dropPaths: handlePaths,
  /** 提示条当前内容与可见性。门禁靠它判「拖了不支持的文件有没有明确告知」——
   *  只判 phase 文字不够：那行小字在状态栏最左边，用户实际看不到。 */
  toast(): { text: string; shown: boolean } | null {
    const el = document.getElementById('toast');
    if (!el) return null;
    return { text: el.textContent || '', shown: el.classList.contains('show') };
  },
  canvasPixel(x: number, y: number) {
    if (!cur) return null;
    const cx = Math.min(cv.width - 1, Math.max(0, Math.round(x)));
    const cy = Math.min(cv.height - 1, Math.max(0, Math.round(y)));
    const d = ctx.getImageData(cx, cy, 1, 1).data;
    return [d[0], d[1], d[2], d[3]];
  },
  async open(path: string, opts?: { maxEdge?: number; why?: string }) {
    const t = await open(path, { ...opts, why: (opts && opts.why) || 'gate' });
    timings.push(t);
    return t;
  },
  /* 三个「打开」入口的真实落点（对话框之后的那一段）。
     探针不可能点系统对话框，但可以走这条 —— 它和用户点完对话框走的是同一个函数。 */
  async openImageAt(p: string) { return openPickedImage(p); },
  async openFolderAt(p: string) { return openDirAt(p); },
  async openPaths(paths: string[], from: 'drop' | 'open' = 'open') {
    return handlePaths(paths, { from });
  }
};

void boot();
