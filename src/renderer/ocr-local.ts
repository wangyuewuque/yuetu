/* 本地离线 OCR—— 只在扫描面板第一次点「识别」时被动态加载。
 *
 * 为什么单独一个入口：PaddleOCR.js + OpenCV.js + ONNX Runtime 打包后约 11MB，
 * 并进 main.js 会让每次启动都解析一遍，首帧和空载内存都会变差。这里是懒加载，
 * 只有真的要用 OCR 才付这笔钱。
 *
 * 模型和 wasm 都不在安装包里：由主进程 ocr-models.cjs 下到 userData/models，
 * 这里只通过 pv-model:// 读已通过 sha256 四验的文件。识别在本机完成，不上传图片。
 */
import type { OcrResult } from '../shared/types';

type Engine = {
  predict(input: Blob | HTMLCanvasElement): Promise<Array<{
    items?: Array<{ poly: Array<[number, number]>; text: string; score?: number }>;
    metrics?: unknown;
    runtime?: unknown;
  }>>;
  dispose?(): void | Promise<void>;
};

let enginePromise: Promise<Engine> | null = null;

function createEngine(): Promise<Engine> {
  return import('@paddleocr/paddleocr-js').then(async (mod) => {
    const PaddleOCR = (mod as unknown as { PaddleOCR: { create(o: unknown): Promise<Engine> } }).PaddleOCR;
    return PaddleOCR.create({
      textDetectionModelName: 'PP-OCRv5_mobile_det',
      textDetectionModelAsset: { url: 'pv-model://models/ocr-det.tar' },
      textRecognitionModelName: 'PP-OCRv5_mobile_rec',
      textRecognitionModelAsset: { url: 'pv-model://models/ocr-rec.tar' },
      textDetLimitSideLen: 960,
      textDetLimitType: 'max',
      textDetThresh: 0.3,
      textDetBoxThresh: 0.6,
      textDetUnclipRatio: 1.5,
      textRecScoreThresh: 0.3,
      ortOptions: {
        backend: 'wasm',
        wasmPaths: 'pv-model://models/',
        numThreads: 1,
        simd: true
      }
    });
  });
}

function engine(): Promise<Engine> {
  if (!enginePromise) {
    enginePromise = createEngine().catch((e) => {
      /* 失败不缓存：模型刚下载完/懒加载网络抖动后，用户再点一次应该能重试 */
      enginePromise = null;
      throw e;
    });
  }
  return enginePromise;
}

/** 把 PaddleOCR 的四边形行框压成现有 OcrResult 的 x/y/w/h（输入图像素坐标）。 */
function toLines(items: Array<{ poly: Array<[number, number]>; text: string; score?: number }>): Array<{ t: string; x: number; y: number; w: number; h: number }> {
  const out: Array<{ t: string; x: number; y: number; w: number; h: number }> = [];
  for (const it of items) {
    const t = String(it.text || '').trim();
    if (!t || !it.poly || it.poly.length < 3) continue;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of it.poly) {
      const x = Number(p[0]), y = Number(p[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
    }
    if (!Number.isFinite(x0) || x1 <= x0 || y1 <= y0) continue;
    out.push({ t, x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  }
  /* 阅读顺序：先上后下，同一行再从左到右。检测模型通常已排好，这里不依赖它。 */
  out.sort((a, b) => (Math.abs(a.y - b.y) > Math.max(8, Math.min(a.h, b.h) * 0.5) ? a.y - b.y : a.x - b.x));
  return out;
}

export async function localOcr(input: Blob | HTMLCanvasElement): Promise<OcrResult> {
  try {
    const e = await engine();
    const results = await e.predict(input);
    const r = results && results[0];
    const items = (r && r.items) || [];
    const lines = toLines(items);
    return {
      ok: true,
      lang: 'local',
      text: lines.map((l) => l.t).join('\n'),
      lines
    };
  } catch (err) {
    return { ok: false, error: String((err && (err as Error).message) || err) };
  }
}
