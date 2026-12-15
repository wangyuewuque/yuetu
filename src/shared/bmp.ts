/**
 * BMP 编码器（F10 · 转换/导出）
 *
 * 为什么自己写而不让 libvips 转：sharp 没有 bmp 输出（`toFormat('bmp')` 直接报
 * unsupported），而 BMP 恰好是**格式最简单**的一个 —— 一个 14 字节文件头 +
 * 一个 40 字节信息头，后面就是逐行倒着的 BGR 像素。自己写 60 行，比引一个
 * 编码器省事，而且能被判据逐字节钉住（头字段、行对齐、行序）。
 *
 * 只写 24 位 BI_RGB：
 *   32 位 BMP 在 BI_RGB 下 alpha 字节的语义各家不一致（有的当保留位、有的当
 *   alpha），Windows 画图存出来的 32 位 BMP 是全 0 的 alpha —— 用户拿去看，
 *   本来就是「不透明」的图；想透明请存 PNG。所以这里干脆不提供 32 位，
 *   透明由调用方先铺底色（与 JPG 同一条路）。
 *
 * 三个容易写错的地方（判据逐条钉住）：
 *   ① **行按 4 字节对齐**：3 像素宽的一行是 9 字节，要补 3 字节到 12。
 *      不补的话图片会斜成锯齿 —— 因为读的人是按 rowSize 跳的。
 *   ② **bottom-up**：height 为正表示行序从下往上（BMP 的历史包袱）。
 *      写成 top-down 要把 height 写成负值，兼容性反而差（老软件不认）。
 *   ③ **BGR 而不是 RGB**：BMP 是 little-endian 的 0x00BBGGRR。
 */

/** 24 位 BMP 的固定头长度：14（文件头）+ 40（信息头） */
export const BMP_HEADER = 54;

/** 每行补到 4 的倍数之后的字节数 */
export function bmpRowSize(w: number): number {
    return (w * 3 + 3) & ~3;
}

/** 24 位 BMP 的精确字节数。**这是算出来的，不是估的** —— 判据拿它对文件大小 */
export function bmpSize(w: number, h: number): number {
    return BMP_HEADER + bmpRowSize(w) * h;
}

/**
 * RGBA（straight alpha，长度为 w*h*4）→ 24 位 BMP 字节。
 *
 * alpha 在这里**不被使用**：调用方要么已经铺过底（合成后的不透明图），
 * 要么就是想让 BMP 丢透明。丢掉 alpha 是 BMP 的格式事实，不是这里的 bug。
 * 不在这里自己铺底，是为了让「铺什么颜色」只有一个决定点（面板的底色）。
 */
export function encodeBMP(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number): Uint8Array {
    if (!w || !h || rgba.length < w * h * 4) throw new Error('encodeBMP: 尺寸与像素数不符');
    const row = bmpRowSize(w);
    const size = BMP_HEADER + row * h;
    const out = new Uint8Array(size);
    const dv = new DataView(out.buffer);

    /* ---- 文件头 BITMAPFILEHEADER（14 字节） ---- */
    out[0] = 0x42; // 'B'
    out[1] = 0x4d; // 'M'
    dv.setUint32(2, size, true); // 整个文件的大小
    dv.setUint16(6, 0, true); // reserved1
    dv.setUint16(8, 0, true); // reserved2
    dv.setUint32(10, BMP_HEADER, true); // 像素数据的偏移

    /* ---- 信息头 BITMAPINFOHEADER（40 字节） ---- */
    dv.setUint32(14, 40, true); // 这个头自己的大小
    dv.setInt32(18, w, true);
    dv.setInt32(22, h, true); // 正数 = bottom-up
    dv.setUint16(26, 1, true); // planes，永远是 1
    dv.setUint16(28, 24, true); // 每像素位数
    dv.setUint32(30, 0, true); // BI_RGB（不压缩）
    dv.setUint32(34, row * h, true); // 像素数据字节数（含补齐）
    dv.setInt32(38, 2835, true); // 横向 DPI ≈ 72（2835 = 72 * 39.37）
    dv.setInt32(42, 2835, true);
    dv.setUint32(46, 0, true); // 调色板颜色数（24 位没有调色板）
    dv.setUint32(50, 0, true); // 重要颜色数

    /* ---- 像素：从最后一行往上，每行 BGR ---- */
    for (let y = 0; y < h; y++) {
        const srow = (h - 1 - y) * w * 4;
        let d = BMP_HEADER + y * row;
        for (let x = 0; x < w; x++) {
            const i = srow + x * 4;
            out[d++] = rgba[i + 2]; // B
            out[d++] = rgba[i + 1]; // G
            out[d++] = rgba[i]; // R
        }
        /* 补齐字节已经是 0（new Uint8Array），不必再写 */
    }
    return out;
}

/**
 * 读回一张 24 位 BMP（只给判据与自检用，产品路径不需要）。
 *
 * 存在的理由：判据要证明「写出去的东西能被别人读回来」，
 * 而「用自己写的头去读自己写的像素」是循环论证。所以这里**独立**按
 * BMP 规范再解析一遍（从文件里读宽高、行大小、位深），任何一处写错
 * 都会在「读回来的尺寸/像素」上暴露。
 */
export function decodeBMP(b: Uint8Array): { w: number; h: number; bpp: number; rgba: Uint8ClampedArray } {
    if (b.length < BMP_HEADER || b[0] !== 0x42 || b[1] !== 0x4d) throw new Error('decodeBMP: 不是 BMP');
    const dv = new DataView(b.buffer, b.byteOffset, b.length);
    const off = dv.getUint32(10, true);
    const w = dv.getInt32(18, true);
    const hRaw = dv.getInt32(22, true);
    const bpp = dv.getUint16(28, true);
    if (bpp !== 24) throw new Error(`decodeBMP: 只支持 24 位，拿到 ${bpp}`);
    const topDown = hRaw < 0;
    const h = Math.abs(hRaw);
    const row = bmpRowSize(w);
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
        const dstY = topDown ? y : h - 1 - y;
        let s = off + y * row;
        for (let x = 0; x < w; x++) {
            const d = (dstY * w + x) * 4;
            rgba[d] = b[s + 2];
            rgba[d + 1] = b[s + 1];
            rgba[d + 2] = b[s];
            rgba[d + 3] = 255;
            s += 3;
        }
    }
    return { w, h, bpp, rgba };
}
