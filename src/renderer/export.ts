/* 导出面板（F10 ·  批量/浮窗改版）—— 输出设置、体积估算、另存为/批量的入口
 *
 * 这个面板只做三件事：改设置、显示「最终尺寸 × 预计体积」、把动作交给主程序。
 * 真正的编码在主进程（sharp + shared/bmp + shared/ico），**这里绝不自己编码图片** ——
 * 一旦渲染层也编一次，就会出现「预览的体积」和「存下来的体积」两套数。
 *
 * 的三档（用户 2026-12-13 定稿）：
 *   普通：只换格式/尺寸；画质固定 92；可保留 EXIF；可加文字水印。
 *   压缩：JPG/WebP；质量杆 + KB/MB 体积上限；自定义尺寸只缩不放；EXIF 固定剥离。
 *   增强：2K/4K/8K/A4/A5；标准插值或 Real-ESRGAN AI 超分；不放质量杆与体积上限。
 *
 * 三档不是三套面板：**只有当前档有意义的设置项才显示**。隐藏项必须清零，
 * 不能只是 display:none 之后继续带着旧值进导出请求 —— 那会让「切档」变成骗人。
 *
 * （用户 2026-12-13 第二轮定稿）：
 *   · 面板顶部左边「导出」、右边「共 x 张」；下面是图片预览带（缩略图勾选做部分选择）；
 *   · 「另选」只是指示灯：有勾选就亮，清空就暗；旁边显示另选 n 张 + 文件名；
 *   · 高级设置改成可拖动浮窗，浮窗开着仍能操作预览区、输出路径与文件名；
 *   · 浮窗里多一层「范围」：通用作用于全部；微调只作用于当前勾选的图片。
 *     微调**不继承通用**：每次改动都把整份设置快照给当前勾选的图片，可以分多次
 *     对不同图片各调一套；导出时按设置签名分批，一次仍最多 10 张。
 *   · 水印直接在缩略图上预览；位置分「平铺（间距/行距）」与「自定义（边距）」。
 *
 * 为什么微调用快照而不是「继承通用再覆盖差异」：三档的可用项完全不同
 * （通用增强 + 微调压缩这种组合，差异字段无法表达）。整份快照让每张图的
 * 请求永远自洽，代价是微调过的图片不再跟随通用变化 —— 这正是用户要的语义。
 *
 * 关于估算（必须说清楚，否则会被当成本地实现去验收）：
 *   渲染层没有 sharp，但**有 canvas**。canvas.toBlob 走的是浏览器自己的编码器
 *   （jpeg / webp / png），把画面缩到 1/4 边长编一次，拿字节数按像素比外推。
 *   它与主进程的 sharp 编码器不是同一个实现，所以：
 *     - 只用来显示「约」与做目标体积的**起点**；
 *     - 判定永远看主进程编完的真实字节（targetKB 那条路在主进程里循环）；
 *     - BMP 用 bmpSize 的**精确公式**，不估；ICO 是容器、不估。
 *   误差量级：JPEG 实测 5–10%，WebP 更大（canvas 与 libwebp 的参数不完全对应）。
 *   面板上写「约」，就是不让人拿它当验收数。
 */
'use strict';

import {
    resolveSize, resolveSizeInfo, estimateFromSample, FMT_INFO, extToFmt,
    PRINT_PRESETS, isPrint, printLabel
} from '../shared/output';
import type { Fmt, SizeMode, SizeFit } from '../shared/output';
import { bmpSize } from '../shared/bmp';
import type { BitmapSrc } from '../shared/types';
import { DEFAULT_WM, WM_FONT, sanitizeWatermark, watermarkPlan } from '../shared/watermark';
import type { Watermark } from '../shared/watermark';

export type OutFmt = 'auto' | Fmt;
export type OutMode = 'normal' | 'compress' | 'enhance';
export type TargetUnit = 'kb' | 'mb';
/** 高级浮窗里的作用范围：通用 = 全部；微调 = 当前勾选的图片 */
export type OutScope = 'general' | 'tune';
/** 多页 PDF 的页序：工作台顺序（选择集合的原始顺序）/ 按文件名自然排序 / 每张各导一个 PDF */
export type PdfOrder = 'workbench' | 'name' | 'each';

/** 这一批要导出哪几张（面板预览带用；path 是盘上路径） */
export interface OutTarget {
    path: string;
    name: string;
}

export type OutSet = {
    /** 普通 / 压缩 / 增强 */
    mode: OutMode;
    /** 'auto' = 跟源文件一样的格式（只有普通档允许） */
    fmt: OutFmt;
    size: SizeMode;
    /** 1..100，只对压缩档的有损格式生效；普通/增强固定 92 */
    quality: number;
    /** 0 = 不限制（只有压缩档用） */
    targetKB: number;
    /** 体积输入框的单位（只影响显示；targetKB 永远是 KB） */
    targetUnit: TargetUnit;
    /** JPG/BMP/PDF 的铺底色；面板不再暴露，保留内部默认白 */
    bg: string;
    /** 保留拍摄信息（P1-14）。压缩档固定 false（面板上可见但禁用）。 */
    keepMeta: boolean;
    /** 允许插值放大（普通档的 A4/A5/自定义）；压缩档恒 false；增强档恒 true */
    allowUp: boolean;
    /** 增强档：true = Real-ESRGAN，false = Lanczos3 */
    aiUpscale: boolean;
    watermark: Watermark;
};

export const DEFAULT_OUT: OutSet = {
    mode: 'normal',
    fmt: 'auto',
    size: 'keep',
    quality: 92,
    targetKB: 0,
    targetUnit: 'kb',
    bg: '#ffffff',
    keepMeta: true,
    allowUp: false,
    aiUpscale: false,
    watermark: { ...DEFAULT_WM }
};

/** 一份全新的「原图信息，不做修改」设置。取消通用/微调时回到这里。 */
function defaultOut(): OutSet {
    return { ...DEFAULT_OUT, watermark: { ...DEFAULT_WM } };
}

/** 每档真正提供的格式。压缩只留有损，增强只留能承载 AI 结果的三种。 */
const MODE_FMTS: Record<OutMode, OutFmt[]> = {
    normal: ['auto', 'jpeg', 'png', 'webp', 'bmp', 'ico', 'pdf'],
    compress: ['jpeg', 'webp'],
    enhance: ['png', 'jpeg', 'webp']
};

const MODE_LABEL: Record<OutMode, string> = { normal: '普通', compress: '压缩', enhance: '增强' };

export interface ExportHost {
    /** 当前画面（已完成几何/扫描/调色，未编码） */
    source(): BitmapSrc | null;
    /** 源图的显示尺寸（autoOrient 之后） */
    srcSize(): { w: number; h: number } | null;
    /** 这张图是不是主窗口当前打开的那张（单张导出从工作台选一张没在看的图时，不能拿主画布尺寸冒充） */
    isCurrent(path: string): boolean;
    /** 源文件的格式（auto 时用它决定目标格式） */
    srcFmt(): Fmt | null;
    onSaveAs(): void;
    pickDest(): void;
    openRename(): void;
    onCancel(): void;
    toast(msg: string, ms?: number): void;
    /** 水印预览/参数变化后让画布重画一帧 */
    redraw(): void;
    /** AI 超分组件四验；缺失时面板显示下载入口 */
    upscaleStatus(): Promise<{ ready: boolean; totalBytes?: number; dir?: string; missing?: string[]; broken?: string[]; error?: string }>;
    /** 打开 Real-ESRGAN 组件目录（手动放/检查文件用） */
    openUpscaleFolder(): void;
    /** 触发下载。返回最终结果，进度同时通过 onUpscaleProgress 推。
     *  为什么要有返回值：主进程只推 start/bytes/retry/extract/verify，**不推 done/error**，
     *  所以「下载结束」这件事只能靠这个 Promise 收口；否则面板会永远停在「正在下载…」。 */
    downloadUpscale(): Promise<{ ok: boolean; error?: string } | null>;
    /** 订阅下载进度，返回取消订阅函数 */
    onUpscaleProgress(cb: (p: { phase: string; got?: number; total?: number; err?: string }) => void): () => void;
    exportPlan(): { n: number; mode: 'one' | 'many' };
    dest(): string;
    namePreview(): { names: string[]; total: number; error: string };
    /** 文件名行：逐张图片的导出名（即使这一批要合成一个 PDF，也保留逐张名给“文件名顺序”用） */
    imageNamePreview(): { names: string[]; total: number; error: string };
    /** PDF 页序右侧的“名称”：不含 .pdf 的 stem；每张模式不使用 */
    pdfName(): string;
    /** 输入 PDF 名称；空串 = 回到默认名（当前页序第一张） */
    setPdfName(name: string): void;
    /** 改名后让预览带同步显示最终文件名；返回顺序与 targets 一致 */
    allNames?(): string[];
    /** 缩略图（预览带用）。返回 dataURL，失败/没有缩略图返回 null */
    thumb(path: string): Promise<string | null>;
    /** 读文件头取真实尺寸（预览带是多张时读数不能拿缩略图尺寸冒充源尺寸） */
    srcSizeOf(path: string): Promise<{ w: number; h: number } | null>;
}

export interface ExportCtl {
    open(): Promise<void>;
    close(): void;
    active(): boolean;
    get(): OutSet;
    /** 面板上此刻正在编辑的那份（微调时是草稿，通用时等于 get） */
    panel(): OutSet;
    /** 某一具体图片实际会用的设置（微调快照优先，否则通用） */
    settingsFor(path: string): OutSet;
    /** 已保存的那一层（微调优先，否则通用），不含高级设置浮窗草稿 */
    savedSettingsFor(path: string): OutSet;
    /** 按设置签名分好组的导出批次（相同设置的图片合成一批） */
    groups(): Array<{ set: OutSet; paths: string[] }>;
    /** 这一批的目标（面板预览带） */
    targets(): OutTarget[];
    /** 当前勾选的路径（空数组 = 没有另选） */
    selected(): string[];
    /** 预览带正在看的那张 */
    currentPath(): string;
    showPath(path: string): void;
    setTargets(list: OutTarget[], focusPath?: string): void;
    scope(): OutScope;
    setScope(s: OutScope): void;
    set(p: Partial<OutSet>): void;
    effFmt(): Fmt;
    /** 指定图片 + 指定设置时真正会写出的格式（auto 按那张图的扩展名解析） */
    effFmtFor(path: string, set?: OutSet): Fmt;
    outSize(): { w: number; h: number } | null;
    estimate(): Promise<number>;
    readout(): { w: number; h: number; bytes: number; note: string; dpi: number | null };
    applyAndEstimate(p: Partial<OutSet>): Promise<{ w: number; h: number; bytes: number; note: string }>;
    fit(): SizeFit | null;
    mmLine(): string;
    mode(): 'one' | 'many';
    /** 水印文字在 100px 字号下的宽度（渲染层量，主进程用同比值生成 SVG） */
    wmTextRatio(): number;
    /** 指定文字的水印宽度比（批量里每张水印文字可能不同） */
    wmTextRatioFor(text: string): number;
    /** 当前档位真正会写出的格式列表（面板重建下拉框用） */
    fmtOptions(): OutFmt[];
    /** 多张且全部设置为 PDF：显示 PDF 页序/名称行（不代表一定合并，见 isMultiPDF） */
    isPdfBatch(): boolean;
    /** 这一批里最终是 PDF 的张数（其余是别的格式） */
    pdfCount(): number;
    /** 多张且全部设置为 PDF，且页序不是“每张”：这次要合成一个多页 PDF */
    isMultiPDF(): boolean;
    pdfOrder(): PdfOrder;
    setPdfOrder(o: PdfOrder): void;
}

const $ = (id: string) => document.getElementById(id) as HTMLElement | null;

function supportsTargetKB(fmt: Fmt): boolean {
    return fmt === 'jpeg' || fmt === 'webp';
}

function isPixelPreset(m: unknown): boolean {
    return m === '2k' || m === '4k' || m === '8k';
}

const MIME: Record<string, string> = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' };

export function createExportCtl(host: ExportHost): ExportCtl {
    const cloneSet = (c: OutSet): OutSet => ({ ...c, size: cloneSize(c.size), watermark: { ...c.watermark } });
    /** 通用设置：未被微调图片的兜底；也是「通用」入口编辑的那一份 */
    let general: OutSet = defaultOut();
    /* 面板上控件都在读写 `st`。S38 起没有「范围」切换：
       打开通用/微调时把 `st` 指向一份草稿，保存才写回，× 丢弃。 */
    let st: OutSet = general;
    let scope: OutScope = 'general';
    /** 浮窗当前入口；null = 没开。 */
    let popEntry: OutScope | null = null;
    /** 浮窗里的设置草稿；保存前不写进 general / perImage。 */
    let draft: OutSet | null = null;
    /** 保存过一次通用设置后「通用」按钮点亮（只影响显示，不改变语义）。 */
    let generalSaved = false;
    /** 每张图的微调快照（不继承通用；通用只兜底没被微调的图） */
    let perImage = new Map<string, OutSet>();
    let targetList: OutTarget[] = [];
    let selectedPaths: string[] = [];
    let focusPath = '';
    /** 多页 PDF 页序记忆（本次面板内有效；每次 setTargets 回到工作台顺序） */
    let pdfOrder: PdfOrder = 'workbench';
    /** 单张导出时，目标恰好是主窗口正在看的那张：尺寸/格式可以用主画布（含未保存的编辑） */
    let singleLive = true;
    /** 预览图缓存：path → { img, w, h } */
    const thumbs = new Map<string, { img: HTMLImageElement; w: number; h: number }>();
    /** 源图真实尺寸（文件头；预览带读数用，不能拿缩略图尺寸冒充） */
    const sizes = new Map<string, { w: number; h: number }>();
    let thumbGen = 0;
    let popOpen = false;
    let popMoved = false;
    let popDirty = false;
    let est = -1;
    let estKey = '';
    let estTimer = 0;
    /** 普通档「允许插值放大」的记忆：压缩固定关、增强固定开，切回普通时恢复 */
    let upMem = false;
    /** 高级浮窗宽高输入之间的锁：true = 按比例联动；false = 宽高分别输入 */
    let dimLocked = true;
    /** 锁定时用的宽高比；选「自定义」时取源图，解锁后改尺寸再锁上则取当前输入 */
    let dimRatio = 1;
    /** 普通/增强档「保留拍摄信息」的记忆：切到压缩强制关，切回时恢复 */
    let metaMem = true;
    let fmtSig = '';
    let sizeSig = '';
    let aiState: { ready: boolean; totalBytes?: number; dir?: string; missing?: string[]; broken?: string[]; error?: string } | null = null;
    let aiBusy = false;
    /* 最后一条进度文本。syncAiState 每次都重建整块 DOM，重建后必须能立刻回填 ——
       否则下载中每重绘一次，百分比就被清成空白，看起来就是「一直不动」。 */
    let aiProgText = '';
    /* 下载失败的说明。有值时用红字留在面板上（带「重试」按钮），不再只弹一个会消失的 toast。 */
    let aiErrText = '';
    let wmRatioCache: { text: string; ratio: number } = { text: '', ratio: 0 };
    /** 自定义模式上次的九宫格位置：从平铺切回来时恢复它，而不是回到默认 */
    let lastCustomPos: Exclude<Watermark['pos'], 'tile'> = DEFAULT_WM.pos === 'tile' ? 'se' : DEFAULT_WM.pos;

    const currentTarget = (): OutTarget | null => {
        if (!targetList.length) return null;
        return targetList.find((t) => t.path === focusPath) || targetList[0];
    };

    /** 当前预览这张图的源尺寸：单张若是主窗口这张用主画布（含编辑后的尺寸），
        单张从工作台选了另一张则用文件头尺寸；多张仍用缩略图带读到的真实尺寸。 */
    function srcSizeNow(): { w: number; h: number } | null {
        /* 微调时读数口径跟「正在改的那几张」一致，而不是跟着只是被预览的那张 */
        const pick = (scope === 'tune' && selectedPaths.length)
            ? selectedPaths[0]
            : (currentTarget()?.path || '');
        if (targetList.length > 1 && pick) {
            const sz = sizes.get(pick);
            if (sz) return { w: sz.w, h: sz.h };
            /* 缩略图是 160×160 的比例图，不能拿来冒充源尺寸；
               多张时源尺寸还在读就返回 null，等 setTargets 里的
               srcSizeOf 回来再刷新，避免尺寸框先闪一个错的数。 */
            return null;
        }
        if (singleLive) return host.srcSize();
        const sz = pick ? sizes.get(pick) : null;
        return sz ? { w: sz.w, h: sz.h } : null;
    }

    function srcFmtFor(path: string): Fmt | null {
        const t = targetList.find((x) => x.path === path);
        if (t && path === focusPath && targetList.length <= 1 && singleLive) return host.srcFmt();
        const ext = (/\.[^./\\]+$/.exec(path) || [''])[0];
        return extToFmt(ext);
    }

    function effFmtFor(path: string, setIn?: OutSet): Fmt {
        const s = setIn || settingsFor(path);
        if (s.fmt !== 'auto') return s.fmt;
        return srcFmtFor(path) || 'png';
    }

    function settingsFor(path: string): OutSet {
        /* 浮窗开着时，预览/缩略图/读数吃草稿；真正导出会被锁住，保存后才写回。 */
        if (popOpen && draft) {
            if (popEntry === 'general' && !perImage.has(path)) return cloneSet(draft);
            if (popEntry === 'tune' && tuneTargets().includes(path)) return cloneSet(draft);
        }
        const hit = perImage.get(path);
        return cloneSet(hit || general);
    }

    /** 只要**已保存**的那一层（微调快照优先，否则通用），不含浮窗草稿。
     *  导出面板上「PDF 页序 / 名称」这一排按它算 —— 保存之后才出现。 */
    function savedFor(path: string): OutSet {
        const hit = perImage.get(path);
        return cloneSet(hit || general);
    }

    function signatureOf(s: OutSet): string {
        return JSON.stringify([
            s.mode, s.fmt, s.size, s.quality, s.targetKB, s.targetUnit, s.bg,
            s.keepMeta, s.allowUp, s.aiUpscale, s.watermark
        ]);
    }

    function groups(): Array<{ set: OutSet; paths: string[] }> {
        const out: Array<{ set: OutSet; paths: string[] }> = [];
        for (const t of targetList) {
            const s = settingsFor(t.path);
            const sig = signatureOf(s);
            const hit = out.find((g) => signatureOf(g.set) === sig);
            if (hit) hit.paths.push(t.path);
            else out.push({ set: s, paths: [t.path] });
        }
        return out;
    }

    /** 微调作用对象：**必须是勾选的那几张**，单张也一样。
     *  （用户 2026-12-14）：单张导出时没勾选也能点「微调」，跟批量「先选图再微调」的规则打架。
     *  统一成一条：没勾选 → tuneTargets 为空 → 按钮置灰、点开也会被 canOpen 拦下。 */
    function tuneTargets(): string[] {
        return selectedPaths.slice();
    }

    /**
     * 当前勾选集合的状态：
     *   empty   = 批量没勾选
     *   general = 勾选的都没微调（或单张没微调）
     *   tune    = 勾选的都已微调，且快照完全一致
     *   mixed   = 有的通用有的微调，或微调快照不同
     * 单张永远不可能 mixed。
     */
    function selectionStatus(): 'empty' | 'general' | 'tune' | 'mixed' {
        if (targetList.length === 1) {
            return perImage.has(targetList[0].path) ? 'tune' : 'general';
        }
        if (!selectedPaths.length) return 'empty';
        const sigs = selectedPaths.map((p) => {
            const hit = perImage.get(p);
            return hit ? signatureOf(hit) : 'general';
        });
        const uniq = new Set(sigs);
        if (uniq.size !== 1) return 'mixed';
        return sigs[0] === 'general' ? 'general' : 'tune';
    }

    function canOpen(entry: OutScope): boolean {
        if (!targetList.length) return false;
        if (selectionStatus() === 'mixed') return false;
        if (entry === 'general') return true;
        return tuneTargets().length > 0;
    }

    function setScope(next: OutScope): void {
        if (!canOpen(next)) {
            host.toast(selectionStatus() === 'mixed' ? '请分别设置' : '先在缩略图上勾选要微调的图片', 2600);
            return;
        }
        openPop(next);
    }

    function setSelection(list: string[]): void {
        const valid = list.filter((p) => targetList.some((t) => t.path === p));
        selectedPaths = Array.from(new Set(valid));
        /* 微调浮窗开着时改勾选，目标集合已经变了：直接丢弃草稿并收起，
           避免把 A 的设置保存到 B。单张只有一个对象，不受影响。 */
        if (popOpen && popEntry === 'tune' && targetList.length > 1) {
            closePop();
        }
        syncPanel();
        /* 清空/取消勾选必须把复选框也恢复：只改数据不改视图，
           下一次点别的图时「全部已勾选」会把刚清掉的又算回来。 */
        renderStrip();
    }

    function setTargets(list: OutTarget[], focus?: string): void {
        if (list && list.length > 10) {
            host.toast(`一次最多导出 10 张：这次只带前 10 张（共选了 ${list.length} 张）`, 3600);
            list = list.slice(0, 10);
        }
        targetList = (list || []).slice();
        perImage = new Map();
        selectedPaths = [];
        pdfOrder = 'workbench';
        popOpen = false;
        popEntry = null;
        draft = null;
        popDirty = false;
        scope = 'general';
        st = general;
        dimLocked = true;
        dimRatio = 1;
        /* 每次开面板，浮窗回到默认位（贴着导出面板右侧）；面板内的拖动照旧生效 */
        popMoved = false;
        const popEl = $('exAdvPop');
        if (popEl) { popEl.hidden = true; popEl.style.left = ''; popEl.style.top = ''; }
        focusPath = focus && targetList.some((t) => t.path === focus) ? focus : (targetList[0]?.path || '');
        /* 单张且正是主窗口这张：读数/估量走主画布；否则走文件头尺寸，别把主窗口那张冒充目标。 */
        singleLive = targetList.length === 1 && host.isCurrent(focusPath);
        const gen = ++thumbGen;
        thumbs.clear();
        sizes.clear();
        buildStrip();
        for (const t of targetList) {
            void host.srcSizeOf(t.path).then((sz) => {
                if (!sz || gen !== thumbGen) return;
                sizes.set(t.path, sz);
                if (t.path === focusPath) {
                    estKey = '';
                    syncPanel();
                    schedule();
                }
            }).catch(() => null);
            void host.thumb(t.path).then((url) => {
                if (!url || gen !== thumbGen) return;
                const img = new Image();
                img.onload = () => {
                    if (gen !== thumbGen) return;
                    thumbs.set(t.path, { img, w: img.naturalWidth || 1, h: img.naturalHeight || 1 });
                    renderPreview();
                    renderStrip();
                    estKey = '';
                    schedule();
                };
                img.src = url;
            }).catch(() => null);
        }
        syncPanel();
    }

    function ratioForText(text: string): number {
        const s = String(text || '');
        if (!s) return 0;
        if (wmRatioCache.text === s) return wmRatioCache.ratio;
        const cv = document.createElement('canvas');
        const g = cv.getContext('2d');
        if (!g) return 0.6;
        g.font = `100px ${WM_FONT}`;
        const ratio = Math.max(0.1, g.measureText(s).width / 100);
        wmRatioCache = { text: s, ratio };
        return ratio;
    }

    /* ---------------- 预览带 ---------------- */

    function bigCanvas(): HTMLCanvasElement | null {
        return $('exBigCv') as HTMLCanvasElement | null;
    }

    function drawWmOn(g: CanvasRenderingContext2D, wm: Watermark, x: number, y: number, w: number, h: number): void {
        if (!wm.on || !wm.text.trim() || w <= 0 || h <= 0) return;
        const P = watermarkPlan(wm, w, h, ratioForText(wm.text));
        g.save();
        g.globalAlpha = Math.max(0, Math.min(1, wm.opacity / 100));
        g.fillStyle = wm.color;
        g.font = `${P.fontPx}px ${WM_FONT}`;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        /* 平铺会多铺一圈保证接缝：预览里这一圈必须裁在图片内，
           否则字会落到缩略图外的黑边上（导出端本来就被画布裁掉）。 */
        g.beginPath();
        g.rect(x, y, w, h);
        g.clip();
        for (const pt of P.points) {
            g.save();
            g.translate(x + pt.cx, y + pt.cy);
            g.rotate(P.angle * Math.PI / 180);
            g.fillText(wm.text, 0, 0, P.textW);
            g.restore();
        }
        g.restore();
    }

    function renderPreview(): void {
        const cv = bigCanvas();
        const t = currentTarget();
        if (!cv) return;
        const hostEl = $('exBig');
        const cw = Math.max(1, Math.round((hostEl?.clientWidth || 430)));
        const ch = Math.max(120, Math.round((hostEl?.clientHeight || 210)));
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        cv.width = Math.round(cw * dpr);
        cv.height = Math.round(ch * dpr);
        cv.style.width = cw + 'px';
        cv.style.height = ch + 'px';
        const g = cv.getContext('2d');
        if (!g) return;
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, cw, ch);
        g.fillStyle = '#101114';
        g.fillRect(0, 0, cw, ch);
        const th = t ? thumbs.get(t.path) : null;
        if (t && th) {
            const k = Math.min(cw / th.w, ch / th.h);
            const dw = Math.max(1, th.w * k);
            const dh = Math.max(1, th.h * k);
            const dx = (cw - dw) / 2;
            const dy = (ch - dh) / 2;
            try {
                g.drawImage(th.img, dx, dy, dw, dh);
            } catch { /* 解码失败的缩略图不画，保留底色 */ }
            const set = settingsFor(t.path);
            drawWmOn(g, set.watermark, dx, dy, dw, dh);
        }
        const nm = $('exPrevName');
        if (nm) nm.textContent = t ? t.name : '';
        const idx = $('exPrevIdx');
        if (idx) {
            const i = targetList.findIndex((x) => x.path === focusPath);
            idx.textContent = targetList.length > 1 ? `${Math.max(1, i + 1)} / ${targetList.length}` : '';
        }
        const prev = $('exBigPrev');
        const next = $('exBigNext');
        if (prev) prev.hidden = targetList.length <= 1;
        if (next) next.hidden = targetList.length <= 1;
    }

    function drawThumb(t: OutTarget, cv: HTMLCanvasElement): void {
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const cw = 88;
        const ch = 64;
        cv.width = Math.round(cw * dpr);
        cv.height = Math.round(ch * dpr);
        cv.style.width = cw + 'px';
        cv.style.height = ch + 'px';
        const g = cv.getContext('2d');
        if (!g) return;
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.fillStyle = '#0c0d10';
        g.fillRect(0, 0, cw, ch);
        const th = thumbs.get(t.path);
        if (!th) return;
        const k = Math.min(cw / th.w, ch / th.h);
        const dw = Math.max(1, th.w * k);
        const dh = Math.max(1, th.h * k);
        const dx = (cw - dw) / 2;
        const dy = (ch - dh) / 2;
        try { g.drawImage(th.img, dx, dy, dw, dh); } catch { return; }
        const set = settingsFor(t.path);
        drawWmOn(g, set.watermark, dx, dy, dw, dh);
    }

    /** 改名/换格式只改文字，不重画缩略图（滑块连发时也不该整条重画） */
    function updateStripNames(): void {
        const strip = $('exStrip');
        if (!strip) return;
        strip.querySelectorAll<HTMLElement>('.ex-thumb').forEach((cell) => {
            const p = cell.dataset.path || '';
            const t = targetList.find((x) => x.path === p);
            const nm = cell.querySelector<HTMLElement>('.ex-thumbname');
            if (t && nm && nm.textContent !== t.name) nm.textContent = t.name;
            if (t) cell.title = t.name;
        });
    }

    /** 让当前预览的缩略图滚进可视区；列表很长时手动滚轮也不会把它带回来 */
    function scrollStripToFocus(): void {
        const strip = $('exStrip') as HTMLElement | null;
        if (!strip || strip.hidden) return;
        const cell = Array.from(strip.querySelectorAll<HTMLElement>('.ex-thumb'))
            .find((x) => x.dataset.path === focusPath);
        if (!cell) return;
        const max = Math.max(0, strip.scrollWidth - strip.clientWidth);
        /* 居中比「贴边」更容易看出前后还有几张；到头时自然夹住。
           用两边的 rect 差值而不是 cell.offsetLeft：offsetParent 不一定是 strip
           （#ex 是定位元素时会多算面板内边距）。 */
        const sr = strip.getBoundingClientRect();
        const cr = cell.getBoundingClientRect();
        const at = cr.left - sr.left + strip.scrollLeft;
        const want = Math.max(0, Math.min(max, at - (strip.clientWidth - cell.offsetWidth) / 2));
        if (Math.abs(strip.scrollLeft - want) > 2) strip.scrollTo({ left: want, behavior: 'smooth' });
    }

    function buildStrip(): void {
        const strip = $('exStrip');
        if (!strip) return;
        strip.textContent = '';
        strip.hidden = targetList.length <= 0;
        for (const t of targetList) {
            const cell = document.createElement('div');
            cell.className = 'ex-thumb';
            cell.dataset.path = t.path;
            cell.title = t.name;
            const cv = document.createElement('canvas');
            const chk = document.createElement('input');
            chk.type = 'checkbox';
            chk.className = 'ex-chk';
            chk.dataset.path = t.path;
            chk.setAttribute('aria-label', `勾选 ${t.name}`);
            chk.title = '勾选后可「另选」/「微调」这几张';
            chk.addEventListener('click', (e) => e.stopPropagation());
            chk.addEventListener('change', () => {
                const now = Array.from(strip.querySelectorAll<HTMLInputElement>('input.ex-chk:checked'))
                    .map((x) => x.dataset.path || '');
                setSelection(now);
            });
            const nm = document.createElement('span');
            nm.className = 'ex-thumbname';
            nm.textContent = t.name;
            cell.addEventListener('click', (e) => {
                /* 点图片只切预览，点勾选框只改勾选。
                   以前 cell 是 <label>，缩略图/文件名也会顺手翻复选框；现在用普通 div，
                   复选框自己 stopPropagation，点图片不会再改变选择。 */
                if ((e.target as HTMLElement).closest('input')) return;
                e.preventDefault();
                showPath(t.path);
            });
            cell.appendChild(cv);
            cell.appendChild(chk);
            cell.appendChild(nm);
            strip.appendChild(cell);
            drawThumb(t, cv);
        }
        renderStrip();
        scrollStripToFocus();
    }

    function renderStrip(): void {
        const strip = $('exStrip');
        if (!strip) return;
        strip.querySelectorAll<HTMLElement>('.ex-thumb').forEach((cell) => {
            const p = cell.dataset.path || '';
            const t = targetList.find((x) => x.path === p);
            const cv = cell.querySelector('canvas');
            if (cv && t) drawThumb(t, cv as HTMLCanvasElement);
            cell.classList.toggle('on', p === focusPath);
            cell.classList.toggle('sel', selectedPaths.includes(p));
            const chk = cell.querySelector<HTMLInputElement>('input.ex-chk');
            if (chk) chk.checked = selectedPaths.includes(p);
            const nm = cell.querySelector<HTMLElement>('.ex-thumbname');
            if (t && nm && nm.textContent !== t.name) nm.textContent = t.name;
            /* 微调过的图片给个小点：不点开也能知道这张不是通用设置 */
            cell.classList.toggle('tuned', perImage.has(p));
        });
    }

    function showPath(path: string): void {
        if (!targetList.some((t) => t.path === path)) return;
        focusPath = path;
        /* 浮窗没开时，底部读数跟当前预览的这张走：微调过的图显示它自己的设置，
           没微调过的显示通用，不能永远停在通用那一份。 */
        if (!popOpen) st = settingsFor(path);
        estKey = '';
        renderPreview();
        renderStrip();
        /* 列表跟着预览走：预览是第 9 张时，第 9 个缩略图要滚出来 */
        scrollStripToFocus();
        /* 预览切到另一张时，源尺寸/格式可能不同；尺寸框和读数要跟着刷新，
           否则「保持原尺寸」会停在上一次的 270×270。 */
        syncPanel();
        schedule();
    }

    function stepPreview(d: number): void {
        if (targetList.length <= 1) return;
        const i = Math.max(0, targetList.findIndex((t) => t.path === focusPath));
        const n = (i + d + targetList.length) % targetList.length;
        showPath(targetList[n].path);
    }

    function updateSelUi(): void {
        const pick = $('exPick');
        const info = $('exSelInfo');
        if (pick) {
            pick.classList.toggle('on', selectedPaths.length > 0);
            pick.title = selectedPaths.length ? '已另选：这次导出只写勾选的图片' : '没有另选：这一批全部导出';
        }
        updateSelInfo(info);
        syncEntryUi();
    }

    function updateSelInfo(info: HTMLElement | null): void {
        if (!info) return;
        if (!selectedPaths.length) {
            info.textContent = '未选择';
            info.classList.add('dim');
        } else {
            /* 只留「另选 n 张」。长文件名会把这一行撑成竖排，名称在缩略图下面已经能看到。 */
            info.textContent = `另选 ${selectedPaths.length} 张`;
            info.classList.remove('dim');
        }
    }

    /** 面板上的「通用/微调」入口 + 浮窗标题/保存按钮的可用态。 */
    function syncEntryUi(): void {
        const g = $('exGeneralBtn') as HTMLButtonElement | null;
        const t = $('exTuneBtn') as HTMLButtonElement | null;
        if (!g || !t) return;
        const status = selectionStatus();
        const mixed = status === 'mixed';
        const n = tuneTargets().length;
        /* 单张也要先勾选 —— 「未选择」就是灰的，与批量同一条规则。 */
        const noSel = !selectedPaths.length;
        const gOk = targetList.length > 0 && !mixed;
        const tOk = targetList.length > 0 && !mixed && n > 0;
        g.classList.toggle('on', generalSaved);
        g.classList.toggle('off', !gOk);
        t.classList.toggle('off', !tOk);
        g.setAttribute('aria-disabled', String(!gOk));
        t.setAttribute('aria-disabled', String(!tOk));
        g.setAttribute('aria-expanded', String(popOpen && popEntry === 'general'));
        t.setAttribute('aria-expanded', String(popOpen && popEntry === 'tune'));
        g.title = mixed ? '请分别设置（右键取消通用设置）'
            : (targetList.length === 1 ? '编辑通用设置（这张未被微调时使用）；右键取消通用设置' : '编辑未被微调图片的通用设置；右键取消通用设置');
        t.title = mixed ? '请分别设置（右键取消勾选的微调）'
            : (noSel ? '请先勾选要微调的图片；右键取消全部微调'
                : (targetList.length === 1 ? '编辑这张图片的微调设置；右键取消微调' : `编辑选中的 ${n} 张图片；右键取消勾选的微调`));
        const title = $('exAdvTitle');
        if (title) {
            title.textContent = popEntry === 'tune' ? '高级设置 · 微调' : '高级设置 · 通用';
        }
        const hint = $('exTunable');
        if (hint) {
            /* 「有 n 张可微调」：没有选中图片时留白；选中但状态不一致时也让位给「请分别设置」。 */
            hint.textContent = n > 0 && !mixed ? `有 ${n} 张可微调` : '';
        }
        const save = $('exAdvSave') as HTMLButtonElement | null;
        if (save) {
            save.disabled = !popOpen
                || (popEntry === 'tune' && (n === 0 || mixed));
            save.title = save.disabled
                ? '先选中一组状态一致、可以微调的图片'
                : '保存当前这一套设置并退出高级设置';
        }
    }

    function qualityNow(): number {
        return st.mode === 'compress' ? st.quality : 92;
    }

    function effFmt(): Fmt {
        if (st.fmt !== 'auto') return st.fmt;
        const t = currentTarget();
        if (t) return effFmtFor(t.path, st);
        const f = host.srcFmt();
        return f || 'png';
    }

    function fmtOptions(): OutFmt[] {
        return MODE_FMTS[st.mode].slice();
    }

    /** 这一批里最终会写成 PDF 的张数。微调可以把某几张改成别的格式，
     *  所以“通用是 PDF”不等于“这张是 PDF”。
     *  只看**已保存**的设置（savedFor），不含高级设置浮窗里的草稿 ——
     *  用户在浮窗里选了 PDF，要点了「保存」之后导出面板才出现 PDF 页序/名称，
     *  否则「保存」这个动作就没有意义了。 */
    function pdfCount(): number {
        return targetList.reduce((n, t) => n + (effFmtFor(t.path, savedFor(t.path)) === 'pdf' ? 1 : 0), 0);
    }

    /** 只要有 PDF 输出，就显示 PDF 页序/名称行（用户 2026-12-14：混合格式也要有）。 */
    function isPdfBatch(): boolean {
        return targetList.length >= 2 && pdfCount() >= 1;
    }

    /** 这一批的 PDF 输出写成一个文件（页序不是“每张”）；不是 PDF 的那几张照常各写各的。 */
    function isMultiPDF(): boolean {
        return isPdfBatch() && pdfOrder !== 'each';
    }

    function setPdfOrder(o: PdfOrder): void {
        pdfOrder = o === 'name' ? 'name' : o === 'each' ? 'each' : 'workbench';
        syncCount();
    }

    /** 压缩档自定义尺寸：每一轴都不许超过源图，超过就夹回去 */
    function effectiveSize(): SizeMode {
        const s = srcSizeNow();
        if (!s) return st.size;
        if (st.mode === 'compress' && typeof st.size === 'object' && st.size && 'w' in st.size) {
            const c = st.size as { w: number; h: number };
            return { w: Math.max(1, Math.min(Math.round(c.w) || s.w, s.w)), h: Math.max(1, Math.min(Math.round(c.h) || s.h, s.h)) };
        }
        return st.size;
    }

    function allowUpNow(): boolean {
        if (st.mode === 'enhance') return true;
        if (st.mode === 'compress') return false;
        return !!st.allowUp;
    }

    function outSize(): { w: number; h: number } | null {
        const s = srcSizeNow();
        if (!s) return null;
        return resolveSize(s.w, s.h, effectiveSize(), { allowUpscale: allowUpNow() });
    }

    function outFit(): SizeFit | null {
        const s = srcSizeNow();
        if (!s) return null;
        return resolveSizeInfo(s.w, s.h, effectiveSize(), { allowUpscale: allowUpNow() });
    }

    function upTip(): string {
        const f = outFit();
        const s = srcSizeNow();
        if (!s) return '';
        if (st.mode === 'compress') {
            if (typeof st.size === 'object' && st.size && 'w' in st.size && f) {
                const c = st.size as { w: number; h: number };
                if (c.w > s.w || c.h > s.h) {
                    return `压缩档只缩不放：输入 ${c.w}×${c.h} 已夹回 ${f.w}×${f.h}（源图 ${s.w}×${s.h}）`;
                }
            }
            return '';
        }
        if (st.mode === 'enhance') {
            if (st.aiUpscale && f && f.w * f.h <= s.w * s.h) {
                return `目标 ${f.w}×${f.h} 不大于源图 ${s.w}×${s.h}，AI 超分会自动跳过（按标准插值/保持原尺寸）`;
            }
            return '';
        }
        /* 普通档：A4/A5 或自定义尺寸不够时，告诉用户开关在哪 */
        if (!f || st.allowUp) return '';
        if (isPrint(st.size)) {
            if (!f.short || !f.box) return '';
            return `原图不足 ${f.box.w}×${f.box.h}，现在按 ${f.w}×${f.h} 输出（${f.dpi}dpi）；`
                + `要撑到框请勾选上面的「允许插值放大」—— 插值不产生细节`;
        }
        if (typeof st.size === 'object' && st.size && 'w' in st.size) {
            const c = st.size as { w: number; h: number };
            if (c.w > s.w || c.h > s.h) {
                return `自定义尺寸超过源图 ${s.w}×${s.h}，现在按 ${f.w}×${f.h} 输出；`
                    + `要放大请勾选上面的「允许插值放大」—— 插值不产生细节`;
            }
        }
        return '';
    }

    function mmLine(): string {
        const sz = st.size;
        if (!isPrint(sz)) return '';
        const f = outFit();
        if (!f || !f.box) return '打开一张图之后才有 dpi';
        const head = `${printLabel(sz)} = ${sz.mm.w}×${sz.mm.h}mm @${f.wantDpi}dpi → ${f.box.w}×${f.box.h}px`;
        const cur = `当前 ${f.w}×${f.h}px`;
        return f.note ? `${head} · ${cur} — ${f.note}` : `${head} · ${cur}（满页 ${f.dpi}dpi）`;
    }

    function sizeKey(): string {
        const sz = st.size;
        if (typeof sz === 'string') return sz;
        if (isPrint(sz)) {
            const want = sz.dpi > 0 ? Math.round(sz.dpi) : 300;
            const hit = PRINT_PRESETS.find((p) => p.mm.w === sz.mm.w && p.mm.h === sz.mm.h && p.dpi === want);
            return hit ? 'mm:' + hit.id : '';
        }
        return 'custom';
    }

    function cloneSize(m: SizeMode): SizeMode {
        if (typeof m === 'string') return m;
        if (isPrint(m)) return { mm: { w: m.mm.w, h: m.mm.h }, dpi: m.dpi };
        return { ...(m as object) } as SizeMode;
    }

    function customSize(): SizeMode {
        const s = srcSizeNow();
        if (!s) return 'keep';
        /* 进入自定义尺寸默认锁上，按源图比例联动；用户可点锁解开后分别输入。 */
        dimLocked = true;
        dimRatio = s.w / s.h || 1;
        return { w: s.w, h: s.h };
    }

    /** 切档：只保留这一档有意义的字段，其余清零/回到默认。 */
    function switchMode(mode: OutMode): void {
        if (st.mode === mode) return;
        const prev = st.mode;
        if (prev === 'normal') upMem = st.allowUp;
        if (prev !== 'compress') metaMem = st.keepMeta;
        st.mode = mode;
        if (mode === 'compress') {
            if (!MODE_FMTS.compress.includes(st.fmt)) st.fmt = 'jpeg';
            if (isPrint(st.size) || isPixelPreset(st.size)) st.size = 'keep';
            st.allowUp = false;
            st.keepMeta = false;
            st.quality = Math.max(1, Math.min(100, st.quality || 92));
            st.aiUpscale = false;
        } else if (mode === 'enhance') {
            if (!MODE_FMTS.enhance.includes(st.fmt)) st.fmt = 'png';
            if (!isPrint(st.size) && !isPixelPreset(st.size)) st.size = '2k';
            st.allowUp = true;
            st.keepMeta = metaMem;
            st.quality = 92;
            st.targetKB = 0;
        } else {
            if (!MODE_FMTS.normal.includes(st.fmt)) st.fmt = 'auto';
            if (isPixelPreset(st.size)) st.size = 'keep';
            st.allowUp = upMem;
            st.keepMeta = metaMem;
            st.quality = 92;
            st.targetKB = 0;
            st.aiUpscale = false;
        }
        if (mode !== 'compress') st.targetKB = 0;
        if (mode !== 'enhance') st.aiUpscale = false;
        syncPanel();
        schedule();
        host.redraw();
    }

    /* ---------------- 面板重建 ---------------- */

    function rebuildFmtOptions(): void {
        const sel = $('exFmt') as HTMLSelectElement | null;
        if (!sel) return;
        const list = fmtOptions();
        const sig = st.mode + ':' + list.join(',');
        if (sig !== fmtSig) {
            fmtSig = sig;
            sel.textContent = '';
            for (const f of list) {
                const op = document.createElement('option');
                op.value = f;
                op.textContent = f === 'auto' ? '原格式' : FMT_INFO[f as Fmt].label;
                sel.appendChild(op);
            }
        }
        if (!list.includes(st.fmt)) st.fmt = list[0];
        if (sel.value !== st.fmt) sel.value = st.fmt;
    }

    function rebuildSizeOptions(): void {
        const sel = $('exSize') as HTMLSelectElement | null;
        if (!sel) return;
        const list: Array<{ v: string; t: string }> = [];
        if (st.mode === 'normal') {
            list.push({ v: 'keep', t: '原尺寸' }, { v: 'custom', t: '自定义' },
                { v: 'mm:a4', t: 'A4' }, { v: 'mm:a5', t: 'A5' });
        } else if (st.mode === 'compress') {
            list.push({ v: 'keep', t: '原尺寸' }, { v: 'custom', t: '自定义' });
        } else {
            list.push({ v: '2k', t: '2K' }, { v: '4k', t: '4K' },
                { v: '8k', t: '8K' }, { v: 'mm:a4', t: 'A4' }, { v: 'mm:a5', t: 'A5' });
        }
        const sig = st.mode + ':' + list.map((x) => x.v).join(',');
        if (sig !== sizeSig) {
            sizeSig = sig;
            sel.textContent = '';
            for (const it of list) {
                const op = document.createElement('option');
                op.value = it.v;
                op.textContent = it.t;
                sel.appendChild(op);
            }
        }
        const key = sizeKey() || list[0].v;
        if (sel.value !== key) sel.value = key;
    }

    function syncModeButtons(): void {
        document.querySelectorAll<HTMLElement>('#exModes [data-mode]').forEach((b) => {
            b.classList.toggle('on', b.dataset.mode === st.mode);
            b.setAttribute('aria-selected', b.dataset.mode === st.mode ? 'true' : 'false');
        });
        const t = $('exModeTitle');
        if (t) t.textContent = MODE_LABEL[st.mode] + '设置';
    }

    function syncMm(): void {
        const on = isPrint(st.size);
        const f = on ? outFit() : null;
        const el = $('exMm');
        if (el) {
            el.hidden = !on;
            el.textContent = on ? mmLine() : '';
            el.classList.toggle('bad', !!f && !!f.short && st.mode !== 'enhance');
        }
        const row = $('exUpRow');
        const cb = $('exUp') as HTMLInputElement | null;
        const showUp = st.mode === 'normal' && st.size !== 'keep';
        if (row) row.hidden = !showUp;
        if (cb) { cb.checked = !!st.allowUp; cb.disabled = !showUp; }
        const tip = $('exUpTip');
        if (tip) {
            const t = upTip();
            tip.hidden = !t;
            tip.textContent = t;
            tip.classList.toggle('warn', !!t);
        }
        const modeNote = $('exModeNote');
        if (modeNote) {
            modeNote.hidden = true;
            modeNote.textContent = '';
        }
    }

    /* ---------------- 体积/画质/元数据/AI ---------------- */

    function syncFmtRows(): void {
        const fmt = effFmt();
        const lossy = !!FMT_INFO[fmt].lossy;
        /* 压缩档之外没有质量杆；压缩档的格式一定是 JPG/WebP（有损） */
        const qRow = $('exQRow');
        if (qRow) qRow.hidden = st.mode !== 'compress';
        const q = $('exQ') as HTMLInputElement | null;
        if (q) {
            q.value = String(qualityNow());
            q.disabled = st.mode !== 'compress' || !lossy;
        }
        const qv = $('exQv');
        if (qv) qv.textContent = st.mode === 'compress' ? String(qualityNow()) : '固定 92';
        const kbRow = $('exKBRow');
        if (kbRow) kbRow.hidden = st.mode !== 'compress';
        const canTarget = st.mode === 'compress' && supportsTargetKB(fmt);
        const kb = $('exKB') as HTMLInputElement | null;
        if (kb) {
            kb.disabled = !canTarget;
            kb.placeholder = canTarget ? '留空 = 不限制' : '该格式不支持';
            if (!canTarget) kb.value = '';
            else if (document.activeElement !== kb) {
                const v = st.targetUnit === 'mb' ? st.targetKB / 1024 : st.targetKB;
                kb.value = st.targetKB ? String(Math.round(v * 100) / 100) : '';
            }
        }
        const unit = $('exKBUnit') as HTMLSelectElement | null;
        if (unit && unit.value !== st.targetUnit) unit.value = st.targetUnit;
        const kbNote = $('exKBNote');
        if (kbNote) {
            const show = st.mode === 'compress' && !canTarget;
            kbNote.hidden = !show;
            kbNote.textContent = show ? '这种格式没有质量可换，不能用体积上限；请选 JPG 或 WebP。' : '';
        }
        /* 元数据 */
        const metaRow = $('exMetaRow');
        const metaNote = $('exMetaNote');
        const canMeta = fmt === 'jpeg' || fmt === 'png' || fmt === 'webp';
        if (metaRow) metaRow.hidden = !canMeta;
        const mc = $('exMeta') as HTMLInputElement | null;
        if (mc) {
            mc.checked = st.mode === 'compress' ? false : st.keepMeta;
            mc.disabled = st.mode === 'compress';
        }
        if (metaNote) {
            if (!canMeta) {
                metaNote.hidden = false;
                metaNote.textContent = '这种格式不携带 EXIF（BMP/ICO 是纯位图，PDF 只有文档属性）。';
            } else if (st.mode === 'compress') {
                /* 固定剥离是产品口径，不再挂一段静态说明；勾选框本身禁用并在
                   title 里说明，状态提示只留给「哪张/什么尺寸/多少 KB」。 */
                metaNote.hidden = true;
                metaNote.textContent = '';
            } else {
                metaNote.hidden = true;
                metaNote.textContent = '';
            }
        }
        /* AI 超分：只在增强档出现 */
        const aiRow = $('exAiRow');
        if (aiRow) aiRow.hidden = st.mode !== 'enhance';
        const ai = $('exAi') as HTMLSelectElement | null;
        if (ai) ai.value = st.aiUpscale ? 'ai' : 'std';
        syncAiState();
    }

    /* 2026-12-15：不再在面板上给「组件目录 / 打开目录」按钮。
       三个组件本来就都在同一个 userData/models 下（AI 抠图/OCR 在根、超分在 realesrgan 子目录），
       用户不需要为「它放哪」操一次心；失败要走「重试」，而不是让他去手工搬文件。 */

    /** 真正发起一次下载。成功→ ready；失败→ 面板留红字 + 重试按钮。 */
    async function startAiDownload(): Promise<void> {
        if (aiBusy) return;
        aiBusy = true;
        aiErrText = '';
        aiProgText = '';
        syncAiState();
        let r: { ok: boolean; error?: string } | null = null;
        try {
            r = await host.downloadUpscale();
        } catch (e) {
            r = { ok: false, error: String((e as Error)?.message || e) };
        }
        aiBusy = false;
        if (r && r.ok) {
            aiState = { ready: true, dir: aiState?.dir };
            aiProgText = '';
            aiErrText = '';
        } else {
            aiErrText = (r && r.error) || '没有下载通道';
            aiProgText = '';
            /* 状态可能因为「主进程返回失败但其实已就位」这类情况而变，重新问一次最省心；
               拿到 ready 就按就位画，免得明明装好了还挂着红字。 */
            await refreshAiState();
        }
        syncAiState();
    }

    function syncAiState(): void {
        const box = $('exAiState');
        if (!box) return;
        if (st.mode !== 'enhance') { box.hidden = true; box.textContent = ''; return; }
        box.hidden = false;
        box.textContent = '';
        if (st.aiUpscale && !aiState) {
            box.textContent = '正在检查 AI 超分组件…';
            void refreshAiState();
            return;
        }
        if (!aiState) { box.textContent = ''; return; }
        if (aiState.ready) {
            box.textContent = 'AI 超分组件已就绪（Real-ESRGAN，约 40MB，已在本地）';
            box.classList.remove('bad');
            return;
        }
        const mb = aiState.totalBytes ? (aiState.totalBytes / 1048576).toFixed(1) : '40';
        box.classList.add('bad');
        const span = document.createElement('span');
        span.textContent = aiBusy
            ? '正在下载 AI 超分组件…'
            : `AI 超分组件未安装（约 ${mb}MB，下载后离线可用）`;
        box.appendChild(span);
        if (!aiBusy) {
            const b = document.createElement('button');
            b.type = 'button';
            b.id = 'exAiDl';
            /* 失败过一次就写「重试」，用户一眼知道「点了没成、还能再点」 */
            b.textContent = aiErrText ? '重试' : '下载';
            b.title = '从 GitHub 镜像下载 Real-ESRGAN Windows 包，校验后解压到组件目录';
            b.addEventListener('click', () => { void startAiDownload(); });
            box.appendChild(b);
        }
        const prog = document.createElement('span');
        prog.id = 'exAiProg';
        prog.className = 'ex-aiprog';
        prog.textContent = aiProgText;
        box.appendChild(prog);
        /* 失败原因另起一行，不挤在「未安装」那句里 —— 那句话说的是状态，这句说的是这次为什么没成 */
        if (!aiBusy && aiErrText) {
            const why = document.createElement('div');
            why.className = 'ex-aierr';
            why.title = aiErrText;
            why.textContent = `上次失败：${aiErrText}`;
            box.appendChild(why);
        }
    }

    async function refreshAiState(): Promise<void> {
        const r = await host.upscaleStatus().catch((e) => ({ ready: false, error: String((e as Error)?.message || e) }));
        aiState = r;
        aiBusy = false;
        syncAiState();
    }

    /* ---------------- 水印 ---------------- */

    function measureWmRatio(): number {
        return ratioForText(String(st.watermark.text || ''));
    }

    function syncWatermark(): void {
        const on = $('exWmOn') as HTMLInputElement | null;
        if (on) on.checked = !!st.watermark.on;
        const box = $('exWmBox');
        if (box) box.hidden = !st.watermark.on;
        const t = $('exWmText') as HTMLInputElement | null;
        if (t && document.activeElement !== t && t.value !== st.watermark.text) t.value = st.watermark.text;
        const size = $('exWmSize') as HTMLInputElement | null;
        if (size) size.value = String(st.watermark.size);
        const sizeV = $('exWmSizeV');
        if (sizeV) sizeV.textContent = st.watermark.size + '%';
        const op = $('exWmOpacity') as HTMLInputElement | null;
        if (op) op.value = String(st.watermark.opacity);
        const opV = $('exWmOpacityV');
        if (opV) opV.textContent = st.watermark.opacity + '%';
        const color = $('exWmColor') as HTMLInputElement | null;
        if (color && color.value.toLowerCase() !== st.watermark.color.toLowerCase()) color.value = st.watermark.color;
        const ang = $('exWmAngle') as HTMLInputElement | null;
        if (ang) ang.value = String(st.watermark.angle);
        const angV = $('exWmAngleV');
        if (angV) angV.textContent = st.watermark.angle + '°';
        const tile = st.watermark.pos === 'tile';
        if (!tile) lastCustomPos = st.watermark.pos as Exclude<Watermark['pos'], 'tile'>;
        const mode = $('exWmMode') as HTMLSelectElement | null;
        if (mode && mode.value !== (tile ? 'tile' : 'custom')) mode.value = tile ? 'tile' : 'custom';
        const posRow = $('exWmPosRow');
        if (posRow) posRow.hidden = tile;
        const marginRow = $('exWmMarginRow');
        if (marginRow) marginRow.hidden = tile;
        const gapRow = $('exWmGapRow');
        if (gapRow) gapRow.hidden = !tile;
        const gapYRow = $('exWmGapYRow');
        if (gapYRow) gapYRow.hidden = !tile;
        const pos = $('exWmPos') as HTMLSelectElement | null;
        if (pos && !tile && pos.value !== st.watermark.pos) pos.value = st.watermark.pos;
        const margin = $('exWmMargin') as HTMLInputElement | null;
        if (margin) margin.value = String(st.watermark.margin);
        const marginV = $('exWmMarginV');
        if (marginV) marginV.textContent = st.watermark.margin + '%';
        const gx = $('exWmGapX') as HTMLInputElement | null;
        if (gx) gx.value = String(st.watermark.gapX);
        const gxV = $('exWmGapXV');
        if (gxV) gxV.textContent = st.watermark.gapX + '%';
        const gy = $('exWmGapY') as HTMLInputElement | null;
        if (gy) gy.value = String(st.watermark.gapY);
        const gyV = $('exWmGapYV');
        if (gyV) gyV.textContent = st.watermark.gapY + '%';
    }

    function setWm(p: Partial<Watermark>): void {
        st.watermark = sanitizeWatermark({ ...st.watermark, ...p });
        afterPanelEdit();
    }

    /** 浮窗里的任何改动：先记脏、刷新预览；保存前不写回通用/每图。 */
    function afterPanelEdit(): void {
        if (popOpen) popDirty = true;
        syncPanel();
        renderPreview();
        renderStrip();
        schedule();
        host.redraw();
    }

    /* ---------------- 读数 ---------------- */

    function keyOf(): string {
        const s = srcSizeNow();
        const o = outSize();
        return [currentTarget()?.path || '', st.mode, s && s.w, s && s.h, o && o.w, o && o.h, effFmt(), qualityNow(), st.bg, st.watermark].join('|');
    }

    async function estimateNow(): Promise<number> {
        const pickPath = (scope === 'tune' && selectedPaths.length)
            ? selectedPaths[0]
            : (currentTarget()?.path || '');
        const th = pickPath ? thumbs.get(pickPath) : null;
        /* 单张且目标就是主窗口这张：主画布是「已经编辑过的那张」，估得最准；
           单张从工作台另选一张、或批量：用预览带里的缩略图，不能拿主画布冒充目标。 */
        const src: CanvasImageSource | null = ((targetList.length > 1 || !singleLive) && th)
            ? th.img
            : (singleLive ? (host.source() as CanvasImageSource | null) : null);
        const o = outSize();
        const fmt = effFmt();
        if (!src || !o || !o.w || !o.h) return -1;
        if (fmt === 'bmp') return bmpSize(o.w, o.h);
        if (fmt === 'ico') return -1;
        const mime = fmt === 'pdf' ? 'image/jpeg' : MIME[fmt] || 'image/png';
        const sw = Math.max(1, Math.round(o.w / 4));
        const sh = Math.max(1, Math.round(o.h / 4));
        const cv = document.createElement('canvas');
        cv.width = sw;
        cv.height = sh;
        const cx = cv.getContext('2d');
        if (!cx) return -1;
        cx.imageSmoothingQuality = 'high';
        try {
            cx.drawImage(src, 0, 0, sw, sh);
        } catch {
            return -1;
        }
        const blob: Blob | null = await new Promise((res) => {
            try {
                cv.toBlob((b) => res(b), mime, qualityNow() / 100);
            } catch {
                res(null);
            }
        });
        if (!blob) return -1;
        const lossy = !!FMT_INFO[fmt].lossy;
        return estimateFromSample(blob.size, sw * sh, o.w * o.h, lossy);
    }

    function fmtNote(bytes: number): string {
        const fmt = effFmt();
        if (bytes < 0) return fmt === 'ico' ? '6 档容器，不估体积' : '估不了（没有可用的画面）';
        if (fmt === 'bmp') return '精确（24 位未压缩）';
        return '约';
    }

    function readout(): { w: number; h: number; bytes: number; note: string; dpi: number | null } {
        const o = outSize();
        const f = outFit();
        const tgt = st.mode === 'compress' && st.targetKB > 0 && supportsTargetKB(effFmt());
        return {
            w: o ? o.w : 0,
            h: o ? o.h : 0,
            bytes: tgt ? -2 : est,
            note: tgt ? `目标 ≤${st.targetKB} KB（存储时迭代质量）` : fmtNote(est),
            dpi: f ? f.dpi : null
        };
    }

    async function refreshEstimate(): Promise<void> {
        const k = keyOf();
        if (k !== estKey) {
            estKey = k;
            est = -1;
            syncReadout();
            est = await estimateNow();
            syncReadout();
        }
    }

    function syncReadout(): void {
        const el = $('exRead');
        if (!el) return;
        const o = outSize();
        if (!o) { el.textContent = '打开一张图之后才有尺寸'; return; }
        const fmt = effFmt();
        const ro = readout();
        const sizeText = ro.bytes === -2 ? `≤ ${st.targetKB} KB` : (ro.bytes >= 0 ? fmtBytes(ro.bytes) : '—');
        el.textContent = `${MODE_LABEL[st.mode]} · ${o.w} × ${o.h} · ${FMT_INFO[fmt].label} · ${sizeText}（${ro.note}）`;
    }

    function syncPanel(): void {
        /* 改名/换格式后名称会变；这里先同步数据再更新列表文字。
           不能只在 buildStrip 时写一次 —— 用户改完名看到列表还是旧名字，会以为没改成功。 */
        if (host.allNames) {
            const names = host.allNames();
            targetList.forEach((t, i) => { if (names[i]) t.name = names[i]; });
            updateStripNames();
        }
        syncModeButtons();
        rebuildFmtOptions();
        rebuildSizeOptions();
        const wIn = $('exEdgeW') as HTMLInputElement | null;
        const hIn = $('exEdgeH') as HTMLInputElement | null;
        const named = sizeKey();
        const fixedSize = st.mode === 'enhance' || named === '2k' || named === '4k' || named === '8k'
            || named === 'mm:a4' || named === 'mm:a5' || named === 'keep';
        if (typeof st.size === 'object' && st.size && 'w' in st.size) {
            const c = st.size as { w: number; h: number };
            if (c.w > 0 && c.h > 0) dimRatio = c.w / c.h;
        }
        const o = outSize();
        if (wIn) {
            wIn.disabled = fixedSize;
            wIn.title = fixedSize ? '当前尺寸由档位/预设决定' : '';
            if (o && document.activeElement !== wIn) wIn.value = String(o.w);
        }
        if (hIn) {
            hIn.disabled = fixedSize;
            hIn.title = fixedSize ? '当前尺寸由档位/预设决定' : '';
            if (o && document.activeElement !== hIn) hIn.value = String(o.h);
        }
        syncAspectLock(fixedSize);
        syncMm();
        syncFmtRows();
        syncWatermark();
        syncCount();
        syncReadout();
        /* 内容变高/变矮后重新居中：水印展开会把面板从 695px 撑到 713px，
           只在 open() 里算一次 top 会让底部「导出」落到视口外面。 */
        requestAnimationFrame(() => placePanel());
    }

    /** 宽高之间的锁：只改显示与提示，不改尺寸值。 */
    function syncAspectLock(fixedSize: boolean): void {
        const btn = $('exAspectLock') as HTMLButtonElement | null;
        if (!btn) return;
        btn.disabled = fixedSize;
        btn.classList.toggle('on', dimLocked);
        btn.setAttribute('aria-pressed', String(dimLocked));
        btn.setAttribute('aria-label', dimLocked ? '解锁宽高比例' : '锁定宽高比例');
        btn.title = fixedSize ? '当前尺寸由档位/预设决定'
            : (dimLocked ? '宽高比例已锁定：改一边，另一边按比例自动计算；点击解锁'
                : '宽高比例已解锁：宽高可分别输入；点击锁定');
        const shackle = btn.querySelector<SVGPathElement>('.lk-shackle');
        if (shackle) {
            shackle.setAttribute('d', dimLocked
                ? 'M6.2 8.2V5.8a3.8 3.8 0 0 1 7.6 0V8.2'
                : 'M6.2 8.2V5.8a3.8 3.8 0 0 1 7.6 0V6.2');
        }
    }

    function schedule(): void {
        if (estTimer) clearTimeout(estTimer);
        estTimer = window.setTimeout(() => {
            estTimer = 0;
            void refreshEstimate();
        }, 120);
    }

    function set(p: Partial<OutSet>): void {
        if (!p) return;
        /* 门禁/旧调用在浮窗没开时直接改设置：默认改「通用」，
           而不是改上一次预览到的微调快照。 */
        if (!popOpen && Object.keys(p).length && st !== general) st = general;
        /* 旧探针/门禁用 set({size:'2k'}) 或 set({targetKB}) 直达某档：
           按语义自动切档，省得每个调用方都先写 mode。UI 自己永远显式走按钮。 */
        if (p.mode && p.mode !== st.mode) switchMode(p.mode);
        else if (!p.mode && p.fmt && (p.fmt === 'bmp' || p.fmt === 'ico' || p.fmt === 'pdf')
            && st.mode !== 'normal') switchMode('normal');
        else if (p.aiUpscale && st.mode !== 'enhance') switchMode('enhance');
        /* 2K/4K/8K 只有增强档有；探针/旧调用直接 set({size:'4k'}) 时自动切过去，
           否则会出现「设置了 4K 但当前档把它夹成 keep」这种看起来像没生效的结果。 */
        else if (p.size && isPixelPreset(p.size) && st.mode !== 'enhance') switchMode('enhance');
        else if (p.targetKB !== undefined && Number(p.targetKB) > 0 && st.mode !== 'compress'
            && (!p.fmt || p.fmt === 'auto' || p.fmt === 'jpeg' || p.fmt === 'webp')
            && !(p.size && (isPixelPreset(p.size) || isPrint(p.size)))) switchMode('compress');

        if (p.fmt) {
            const list = fmtOptions();
            st.fmt = list.includes(p.fmt) ? p.fmt : list[0];
        }
        if (p.size !== undefined) {
            st.size = p.size;
            if (st.mode === 'enhance') st.allowUp = true;
            else if (st.mode === 'compress') st.allowUp = false;
            else if (p.allowUp === undefined) st.allowUp = false;
        }
        if (typeof p.quality === 'number') st.quality = Math.max(1, Math.min(100, Math.round(p.quality)));
        if (typeof p.targetKB === 'number') st.targetKB = Math.max(0, Math.round(p.targetKB));
        if (p.targetUnit === 'kb' || p.targetUnit === 'mb') st.targetUnit = p.targetUnit;
        if (typeof p.bg === 'string' && /^#[0-9a-f]{6}$/i.test(p.bg)) st.bg = p.bg;
        if (typeof p.keepMeta === 'boolean' && st.mode !== 'compress') {
            st.keepMeta = p.keepMeta;
            metaMem = p.keepMeta;
        }
        if (typeof p.allowUp === 'boolean' && st.mode === 'normal') st.allowUp = p.allowUp;
        if (typeof p.aiUpscale === 'boolean') st.aiUpscale = st.mode === 'enhance' ? p.aiUpscale : false;
        if (p.watermark) st.watermark = sanitizeWatermark({ ...st.watermark, ...p.watermark });

        /* 隐藏项清零：无论调用方怎么拼请求，非当前档的字段都不能带出去 */
        if (st.mode === 'compress' && (isPrint(st.size) || isPixelPreset(st.size))) st.size = 'keep';
        if (st.mode === 'normal' && isPixelPreset(st.size)) st.size = 'keep';
        if (st.mode !== 'compress') st.targetKB = 0;
        if (st.mode !== 'enhance') st.aiUpscale = false;
        if (st.mode !== 'compress') st.quality = 92;
        if (st.mode === 'compress') st.keepMeta = false;
        afterPanelEdit();
    }

    /* ---------------- 事件绑定 ---------------- */

    let wired = false;
    function wire(): void {
        if (wired) return;
        wired = true;

        document.querySelectorAll<HTMLElement>('#exModes [data-mode]').forEach((b) => {
            b.addEventListener('click', () => {
                const m = b.dataset.mode as OutMode;
                if (m) set({ mode: m });
            });
        });
        $('exClear')?.addEventListener('click', () => setSelection([]));
        $('exGeneralBtn')?.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            cancelGeneral();
        });
        $('exTuneBtn')?.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            cancelTune();
        });
        $('exGeneralBtn')?.addEventListener('click', () => openPop('general'));
        $('exTuneBtn')?.addEventListener('click', () => openPop('tune'));
        $('exAdvClose')?.addEventListener('click', () => closePop());
        $('exAdvSave')?.addEventListener('click', () => savePop());
        bindPopDrag();
        /* 预览区：滚轮与左右热区只切「正在看哪张」，不改勾选 */
        const big = $('exBig');
        big?.addEventListener('wheel', (e) => {
            if (targetList.length <= 1) return;
            e.preventDefault();
            stepPreview(e.deltaY > 0 ? 1 : -1);
        }, { passive: false });
        big?.addEventListener('click', (e) => {
            if (targetList.length <= 1) return;
            if ((e.target as HTMLElement).closest('button')) return;
            const r = big.getBoundingClientRect();
            const x = e.clientX - r.left;
            if (x < r.width * 0.22) stepPreview(-1);
            else if (x > r.width * 0.78) stepPreview(1);
        });
        $('exBigPrev')?.addEventListener('click', () => stepPreview(-1));
        $('exBigNext')?.addEventListener('click', () => stepPreview(1));
        /* 缩略图列表横向滚。鼠标中键/滚轮在这里常是纵向 delta，
           直接换成 scrollLeft；Ctrl+滚轮保留给缩放，不抢。 */
        const strip = $('exStrip');
        strip?.addEventListener('wheel', (e) => {
            if (e.ctrlKey) return;
            const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
            if (!d) return;
            e.preventDefault();
            strip.scrollLeft += d;
        }, { passive: false });
        $('exFmt')?.addEventListener('change', (e) => {
            const v = (e.target as HTMLSelectElement).value;
            if (v) set({ fmt: v as OutFmt });
        });
        $('exSize')?.addEventListener('change', (e) => {
            const v = (e.target as HTMLSelectElement).value;
            if (!v) return;
            const pm = /^mm:(.+)$/.exec(v);
            if (pm) {
                const p = PRINT_PRESETS.find((x) => x.id === pm[1]);
                if (p) { set({ size: { mm: { w: p.mm.w, h: p.mm.h }, dpi: p.dpi } }); return; }
            }
            set({ size: v === 'custom' ? customSize() : (v as SizeMode) });
        });
        const bindEdge = (inp: HTMLInputElement | null, axis: 'w' | 'h'): void => {
            if (!inp) return;
            inp.addEventListener('input', () => {
                const s = srcSizeNow();
                const n = Math.round(Number(inp.value) || 0);
                if (!s || n <= 0) return;
                const clamp = (v: number): number => Math.max(1, Math.min(30000, Math.round(v) || 1));
                if (dimLocked) {
                    const ratio = dimRatio > 0 ? dimRatio : (s.w / s.h || 1);
                    set({
                        size: axis === 'w'
                            ? { w: clamp(n), h: clamp(n / ratio) }
                            : { w: clamp(n * ratio), h: clamp(n) }
                    });
                } else {
                    const w = axis === 'w' ? clamp(n) : clamp(Number(($('exEdgeW') as HTMLInputElement | null)?.value) || s.w);
                    const h = axis === 'h' ? clamp(n) : clamp(Number(($('exEdgeH') as HTMLInputElement | null)?.value) || s.h);
                    set({ size: { w, h } });
                }
            });
            inp.addEventListener('blur', () => syncPanel());
        };
        bindEdge($('exEdgeW') as HTMLInputElement | null, 'w');
        bindEdge($('exEdgeH') as HTMLInputElement | null, 'h');
        $('exAspectLock')?.addEventListener('click', () => {
            const btn = $('exAspectLock') as HTMLButtonElement | null;
            if (btn?.disabled) return;
            dimLocked = !dimLocked;
            if (dimLocked) {
                const w = Math.round(Number(($('exEdgeW') as HTMLInputElement | null)?.value) || 0);
                const h = Math.round(Number(($('exEdgeH') as HTMLInputElement | null)?.value) || 0);
                if (w > 0 && h > 0) dimRatio = w / h;
            }
            syncPanel();
        });

        const q = $('exQ') as HTMLInputElement | null;
        q?.addEventListener('input', () => set({ quality: Number(q.value) || 92 }));
        /* 滑杆滚轮由 main.ts 的 bindInteractions 统一绑（#ex 也在选择器里）；
           这里不再重复绑，否则一次 wheel 会跳两格。 */

        const kb = $('exKB') as HTMLInputElement | null;
        kb?.addEventListener('input', () => {
            const n = Number(kb.value) || 0;
            set({ targetKB: Math.round(n * (st.targetUnit === 'mb' ? 1024 : 1)) });
        });
        const unit = $('exKBUnit') as HTMLSelectElement | null;
        unit?.addEventListener('change', () => {
            const u = unit.value === 'mb' ? 'mb' : 'kb';
            set({ targetUnit: u });
        });
        $('exSave')?.addEventListener('click', () => host.onSaveAs());
        $('exUp')?.addEventListener('change', (e) => set({ allowUp: !!(e.target as HTMLInputElement).checked }));
        $('exMeta')?.addEventListener('change', (e) => set({ keepMeta: !!(e.target as HTMLInputElement).checked }));
        const ai = $('exAi') as HTMLSelectElement | null;
        ai?.addEventListener('change', () => {
            const useAi = ai.value === 'ai';
            set({ aiUpscale: useAi });
            if (useAi && !aiState) void refreshAiState();
        });
        $('exDestPick')?.addEventListener('click', () => host.pickDest());
        $('exRename')?.addEventListener('click', () => host.openRename());
        const pdfOrderSel = $('exPdfOrder') as HTMLSelectElement | null;
        pdfOrderSel?.addEventListener('change', () => {
            setPdfOrder(pdfOrderSel.value === 'name' ? 'name'
                : pdfOrderSel.value === 'each' ? 'each' : 'workbench');
        });
        const pdfNameInp = $('exPdfName') as HTMLInputElement | null;
        pdfNameInp?.addEventListener('input', () => {
            host.setPdfName(pdfNameInp.value);
            syncCount();
        });
        pdfNameInp?.addEventListener('blur', () => {
            /* 失焦时显示实际会用的名字：输入“报告.pdf”会被存成“报告”，不能让人以为扩展名丢了。 */
            pdfNameInp.value = host.pdfName();
            syncCount();
        });
        $('exCancel')?.addEventListener('click', () => host.onCancel());
        $('exClose')?.addEventListener('click', () => host.onCancel());

        /* 水印 */
        $('exWmOn')?.addEventListener('change', (e) => setWm({ on: !!(e.target as HTMLInputElement).checked }));
        const t = $('exWmText') as HTMLInputElement | null;
        t?.addEventListener('input', () => setWm({ text: t.value }));
        const size = $('exWmSize') as HTMLInputElement | null;
        size?.addEventListener('input', () => setWm({ size: Number(size.value) || 6 }));
        const op = $('exWmOpacity') as HTMLInputElement | null;
        op?.addEventListener('input', () => setWm({ opacity: Number(op.value) || 0 }));
        const color = $('exWmColor') as HTMLInputElement | null;
        color?.addEventListener('input', () => setWm({ color: color.value }));
        const ang = $('exWmAngle') as HTMLInputElement | null;
        ang?.addEventListener('input', () => setWm({ angle: Number(ang.value) || 0 }));
        const wmMode = $('exWmMode') as HTMLSelectElement | null;
        wmMode?.addEventListener('change', () => {
            setWm({ pos: wmMode.value === 'tile' ? 'tile' : lastCustomPos });
        });
        const pos = $('exWmPos') as HTMLSelectElement | null;
        pos?.addEventListener('change', () => {
            lastCustomPos = (pos.value as Exclude<Watermark['pos'], 'tile'>);
            setWm({ pos: lastCustomPos });
        });
        const margin = $('exWmMargin') as HTMLInputElement | null;
        margin?.addEventListener('input', () => setWm({ margin: Number(margin.value) || 0 }));
        const gx = $('exWmGapX') as HTMLInputElement | null;
        gx?.addEventListener('input', () => setWm({ gapX: Number(gx.value) || 0 }));
        const gy = $('exWmGapY') as HTMLInputElement | null;
        gy?.addEventListener('input', () => setWm({ gapY: Number(gy.value) || 0 }));

        host.onUpscaleProgress((p) => {
            /* 文案先记进 aiProgText，再写 DOM —— DOM 可能因为 syncAiState 重建而不在，
               但下一次重建必须能把最后一句进度补回去（这就是「一直不动」的另一半原因）。 */
            let text = '';
            if (p.phase === 'bytes' || p.phase === 'start') {
                const pct = p.total ? Math.max(0, Math.min(100, Math.round((p.got || 0) / p.total * 100))) : 0;
                text = ` ${pct}%`;
            } else if (p.phase === 'extract') text = ' 解压中…';
            else if (p.phase === 'verify') text = ' 校验中…';
            else if (p.phase === 'retry') text = ` 重试：${p.err || ''}`;
            else if (p.phase === 'done') {
                aiBusy = false;
                aiState = { ready: true, dir: aiState?.dir };
                aiProgText = '';
                aiErrText = '';
                syncAiState();
                return;
            } else if (p.phase === 'error') {
                aiBusy = false;
                aiProgText = '';
                aiErrText = p.err || '下载失败';
                syncAiState();
                return;
            }
            aiProgText = text;
            const el = $('exAiProg');
            if (el) el.textContent = text;
        });
    }

    function placePop(): void {
        const pop = $('exAdvPop');
        const ex = $('ex');
        if (!pop || pop.hidden || !ex) return;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const w = pop.offsetWidth || 380;
        const h = pop.offsetHeight || 420;
        if (!popMoved) {
            const r = ex.getBoundingClientRect();
            /* 始终贴面板右侧；右边不够就压在面板上（不再翻到左边，
               因为翻左会在窗口收窄时把浮窗甩到很远，看起来像面板丢了）。
               浮窗仍是独立层，盖在面板上方，不挡面板的指针事件。 */
            const right = r.right + 10;
            const left = right + w <= vw - 8
                ? right
                : Math.max(8, Math.min(vw - w - 8, r.left + Math.round((r.width - w) / 2)));
            const top = Math.max(40, Math.min(vh - h - 8, r.top));
            pop.style.left = Math.round(left) + 'px';
            pop.style.top = Math.round(top) + 'px';
        } else {
            const l = Number.parseFloat(pop.style.left) || 8;
            const t = Number.parseFloat(pop.style.top) || 48;
            pop.style.left = Math.max(8, Math.min(vw - w - 8, l)) + 'px';
            pop.style.top = Math.max(40, Math.min(vh - h - 8, t)) + 'px';
        }
    }

    function openPop(entry: OutScope): void {
        if (!canOpen(entry)) {
            host.toast(selectionStatus() === 'mixed' ? '请分别设置' : '先在缩略图上勾选要微调的图片', 2600);
            syncEntryUi();
            return;
        }
        if (popOpen && popEntry === entry) {
            syncEntryUi();
            placePop();
            return;
        }
        /* 从另一个入口切过来：上一份草稿丢弃。 */
        if (popOpen) closePop();
        popOpen = true;
        popEntry = entry;
        scope = entry;
        popDirty = false;
        const firstTuned = tuneTargets()
            .map((p) => perImage.get(p))
            .find((x): x is OutSet => !!x);
        draft = cloneSet(entry === 'general' ? general : (firstTuned || general));
        st = draft;
        const pop = $('exAdvPop');
        if (pop) pop.hidden = false;
        syncEntryUi();
        syncPanel();
        renderPreview();
        renderStrip();
        host.redraw();
        placePop();
    }

    /** 关闭 = 丢弃草稿；保存后也走这里（先写回再关）。 */
    function closePop(): void {
        const pop = $('exAdvPop');
        popOpen = false;
        popEntry = null;
        draft = null;
        popDirty = false;
        scope = 'general';
        /* 没开浮窗时，底部读数跟当前预览这张的实际设置走。 */
        st = focusPath ? settingsFor(focusPath) : general;
        if (pop) pop.hidden = true;
        syncEntryUi();
        syncPanel();
        renderPreview();
        renderStrip();
        host.redraw();
    }

    /** 保存当前入口的整份草稿；通用写回 general，微调写回选中的每张图。 */
    function savePop(): void {
        if (!popOpen || !draft || !popEntry) return;
        const n = tuneTargets().length;
        if (popEntry === 'tune' && (n === 0 || selectionStatus() === 'mixed')) {
            host.toast('请分别设置', 2600);
            syncEntryUi();
            return;
        }
        if (popEntry === 'general') {
            general = cloneSet(draft);
            generalSaved = true;
        } else {
            for (const p of tuneTargets()) perImage.set(p, cloneSet(draft));
        }
        closePop();
    }

    /** 右键「通用」：取消这一层，未微调的图片回到原图信息。 */
    function cancelGeneral(): void {
        const had = generalSaved || signatureOf(general) !== signatureOf(defaultOut());
        general = defaultOut();
        generalSaved = false;
        if (popOpen) closePop();
        else {
            st = focusPath ? settingsFor(focusPath) : general;
            syncEntryUi();
            syncPanel();
            renderPreview();
            renderStrip();
        }
        schedule();
        host.redraw();
        host.toast(had ? '已取消通用设置：未微调的图片按原图信息导出' : '通用设置已是原图信息', 2800);
    }

    /** 右键「微调」：有勾选时只取消勾选那几张；没勾选时取消全部微调。 */
    function cancelTune(): void {
        const tuned = Array.from(perImage.keys());
        if (!tuned.length) {
            host.toast('当前没有微调设置', 2400);
            return;
        }
        const targets = selectedPaths.length
            ? selectedPaths.filter((p) => perImage.has(p))
            : tuned.slice();
        if (!targets.length) {
            host.toast('勾选的图片没有微调设置；要取消全部微调，请先点「重选」清除勾选', 3200);
            return;
        }
        for (const p of targets) perImage.delete(p);
        if (popOpen && popEntry === 'tune') closePop();
        else {
            if (!popOpen) st = focusPath ? settingsFor(focusPath) : general;
            syncEntryUi();
            syncPanel();
            renderPreview();
            renderStrip();
        }
        schedule();
        host.redraw();
        const fallback = generalSaved ? '使用通用设置' : '按原图信息';
        host.toast(selectedPaths.length
            ? `已取消勾选的 ${targets.length} 张微调；这些图片${fallback}导出`
            : `已取消全部 ${targets.length} 张微调；未微调的图片${fallback}导出`, 3000);
    }

    function bindPopDrag(): void {
        const pop = $('exAdvPop');
        const head = $('exAdvHead');
        if (!pop || !head) return;
        let on = false;
        let sx = 0;
        let sy = 0;
        let ox = 0;
        let oy = 0;
        head.addEventListener('pointerdown', (e) => {
            if ((e.target as HTMLElement).closest('button')) return;
            on = true;
            sx = e.clientX;
            sy = e.clientY;
            ox = Number.parseFloat(pop.style.left) || 0;
            oy = Number.parseFloat(pop.style.top) || 0;
            try { head.setPointerCapture(e.pointerId); } catch { /* 没有指针捕获也能拖 */ }
            e.preventDefault();
        });
        const move = (e: PointerEvent): void => {
            if (!on) return;
            const w = pop.offsetWidth || 380;
            const h = pop.offsetHeight || 420;
            popMoved = true;
            pop.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, ox + e.clientX - sx)) + 'px';
            pop.style.top = Math.max(40, Math.min(window.innerHeight - h - 8, oy + e.clientY - sy)) + 'px';
        };
        const up = (): void => { on = false; };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
    }

    function placePanel(): void {
        const el = $('ex');
        if (!el || el.hidden) return;
        const h = el.offsetHeight || 0;
        el.style.top = `${Math.max(48, Math.round((window.innerHeight - h - 36) / 2))}px`;
        placePop();
    }

    function syncCount(): void {
        const p = plan();
        const pdfBatch = isPdfBatch();
        const pdfMulti = isMultiPDF();
        const pdfEach = pdfBatch && !pdfMulti;
        const pdfN = pdfCount();
        const otherN = Math.max(0, p.n - pdfN);
        const cnt = $('exCount');
        if (cnt) {
            cnt.textContent = p.n > 0 ? `共 ${p.n} 张` : '未选择';
            cnt.title = pdfMulti ? (otherN
                ? `其中 ${pdfN} 张合成一个 ${pdfN} 页的 PDF，另外 ${otherN} 张按各自的格式写出`
                : `这一批会合成一个 ${pdfN} 页的 PDF`)
                : (pdfEach ? (otherN
                    ? `其中 ${pdfN} 张各导出一个 PDF，另外 ${otherN} 张按各自的格式写出`
                    : '每张图片各导出一个 PDF，文件名使用各自的图片名')
                    : (p.n > 1 ? '这一批会写到下面那个文件夹；同名自动加序号，不会覆盖源文件' : ''));
        }
        const orderRow = $('exPdfOrderRow');
        if (orderRow) orderRow.hidden = !pdfBatch;
        const orderSel = $('exPdfOrder') as HTMLSelectElement | null;
        if (orderSel && orderSel.value !== pdfOrder) orderSel.value = pdfOrder;
        updateSelUi();
        renderPreview();
        const dest = $('exDest') as HTMLInputElement | null;
        if (dest) {
            const d = host.dest();
            dest.value = d;
            dest.title = d || '还没有选输出文件夹';
        }
        /* 文件名行始终是“逐张图片的导出名”：即使在合成 PDF 的模式下，也要拿它来改
           “文件名顺序”的排序依据，不能藏起来。 */
        const names = $('exNames');
        if (names) {
            const pv = host.imageNamePreview();
            if (pv.error) {
                names.textContent = pv.error;
                names.classList.add('bad');
            } else {
                names.classList.remove('bad');
                if (p.n <= 1) names.textContent = pv.names[0] || '（还没有名字）';
                else names.textContent = pv.names.length
                    ? `${pv.names.slice(0, 2).join('、')}${pv.total > 2 ? ` … 共 ${pv.total} 个` : ''}`
                    : '保留原名（撞车自动加序号）';
            }
        }
        const pdfName = $('exPdfName') as HTMLInputElement | null;
        const pdfErr = pdfMulti ? host.namePreview().error : '';
        if (pdfName) {
            pdfName.disabled = pdfBatch && !pdfMulti;
            if (!pdfBatch || !pdfMulti) {
                pdfName.value = '';
                pdfName.placeholder = '使用每张图片的名称';
                pdfName.title = '“每张”模式使用每张图片的文件名';
            } else {
                if (document.activeElement !== pdfName) pdfName.value = host.pdfName();
                pdfName.placeholder = '导出 PDF 的文件名';
                pdfName.title = '导出后 PDF 的文件名（不含 .pdf 扩展名）';
            }
            pdfName.classList.toggle('bad', !!(pdfMulti && pdfErr));
        }
        const save = $('exSave') as HTMLButtonElement | null;
        if (save) {
            const ok = p.n > 0 && !!host.dest();
            const locked = popOpen && popDirty;
            save.disabled = !ok || locked || !!(pdfMulti && pdfErr);
            save.textContent = p.mode === 'many'
                ? (pdfMulti ? (otherN ? `导出 PDF（${pdfN} 页）+ ${otherN} 张` : `导出 PDF（${pdfN} 页）`)
                    : (pdfEach ? (otherN ? `导出 ${pdfN} 个 PDF + ${otherN} 张` : `导出 ${pdfN} 个 PDF`)
                        : `导出 ${p.n} 张`))
                : '导出';
            save.title = locked ? '高级设置里有未保存的改动：先「保存」或点 × 放弃，再导出'
                : (!host.dest() ? '先选一个输出文件夹'
                    : (pdfErr ? pdfErr
                        : (pdfMulti ? (otherN
                            ? `把其中 ${pdfN} 张合成一个 PDF、另外 ${otherN} 张按各自格式写到「${host.dest()}」`
                            : `把 ${pdfN} 张合成一个 PDF 写到「${host.dest()}」`)
                            : (pdfEach ? (otherN
                                ? `其中 ${pdfN} 张各导出一个 PDF、另外 ${otherN} 张按各自格式写到「${host.dest()}」`
                                : `每张图片各导出一个 PDF 写到「${host.dest()}」`)
                                : (p.mode === 'many' ? `写到「${host.dest()}」，同名自动加序号` : `写到「${host.dest()}」，同名自动加序号`)))));
        }
    }

    function plan(): { n: number; mode: 'one' | 'many' } {
        return host.exportPlan();
    }

    async function open(): Promise<void> {
        wire();
        const p = $('ex');
        if (p) { p.hidden = false; p.classList.remove('wm-preview'); }
        /* 高级设置是独立浮窗，默认收起；点「高级设置」再弹出，
           关面板时一起关。 */
        closePop();
        if (st.mode === 'enhance') void refreshAiState();
        syncPanel();
        renderPreview();
        renderStrip();
        /* 面板刚从 hidden 变可见时 buildStrip 量不到 scrollWidth（#ex 是 display:none），
           这里再滚一次，打开就是当前那张（例如从第 9 张打开，列表要停在第 9 个）。 */
        scrollStripToFocus();
        placePanel();
        await refreshEstimate();
        placePanel();
    }

    function close(): void {
        const p = $('ex');
        if (p) { p.hidden = true; p.classList.remove('wm-preview'); }
        closePop();
        /* 关面板 = 这次微调结束：草稿与勾选都清掉，下次打开从通用重新开始。
           perImage 会在下一次 setTargets 里重置；这里先清掉避免 state 读到旧草稿。 */
        scope = 'general';
        st = general;
        selectedPaths = [];
        host.redraw();
    }

    return {
        open, close,
        active: () => !!($('ex') && !($('ex') as HTMLElement).hidden),
        get: () => cloneSet(general),
        panel: () => cloneSet(st),
        settingsFor,
        /** 已保存的那一层（不含浮窗草稿），给「有 PDF 输出吗」这类判断用 */
        savedSettingsFor: savedFor,
        groups,
        targets: () => targetList.slice(),
        selected: () => selectedPaths.slice(),
        currentPath: () => focusPath,
        showPath,
        setTargets,
        scope: () => scope,
        setScope,
        set,
        effFmt,
        effFmtFor,
        outSize,
        estimate: estimateNow,
        readout,
        fit: outFit,
        mmLine,
        mode: () => plan().mode,
        wmTextRatio: measureWmRatio,
        wmTextRatioFor: ratioForText,
        fmtOptions,
        isPdfBatch,
        isMultiPDF,
        pdfCount,
        pdfOrder: () => pdfOrder,
        setPdfOrder,
        async applyAndEstimate(p) {
            set(p || {});
            estKey = '';
            est = await estimateNow();
            syncReadout();
            return readout();
        }
    };
}

function fmtBytes(n: number): string {
    if (!(n > 0)) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(0) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
}
