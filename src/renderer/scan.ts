/* 扫描面板（F8）—— 参数、预览、OCR、导出的控制器
 *
 * 与 crop.ts / rotate.ts 等模块不同，这个模块**不画主画面**：它只产出一张
 * 「扫描后的预览画布」，由 main.ts 的 shown() 决定要不要用它。
 * 原因是扫描在链里的位置是「几何之后、调色之前」——画面上要看的是
 * 调色(扫描(原图))，而调色那段在 main.ts 里（tone-gl）。这个模块只管中间那一层。
 *
 * 三件必须解释清楚的事：
 *
 * 1. **预览在 worker 里算**。24MP 的全图在导出时算（主进程），但预览也不该卡 UI：
 *    1500 长边的 1.7MP 也要 20–40ms，滑杆一拖就是一串。所以放 worker，
 *    并且「新请求来了就 terminate 重建」—— 这是真正的取消（不是丢弃结果），
 *    实测重建 15ms，比等一个 40ms 的任务跑完更划算。
 *    worker 起不来（CSP/协议不支持）就退回主线程同步算：慢，但结果逐字节相同。
 *
 * 2. **OCR 认的是画面上「这一张」**：扫描预览 + 调色的合成结果，不是源文件。
 *    旧壳就是这么做的（compose()），用户的心智也是「我看到的字」。
 *    送去识别前会把透明区铺白、长边小于 1500 时整数 2 倍放大 ——
 *    这两条是旧壳踩出来的（透明被当成黑底、原尺寸把 Hello 认成 HeIIo），注释在 runOcr 里。
 *
 * 3. **取消**。导出走主进程，靠 token（见 main.js 的 scan op）；预览靠 terminate；
 *    OCR 靠「新一代作废旧一代」。三种都写在 UI 的按钮上，不是只在代码里。
 */
'use strict';

import { SCAN0, SCAN_PRESETS, matchScanPreset, sanitizeScan, enhanceRGBA } from '../shared/scan';
import type { ScanParams, ScanStats } from '../shared/scan';
import type { BitmapSrc, OcrResult, OcrModelStatus, OcrModelProgress } from '../shared/types';

/** 预览的代理长边。旧壳用 1500，用户对「预览像不像」的预期就是那时候建立的 */
const PREVIEW_EDGE = 1500;
/** 送去 OCR 的图长边上限：Windows 引擎在 4096 以上更慢也更爱漏行 */
const OCR_EDGE = 4096;
const DEBOUNCE_MS = 120;
const OCR_CACHE_MAX = 6;

const LANG_NAME: Record<string, string> = {
    'zh-Hans-CN': '简体中文',
    'en-US': 'English'
};

export interface ScanHost {
    /**
     * 几何之后的原始画面（`cur`）。**扫描预览只从它来** ——
     * 如果从 view() 来，那就是「扫描的输入里已经含扫描结果」，参数一变就自我迭代。
     */
    source(): BitmapSrc | null;
    /** 画面上看到的那张（含调色）。OCR 与「保存」用它：用户认的是眼睛看到的字 */
    view(): BitmapSrc | null;
    /** 文档尺寸（源像素）。OCR 的坐标要换算回这个坐标系，不能用预览位图的宽度 */
    docSize(): { w: number; h: number } | null;
    /** 预览/参数变了：请求重画（main.ts 的 draw） */
    onPreview(): void;
    toast(msg: string, ms?: number): void;
    /** 把识别到的行放成文字标注；返回放了几行（0 = 没放） */
    onTextBack(lines: Array<{ t: string; x: number; y: number; w: number; h: number }>, scale: number): number;
    /** 导出。kind=image 走另存为（JPG/PNG 由扩展名决定），kind=pdf 走 A4 单页 */
    exportAs(kind: 'image' | 'pdf'): Promise<void>;
    /** 文档名/目录（存 txt 的默认文件名用） */
    fileName(): string;
    /**
     * 当前文档的身份证（路径 + 世代，main.ts 给的）。
     *
     * 扫描参数是**这张图**的：换图之后必须作废，否则下一张一打开就带着上一张的
     * 底色/阈值（R2 扫描 4「扫描态不跨页、不跨图」）。裁剪/旋转/透视不改这个值 ——
     * 那些是同一张图的继续编辑，参数该跟着走。
     */
    docKey(): string;
    /** 另存为对话框 + 写盘（存 txt 用；主进程侧只许写 .txt/.md/.csv，见 main.js） */
    saveText(defaultName: string, text: string): Promise<boolean>;
}

export interface ScanCtl {
    open(): void;
    close(): void;
    active(): boolean;
    /** 当前参数；null = 没在做扫描 */
    p(): ScanParams | null;
    /** 预览画布；null = 没有预览可看 */
    preview(): HTMLCanvasElement | null;
    previewFor(): BitmapSrc | null;
    stats(): ScanStats | null;
    /** 源图换了（裁剪/旋转/透视/换图）：预览作废，参数留着 */
    invalidate(): void;
    /** 参数变了之后重算预览（带去抖） */
    request(): void;
    /** 同步重算一次（门禁/探针要「调完立刻读像素」，不想等 120ms 去抖） */
    flush(): void;
    /**
     * 等这一代预览算完（worker 往返）。
     *
     * 为什么必须有：预览在 worker 里跑，`flush()` 只是把活派出去就返回了 ——
     * 门禁「调参数 → 立刻读像素」拿到的会是**上一代**的画面，于是「改了参数画面
     * 没变」这种红是假的（F7 同步算所以没这个问题，F8 才有）。同理 `refreshMs()`
     * 以前靠「轮询 stats 变没变」猜完成，参数改完 stats 恰好一样时就会空等到超时。
     * 返回 false = 超时（worker 卡住/图太大），调用方据此记 WARNING 而不是当成算完了。
     */
    settled(timeoutMs?: number): Promise<boolean>;
    set(p: Partial<ScanParams> | null): void;
    reset(): void;
    cancelAll(): void;
    preset(id: string): ScanParams | null;
    /** OCR：跑一次，结果写进面板 */
    ocr(): Promise<OcrResult | null>;
    /** 面板上「缺语言包怎么办」那条提示的真实现状（读 DOM，不读变量） */
    ocrHelp(): { shown: boolean; text: string; btn: string };
    /** 重探 OCR 引擎并刷面板（门禁用：换掉 api.ocrProbe 再让面板重认） */
    reprobe(): Promise<void>;
    /** 仅测试：假装引擎不可用（null = 回到真实探测） */
    fakeAvail(v: { ok: boolean; langs?: string; error?: string } | null): void;
    /** 把 OCR 结果放回图上（成文字标注） */
    textBack(): number;
    ocrState(): {
        busy: boolean;
        lines: number;
        lang: string;
        text: string;
        avail: { ok: boolean; langs?: string; error?: string } | null;
        local: OcrModelStatus | null;
        localDl: boolean;
    };
    /** 导出用的「画面来源」：扫描预览 → 原始画面 */
    compose(): BitmapSrc | null;
}

export function createScan(host: ScanHost): ScanCtl {
    const $ = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;

    /** 参数。null = 没在做扫描（不进 op 链） */
    let P: ScanParams | null = null;
    /** P 属于哪张图（host.docKey()）。换图时用它对账，见 invalidate() */
    let pFor = '';
    /** 打开面板那一刻的参数（「取消」退回到它） */
    let enter: ScanParams | null = null;
    let stats: ScanStats | null = null;
    let cv: HTMLCanvasElement | null = null;
    let cvFor: BitmapSrc | null = null;
    let timer = 0;
    let seq = 0;
    let busy = false;
    let worker: Worker | null = null;
    let workerBroken = false;

    /* OCR 状态 */
    let ocrBusy = false;
    let ocrText = '';
    let ocrLines: Array<{ t: string; x: number; y: number; w: number; h: number }> = [];
    /** 结果对应的那张画面与缩放：换图/改参数后旧结果就不是这张的了 */
    let ocrFor: BitmapSrc | null = null;
    let ocrScale = 1;
    let ocrSeq = 0;
    let avail: { ok: boolean; langs?: string; error?: string } | null = null;
    const cache = new Map<string, { text: string; lines: Array<{ t: string; x: number; y: number; w: number; h: number }> }>();

    /* 本地离线 OCR。模型就位才允许识别；第一次加载 11MB 的 OCR 包会慢一点。
       旧壳没有 ocrModelStatus 桥，localBridge=false 时保留原来的系统 OCR 路径。 */
    let localBridge = true;
    let localStatus: OcrModelStatus | null = null;
    let localProbed = false;
    let localProbeP: Promise<OcrModelStatus | null> | null = null;
    let localDl = false;
    let localDlText = '';
    type LocalMod = { localOcr(input: Blob | HTMLCanvasElement): Promise<OcrResult> };
    let localModPromise: Promise<LocalMod> | null = null;

    function loadLocalMod(): Promise<LocalMod> {
        if (!localModPromise) {
            const url = new URL('./ocr-local.js', import.meta.url).href;
            localModPromise = (import(/* @vite-ignore */ url) as Promise<LocalMod>).catch((e) => {
                localModPromise = null;
                throw e;
            });
        }
        return localModPromise;
    }

    const active = (): boolean => !$('sc').hidden;

    /* ---------------- 预览 ---------------- */

    function disposeWorker(): void {
        if (worker) { try { worker.terminate(); } catch { /* 已经没了 */ } }
        worker = null;
    }

    function ensureWorker(): Worker | null {
        if (workerBroken) return null;
        if (worker) return worker;
        try {
            worker = new Worker(new URL('./scan-worker.js', import.meta.url), { type: 'module' });
            worker.onmessage = (ev: MessageEvent) => {
                const m = ev.data as { id: number; stats?: ScanStats; buf?: ArrayBuffer; w?: number; h?: number; error?: string };
                if (!m || m.id !== seq) return;      // 迟到的一代：丢弃（不是错）
                busy = false;
                if (!m.stats || !m.buf || !m.w || !m.h) { stats = null; return; }
                const c = document.createElement('canvas');
                c.width = m.w;
                c.height = m.h;
                const g = c.getContext('2d');
                if (!g) return;
                g.putImageData(new ImageData(new Uint8ClampedArray(m.buf), m.w, m.h), 0, 0);
                cv = c;
                cvFor = host.source();
                stats = m.stats;
                syncPanel();
                host.onPreview();
            };
            worker.onerror = () => {
                /* worker 起不来（协议/CSP/打包路径）：退回主线程，一次就够，别每次重试 */
                workerBroken = true;
                disposeWorker();
                flush();
            };
        } catch {
            workerBroken = true;
            worker = null;
        }
        return worker;
    }

    /** 把源画面按长边 PREVIEW_EDGE 画到一张临时画布上，取像素交给 worker */
    function sendPreview(): void {
        const src = host.source();
        if (!P || !src) { cv = null; cvFor = null; stats = null; host.onPreview(); return; }
        const long = Math.max(src.width, src.height);
        const k = long > PREVIEW_EDGE ? PREVIEW_EDGE / long : 1;
        const w = Math.max(1, Math.round(src.width * k));
        const h = Math.max(1, Math.round(src.height * k));
        const tmp = document.createElement('canvas');
        tmp.width = w;
        tmp.height = h;
        const g = tmp.getContext('2d', { willReadFrequently: true });
        if (!g) return;
        g.imageSmoothingQuality = 'high';
        g.drawImage(src, 0, 0, w, h);
        const im = g.getImageData(0, 0, w, h);
        seq++;
        const mySeq = seq;
        const wk = ensureWorker();
        if (!wk) {
            /* 主线程兜底：同一份 shared/scan 函数，结果与 worker 逐字节相同 */
            const st = enhanceRGBA(im.data, w, h, P);
            const c = document.createElement('canvas');
            c.width = w;
            c.height = h;
            c.getContext('2d')?.putImageData(im, 0, 0);
            cv = c;
            cvFor = src;
            stats = st;
            if (mySeq === seq) { syncPanel(); host.onPreview(); }
            return;
        }
        busy = true;
        wk.postMessage({ id: mySeq, buf: im.data.buffer, w, h, p: P }, [im.data.buffer]);
    }

    function request(): void {
        clearTimeout(timer);
        timer = window.setTimeout(() => { flush(); }, DEBOUNCE_MS);
    }

    function flush(): void {
        clearTimeout(timer);
        if (!P) { cv = null; cvFor = null; stats = null; host.onPreview(); return; }
        /* 先杀旧的再开新的：一个还在跑的 40ms 任务不值得等，重建 worker 15ms */
        if (busy) { disposeWorker(); busy = false; }
        sendPreview();
    }

    /** 「这一代算完了」= 不忙了、有统计、且预览确实是当前源图的 */
    function ready(): boolean {
        return !P || (!busy && !!stats && cvFor === host.source());
    }

    function settled(timeoutMs = 1500): Promise<boolean> {
        return new Promise((res) => {
            if (ready()) { res(true); return; }
            const t0 = performance.now();
            const tick = (): void => {
                if (ready()) { res(true); return; }
                if (performance.now() - t0 > timeoutMs) { res(false); return; }
                setTimeout(tick, 8);
            };
            setTimeout(tick, 0);
        });
    }

    /** 清掉 OCR 结果（换图/换参数之后它就不是这张的了） */
    function clearOcr(): void {
        ocrFor = null;
        ocrLines = [];
        ocrText = '';
        const box = $('scText') as HTMLTextAreaElement | null;
        if (box) box.value = '';
    }

    function invalidate(): void {
        /* R2 扫描 4：参数绑在文档上。换图（docKey 变了）就整份作废 ——
           以前是「参数留着，给新图重算一份」，于是翻到下一张时它一打开就是扫描过的样子，
           用户根本没在这张上动过任何东西。裁剪/旋转/透视不改 docKey，参数照旧跟着走。 */
        const key = host.docKey();
        if (key !== pFor) {
            pFor = key;
            const had = !!P;
            P = null;
            enter = null;
            cv = null;
            cvFor = null;
            stats = null;
            clearOcr();
            /* 面板也一起收（R2 扫描 4「扫描态不跨页」）：留在屏上的话，
               用户看着一张没扫的图配一列扫描滑杆，会以为已经生效了。 */
            if (active()) closePanel();
            if (had) host.onPreview();
            return;
        }
        /* 源图换了（同一张图内的几何改动）：预览与 OCR 结果都不是这张画面了（B7） */
        if (cvFor !== host.source()) { cv = null; cvFor = null; stats = null; }
        if (ocrFor && ocrFor !== host.view()) clearOcr();
        if (active()) { syncPanel(); }
        /* 参数留着就要给新图**重算一份**。不重算的话：面板上写的是上一张的
           底色/阈值，画面上是没扫的新图，两边对不上；用户还得动一下滑杆才出结果。 */
        if (P) request();
    }

    /* ---------------- 面板 ---------------- */

    function syncPanel(): void {
        if (!active()) return;
        const p = P || SCAN0;
        const preset = P ? matchScanPreset(p) : '';
        for (const b of document.querySelectorAll<HTMLButtonElement>('#scPresets button')) {
            b.classList.toggle('on', b.dataset.preset === preset);
            b.disabled = false;
        }
        for (const b of document.querySelectorAll<HTMLButtonElement>('#scMode button')) {
            b.classList.toggle('on', b.dataset.mode === p.mode);
        }
        const setVal = (id: string, valId: string, v: number): void => {
            const el = $(id) as HTMLInputElement | null;
            /* 别在用户拖的时候回写 value：会把正在拖的拇指弹回去（旧壳踩过） */
            if (el && document.activeElement !== el) el.value = String(v);
            const lab = $(valId);
            if (lab) lab.textContent = String(Math.round(v));
        };
        setVal('scWhite', 'scWhiteVal', p.white);
        setVal('scContrast', 'scContrastVal', p.contrast);
        setVal('scThr', 'scThrVal', p.threshold);
        /* 阈值只对黑白有意义：灰度/彩色下禁用，而不是隐藏 —— 位置不变，用户不会找不着 */
        const thr = $('scThr') as HTMLInputElement | null;
        if (thr) thr.disabled = p.mode !== 'bw';
        const st = $('scState');
        if (st) st.textContent = !P ? '未生成' : (preset ? (SCAN_PRESETS.find((x) => x.id === preset)?.name || '自定义') : '自定义');
        const stat = $('scStat');
        if (stat) {
            /* 2026-12-04：这一行原来写「阈值 117」，而上面的滑杆写「阈值 0」——
               同一面板两个「阈值」，用户不知道该信哪个（两份验收都点了名）。
               其实滑杆是**在自动阈值上微调**（−40…+40），117 是自动算出来的结果。
               现在把两件事分开说：滑杆叫「微调」，这一行叫「自动阈值」，
               微调不为 0 时把偏移量也写出来，两个数字对得上。 */
            const adj = P ? Number(P.threshold) || 0 : 0;
            stat.innerHTML = stats
                ? `底色 <b>${stats.paper}</b> · 自动阈值 <b>${stats.threshold}</b>`
                + (adj ? ` · 微调 <b>${adj > 0 ? '+' : ''}${adj}</b>` : '')
                + (P && P.mode === 'bw' ? ` · 墨量 <b>${(stats.inkRatio * 100).toFixed(1)}%</b>` : '')
                : '预览算完才有数';
        }
        const hint = $('scHint');
        if (hint) {
            hint.textContent = ocrBusy
                ? '正在识别…（引擎冷启动第一次会慢几秒）'
                : '拖动即预览（长边 1500 的代理图上算，导出按原图重算一遍）。「完成」只是收起面板，参数留到保存/导出时才写成像素。';
        }
        const toA = $('scToAnno') as HTMLButtonElement | null;
        if (toA) toA.disabled = !ocrLines.length;

        /* 本地组件状态（下载/未安装/就绪）只在这一处刷 UI。
           localBridge=false 是旧壳：保留原来的系统 OCR 按钮逻辑。
           本地组件没装但系统 OCR 可用时，按钮仍可点——先让印刷体识别继续工作，
           同时在下面提示「下载后才是手写/离线」，避免一个永远失败的按钮。 */
        const localReady = localBridge ? !!(localStatus && localStatus.ready) : true;
        const sysReady = !!avail && !!avail.ok;
        const canOcr = localBridge ? (localReady || sysReady) : (!avail || sysReady);
        const dl = $('scOcrDl') as HTMLButtonElement | null;
        if (dl) {
            dl.hidden = !localBridge || localReady;
            dl.disabled = localDl;
            dl.textContent = localDl ? '下载中…' : '下载离线识别组件（约 35MB）';
        }
        const tell = $('scOcrTell') as HTMLElement | null;
        if (tell) {
            let msg = '';
            if (localBridge) {
                if (localDl) msg = localDlText || '正在下载离线识别组件…';
                else if (!localStatus) msg = '正在检查本地离线识别组件…';
                else if (!localStatus.ready) {
                    const tail = sysReady ? '当前会先用系统 OCR（只适合印刷体）。' : '';
                    if (localStatus.why === 'module-missing') msg = '本地离线组件模块缺失，离线识别不可用。' + tail;
                    else if (localStatus.broken && localStatus.broken.length) msg = '本地离线组件校验失败：' + localStatus.broken.slice(0, 2).join('、') + '。请重新下载。' + tail;
                    else msg = '本地离线组件未安装（约 35MB）。下载后识别在本机完成，图片不上传。' + tail;
                } else {
                    msg = '本地离线识别 · PP-OCRv5（手写/印刷，图片不上传）';
                }
            }
            tell.hidden = !msg;
            if (msg) tell.textContent = msg;
        }
        const ocrBtn = $('scOcr') as HTMLButtonElement | null;
        if (ocrBtn) {
            ocrBtn.disabled = ocrBusy || localDl || (localBridge ? !canOcr : (!!avail && !avail.ok));
            ocrBtn.textContent = ocrBusy
                ? '识别中…'
                : (localDl
                    ? '等待组件…'
                    : (localBridge && !localReady
                        ? (sysReady ? '识别（系统 OCR）' : '识别（需组件）')
                        : '识别'));
            ocrBtn.title = localBridge
                ? (localReady
                    ? '本地离线识别当前画面（手写/印刷，图片不上传）'
                    : (sysReady ? '本地组件未装，先用系统 OCR；要识别手写请先下载离线组件' : '先在下面下载离线识别组件'))
                : '识别当前画面上（含扫描与调色）的文字';
        }
        syncOcrHelp();
    }

    /**
     * 缺语言包时把「加装路径」显示出来（J3）。
     *
     * 只在 no-engine / probe-parse 时显示：引擎起不来的另外两种原因
     * （找不到 PowerShell、安装包缺脚本）不是用户装个语言包能解决的，
     * 那时弹出「去加语言包」只会把人引到错的方向。
     */
    function syncOcrHelp(): void {
        const box = $('scOcrHelp') as HTMLElement | null;
        const txt = $('scOcrHelpTxt');
        if (!box || !txt) return;
        const need = !localBridge && !!avail && !avail.ok && (avail.error === 'no-engine' || avail.error === 'probe-parse');
        box.hidden = !need;
        if (!need) return;
        const has = String(avail?.langs || '').trim();
        txt.textContent = '这台机器没有 OCR 语言包'
            + (has ? `（当前只有：${has}）` : '')
            + '。加装路径：设置 → 时间和语言 → 语言和区域 → 中文(简体) 或 English → 语言选项'
            + ' → 可选语言功能 → 勾选「光学字符识别」。装完点「识别」会立刻重试，不用重启。';
    }

    /** 参数回到「没扫描」的样子：色彩模式 + 三档全零 = 恒等变换（结果与源图逐像素相同）。
     *
     *  以前这里回的是 SCAN_PRESETS[0]（文档：黑白 + 去底 55 + 对比 45），于是
     *  ① 一进扫描面板，人像/风景照立刻被「文档化」成一片白（用户报的「整个图片都白了」）；
     *  ② 点「重置」也还是文档，看起来就是「重置没有作用」。
     *  重置的语义是「回到没扫描」，不是「回到某个预设」。 */
    const SCAN_OFF: ScanParams = { mode: 'color', white: 0, contrast: 0, threshold: 0 };

    function resetP(): void {
        /* D4：回到「进这一页时」的那套参数，不是出厂值。
           进面板是黑白（文档预设），重置却变彩色 —— 两套来源，用户只会觉得重置坏了。 */
        P = enter ? { ...enter } : { ...SCAN_OFF };
        afterChange();
    }

    /**
     * 「取消」= 去掉这次扫描：参数清空、预览作废、画面回到没扫描的样子。
     * 注意它**不动**调色（那是另一层的参数）——两层各有各的「取消既不会互相踩」。
     */
    function cancelAllNow(): void {
        P = null;
        stats = null;
        cv = null;
        cvFor = null;
        clearTimeout(timer);
        disposeWorker();
        busy = false;
        syncPanel();
        host.onPreview();
    }

    function bindPanel(): void {
        const box = $('scPresets');
        if (box) {
            box.textContent = '';
            for (const pre of SCAN_PRESETS) {
                const b = document.createElement('button');
                b.type = 'button';
                b.dataset.preset = pre.id;
                b.textContent = pre.name;
                b.title = `预设：${pre.name}`;
                b.addEventListener('click', () => { P = { ...pre.p }; afterChange(); });
                box.appendChild(b);
            }
        }
        for (const b of document.querySelectorAll<HTMLButtonElement>('#scMode button')) {
            b.addEventListener('click', () => {
                if (!P) return;
                P = { ...P, mode: b.dataset.mode as ScanParams['mode'] };
                afterChange();
            });
        }
        const sliders: Array<[string, keyof ScanParams]> = [
            ['scWhite', 'white'], ['scContrast', 'contrast'], ['scThr', 'threshold']
        ];
        for (const [id, key] of sliders) {
            const el = $(id) as HTMLInputElement | null;
            if (!el) continue;
            el.addEventListener('input', () => {
                if (!P) return;
                P = { ...P, [key]: parseFloat(el.value) } as ScanParams;
                afterChange();
            });
        }
        $('scLang')?.addEventListener('change', () => { /* 下一次识别用新语言 */ });
        $('scOcr')?.addEventListener('click', () => { void ocr(); });
        $('scOcrDl')?.addEventListener('click', () => { void downloadLocal(); });
        /* 打开「语言和区域」：主进程只认这一个 URI，别的 protocol 一律不开 */
        $('scOcrSet')?.addEventListener('click', () => {
            const p = window.api.openOcrLangSettings?.();
            if (!p) { host.toast('当前壳打不开系统设置（请用安装版）', 2600); return; }
            void p.then((r) => {
                host.toast(r && r.ok
                    ? '已打开「语言和区域」，按面板上的路径加装后回来点「识别」'
                    : '打不开系统设置，请手动打开：设置 → 时间和语言', 4200);
            });
        });
        $('scCopy')?.addEventListener('click', () => { void copyText(); });
        $('scTxt')?.addEventListener('click', () => { void saveTxt(); });
        $('scToAnno')?.addEventListener('click', () => { textBack(); });
        $('scPdf')?.addEventListener('click', () => { void host.exportAs('pdf'); });
        /* 「保存图片」已撤（R2-E3）：扫描参数本来就会随 op 链一起合成，
           顶栏的「保存 / 导出」走的是同一条路，底栏再放一颗只是第二个入口。
           #scDone 与 #scCancel 仍在 DOM 里但 hidden —— 标题栏的完成、
           右上角的 × 都是「按 id 点按钮」，这里必须保留监听。 */
        $('scReset')?.addEventListener('click', () => { resetP(); });
        $('scDone')?.addEventListener('click', () => { closePanel(); });
        $('scCancel')?.addEventListener('click', () => { cancelAllNow(); });
    }

    function afterChange(): void {
        stats = null;
        syncPanel();
        request();
    }

    /* ---------------- OCR ---------------- */

    /** 中文之间被识别出来的空格去掉（旧壳的 tidyText，原样保留：引擎就这脾气） */
    function tidy(s: string): string {
        return String(s || '')
            .replace(/\r/g, '')
            .replace(/([\u3400-\u9fff\uff00-\uffef])[ \u00a0]+(?=[\u3400-\u9fff\uff00-\uffef])/g, '$1')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
    }

    /**
     * 送去识别的那张图。三条都是旧壳用实测换来的（别删注释）：
     *  1. **白底合成**：PNG 带透明通道时引擎把透明当全黑，字直接消失；
     *  2. **整数 2 倍放大**：同一张图原尺寸把 "Hello" 认成 "HeIIo"，正好 2 倍就对了；
     *     1.6 倍这种非整数缩放因为重采样发虚反而还是错 —— 只放大整数倍；
     *  3. 长边超过 4096 时缩回来（引擎上限与速度）。
     */
    function ocrInputCanvas(src: BitmapSrc): HTMLCanvasElement {
        const long = Math.max(src.width, src.height);
        let k = 1;
        if (long <= 1500) k = 2;
        else if (long > OCR_EDGE) k = OCR_EDGE / long;
        const w = Math.max(1, Math.round(src.width * k));
        const h = Math.max(1, Math.round(src.height * k));
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        const g = c.getContext('2d', { willReadFrequently: true });
        if (!g) return c;
        g.fillStyle = '#ffffff';
        g.fillRect(0, 0, w, h);
        if (k !== 1) g.imageSmoothingQuality = 'high';
        g.drawImage(src, 0, 0, w, h);
        return c;
    }

    /**
     * 本地离线组件状态。旧壳没有 ocrModelStatus 桥时 localBridge=false，
     * 走原来的 Windows OCR 路径；新壳四验全过才允许识别。
     */
    async function probeLocal(force = false): Promise<OcrModelStatus | null> {
        if (!window.api.ocrModelStatus) {
            localBridge = false;
            localProbed = true;
            localStatus = null;
            return null;
        }
        localBridge = true;
        /* 四验要读 16MB tar 算 sha256，第一次会花几百毫秒。并发的 probeLocal
           必须等同一次结果，不能因为 localProbed=true 就先回 null —— 那会让
           紧接着的 ocr() 误判「本地没装」而拉起系统 OCR。 */
        if (localProbeP) return localProbeP;
        if (localProbed && !force) return localStatus;
        localProbed = true;
        const p = (async (): Promise<OcrModelStatus | null> => {
            try {
                localStatus = (await window.api.ocrModelStatus?.()) || null;
            } catch (e) {
                localStatus = null;
                host.toast('读取本地识别组件状态失败：' + String((e && (e as Error).message) || e), 3200);
            }
            return localStatus;
        })();
        localProbeP = p;
        try {
            return await p;
        } finally {
            localProbeP = null;
        }
    }

    /** 下载四个本地组件。下载期间 OCR 按钮禁用，进度写在 #scOcrTell。 */
    async function downloadLocal(): Promise<void> {
        if (localDl) return;
        if (!window.api.ocrModelDownload) { host.toast('当前壳没有离线组件下载通道', 2600); return; }
        localDl = true;
        localDlText = '正在准备下载离线识别组件…';
        syncPanel();
        const un = window.api.onOcrModelProgress?.((p: OcrModelProgress) => {
            if (!p) return;
            if (p.phase === 'bytes' && p.total > 0) {
                localDlText = `正在下载 ${p.name} · ${Math.min(100, Math.round((p.got / p.total) * 100))}%`;
            } else if (p.phase === 'resume') {
                localDlText = `继续下载 ${p.name}…`;
            } else if (p.phase === 'retry') {
                localDlText = `下载 ${p.name} 失败，换源重试…`;
            } else {
                localDlText = `正在下载 ${p.name}…`;
            }
            syncPanel();
        });
        try {
            const r = await window.api.ocrModelDownload();
            localStatus = await probeLocal(true);
            if (r && r.ok) host.toast('离线识别组件已就绪，可以识别手写体了', 2800);
            else host.toast('离线组件下载失败：' + String((r && r.err) || '未知原因'), 4800);
        } catch (e) {
            host.toast('离线组件下载失败：' + String((e && (e as Error).message) || e), 4200);
        } finally {
            localDl = false;
            localDlText = '';
            try { if (un) un(); } catch { /* 页面关了 */ }
            syncPanel();
        }
    }

    /**
     * 仅测试：假装引擎不可用。
     *
     * 为什么需要这个口子：本机装齐了中英语言包，**制造不出**「缺语言包」那个状态，
     * 而 J3 判的正是那个状态下面板有没有给出加装路径。与 PV_MODELS_DIR 同类：
     * 只在门禁/探针里被赋值，产品路径不碰它。
     */
    let availFake: { ok: boolean; langs?: string; error?: string } | null = null;

    async function probeOcr(force = false): Promise<{ ok: boolean; langs?: string; error?: string }> {
        if (availFake) { avail = { ...availFake }; return avail; }
        /* 本地组件就绪时，系统 OCR 只是回退路径，探它没有意义，还会拉起一个
           PowerShell 常驻进程。先读本地四验；就绪就直接给一个“本地可用”的答复。 */
        if (localBridge && window.api.ocrModelStatus) {
            const s = await probeLocal(false);
            if (s && s.ready) {
                avail = { ok: true, langs: 'local' };
                return avail;
            }
        }
        if (avail && !force) return avail;
        try {
            avail = (await window.api.ocrProbe?.()) || { ok: false, error: '没有 OCR 通道' };
        } catch (e) {
            avail = { ok: false, error: String((e && (e as Error).message) || e) };
        }
        return avail;
    }

    function ocrReason(a: { ok: boolean; error?: string }): string {
        if (a.error === 'no-powershell') return '找不到 Windows PowerShell，OCR 引擎起不来。';
        if (a.error === 'missing-script') return '安装包里缺少 OCR 脚本（assets/ocr-server.ps1）。';
        if (a.error === 'no-engine' || a.error === 'probe-parse') {
            /* 说清「加什么」：OCR 是**某个语言下的可选功能**，装了语言不等于有识别包。
               整条路径放在面板里（toast 放不下），这里只留一句指向它。 */
            return '这台机器没装 OCR 语言包：面板里「打开语言设置」有具体路径（语言 → 语言选项 → 可选语言功能 → 光学字符识别）。';
        }
        return 'OCR 引擎不可用：' + (a.error || '未知原因');
    }

    const hashKey = (buf: Uint8Array, lang: string): string => {
        let h = 0x811c9dc5;
        for (let i = 0; i < buf.length; i += 7) {
            h ^= buf[i];
            h = Math.imul(h, 0x01000193) >>> 0;
        }
        return lang + ':' + buf.length + ':' + h.toString(36);
    };

    async function ocr(): Promise<OcrResult | null> {
        if (ocrBusy) return null;
        const src = compose();
        if (!src) { host.toast('先打开一张图片再识别', 2000); return null; }

        /* 本地离线优先。旧壳没有本地桥时才走 Windows OCR。
           本地组件没装但系统 OCR 可用时，先退到系统 OCR，不让按钮点了没反应。 */
        const local = await probeLocal();
        const useLocal = localBridge && !!(local && local.ready);
        if (!useLocal) {
            if (!window.api.ocrRun) { host.toast('当前壳没有 OCR 通道（请用安装版）', 2600); return null; }
            const a = await probeOcr(true);
            if (!a.ok) {
                host.toast(localBridge
                    ? '本地离线组件未安装，系统 OCR 也不可用：' + ocrReason(a)
                    : ocrReason(a), 4800);
                return null;
            }
        }

        const lang = (($('scLang') as HTMLSelectElement | null)?.value) || 'auto';
        ocrBusy = true;
        syncPanel();
        const mySeq = ++ocrSeq;
        try {
            const c = ocrInputCanvas(src);
            const blob = await new Promise<Blob | null>((res) => c.toBlob(res, 'image/png'));
            if (!blob) throw new Error('画布导出失败');
            const buf = new Uint8Array(await blob.arrayBuffer());
            const key = (useLocal ? 'local:' : 'sys:') + hashKey(buf, lang);
            const hit = cache.get(key);
            if (hit) {
                applyOcr(hit.text, hit.lines, src, c.width, true);
                return { ok: true, text: hit.text, lines: hit.lines, lang: useLocal ? 'local' : lang };
            }

            if (useLocal) {
                try {
                    const lm = await loadLocalMod();
                    const lr = await lm.localOcr(blob);
                    if (mySeq !== ocrSeq) return null;
                    if (!lr || !lr.ok) throw new Error((lr && lr.error) || '本地识别失败');
                    const text = tidy(lr.text || '');
                    const lines = lr.lines || [];
                    cache.set(key, { text, lines });
                    while (cache.size > OCR_CACHE_MAX) cache.delete(cache.keys().next().value as string);
                    applyOcr(text, lines, src, c.width, false);
                    return { ...lr, text, lines };
                } catch (e) {
                    /* 本地引擎坏了不能把整条识别判死：明确告诉用户，再用系统 OCR 试一次。
                       手写体在系统 OCR 上大概率仍然不行，但至少印刷体还有退路。 */
                    host.toast('本地离线识别失败：' + String((e && (e as Error).message) || e) + '，改用系统 OCR 再试一次', 4600);
                }
            }

            const a = await probeOcr(true);
            if (!a.ok) { host.toast(ocrReason(a), 4800); return null; }
            const r = await window.api.ocrRun?.(buf, lang);
            if (mySeq !== ocrSeq) return null;     // 又点了一次：这一代作废
            if (!r) throw new Error('没有返回');
            if (!r.ok) {
                if (r.error === 'no-engine') {
                    host.toast('系统没有可用的 OCR 语言包' + (r.langs ? `（只有：${r.langs}）` : '') + '，请到 Windows 设置里添加', 4800);
                } else if (r.error === 'no-lang') {
                    host.toast(`系统里没有「${LANG_NAME[lang] || lang}」的识别包，换「自动」或添加该语言`, 4200);
                } else if (r.error === 'ocr-timeout') {
                    host.toast('识别超时（45 秒）：这张图可能太大或引擎卡住了，试试先缩到 4K 以内', 4800);
                } else {
                    host.toast('识别失败：' + (r.error || '未知错误'), 3600);
                }
                return r;
            }
            const text = tidy(r.text || '');
            const lines = r.lines || [];
            cache.set(key, { text, lines });
            while (cache.size > OCR_CACHE_MAX) cache.delete(cache.keys().next().value as string);
            applyOcr(text, lines, src, c.width, false);
            return { ...r, text, lines };
        } catch (e) {
            host.toast('识别失败：' + String((e && (e as Error).message) || e), 3200);
            return null;
        } finally {
            if (mySeq === ocrSeq) { ocrBusy = false; syncPanel(); }
        }
    }

    function applyOcr(
        text: string, lines: Array<{ t: string; x: number; y: number; w: number; h: number }>,
        src: BitmapSrc, inputW: number, cached: boolean
    ): void {
        ocrText = text;
        ocrLines = lines;
        ocrFor = src;
        /* 识别图上的坐标 → 文档坐标。**分母必须是文档宽，不是位图宽**：
           预览位图可能是 1500 长边的缩图，拿它换算出来的字会整体缩小到 1/4。 */
        const doc = host.docSize();
        ocrScale = (doc ? doc.w : src.width) / Math.max(1, inputW);
        const box = $('scText') as HTMLTextAreaElement | null;
        if (box) box.value = text;
        const toA = $('scToAnno') as HTMLButtonElement | null;
        if (toA) toA.disabled = !lines.length;
        host.toast(text
            ? `识别完成${cached ? '（缓存）' : ''} · ${text.length} 字`
            : '没识别到文字：字太小或太糊，先提高对比再试', text ? 2200 : 4200);
        syncPanel();
    }

    async function copyText(): Promise<void> {
        const box = $('scText') as HTMLTextAreaElement | null;
        const text = box ? box.value : ocrText;
        if (!text.trim()) { host.toast('还没有识别结果', 1800); return; }
        try {
            await navigator.clipboard.writeText(text);
            host.toast('已复制到剪贴板', 1500);
        } catch {
            box?.select();
            document.execCommand('copy');
            host.toast('已复制', 1500);
        }
    }

    async function saveTxt(): Promise<void> {
        const box = $('scText') as HTMLTextAreaElement | null;
        const text = (box ? box.value : ocrText) || '';
        if (!text.trim()) { host.toast('还没有识别结果', 1800); return; }
        const base = host.fileName().replace(/\.[^.]+$/, '') || '识别文字';
        await host.saveText(`${base}_文字.txt`, text);
    }

    function textBack(): number {
        if (!ocrLines.length) { host.toast('先识别一次文字', 1800); return 0; }
        if (ocrFor && ocrFor !== host.view()) { host.toast('图片已经换过了，请重新识别', 2400); return 0; }
        const n = host.onTextBack(ocrLines, ocrScale);
        if (n) host.toast(`已放回 ${n} 行文字，可直接点选修改`, 2600);
        else host.toast('没有可放回的文字', 2000);
        return n;
    }

    /* ---------------- 生命周期 ---------------- */

    function compose(): BitmapSrc | null {
        /* 画面上看到的那张（含调色与扫描）。没开扫描时就是原始画面。 */
        return host.view();
    }

    /** 「完成」= 收起面板，参数留着（导出时才写成像素）。与调色的「完成」同义 */
    function closePanel(): void {
        if (!active()) return;
        clearTimeout(timer);
        $('sc').hidden = true;
        host.onPreview();
    }

    bindPanel();

    return {
        open(): void {
            /* R2 扫描 4：参数只属于一张图。换图之后第一次开面板先对账 ——
               上一张的底色/阈值在这里作废，下面按「首次」重新给文档预设。 */
            if (pFor !== host.docKey()) {
                pFor = host.docKey();
                P = null;
                cv = null;
                cvFor = null;
                stats = null;
                clearOcr();
            }
            /* 第一次打开时给「文档」预设（= SCAN0，黑白）。
               2026-12-05 用户改口：这是「扫描件」工具，进去就该是扫描件的默认样子，
               空面板反而要用户自己点一下「文档」才知道能干什么。R2 原话「进页面默认黑白」。
               （更早那版默认文档时被投诉「整个图片都白了」—— 那次是把文档预设当成了
               通用图片工具的默认值；现在工具改名成扫描件，语义对上了。）
               注意只有**首次**给：已经有参数（用户调过）就沿用，别把人的调整抹掉。 */
            if (!P) P = { ...SCAN0 };
            /* D4：进面板这一刻的参数就是「重置」要回到的地方。
               放在默认值之后取 —— 以前取的时机在默认值之前（首次进面板 enter 是 null），
               于是「重置」只能退到出厂值（彩色），而不是用户看到的黑白。 */
            enter = { ...P };
            /* 这一份参数从现在起属于当前文档（换图时 invalidate/open 拿它对账） */
            pFor = host.docKey();
            $('sc').hidden = false;
            syncPanel();
            /* 本地组件就绪时不再启动 Windows OCR 探针：那会拉起一个 PowerShell
               常驻进程，既拖慢面板打开，也在用户已经不使用系统 OCR 时白占内存。
               只有本地组件缺失/损坏时才探系统引擎，作为回退。 */
            void probeLocal().then((s) => {
                syncPanel();
                if (!s || !s.ready) void probeOcr().then(() => syncPanel());
            });
            flush();
        },
        close: closePanel,
        active,
        p: () => P,
        preview: () => (P ? cv : null),
        previewFor: () => cvFor,
        stats: () => stats,
        invalidate,
        request,
        flush,
        settled,
        set(next): void {
            if (next === null) { cancelAllNow(); return; }
            P = sanitizeScan({ ...(P || SCAN0), ...next });
            pFor = host.docKey();   /* 程序路径 set 也算「这张图的参数」 */
            afterChange();
        },
        reset: resetP,
        cancelAll: cancelAllNow,
        preset(id: string): ScanParams | null {
            const x = SCAN_PRESETS.find((n) => n.id === id);
            if (!x) return null;
            P = { ...x.p };
            pFor = host.docKey();
            afterChange();
            return P;
        },
        ocr,
        /** 面板上那条「缺语言包怎么办」的真实现状（门禁读 DOM，不读变量） */
        ocrHelp: () => {
            const box = $('scOcrHelp') as HTMLElement | null;
            const txt = $('scOcrHelpTxt');
            const btn = $('scOcrSet') as HTMLButtonElement | null;
            return {
                shown: !!box && !box.hidden,
                text: txt ? String(txt.textContent || '') : '',
                btn: btn ? String(btn.textContent || '') : ''
            };
        },
        /** 重新探一次引擎并刷面板（门禁用：换掉 api.ocrProbe 再让面板重认） */
        reprobe: async (): Promise<void> => {
            const s = await probeLocal(true);
            if (!s || !s.ready) await probeOcr(true);
            syncPanel();
        },
        /** 仅测试：假装引擎不可用（null = 回到真实探测）。见 availFake 的注释 */
        fakeAvail: (v: { ok: boolean; langs?: string; error?: string } | null): void => {
            availFake = v;
            avail = null;
        },
        textBack,
        ocrState: () => ({
            busy: ocrBusy,
            lines: ocrLines.length,
            lang: (($('scLang') as HTMLSelectElement | null)?.value) || 'auto',
            text: ocrText,
            avail,
            local: localStatus,
            localDl
        }),
        compose
    };
}
