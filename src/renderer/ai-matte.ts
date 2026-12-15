/**
 * AI 抠图（P1-30② /）—— 只做三件事：问状态、把一张图算成蒙版、失败后释放进程
 *
 * 三条边界：
 *
 * 1. **不自己下载**。组件从哪来、校验怎么过，全在主进程（`src/main/ai-models.cjs`）；
 *    渲染层只看见「就位 / 不就位」。
 *
 * 2. **不加载 ONNX Runtime**。 起 512×512 的预处理和蒙版回拉留在这里，
 *    真正的 `sess.run` 在 Electron utilityProcess（`src/main/ai-worker.cjs`）里跑。
 *    原因：BiRefNet 的 wasm 会话常驻约 2.3GB，挂在 DOM 进程里会把主窗口一起拖重；
 *    utility 进程空闲 30 秒退出，OS 必然回收。
 *
 * 3. **只产蒙版，不改文档**。返回的是编辑分辨率上的 Uint8ClampedArray（255 = 保留），
 *    由调用方交给 matteCtl.adopt()。所以「AI 抠完还能用笔改」是免费的 ——
 *    它和手画出来的蒙版在内存里是同一种东西，没有第二条合成路径。
 *
 * 为什么固定 512×512 再拉回来：BiRefNet-lite-512 的导出是静态 shape，只能是 512。
 * 按官方 preprocessor_config 直接拉伸到 512×512、RGB、ImageNet 归一化；
 * 蒙版再按同一几何拉回原比例，形变是**可逆**的。
 */
'use strict';

export interface AiFileState {
  name: string;
  ok: boolean;
  why: string;
  bytes: number;
  want: number;
}

export interface AiStatus {
  ready: boolean;
  dir: string;
  totalBytes: number;
  files: AiFileState[];
  missing: string[];
  broken: string[];
  /** 主进程没装好组件模块 / 拿不到状态时的原因 */
  why?: string;
  /** AI 推理进程的当前状态（没起过就是 null） */
  proc?: {
    alive: boolean;
    ready: boolean;
    pid: number;
    busy: boolean;
    calls: number;
    lastMs: number;
    lastError: string;
    idleMs: number;
    model: string;
    lastExit: unknown;
    stderrTail: string;
  } | null;
}

export interface AiInferResult {
  ok: boolean;
  alpha?: Float32Array;
  ms?: number;
  pid?: number;
  rssMb?: number;
  threads?: number;
  err?: string;
}

interface AiApi {
  aiStatus(): Promise<AiStatus>;
  aiDownload(): Promise<{ ok: boolean; kind?: string; err?: string; done?: string[] }>;
  aiCancel(): Promise<{ ok: boolean }>;
  aiFolder(): Promise<{ ok: boolean; err?: string; dir?: string }>;
  aiClear(): Promise<{ ok?: boolean; removed?: string[] }>;
  onAiProgress(cb: (p: AiProgress) => void): () => void;
  /** 把 512×512 RGBA 交给 utilityProcess，收回 sigmoid 后的 alpha */
  aiInfer(px: Uint8ClampedArray): Promise<AiInferResult>;
  /** 用户报错 / 主动释放时结束推理进程 */
  aiRelease(): Promise<{ ok: boolean; already?: boolean; ms?: number; graceful?: boolean; killed?: boolean; reason?: string }>;
}

export interface AiProgress {
  phase: 'start' | 'bytes' | 'retry' | 'resume';
  name: string;
  idx: number;
  count: number;
  src: string;
  got: number;
  total: number;
  err?: string;
}

const api = (): AiApi => (window as unknown as { api: AiApi }).api;

/** 推理边长。BiRefNet-lite-512 是**固定** 512×512 的导出，不是动态 shape。 */
const SIDE = 512;

/*
 * 2026-12-13：
 *   渲染层不再加载 ort.wasm.min.js / 不再 fetch 94MB 模型。
 *   这里只保留 512 画布、NCHW 之外的蒙版回拉和脊线计算；
 *   模型、wasm、sigmoid 都在 utilityProcess 里。
 *
 * 2026-12-12：模型从 modnet 换成 BiRefNet-lite-512 fp16。
 *   输出只有一个 `output_image`，1×1×512×512，**logits（不是 0–1 概率）**；
 *   sigmoid 现在由 ai-worker 做，返回的 alpha 已经是 0–1。
 */

export async function aiStatus(): Promise<AiStatus> {
  try {
    return await api().aiStatus();
  } catch (e) {
    return { ready: false, dir: '', totalBytes: 0, files: [], missing: [], broken: [], why: String(e) };
  }
}

export function aiDownload(on: (p: AiProgress) => void): { done: Promise<Awaited<ReturnType<AiApi['aiDownload']>>>; un: () => void } {
  const un = api().onAiProgress(on);
  return { done: api().aiDownload(), un };
}

export const aiCancel = (): Promise<{ ok: boolean }> => api().aiCancel();
export const aiFolder = (): ReturnType<AiApi['aiFolder']> => api().aiFolder();
export const aiClear = (): ReturnType<AiApi['aiClear']> => api().aiClear();

/** 只在失败后调用：让下一次点击重新 fork 一个干净进程（组件刚被用户手动放进来） */
export function aiForget(): void {
  try { void api().aiRelease(); } catch { /* 页面已卸载 */ }
}

/** 边界可信度：中位脊线比 + 「过脊」边界点占比（两个都要看，见 aiMask 里的长注释） */
export interface AiRidge {
  med: number;
  frac: number;
}

export interface AiMaskResult {
  mask: Uint8ClampedArray;
  ridge: AiRidge;
}

/**
 * 脊线比：对每个「前景且邻着背景」的像素，取跨到背景那条边的方向作法线，
 * 用它自己的梯度除以「法线上 ±3、±4 像素处的梯度均值」。
 *
 * 为什么不用「边界梯度 / 全图均值」：那个量会被背景细节稀释 —— 全身照（人只占 4%）
 * 实测 1.66、合同照 1.38，两者糊在一起。局部对照与主体大小无关，同两组图分别是
 * 3.2–3.6 与 0.98，差 3 倍。
 */
function ridgeOf(px: Uint8ClampedArray, prob: Float32Array, ox: number, oy: number, dw: number, dh: number): AiRidge {
  const gray = new Float32Array(SIDE * SIDE);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = 0.299 * px[p] + 0.587 * px[p + 1] + 0.114 * px[p + 2];
  }
  const g = new Float32Array(SIDE * SIDE);
  for (let y = 1; y < SIDE - 1; y++) {
    for (let x = 1; x < SIDE - 1; x++) {
      const i = y * SIDE + x;
      const gx = (gray[i - SIDE + 1] + 2 * gray[i + 1] + gray[i + SIDE + 1])
        - (gray[i - SIDE - 1] + 2 * gray[i - 1] + gray[i + SIDE - 1]);
      const gy = (gray[i + SIDE - 1] + 2 * gray[i + SIDE] + gray[i + SIDE + 1])
        - (gray[i - SIDE - 1] + 2 * gray[i - SIDE] + gray[i - SIDE + 1]);
      g[i] = Math.sqrt(gx * gx + gy * gy);
    }
  }
  const ratios: number[] = [];
  const x0 = Math.max(5, ox), x1 = Math.min(SIDE - 5, ox + dw);
  const y0 = Math.max(5, oy), y1 = Math.min(SIDE - 5, oy + dh);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * SIDE + x;
      if (prob[i] <= 0.5) continue;
      let dx = 0, dy = 0;
      if (prob[i - 1] <= 0.5) dx = -1;
      else if (prob[i + 1] <= 0.5) dx = 1;
      else if (prob[i - SIDE] <= 0.5) dy = -1;
      else if (prob[i + SIDE] <= 0.5) dy = 1;
      else continue;
      const at = (k: number): number => g[(y + dy * k) * SIDE + (x + dx * k)];
      const side = (at(3) + at(4) + at(-3) + at(-4)) / 4;
      ratios.push(g[i] / Math.max(4, side));   // 4 = 梯度噪声地板（8bit 灰度 3×3 Sobel）
    }
  }
  if (!ratios.length) return { med: 0, frac: 0 };
  ratios.sort((a, b) => a - b);
  const med = ratios[ratios.length >> 1];
  const frac = ratios.filter((v) => v > 1.5).length / ratios.length;
  return { med: Math.round(med * 100) / 100, frac: Math.round(frac * 1000) / 1000 };
}

/**
 * 算蒙版：src 可以是 canvas / imageData 源，尺寸由调用方保证是编辑分辨率。
 * 返回 mw×mh 的 Uint8ClampedArray（255 = 保留），**没羽化** —— 羽化是导出端的事。
 * 另带一个 `ridge`：这份蒙版的边界是不是压在图像的真实边缘上（由调用方决定要不要收）。
 */
export async function aiMask(src: CanvasImageSource, mw: number, mh: number): Promise<AiMaskResult> {
  const small = document.createElement('canvas');
  small.width = SIDE; small.height = SIDE;
  const sx = small.getContext('2d', { willReadFrequently: true });
  if (!sx) throw new Error('拿不到 2D 上下文');
  /* **拉伸成 512×512**，不是等比+灰边。BiRefNet 的 preprocessor_config 是
     ViTFeatureExtractor：do_resize=true、size=512×512，官方处理就是直接 resize 到方形；
     模型在训练/导出时见过这种形变。 起按官方走，蒙版再按同一几何拉回原尺寸。 */
  sx.imageSmoothingQuality = 'high';
  sx.drawImage(src, 0, 0, SIDE, SIDE);
  const px = sx.getImageData(0, 0, SIDE, SIDE).data;

  /* 这里只传 1MB RGBA，不传 canvas、不传路径。
     utility 进程做 NCHW + ImageNet 归一化 + sess.run + sigmoid，回 1MB alpha。 */
  const r = await api().aiInfer(px);
  if (!r || !r.ok || !r.alpha) throw new Error(r?.err || 'ai-infer-failed');
  const m = r.alpha instanceof Float32Array ? r.alpha : new Float32Array(r.alpha);
  if (m.length !== SIDE * SIDE) throw new Error('ai-alpha-size-mismatch');

  /* 蒙版回拉：BiRefNet 的预处理是整张拉伸，所以这里整张 512 拉回 mw×mh，
     不需要 ox/oy 裁掉灰边。 */
  const mc = document.createElement('canvas');
  mc.width = SIDE; mc.height = SIDE;
  const mx2 = mc.getContext('2d');
  if (!mx2) throw new Error('拿不到 2D 上下文');
  const id = mx2.createImageData(SIDE, SIDE);
  for (let i = 0; i < m.length; i++) {
    const v = Math.max(0, Math.min(255, Math.round(m[i] * 255)));
    id.data[i * 4] = id.data[i * 4 + 1] = id.data[i * 4 + 2] = v;
    id.data[i * 4 + 3] = 255;
  }
  mx2.putImageData(id, 0, 0);

  const big = document.createElement('canvas');
  big.width = mw; big.height = mh;
  const bx = big.getContext('2d', { willReadFrequently: true });
  if (!bx) throw new Error('拿不到 2D 上下文');
  bx.drawImage(mc, 0, 0, SIDE, SIDE, 0, 0, mw, mh);
  const bd = bx.getImageData(0, 0, mw, mh).data;
  const mask = new Uint8ClampedArray(mw * mh);
  for (let i = 0; i < mask.length; i++) mask[i] = bd[i * 4];
  return { mask, ridge: ridgeOf(px, m, 0, 0, SIDE, SIDE) };
}
