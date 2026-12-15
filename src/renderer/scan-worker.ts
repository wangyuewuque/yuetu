/* 扫描预览 worker（F8）
 *
 * 只做一件事：把一段 RGBA 交给 shared/scan.ts 的 enhanceRGBA，再把结果送回去。
 * 与主进程导出调的是**同一个函数**，所以「预览是这样，导出也是这样」不是靠对齐两套代码，
 * 而是根本只有一套。
 *
 * 协议（渲染层 → 这里）：
 *   { id, buf: ArrayBuffer, w, h, p }      buf 转移所有权，不复制
 * 回：
 *   { id, buf, w, h, stats }              同样转移回去
 *   { id, error }                          出错时（输入不合法这类，正常路径不该出现）
 *
 * 为什么用 module worker：主 bundle 是 ESM，esbuild 单独给这个入口出一份 ESM，
 * 用 `new Worker(new URL('./scan-worker.js', import.meta.url), {type:'module'})` 起。
 * CSP 里 worker-src 已经放了 'self'（见 shared/constants.ts 的 CSP 基线），
 * app:// 协议也带 standard+secure+supportFetchAPI，所以能加载。
 */
import { enhanceRGBA } from '../shared/scan';
import type { ScanParams, ScanStats } from '../shared/scan';

interface Req {
    id: number;
    buf: ArrayBuffer;
    w: number;
    h: number;
    p: ScanParams;
}

interface Res {
    id: number;
    buf?: ArrayBuffer;
    w?: number;
    h?: number;
    stats?: ScanStats;
    error?: string;
}

const post = (m: Res, transfer?: Transferable[]): void => {
    (self as unknown as { postMessage(m: unknown, t?: Transferable[]): void }).postMessage(m, transfer || []);
};

self.onmessage = (ev: MessageEvent) => {
    const m = ev.data as Req | null;
    if (!m || typeof m.id !== 'number') return;
    try {
        if (!m.buf || !m.w || !m.h) { post({ id: m.id, error: 'bad-request' }); return; }
        const data = new Uint8ClampedArray(m.buf);
        /* enhanceRGBA 就地改；data.buffer 就是 m.buf，直接转移回去，不复制 96MB */
        const stats = enhanceRGBA(data, m.w, m.h, m.p);
        post({ id: m.id, buf: data.buffer, w: m.w, h: m.h, stats }, [data.buffer]);
    } catch (e) {
        post({ id: m.id, error: String((e && (e as Error).message) || e) });
    }
};
