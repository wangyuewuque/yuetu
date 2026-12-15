/* 抠图面板（F9）—— 蒙版、笔、魔棒、套索、羽化、背景与预览
 *
 * 与 scan.ts 的差别（一句话）：**扫描的参数是数字，抠图的参数是用户画的**。
 * 所以这里没有 worker：蒙版是 1 字节/像素的数组，涂抹一次只改几百个像素，
 * 用 worker 传一遍的代价比直接改还大；重活（羽化、魔棒、导出）都是「一次点击一次」，
 * 不在 16ms 的帧里。
 *
 * 三个必须解释清楚的决定：
 *
 * 1. **编辑分辨率 ≠ 输出分辨率**。用户是在一个长边 ≤2400 的画布上画的，
 *    48MP 的图上不可能逐像素涂抹（每笔 48MB 读写、魔棒一次 48MP 扫描）。
 *    导出时用 shared/matte 的 scaleMask 把蒙版双线性放大到原图尺寸。
 *    代价是轮廓有 1/ratio 个源像素的过渡 —— 这条写在面板提示里，不藏。
 *    这是与 F8「预览 = 导出逐位相同」的**有意偏离**，判据改成「缩放后对得上」。
 *
 * 2. **蒙版数组是唯一的真相**，canvas 只是它的显示。笔刷在拖动时同时改数组
 *    （strokeMatte）与 canvas 的一个脏矩形（putImageData），两者不会各自漂移；
 *    羽化只作用于 canvas 上的一份副本 —— 数组永远存**没羽化**的蒙版，
 *    这样导出端拿同一个羽化半径再算一遍，结果与预览一致（半径按编辑比例缩放）。
 *
 * 3. **背景由 canvas 合成，不进数组**。透明背景输出的是带 alpha 的画布，
 *    纯色背景先铺色再叠蒙版后的图 —— 与 shared/compositeBackground 的公式一致，
 *    但这条路上只有 4 次 drawImage，没有逐像素 JS（48MP 逐像素在导出端做一次就够）。
 */
'use strict';

import {
    createMatte,
    invertMatte,
    featherMatte,
    strokeMatte,
    lassoMatte,
    magicWand,
    cloneMatte
} from '../shared/matte';
import type { Matte, RGB } from '../shared/matte';
import type { BitmapSrc } from '../shared/types';

/** 编辑分辨率的长边上限。2400 是量出来的：再大，羽化与魔棒的单次开销超过 100ms，
 *  交互开始发涩；再小，3× 放大的边缘过渡在大图上看得出来。 */
const EDIT_EDGE = 2400;

export type BgSpec = { kind: 'transparent' } | { kind: 'solid'; color: RGB };
/** 动作：对（选区形状 / 自由笔迹）做什么 */
export type MatteAct = 'brush' | 'erase';
/** 选区工具：负责出形状，不直接改蒙版 */
export type MatteSel = 'wand' | 'lasso';
/** 兼容旧调用点（门禁/工程文件里的 tool 字段） */
export type MatteTool = MatteAct | MatteSel;

export interface MatteHost {
    /** 几何之后的原始画面（`cur`）：蒙版是在它上面画的 */
    source(): BitmapSrc | null;
    /** 画面上看到的那张（含扫描/调色）：预览要拿它合成，否则「抠图后调色」会看到另一张 */
    view(): BitmapSrc | null;
    /** 画布坐标（设备像素）→ 图像坐标（源像素）；在图外返回 null */
    toImg(cx: number, cy: number): { x: number; y: number } | null;
    /**
     * 一个图像像素在画布上占几个设备像素（= 视图缩放）。
     *
     * 套索要判断「点回起点」够不够近，容差是**屏幕**上的 12px —— 用户看的是屏幕距离，
     * 不是文档距离。蒙版不知道视图缩放，只问这一句；拿 mw/w 换算的话，
     * 视图缩到 25% 时容差会变成屏幕 3px（点不中），放到 400% 时又变成 48px（乱闭合）。
     */
    px(): number;
    /** 设备像素比：把「屏幕 CSS 像素」换成画布设备像素（笔刷圈与笔径共用） */
    dpr(): number;
    /** 预览变了：请求重画 */
    onPreview(): void;
    toast(msg: string, ms?: number): void;
}

export interface MatteCtl {
    open(): void;
    close(): void;
    /** 面板开着，且蒙版属于当前画面（界面状态 + 文档状态都成立） */
    active(): boolean;
    /**
     * 蒙版属于当前画面 —— **不管面板开没开**。
     *
     * 「完成」的语义是「收起面板，蒙版留着」（面板文案就是这么写的），
     * 所以蒙版是**文档的一部分**，不是面板的临时状态：预览要继续带着它、
     * 导出要把它写成像素、快照要存它的字节。第一版把这三处都写成 active()，
     * 于是点「完成」等于把抠图撤销了 —— 而且看起来一切正常（面板没了、图也回来了），
     * 用户不会知道自己的抠图已经不在文档里了。
     */
    held(): boolean;
    /**
     * 蒙版真的改过（不是「全保留」）。
     *
     * 与 held() 的区别是**全 255 的蒙版**：打开抠图看一眼就点「完成」，
     * 蒙版确实存在（held 为真），但等于没抠。把它算成「有抠图」的代价很实在 ——
     * 文档立刻变「有未保存的修改」、每 3 分钟写一份几 MB 的快照、
     * 导出链多跑一段 24MP 的蒙版缩放（~380ms），而画面一个像素都不会变。
     * 所以「文档里有没有抠图」这件事一律问 engaged()，只有面板读数用 held()。
     */
    engaged(): boolean;
    /** 合成后的预览画布；null = 还没算 */
    preview(): HTMLCanvasElement | null;
    /** 这份预览对应的源图（换图后要丢） */
    previewFor(): BitmapSrc | null;
    /** 预览是否带透明（画布要铺棋盘） */
    transparent(): boolean;
    /** 导出用的蒙版（编辑分辨率、**没羽化**）与参数 */
    mask(): { w: number; h: number; data: Uint8ClampedArray } | null;
    params(): { feather: number; bg: BgSpec } | null;
    /** 编辑分辨率与源尺寸（面板提示与门禁要用） */
    sizes(): { mw: number; mh: number; w: number; h: number } | null;

    /** 选区工具；null = 自由涂抹（R2 抠图 3/4 改成「选区 + 动作」两组） */
    sel(): MatteSel | null;
    /** 动作：决定选区形状怎么处理，也决定自由涂抹是加还是减 */
    act(): MatteAct;
    /** 兼容入口：'wand'/'lasso' 设选区（不动动作），'brush'/'erase' 设动作（不动选区） */
    tool(): MatteTool;
    setTool(t: MatteTool | null): void;
    radius(): number;
    setRadius(r: number): void;
    tolerance(): number;
    setTolerance(t: number): void;
    feather(): number;
    setFeather(f: number): void;
    bg(): BgSpec;
    setBg(b: BgSpec): void;

    invert(): void;
    reset(): void;
    /**
     * 取消：这份蒙版整份丢掉。
     * 不是「重置成全保留」—— 那还是一份会进导出链的蒙版（白算一遍、还占几 MB）。
     */
    discard(): void;
    /** 覆盖比例（0..1）：蒙版里 255 的占比 */
    coverage(): number;

    /**
     * 撤销一步（P1-30）。返回 false = 没有可撤销的（栈空、或蒙版已不在）。
     *
     * 一步 = **一次用户操作**：一笔（按下到抬起）、一次魔棒、一次套索、一次反选、一次重置。
     * 不是「一次 strokeMatte 调用」—— 一笔拖动在实现里是几十次 stampSeg，
     * 按调用记历史会让用户按 40 次 Ctrl+Z 才退掉一笔。
     */
    undo(): boolean;
    redo(): boolean;
    /** 历史栈读数：步数与**实际占用的字节**（不是估算）。门禁判内存有界用它 */
    hist(): { undo: number; redo: number; bytes: number };

    /** 指针：返回 true = 这一下被抠图吃掉了（不能再去拖画布） */
    down(cx: number, cy: number, alt: boolean): boolean;
    move(cx: number, cy: number): void;
    up(): void;
    /** 门禁/探针用：按**图像坐标**直接画一笔（不走指针，不用换算 view） */
    strokePath(pts: Array<{ x: number; y: number }>, mode?: 'add' | 'erase'): void;
    /** 同上：图像坐标点一下魔棒 */
    wandAt(p: { x: number; y: number }, invert?: boolean): void;
    /** 同上：图像坐标给一圈套索 */
    lassoPath(pts: Array<{ x: number; y: number }>, mode?: 'add' | 'erase'): void;

    /* ---- 点选套索（2026-12-04）----
     * 与 lassoPath 的分工：lassoPath 是「一次给完整多边形」（判据/探针走这条，不碰交互状态）；
     * 下面四个是**交互状态机**——面板里点一下对应一步，可以中途反悔。 */
    /** 已经点了几个点；0 = 没有进行中的多边形 */
    lassoPending(): number;
    /** 闭合当前多边形并落进蒙版。不足 3 个点 = 放弃，返回 false */
    lassoClose(): boolean;
    /** 退掉最后一个点（Backspace）；退光就等于放弃 */
    lassoBack(): boolean;
    /** 放弃当前多边形（Esc） */
    lassoCancel(): void;
    /** 进行中的多边形（图像坐标）+ 指针位置 + 闭合半径，给主画布画橡皮筋 */
    lassoInk(): { pts: Array<{ x: number; y: number }>; hover: { x: number; y: number } | null; close: number } | null;
    /** 源图换了：蒙版作废 */
    invalidate(): void;
    /** 画面底层变了（调色/扫描参数动了）：重取「画面上那一张」再合成 */
    refresh(): void;
    /**
     * 恢复用（F11 第三轮）：把一份外部蒙版与参数装进来。
     *
     * 返回 false = 这份蒙版与当前文档对不上（尺寸不符），**调用方必须如实说出来**。
     * 为什么不在这里「缩放一下就装上」：蒙版是用户画的像素，缩放会挪动轮廓，
     * 恢复出来的边缘与用户当时看到的不一样 —— 那比「恢复不了」更难解释。
     */
    adopt(mm: { w: number; h: number; data: Uint8ClampedArray }, p: { feather: number; bg: BgSpec }): boolean;
}

export function createMatteCtl(host: MatteHost): MatteCtl {
    let on = false;
    /**
     * 选区工具与动作是**两组**（R2 抠图 3/4）：选区工具只决定「哪一块」（魔棒点一片、套索圈一圈），
     * 动作决定「这块怎么处理」（涂抹 = 留下、擦除 = 抠掉）。两组可以同时各选一个 ——
     * 这也是 PS 里「先选区、再操作」的那套肌肉记忆。选区工具为 null 时才是自由涂抹。
     *
     * 默认动作是**擦除**：抠图这件事的主线是「把不要的去掉」，而且魔棒的历史语义
     * 一直是「点背景 = 挖掉背景」；默认给涂抹的话，点一下背景反而把它保住了。
     */
    let selTool: MatteSel | null = null;
    let actTool: MatteAct = 'erase';
    let radius = 48;
    let tol = 28;
    let feather = 2;
    let bg: BgSpec = { kind: 'transparent' };

    /** 编辑分辨率与源尺寸。w/h 是源像素，mw/mh 是蒙版尺寸 */
    let w = 0;
    let h = 0;
    let mw = 0;
    let mh = 0;
    let m: Matte | null = null;
    let srcFor: BitmapSrc | null = null;
    /** 蒙版被真的改过（擦/画/魔棒/套索/反选）。build/reset/discard 清回 false */
    let touched = false;

    /* 蒙版的显示画布（mw×mh）：羽化后的副本 + 笔刷拖动的增量都画在这里 */
    let maskCv: HTMLCanvasElement | null = null;
    let maskCtx: CanvasRenderingContext2D | null = null;
    /* 中间画布：按蒙版裁出来的图（每帧复用，别在 compose 里 new） */
    let cutCv: HTMLCanvasElement | null = null;
    let cutCtx: CanvasRenderingContext2D | null = null;
    /* 输出画布：背景 + 蒙版后的图 */
    let outCv: HTMLCanvasElement | null = null;
    let outCtx: CanvasRenderingContext2D | null = null;
    /* 「画面上那一张」的编辑分辨率副本：魔棒取色与合成都从它来 */
    let viewCv: HTMLCanvasElement | null = null;
    let viewCtx: CanvasRenderingContext2D | null = null;
    let viewDirty = true;

    let stroke: Array<{ x: number; y: number }> | null = null;
    /* 套索 = **点选**多边形（2026-12-04 改）：单击加点，点回起点 / 双击 / Enter 闭合。
       之前是「按住拖一圈」——鼠标拖出来的边界抖，边缘是锯齿，而且用户看不见自己画到哪了
       （拖动过程中画布上没有多边形，只有松手才出结果）。 */
    let lasso: Array<{ x: number; y: number }> | null = null;
    /** 套索进行中指针的位置（画橡皮筋用）；null = 指针不在画布上 */
    let lassoHover: { x: number; y: number } | null = null;
    /** 上一笔的最后一个点（图像坐标），用来把两次 move 之间连起来 */
    let last: { x: number; y: number } | null = null;
    /** 当前这一笔的软硬边：擦除必须是硬边，涂抹才是软边。 */
    let strokeSoft = true;
    /** 当前这一笔是不是擦除：按住 Alt 用涂抹笔擦时，后续段也必须继续擦。 */
    let strokeErase = false;

    /* ---------------- 撤销栈（P1-30） ----------------
     *
     * 存什么：**只存改动区域的旧像素**（包围盒 + 字节），不存整幅、也不存笔画参数。
     *
     * 为什么不是「每笔一张全幅快照」：蒙版是单通道，编辑分辨率长边 2400 → 5.76MP = 5.76MB。
     *   40 笔就是 230MB，而空载预算只有 330 / 225 —— 一开面板就把内存吃掉大半，
     *   而且用户根本撤不了 40 步。
     * 为什么不是「存笔画重放」：笔刷能重放，魔棒要重放「点击点 + 容差」、套索要重放多边形、
     *   反选是整幅取补 —— 每种工具一套语义，混合工具时顺序一错就是「撤销一笔、画面变成另一张」。
     *   存 diff 与工具无关：只认「哪些像素从旧值变成了新值」，语义上不可能错。
     * 代价：每次抬起笔来一次全幅比较（5.76M 字节 ≈ 4–8ms）+ 一份 5.76MB 临时副本（立即释放）。
     *   这笔钱用户感觉不到（抬笔本来就要重算羽化，20–40ms），但换来了「每笔只存几 KB～几百 KB」。
     *
     * 边界：换画面 / build / discard / adopt 全部清空 —— 旧历史里的包围盒属于另一张蒙版，
     *   尺寸对不上就会把新蒙版写花（这类 bug 在预览上看起来像「撤销后画面撕裂」）。
     */
    const HIST_BYTES_CAP = 24 * 1024 * 1024;
    const HIST_ITEMS_CAP = 40;
    type HistEntry = { x: number; y: number; w: number; h: number; data: Uint8ClampedArray };
    const undoS: HistEntry[] = [];
    const redoS: HistEntry[] = [];
    let histBytes = 0;
    /** 本次操作的「操作前」全幅副本；null = 当前不在操作中 */
    let opBefore: Uint8ClampedArray | null = null;

    const scale = (): number => (w ? mw / w : 1);
    /* 面板上的「笔刷」是**屏幕 CSS 像素**，不是蒙版像素。
       以前 r = radius * scale()，视图放大时同样的图像半径在屏幕上跟着变大。
       这里先按当前视图把 CSS 半径换回图像像素，再乘蒙版比例：
       maskR = CSS × dpr / (设备像素/图像像素) × (蒙版像素/图像像素)。 */
    const brushR = (): number => Math.max(1, (radius * host.dpr()) / Math.max(0.01, host.px()) * scale());
    const toMask = (p: { x: number; y: number }): { x: number; y: number } => ({
        x: p.x * scale(),
        y: p.y * scale()
    });

    /* ---------------- 套索（点选） ----------------
     * 闭合判定半径：屏幕上 12px。换算两次 —— 先按视图缩放回到图像像素，再乘蒙版比例。
     * 12px 是手感值：小于 8px 手会抖过起点（变成多加一个点，永远闭不上），
     * 大于 16px 时挨得近的两个顶点会被误判成「要点回起点」。
     */
    function lassoCloseR(): number {
        return (12 * host.dpr() / Math.max(0.01, host.px())) * scale();
    }

    /** 指针离第一个顶点够近 → 这一下是「闭合」而不是「再加一个点」 */
    function lassoNearFirst(p: { x: number; y: number }): boolean {
        if (!lasso || !lasso.length) return false;
        const a = lasso[0];
        return Math.hypot(p.x - a.x, p.y - a.y) <= lassoCloseR();
    }

    /**
     * 放弃这一圈。**必须 endOp()**：第一次点击时已经 beginOp() 拍了「操作前」副本，
     * 不结算就会一直挂着 —— 下一次操作 beginOp() 看见 opBefore 非空就不拍了，
     * 于是那之后的所有操作都撤销不了，而且界面上一点异常都没有（历史帧数照涨）。
     * 没有改过像素时 endOp() 不会压栈（diffBox 返回 null 就返回），所以这里是干净的。
     */
    function lassoDrop(): void {
        if (!lasso) return;
        lasso = null;
        lassoHover = null;
        endOp();
    }

    /** 闭合：>=3 个顶点才算圈住了一块；不足 3 个等于什么都没圈，直接丢掉 */
    function lassoClose(): boolean {
        if (!lasso || lasso.length < 3 || !m) {
            lassoDrop();
            compose();
            host.onPreview();
            return false;
        }
        const pts = lasso;
        lasso = null;
        lassoHover = null;
        lassoMatte(m, pts, { mode: actTool === 'erase' ? 'erase' : 'add' });
        endOp();
        repaintMask();
        compose();
        host.onPreview();
        return true;
    }

    function sizeFor(sw: number, sh: number): { mw: number; mh: number } {
        const k = Math.min(1, EDIT_EDGE / Math.max(sw, sh));
        return { mw: Math.max(1, Math.round(sw * k)), mh: Math.max(1, Math.round(sh * k)) };
    }

    function makeCanvas(cw: number, ch: number): HTMLCanvasElement {
        const c = document.createElement('canvas');
        c.width = cw;
        c.height = ch;
        return c;
    }

    /** 把一整张蒙版刷进 canvas。羽化后的副本用它（数组本身不动） */
    function paintMask(mm: Matte): void {
        if (!maskCtx) return;
        const img = maskCtx.createImageData(mm.w, mm.h);
        const d = img.data;
        for (let i = 0, n = mm.w * mm.h; i < n; i++) {
            const p = i * 4;
            d[p] = 255;
            d[p + 1] = 255;
            d[p + 2] = 255;
            d[p + 3] = mm.a[i];
        }
        maskCtx.putImageData(img, 0, 0);
    }

    /** 只刷一个矩形（笔刷拖动走这条：几百个像素，1ms 以内） */
    function paintRect(x0: number, y0: number, x1: number, y1: number): void {
        if (!maskCtx || !m) return;
        const rx = Math.max(0, Math.floor(x0));
        const ry = Math.max(0, Math.floor(y0));
        const rw = Math.min(m.w - 1, Math.ceil(x1)) - rx + 1;
        const rh = Math.min(m.h - 1, Math.ceil(y1)) - ry + 1;
        if (rw <= 0 || rh <= 0) return;
        const img = maskCtx.createImageData(rw, rh);
        const d = img.data;
        for (let y = 0; y < rh; y++) {
            const srow = (ry + y) * m.w + rx;
            const drow = y * rw;
            for (let x = 0; x < rw; x++) {
                const p = (drow + x) * 4;
                d[p] = 255;
                d[p + 1] = 255;
                d[p + 2] = 255;
                d[p + 3] = m.a[srow + x];
            }
        }
        maskCtx.putImageData(img, rx, ry);
    }

    /** 羽化副本（数组不动）→ 刷进 canvas。半径按编辑比例换算，与导出端同一条式子 */
    function repaintMask(): void {
        if (!m) return;
        const r = featherEditRadius();
        if (!r) {
            paintMask(m);
            return;
        }
        const cp = cloneMatte(m);
        featherMatte(cp, r);
        paintMask(cp);
    }

    /** 羽化半径：面板上是**输出像素**，编辑分辨率换算一次，最小 1（用户设了就不是 0） */
    function featherEditRadius(): number {
        if (!feather || !w) return 0;
        return Math.max(1, Math.round(feather * (mw / w)));
    }

    /** 合成：背景 + 蒙版后的「画面」 */
    function compose(): void {
        if (!outCtx || !outCv || !maskCv || !viewCv) return;
        outCtx.clearRect(0, 0, outCv.width, outCv.height);
        if (bg.kind === 'solid') {
            outCtx.fillStyle = `rgb(${bg.color[0]},${bg.color[1]},${bg.color[2]})`;
            outCtx.fillRect(0, 0, outCv.width, outCv.height);
        }
        if (viewDirty) {
            const v = host.view();
            if (v && viewCtx) {
                viewCtx.clearRect(0, 0, viewCv.width, viewCv.height);
                viewCtx.imageSmoothingEnabled = true;
                viewCtx.imageSmoothingQuality = 'high';
                viewCtx.drawImage(v, 0, 0, viewCv.width, viewCv.height);
            }
            viewDirty = false;
        }
        /* 先按蒙版把图裁出来（destination-in），再叠到背景上。
           不能反过来先画图再铺背景 —— 那样背景会把整幅盖住。 */
        if (!cutCv || !cutCtx) return;
        cutCtx.clearRect(0, 0, mw, mh);
        cutCtx.drawImage(viewCv, 0, 0);
        cutCtx.globalCompositeOperation = 'destination-in';
        cutCtx.drawImage(maskCv, 0, 0);
        cutCtx.globalCompositeOperation = 'source-over';
        outCtx.drawImage(cutCv, 0, 0);
    }

    /**
     * 进行中的套索（图像坐标），给主画布画橡皮筋用。
     *
     * 为什么不在 compose() 里画进 preview 画布：用户点的是**主画布**，而 preview
     * 只有在 engaged()（蒙版真的改过）时才会被主画布取用 —— 正在点、还没闭合时
     * 蒙版一个像素都没改，preview 根本不参与绘制。于是画在里面的多边形谁也看不见。
     * 交互提示属于「画布上的操作提示」（与裁剪框、标注同层），归主画布的 draw() 管。
     */
    function lassoInk(): { pts: Array<{ x: number; y: number }>; hover: { x: number; y: number } | null; close: number } | null {
        if (!lasso || !lasso.length) return null;
        const k = scale();
        return {
            pts: lasso.map((q) => ({ x: q.x / k, y: q.y / k })),
            hover: lassoHover ? { x: lassoHover.x / k, y: lassoHover.y / k } : null,
            close: lassoCloseR() / k
        };
    }

    function ensureCanvases(): void {
        if (!m) return;
        if (!maskCv || maskCv.width !== mw || maskCv.height !== mh) {
            maskCv = makeCanvas(mw, mh);
            maskCtx = maskCv.getContext('2d', { willReadFrequently: true });
        }
        if (!outCv || outCv.width !== mw || outCv.height !== mh) {
            outCv = makeCanvas(mw, mh);
            outCtx = outCv.getContext('2d');
        }
        if (!cutCv || cutCv.width !== mw || cutCv.height !== mh) {
            cutCv = makeCanvas(mw, mh);
            cutCtx = cutCv.getContext('2d');
        }
        if (!viewCv || viewCv.width !== mw || viewCv.height !== mh) {
            viewCv = makeCanvas(mw, mh);
            viewCtx = viewCv.getContext('2d', { willReadFrequently: true });
            viewDirty = true;
        }
    }

    /** 按当前源图重建蒙版：全 255（保留全部），用户从「擦掉背景」开始 */
    function build(): void {
        const src = host.source();
        if (!src) return;
        w = src.width;
        h = src.height;
        const p = sizeFor(w, h);
        mw = p.mw;
        mh = p.mh;
        m = createMatte(mw, mh, 255);
        srcFor = src;
        touched = false;
        /* 新蒙版 = 新历史。旧包围盒的坐标属于上一张蒙版，留着就能「撤销到另一张图上」 */
        clearHist();
        viewDirty = true;
        ensureCanvases();
        repaintMask();
        compose();
    }

    /**
     * 蒙版还在、且属于当前这张画面。**不看 on**：见接口上的 held()。
     * srcFor 比对是必须的 —— 换图/裁剪/旋转之后旧蒙版画在旧尺寸上，
     * 那份蒙版不能算「当前文档的抠图」。
     */
    function held(): boolean {
        return !!m && !!srcFor && srcFor === host.source();
    }

    function engaged(): boolean {
        return held() && touched;
    }

    function active(): boolean {
        return on && held();
    }

    function invalidate(): void {
        /* 面板没开、但「完成」时留下的蒙版还在：换画面之后它同样作废。
           第一版这里写 `if (!on) return` —— 那份蒙版就永远留在内存里，
           尺寸还是旧画面的，谁也说不清它属于哪张图（现在 held() 会判它是别人的，
           但留着不清理，下次装回同一尺寸的图时可能把它当成新的）。 */
        if (!m && !on) return;
        const hadClosed = !!m && !on;
        m = null;
        srcFor = null;
        clearHist();
        maskCv = null;
        maskCtx = null;
        outCv = null;
        outCtx = null;
        viewCv = null;
        viewCtx = null;
        cutCv = null;
        cutCtx = null;
        stroke = null;
        lasso = null;
        last = null;
        /* 面板开着就按新画面重建一张（全保留）；没开着就不建 —— 建了会白白吃一份
           5.7MB 的数组，而且「蒙版全保留 + 纯色背景」会把整张图铺成背景色。 */
        if (on) build();
        else if (hadClosed) host.toast('换画面了：刚才那张的抠图蒙版只属于原画面，已经作废', 2600);
        host.onPreview();
    }

    /** 魔棒要拿「画面上这一张」的颜色：从编辑分辨率的副本读一次（4.3MP ≈ 30ms） */
    function viewPixels(): ImageData | null {
        if (!viewCtx || !viewCv) return null;
        if (viewDirty) {
            const v = host.view();
            if (v) {
                viewCtx.clearRect(0, 0, viewCv.width, viewCv.height);
                viewCtx.imageSmoothingEnabled = true;
                viewCtx.imageSmoothingQuality = 'high';
                viewCtx.drawImage(v, 0, 0, viewCv.width, viewCv.height);
            }
            viewDirty = false;
        }
        return viewCtx.getImageData(0, 0, viewCv.width, viewCv.height);
    }

    function wand(p: { x: number; y: number }, invert: boolean): void {
        if (!m) return;
        const px = viewPixels();
        if (!px) return;
        const one = magicWand(px.data, px.width, px.height, p, { tolerance: tol, contiguous: true });
        /* 魔棒只负责**出形状**（点中的那一片），处理方式交给动作（R2 抠图 3/4）：
           擦除 = 挖掉这片（默认，也是这个工具一直以来的行为），
           涂抹 = 把这片保回来（点在白底上一片片补，比涂抹笔准）。
           反选仍是整张取补：点完背景再反选，得到的是「只保留背景」。 */
        const put = actTool === 'erase' ? 0 : 255;
        for (let i = 0; i < m.a.length; i++) if (one.a[i]) m.a[i] = put;
        touched = true;
        if (invert) invertMatte(m);
        repaintMask();
        compose();
        host.onPreview();
    }

    function stampSeg(a: { x: number; y: number }, b: { x: number; y: number }): void {
        if (!m) return;
        /* 拖动的后续段也必须用屏幕恒定半径。这里原来写 radius*scale，
           于是按下那一点是 60px、拖出去的每一段却按图像半径算，放大后越拖越粗。 */
        const r = brushR();
        strokeMatte(m, [a, b], { radius: r, soft: strokeSoft, mode: strokeErase ? 'erase' : 'add' });
        touched = true;
        const pad = r + 2;
        paintRect(
            Math.min(a.x, b.x) - pad,
            Math.min(a.y, b.y) - pad,
            Math.max(a.x, b.x) + pad,
            Math.max(a.y, b.y) + pad
        );
    }

    /* ---------------- 历史栈的具体机制 ----------------
     *
     * 不在这里做「哪一笔该记」的判断：调用方（down/up/程序化入口）决定操作边界，
     * 这里只负责「开始 → 结束时算出变了哪块 → 存旧值」。边界判断放错地方
     * 就会变成「一次拖动记了几十步」或者「两个操作合成一步」。 */

    function beginOp(): void {
        if (!m) return;
        /* 已经在操作中就不重新拍：嵌套拍会把外层的「操作前」覆盖掉，
           撤销时回到的是「内层开始那一刻」，多退或漏退都不对。 */
        if (opBefore) return;
        opBefore = new Uint8ClampedArray(m.a);
    }

    /** 全幅比较，返回差异包围盒；完全一致返回 null（这一笔没改到任何像素） */
    function diffBox(a: Uint8ClampedArray, b: Uint8ClampedArray, dw: number, dh: number): { x: number; y: number; w: number; h: number } | null {
        let y0 = -1;
        let y1 = -1;
        for (let y = 0; y < dh; y++) {
            const off = y * dw;
            let hit = false;
            for (let x = 0; x < dw; x++) {
                if (a[off + x] !== b[off + x]) { hit = true; break; }
            }
            if (hit) {
                if (y0 < 0) y0 = y;
                y1 = y;
            }
        }
        if (y0 < 0) return null;
        let x0 = dw;
        let x1 = -1;
        for (let y = y0; y <= y1; y++) {
            const off = y * dw;
            for (let x = 0; x < dw; x++) {
                if (a[off + x] !== b[off + x]) {
                    if (x < x0) x0 = x;
                    if (x > x1) x1 = x;
                }
            }
        }
        if (x1 < 0) return null;
        return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
    }

    function grabBox(src: Uint8ClampedArray, sw: number, b: { x: number; y: number; w: number; h: number }): Uint8ClampedArray {
        const out = new Uint8ClampedArray(b.w * b.h);
        for (let y = 0; y < b.h; y++) {
            const s = (b.y + y) * sw + b.x;
            out.set(src.subarray(s, s + b.w), y * b.w);
        }
        return out;
    }

    function applyBox(e: HistEntry): void {
        if (!m) return;
        for (let y = 0; y < e.h; y++) {
            m.a.set(e.data.subarray(y * e.w, (y + 1) * e.w), (e.y + y) * m.w + e.x);
        }
    }

    /** 蒙版里还有没有「被抠掉」的像素。touched 的语义是「与全保留不同」，
        所以撤销回到全 255 之后它必须变回 false —— 否则文档仍然算「有未保存的抠图」、
        仍然多跑一段导出、仍然每 3 分钟写一份快照（见 engaged() 的注释）。 */
    function anyMasked(): boolean {
        if (!m) return false;
        const a = m.a;
        for (let i = 0, n = a.length; i < n; i++) if (a[i] !== 255) return true;
        return false;
    }

    function dropRedo(): void {
        for (const e of redoS) histBytes -= e.data.length;
        redoS.length = 0;
    }

    function pushHist(e: HistEntry): void {
        undoS.push(e);
        histBytes += e.data.length;
        /* 条数上限与字节上限都要有：
           条数管「按多少次 Ctrl+Z 才回到最初」，字节管「一笔扫过整幅时别把内存撑爆」。 */
        while (undoS.length > HIST_ITEMS_CAP) {
            const old = undoS.shift();
            if (old) histBytes -= old.data.length;
        }
        while (histBytes > HIST_BYTES_CAP && undoS.length > 1) {
            const old = undoS.shift();
            if (old) histBytes -= old.data.length;
        }
    }

    function clearHist(): void {
        undoS.length = 0;
        redoS.length = 0;
        histBytes = 0;
        opBefore = null;
    }

    function endOp(): void {
        const before = opBefore;
        opBefore = null;
        /* 尺寸对不上 = 操作期间蒙版被换掉了（换图/取消）。旧副本属于上一张，
           拿它比较出来的包围盒会指到新蒙版的错误位置 —— 直接丢，不猜。 */
        if (!before || !m || before.length !== m.a.length) return;
        const box = diffBox(before, m.a, m.w, m.h);
        if (!box) return;
        pushHist({ x: box.x, y: box.y, w: box.w, h: box.h, data: grabBox(before, m.w, box) });
        /* 新操作让 redo 失效 —— 放在这里而不是 beginOp：
           在空白处点一下（没改到像素）不该把用户的 redo 弄丢。 */
        dropRedo();
        touched = anyMasked();
    }

    return {
        open(): void {
            const src = host.source();
            if (!src) {
                host.toast('先打开一张图片再抠图', 1800);
                return;
            }
            /* 蒙版还在（上次点了「完成」）就直接接着改 —— 重新 build 等于把用户的功夫抹掉，
               而面板上一片空白、覆盖 100%，看起来像「新开了一张」。 */
            if (!held()) build();
            on = true;
            host.onPreview();
        },
        close(): void {
            /* 「完成」只收起面板、蒙版留着 —— 与扫描一致：参数与结果都在文档里，
               保存/导出时才写成像素。真正的丢弃是「取消」（reset + close）。
               注意：留着的意思不只是「内存里还在」，而是 held() 仍为真 ——
               预览、导出、快照、脏标记四处都按 held() 取，缺一处就是这条路上的假绿。 */
            /* 面板收起时还没闭合的那一圈：丢掉。留着的话下次打开面板会看到一个
               半截多边形挂在那（顶点属于上一轮，用户完全不知道它在等什么），
               而且 opBefore 会一直挂着，把下一次操作的撤销吞掉。 */
            lassoDrop();
            on = false;
            host.onPreview();
        },
        active,
        held,
        engaged,
        preview(): HTMLCanvasElement | null {
            /* held 而不是 active：点「完成」之后画面上的洞必须还在，
               否则用户看到的就是「抠图被撤销了」—— 而他并没有撤销。 */
            return held() ? outCv : null;
        },
        previewFor(): BitmapSrc | null {
            return held() ? srcFor : null;
        },
        transparent(): boolean {
            return bg.kind === 'transparent';
        },
        mask(): { w: number; h: number; data: Uint8ClampedArray } | null {
            /* held 而不是 active：导出/快照要的是「这份文档有没有抠图」，
               不是「面板此刻开着没有」。见接口上 held() 的注释。 */
            if (!m || !held()) return null;
            /* 复制一份出口：IPC 的结构化克隆会复制，但门禁/探针在同一个进程里读，
               不复制的话它们改数组会污染正在编辑的蒙版。48MP 的编辑分辨率也只有 5.7MB。 */
            return { w: m.w, h: m.h, data: new Uint8ClampedArray(m.a) };
        },
        params(): { feather: number; bg: BgSpec } | null {
            if (!held()) return null;
            return { feather, bg: bg.kind === 'solid' ? { kind: 'solid', color: [...bg.color] as RGB } : { kind: 'transparent' } };
        },
        sizes(): { mw: number; mh: number; w: number; h: number } | null {
            return m ? { mw, mh, w, h } : null;
        },
        sel(): MatteSel | null {
            return selTool;
        },
        act(): MatteAct {
            return actTool;
        },
        tool(): MatteTool {
            /* 兼容读数：有人在用选区工具就报它，否则报动作。工程文件/探针的
               `tool` 字段不是判据的核心，真正有区分力的是 sel()/act()。 */
            return selTool || actTool;
        },
        setTool(t: MatteTool | null): void {
            /* 两组分开设（R2 抠图 3/4）：
               'brush'/'erase' 只动动作 —— 用户先圈了选区再换动作，圈不该被清掉；
               'wand'/'lasso' 只动选区 —— 同理，换选区工具不该把当前动作改回涂抹。 */
            if (t === 'brush' || t === 'erase') actTool = t;
            else selTool = t;
            stroke = null;
            /* 换工具时那一圈没闭合的多边形怎么办：丢掉。留着的话，用户切到画笔
               再点一下会莫名其妙多出一个顶点，而屏幕上看不出「还有个套索开着」。
               用 lassoDrop() 而不是 `lasso = null`：它会把 beginOp 拍下的副本结算掉。 */
            lassoDrop();
            compose();
            host.onPreview();
        },
        radius(): number {
            return radius;
        },
        setRadius(r: number): void {
            radius = Math.max(1, Math.min(400, Math.round(r)));
        },
        tolerance(): number {
            return tol;
        },
        setTolerance(t: number): void {
            tol = Math.max(0, Math.min(255, Math.round(t)));
        },
        feather(): number {
            return feather;
        },
        setFeather(f: number): void {
            feather = Math.max(0, Math.min(64, Math.round(f)));
            repaintMask();
            compose();
            host.onPreview();
        },
        bg(): BgSpec {
            return bg;
        },
        setBg(b: BgSpec): void {
            bg = b.kind === 'solid' ? { kind: 'solid', color: [...b.color] as RGB } : { kind: 'transparent' };
            compose();
            host.onPreview();
        },
        invert(): void {
            if (!m) return;
            beginOp();
            invertMatte(m);
            touched = true;
            endOp();
            repaintMask();
            compose();
            host.onPreview();
        },
        reset(): void {
            if (!m) return;
            /* 重置也进历史：误点「重置」是全量损失（蒙版 100% 重来），
               它比一笔涂错更需要能撤回来。 */
            beginOp();
            m.a.fill(255);
            /* 「重置成全保留」的语义就是「当作没抠过」—— 它不该让文档变脏 */
            touched = false;
            endOp();
            repaintMask();
            compose();
            host.onPreview();
        },
        discard(): void {
            /* 「取消」与「完成」必须是两件事：完成 = 收起面板、蒙版留着（进文档）；
               取消 = 这次抠图不要了。第一版两个按钮接的是同一个 exitMatte()，
               于是「取消」什么也没取消 —— 蒙版照样留在文档里、照样进导出，
               用户点了取消，保存出来的图却带着那个洞。 */
            m = null;
            srcFor = null;
            on = false;
            touched = false;
            /* 取消之后再打开是一张全新的蒙版，历史必须从零开始 ——
               否则用户能「撤销」出上一轮已经明确取消掉的抠图。 */
            clearHist();
            maskCv = null;
            maskCtx = null;
            outCv = null;
            outCtx = null;
            cutCv = null;
            cutCtx = null;
            viewCv = null;
            viewCtx = null;
            stroke = null;
            lassoDrop();
            last = null;
            host.onPreview();
        },
        coverage(): number {
            if (!m) return 0;
            /* 每 4 个像素抽一个：覆盖比例只需要两位有效数字，全量在 5.7MP 上要 5ms */
            let on2 = 0;
            let n = 0;
            for (let i = 0; i < m.a.length; i += 4) {
                if (m.a[i] > 127) on2++;
                n++;
            }
            return n ? on2 / n : 0;
        },
        undo(): boolean {
            if (!m) return false;
            const e = undoS.pop();
            if (!e) return false;
            histBytes -= e.data.length;
            /* 先抓「当前这块」再写回旧值：顺序反了抓到的就是旧值，
               redo 一按等于什么都没做（而这个错误在界面上看起来完全正常）。 */
            const cur: HistEntry = { x: e.x, y: e.y, w: e.w, h: e.h, data: grabBox(m.a, m.w, e) };
            applyBox(e);
            redoS.push(cur);
            histBytes += cur.data.length;
            /* 撤销可能正好退回「全保留」，那时它就不算抠图了 —— 与 engaged() 的语义对齐 */
            touched = anyMasked();
            repaintMask();
            compose();
            host.onPreview();
            return true;
        },
        redo(): boolean {
            if (!m) return false;
            const e = redoS.pop();
            if (!e) return false;
            histBytes -= e.data.length;
            const cur: HistEntry = { x: e.x, y: e.y, w: e.w, h: e.h, data: grabBox(m.a, m.w, e) };
            applyBox(e);
            undoS.push(cur);
            histBytes += cur.data.length;
            touched = anyMasked();
            repaintMask();
            compose();
            host.onPreview();
            return true;
        },
        hist(): { undo: number; redo: number; bytes: number } {
            return { undo: undoS.length, redo: redoS.length, bytes: histBytes };
        },
        down(cx: number, cy: number, alt: boolean): boolean {
            if (!active() || !m) return false;
            const p = host.toImg(cx, cy);
            if (!p) return false;
            const mp = toMask(p);
            if (selTool === 'wand') {
                /* 魔棒一下就是一步：开始 → 挖 → 结束。不能等到「指针抬起」再结束，
                   魔棒本来就没有拖动（down 里就返回了），那样历史永远是空的。 */
                beginOp();
                wand(mp, alt);
                endOp();
                return true;
            }
            if (selTool === 'lasso') {
                if (!lasso) {
                    /* 第一下 = 这一步的开始。多边形要等闭合才结算，但「操作前」的副本
                       必须现在拍 —— 闭合时像素已经改了，那时再拍等于存了「改完的」。 */
                    lasso = [mp];
                    lassoHover = null;
                    beginOp();
                    compose();
                    host.onPreview();
                    return true;
                }
                if (lasso.length >= 3 && lassoNearFirst(mp)) { lassoClose(); return true; }
                const prev = lasso[lasso.length - 1];
                /* 双击会连发两次 down，第二次落在同一个像素上：加进去就是一条零长度边，
                   而且会让「点数 >= 3」在只点了两个位置时就成立（双击即闭合的判据会误判）。 */
                if (prev && Math.hypot(mp.x - prev.x, mp.y - prev.y) <= 1) return true;
                lasso.push(mp);
                compose();
                host.onPreview();
                return true;
            }
            /* 笔：Alt 或「擦除」= 擦；默认涂。按下就是这一步的开始，抬起才结算（见 up()）。 */
            beginOp();
            const erase = alt ? actTool === 'brush' : actTool === 'erase';
            const soft = !erase;
            strokeSoft = soft;
            strokeErase = erase;
            const r = brushR();
            strokeMatte(m, [mp], { radius: r, soft, mode: erase ? 'erase' : 'add' });
            paintRect(mp.x - r - 2, mp.y - r - 2, mp.x + r + 2, mp.y + r + 2);
            last = mp;
            stroke = [mp];
            compose();
            host.onPreview();
            return true;
        },
        move(cx: number, cy: number): void {
            if (!active() || !m) return;
            const p = host.toImg(cx, cy);
            if (!p) return;
            const mp = toMask(p);
            if (lasso) {
                /* 点选套索：移动**不加顶点**，只把橡皮筋（最后一个点 → 指针）画出来。
                   每帧都重画是必要的：用户要看见自己下一段线会落在哪，
                   拖动时（笔刷）也是每帧重画，成本同一个量级。 */
                lassoHover = mp;
                compose();
                host.onPreview();
                return;
            }
            if (!stroke || !last) return;
            stampSeg(last, mp);
            last = mp;
            stroke.push(mp);
            compose();
            host.onPreview();
        },
        up(): void {
            if (!active() || !m) {
                /* 按下之后面板被关掉（Esc / 点完成）也会走到抬起：不结算的话
                   opBefore 这份 5.76MB 副本就漏在那里，下一次操作还会被 beginOp 当成「已在操作中」
                   而不再拍快照 —— 结果是那一笔永远撤销不了，而且没人看得出来。 */
                endOp();
                return;
            }
            if (lasso) {
                /* 点选套索：**抬起什么都不做**。结算发生在闭合那一刻（点回起点 / 双击 / Enter），
                   否则「按下—松开」的每一段都会被当成一次完整套索，用户点了三个点会得到三条边界。 */
                return;
            }
            if (stroke) {
                stroke = null;
                last = null;
                endOp();
                /* 松手才把羽化后的蒙版刷上去：拖动过程中看到的是硬边（每帧算一遍羽化太贵），
                   松手补一帧 —— 与主画面「拖动用 low、松手补 high」是同一个套路。 */
                repaintMask();
                compose();
                host.onPreview();
            }
        },
        strokePath(pts, mode): void {
            if (!m || !pts.length) return;
            const mp = pts.map(toMask);
            const r = brushR();
            /* 与面板那条路（down()）必须同一套语义：擦除是**硬边**，涂抹是软边。
               这里原来写死 soft:true，于是门禁/探针脚本画出来的擦除笔在接缝处留 11 级
               的半透明 —— 面板里画同一笔却是干净的 0，两条路画出来不一样。 */
            const md = mode || (actTool === 'erase' ? 'erase' : 'add');
            /* 程序化画一笔 = 一步历史，与面板里「按下到抬起」对齐：
               门禁/探针画的每一笔在撤销栈里都该是一次，不能是 0 次或几十次。 */
            beginOp();
            strokeMatte(m, mp, { radius: r, soft: md !== 'erase', mode: md });
            touched = true;
            endOp();
            repaintMask();
            compose();
            host.onPreview();
        },
        wandAt(p, invert): void {
            if (!m) return;
            beginOp();
            wand(toMask(p), !!invert);
            endOp();
        },
        lassoPath(pts, mode): void {
            if (!m || pts.length < 3) return;
            /* 与面板那条路同一个口径（R2 抠图 3/4）：套索只出形状，
               补还是抠由动作决定。以前这里写死 'add'，于是「套索 + 擦除」在
               面板里和程序里画出来是两张蒙版。 */
            beginOp();
            lassoMatte(m, pts.map(toMask), { mode: mode || (actTool === 'erase' ? 'erase' : 'add') });
            touched = true;
            endOp();
            repaintMask();
            compose();
            host.onPreview();
        },
        lassoPending(): number {
            return lasso ? lasso.length : 0;
        },
        lassoClose(): boolean {
            return lassoClose();
        },
        lassoBack(): boolean {
            if (!lasso || !lasso.length) return false;
            lasso.pop();
            if (!lasso.length) {
                /* 退光了：这一圈等于不存在，把 opBefore 一起结算掉 */
                lassoDrop();
                compose();
                host.onPreview();
                return false;
            }
            compose();
            host.onPreview();
            return true;
        },
        lassoCancel(): void {
            if (!lasso) return;
            lassoDrop();
            compose();
            host.onPreview();
        },
        lassoInk,
        refresh(): void {
            /* held：面板收起时预览仍在画面上，底层画面一变（调色/扫描）它同样要重合成 */
            if (!held()) return;
            viewDirty = true;
            compose();
        },
        adopt(mm: { w: number; h: number; data: Uint8ClampedArray }, p: { feather: number; bg: BgSpec }): boolean {
            const src = host.source();
            if (!src) return false;
            /* 先按当前源图走一遍 build：它决定 w/h 与 mw/mh（编辑分辨率），
               也把 srcFor 指到当前这张位图上 —— 不这么做，held() 会一直是 false。 */
            if (!held()) build();
            if (!m) return false;
            if (mm.w !== m.w || mm.h !== m.h) return false;
            m.a.set(mm.data);
            /* 恢复进来的是「已经存在的一份抠图」，不是一次编辑 —— 撤销栈从零开始。
               否则用户按 Ctrl+Z 会退回到「恢复之前」（空蒙版或上一张），
               而他并没有做过那个操作。 */
            clearHist();
            /* 快照里那份蒙版若还是全 255（用户打开过面板但一笔没画），装回来也不该算抠图 */
            touched = false;
            for (let i = 0; i < m.a.length; i++) {
                if (m.a[i] !== 255) { touched = true; break; }
            }
            /* **不动 on**：面板开没开是界面状态，蒙版是文档状态。
               恢复之后画面上该有那个洞（held 为真就够），但面板该关着 ——
               用户上次是点过「完成」的，不该因为我们恢复了一张图就弹出一个面板。 */
            feather = p.feather;
            bg = p.bg;
            viewDirty = true;
            repaintMask();
            compose();
            host.onPreview();
            return true;
        },
        invalidate
    };
}
