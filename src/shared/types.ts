/**
 * 领域类型契约（单一来源）
 *
 * 规则：
 *  - 这里只放「跨进程 / 跨模块」共用的类型，不放实现。
 *  - 任何模块新增跨边界数据结构，先加到这里，再加实现。
 *  - 禁止在这里 import 任何运行时依赖（只能 import type）。
 */

export type Size = { w: number; h: number };

/**
 * 「当前预览像素」的两种形态。
 *
 * F7 之前只有 `ImageBitmap`（解码结果）。调色之后多了一种：调过色的预览画布
 * （WebGL 一次 draw 的产物，见 renderer/tone-gl.ts）—— 它没有 ImageBitmap 的
 * 生命周期，但同样是可画、可采样、有 width/height 的位图容器。
 *
 * 所以凡是「拿当前画面去画 / 去采样」的地方（上屏、旋转/拉平/透视预览、
 * 马赛克取样、标注的 base）都收这一个类型，而不是 ImageBitmap。
 * 不收的话，调完色再进旋转，预览画的是**没调色的那张** —— 一进一出颜色跳变。
 */
export type BitmapSrc = ImageBitmap | HTMLCanvasElement;

/** 裁剪/几何矩形，单位=像素，相对文档左上角 */
export type Rect = { x: number; y: number; w: number; h: number };

/**
 * OCR 结果（F8）。
 *
 * 放在 shared/types 而不是渲染层：主进程的 handler、preload 的窄接口、渲染层的面板
 * 三边都要说同一个东西。`lines[].x/y/w/h` 是**送去识别的那张图**上的像素框，
 * 换算回文档坐标是渲染层的事（scale = 文档宽 / 输入宽）——
 * 主进程不知道文档尺寸，也不该知道。
 */
export interface OcrResult {
  ok: boolean;
  lang?: string;
  text?: string;
  lines?: Array<{ t: string; x: number; y: number; w: number; h: number }>;
  words?: Array<{ t: string; x: number; y: number; w: number; h: number }>;
  error?: string;
  langs?: string;
}

/** 本地离线 OCR 组件状态。和 AI 组件一样，只有四验全过才给用。 */
export interface OcrModelFileStatus {
  name: string;
  ok: boolean;
  why: string;
  bytes: number;
  want: number;
}

export interface OcrModelStatus {
  ready: boolean;
  version: number;
  dir: string;
  totalBytes: number;
  files: OcrModelFileStatus[];
  missing: string[];
  broken: string[];
  why?: string;
}

export interface OcrModelProgress {
  phase: string;
  name: string;
  idx: number;
  count: number;
  src?: string;
  got: number;
  total: number;
  err?: string;
}
