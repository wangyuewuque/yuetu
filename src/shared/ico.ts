/**
 * ICO 容器（F10 · 转换/导出）
 *
 * ICO 不是一种图片格式，是一个**容器**：前面一张目录，后面挂着若干张图。
 * Windows 从目录里挑最合适的一档（桌面图标 16/32、资源管理器 48、
 * 大图标 256），所以一个 .ico 里放多档才有意义 —— 只放一张 256 的，
 * 在 16×16 的位置上会被系统临时缩，糊。
 *
 * 每一档用 PNG 编码（Vista 起支持；XP 只认 BMP，2026 年不必为它降级）。
 * 用 PNG 的好处：alpha 是真的、体积小、我们已有的编码器直接能用。
 *
 * 三个格式细节（判据逐条钉住）：
 *   ① 尺寸 256 在目录项里写成 **0** —— bWidth/bHeight 是 1 字节，255 是上限，
 *      256 只能用 0 表示。写成 256 会被截成 0……看起来一样，但 128 写成 128
 *      才是对的；所以这条要单独断言「256→0、128→128」。
 *   ② 目录项里 wPlanes=1、wBitCount=32（PNG 档这两项系统并不读，但 0 会被
 *      某些工具当成非法）。
 *   ③ 数据段按目录顺序**紧接**排下去，偏移必须是精确值；差 1 字节就是损坏文件。
 */

/** 生成哪些档。6 档是方案里写的「ICO（6 尺寸）」 */
export const ICO_SIZES = [16, 24, 32, 48, 64, 256] as const;

export type IcoItem = { size: number; png: Uint8Array };

/** 目录长度：6 字节头 + 每档 16 字节 */
export function icoHeaderSize(n: number): number {
    return 6 + n * 16;
}

/**
 * 等比放进方形画布的计算（纯几何，不碰像素）。
 *
 * ICO 每一档必须是正方形，而用户的图多半是 3:2 或 16:9。两条路：
 *   - 拉伸 → 变形，人脸变胖，绝对不能做；
 *   - 等比缩到边长内 + 居中 → 上下（或左右）留透明边。
 * 这里给第二条：长边贴满 size，短边按比例，四舍五入后居中。
 * 取整用 floor 而不是 round：宁可少 1 像素也不越过画布（越界在合成时会裁掉一边，
 * 看起来是「图标偏了半个像素」）。
 */
export function fitSquare(w: number, h: number, size: number): { dw: number; dh: number; dx: number; dy: number } {
    if (!w || !h || !size) return { dw: 0, dh: 0, dx: 0, dy: 0 };
    const k = Math.min(size / w, size / h);
    const dw = Math.max(1, Math.min(size, Math.floor(w * k + 0.5)));
    const dh = Math.max(1, Math.min(size, Math.floor(h * k + 0.5)));
    return { dw, dh, dx: (size - dw) >> 1, dy: (size - dh) >> 1 };
}

/**
 * 拼一个 ICO。items 的顺序**就是**目录顺序，调用方按尺寸升序给。
 *
 * 不做「有没有重复尺寸」的校验：重复不是错误（系统取第一个），
 * 拦下来反而让调用方多一条要处理的失败路径。但为空要拦 ——
 * 一个 0 档的 ICO 是 6 字节的坏文件，任何查看器都打不开。
 */
export function buildICO(items: IcoItem[]): Uint8Array {
    if (!items.length) throw new Error('buildICO: 至少要一档');
    for (const it of items) {
        if (it.size < 1 || it.size > 256) throw new Error(`buildICO: 档位 ${it.size} 超出 1..256`);
        if (it.png.length < 8 || it.png[0] !== 0x89 || it.png[1] !== 0x50) {
            throw new Error(`buildICO: ${it.size} 档不是 PNG`);
        }
    }
    const head = icoHeaderSize(items.length);
    let total = head;
    for (const it of items) total += it.png.length;

    const out = new Uint8Array(total);
    const dv = new DataView(out.buffer);
    /* ICONDIR */
    dv.setUint16(0, 0, true); // reserved
    dv.setUint16(2, 1, true); // 1 = icon（2 是 cursor）
    dv.setUint16(4, items.length, true);

    let off = head;
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const p = 6 + i * 16;
        /* 256 只能用 0 表示（字段只有 1 字节） */
        out[p] = it.size >= 256 ? 0 : it.size;
        out[p + 1] = it.size >= 256 ? 0 : it.size;
        out[p + 2] = 0; // 调色板颜色数
        out[p + 3] = 0; // reserved
        dv.setUint16(p + 4, 1, true); // planes
        dv.setUint16(p + 6, 32, true); // 位深
        dv.setUint32(p + 8, it.png.length, true);
        dv.setUint32(p + 12, off, true);
        out.set(it.png, off);
        off += it.png.length;
    }
    return out;
}

/** 读回目录（只给判据与自检用） */
export function readICODir(b: Uint8Array): Array<{ size: number; bytes: number; offset: number }> {
    if (b.length < 6) throw new Error('readICODir: 太短');
    const dv = new DataView(b.buffer, b.byteOffset, b.length);
    if (dv.getUint16(0, true) !== 0 || dv.getUint16(2, true) !== 1) throw new Error('readICODir: 不是 ICO');
    const n = dv.getUint16(4, true);
    const list: Array<{ size: number; bytes: number; offset: number }> = [];
    for (let i = 0; i < n; i++) {
        const p = 6 + i * 16;
        const w = b[p];
        list.push({
            size: w === 0 ? 256 : w,
            bytes: dv.getUint32(p + 8, true),
            offset: dv.getUint32(p + 12, true)
        });
    }
    return list;
}
