/* PDF 服务（F8 扫描 / F10 转换共用）
 *
 * 为什么单独一个模块而不是塞进导出编码器：PDF 不是图片格式，它的「页」概念
 * 与像素无关 —— 一张 24MP 的图要按 A4 的毫米尺度摆到纸上，缩放的参照系换了一次。
 * 把这件事混进 codec 里，下一个要写 PDF 的地方（F10 的「转换」）就会再抄一遍。
 *
 * 本版只做**图像 PDF**：一页，嵌入一张 JPEG（DCTDecode，不二次编码）。
 * 可搜索 PDF（文字层）是 F8 的 P1，需要先解决中文字体子集嵌入（Noto Sans SC），
 * 那件事与「页面排版」无关，所以不挡这里。
 *
 * 两个刻意的取舍：
 *   · **不写 /CreationDate、/Producer**：同样的输入必须出同样的字节。
 *     门禁要能「同一张图导两次，pdf 逐字节相同」——带时间戳就永远比不了，
 *     而那正是「导出结果不稳定」这类问题的第一道防线。
 *   · **页面尺寸用 pt（1/72 英寸）**，A4 = 595.28×841.89，与旧壳一致，
 *     打印出来边距是对的。margin 默认 28pt ≈ 9.9mm。
 */
'use strict';

export interface PageSize {
    /** 宽，单位 pt（1/72 英寸） */
    w: number;
    /** 高，单位 pt */
    h: number;
}

/** A4 纵向 */
export const A4: PageSize = { w: 595.28, h: 841.89 };
/** 默认页边距（pt）。28pt ≈ 9.9mm，旧壳用的就是这个数，打印出来能打进打印机边距 */
export const PDF_MARGIN = 28;

export type PdfOrient = 'auto' | 'portrait' | 'landscape';

export interface PdfOpts {
    /** 页面尺寸；默认 A4 */
    page?: PageSize;
    /** 页边距（pt），四边相同 */
    margin?: number;
    /** 横竖：auto = 跟图片长宽比走（横图用横向纸，不然一半纸是空的） */
    orient?: PdfOrient;
}

/** 图片在页面上落位的结果（pt） */
export interface FitBox {
    page: PageSize;
    /** 图片左下角（PDF 原点在左下，与屏幕坐标相反） */
    x: number;
    y: number;
    w: number;
    h: number;
    /** 图片像素 → pt 的缩放比 */
    scale: number;
}

/**
 * 把 w×h 的图按「等比放进页面、居中、不越边距」算出来。
 * 纯几何，判据直接调它（不用真生成 PDF 就能验版面）。
 */
export function fitOnPage(imgW: number, imgH: number, opts?: PdfOpts): FitBox {
    const base = opts?.page || A4;
    const margin = Math.max(0, Math.min(
        Math.min(base.w, base.h) / 2 - 1,
        opts?.margin == null ? PDF_MARGIN : Number(opts.margin) || 0
    ));
    const orient = opts?.orient || 'auto';
    const landscapePic = imgW > imgH;
    const landscapePage = orient === 'landscape' || (orient === 'auto' && landscapePic);
    const page: PageSize = landscapePage
        ? { w: Math.max(base.w, base.h), h: Math.min(base.w, base.h) }
        : { w: Math.min(base.w, base.h), h: Math.max(base.w, base.h) };
    const availW = Math.max(1, page.w - margin * 2);
    const availH = Math.max(1, page.h - margin * 2);
    const iw = Math.max(1, imgW);
    const ih = Math.max(1, imgH);
    const scale = Math.min(availW / iw, availH / ih);
    const w = iw * scale;
    const h = ih * scale;
    return {
        page,
        x: (page.w - w) / 2,
        y: (page.h - h) / 2,
        w,
        h,
        scale
    };
}

const enc = new TextEncoder();

/** 多页 PDF 的一页：已编好的 JPEG + 像素尺寸 */
export interface PdfPageInput {
    jpeg: Uint8Array;
    w: number;
    h: number;
}

/**
 * 生成**多页**图像 PDF（F10 多页导出，2026-12-02）。
 *
 * 与单页版本共用 `fitOnPage`，所以「一张图在 A4 上多大」两处永远一致；
 * 但对象图不同：单页是 /Pages → 一页，这里是 /Pages → /Kids [三页…]，
 * 每页各自一对 Contents / XObject。
 *
 * 对象编号是**按下标算**的（1 Catalog、2 Pages、第 i 页占 3+3i / 4+3i / 5+3i），
 * 这样不用维护一张「谁指向谁」的表 —— 页数一多，手写引用最容易错一位，
 * 而错一位的结果是 PDF 能打开、页内容却串了（比打不开更难发现）。
 *
 * 仍然**不写 /CreationDate、/Producer**：同输入同字节，判据才能做逐字节比对。
 */
export function buildMultiPDF(pages: PdfPageInput[], opts?: PdfOpts): Uint8Array {
    if (!pages || !pages.length) throw new Error('buildMultiPDF: 没有页面');
    for (const p of pages) {
        if (!p || !p.jpeg || !p.jpeg.length) throw new Error('buildMultiPDF: 有空页面（没有 JPEG 数据）');
        if (!(p.w > 0) || !(p.h > 0)) throw new Error('buildMultiPDF: 页面尺寸不合法');
    }
    const n = pages.length;
    const objCount = 2 + n * 3;          // 1..objCount 都是对象，0 是 free
    const parts: Uint8Array[] = [];
    const offs: number[] = new Array(objCount + 1).fill(0);
    let len = 0;
    const put = (v: string | Uint8Array): void => {
        const u = typeof v === 'string' ? enc.encode(v) : v;
        parts.push(u);
        len += u.length;
    };
    const obj = (num: number, body: string): void => {
        offs[num] = len;
        put(`${num} 0 obj\n${body}\nendobj\n`);
    };
    const px = (v: number): string => (Math.round(v * 100) / 100).toFixed(2);

    /* 先把每页的落位算出来：MediaBox 每页可以不同（横图用横向纸），
       所以 fit 必须逐页算，不能拿第一页的结果套全部。 */
    const fits = pages.map((p) => fitOnPage(p.w, p.h, opts));
    const kids = pages.map((_p, i) => `${3 + i * 3} 0 R`).join(' ');

    put('%PDF-1.4\n');
    put(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, `<< /Type /Pages /Kids [${kids}] /Count ${n} >>`);

    pages.forEach((p, i) => {
        const fit = fits[i];
        const pageObj = 3 + i * 3;
        const contentObj = pageObj + 1;
        const imgObj = pageObj + 2;
        obj(pageObj,
            `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${px(fit.page.w)} ${px(fit.page.h)}]`
            + ` /Resources << /XObject << /Im0 ${imgObj} 0 R >> /ProcSet [/PDF /ImageC] >>`
            + ` /Contents ${contentObj} 0 R >>`);
        /* 图像流必须先写流、再写内容流：xref 的偏移是「写到哪算哪」，
           顺序换了不影响正确性，但保持单页版的顺序能让两份产物更好对照。 */
        offs[imgObj] = len;
        put(`${imgObj} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${Math.round(p.w)}`
            + ` /Height ${Math.round(p.h)} /ColorSpace /DeviceRGB /BitsPerComponent 8`
            + ` /Filter /DCTDecode /Length ${p.jpeg.length} >>\nstream\n`);
        put(p.jpeg);
        put('\nendstream\nendobj\n');
        const content = `q\n${px(fit.w)} 0 0 ${px(fit.h)} ${px(fit.x)} ${px(fit.y)} cm\n/Im0 Do\nQ\n`;
        obj(contentObj, `<< /Length ${enc.encode(content).length} >>\nstream\n${content}endstream`);
    });

    const xrefPos = len;
    let xref = `xref\n0 ${objCount + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objCount; i++) xref += String(offs[i]).padStart(10, '0') + ' 00000 n \n';
    put(xref);
    put(`trailer\n<< /Size ${objCount + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);

    const out = new Uint8Array(len);
    let q = 0;
    for (const u of parts) { out.set(u, q); q += u.length; }
    return out;
}

/**
 * 生成单页图像 PDF。
 *
 * `jpeg` 必须是完整的 JPEG 字节（含 SOI/EOI）。PDF 用 DCTDecode 直接引用它，
 * 不做二次编码 —— 二次编码会让「导出 PDF 的画质」与「导出 JPG 的画质」不一致，
 * 而用户看不出为什么同一个质量设置换个格式就糊了。
 */
export function buildImagePDF(
    jpeg: Uint8Array,
    imgW: number,
    imgH: number,
    opts?: PdfOpts
): Uint8Array {
    if (!jpeg || !jpeg.length) throw new Error('buildImagePDF: 没有 JPEG 数据');
    if (!(imgW > 0) || !(imgH > 0)) throw new Error('buildImagePDF: 图片尺寸不合法');
    const fit = fitOnPage(imgW, imgH, opts);
    const px = (v: number): string => (Math.round(v * 100) / 100).toFixed(2);

    const parts: Uint8Array[] = [];
    const offs: number[] = [];
    let len = 0;
    const put = (v: string | Uint8Array): void => {
        const u = typeof v === 'string' ? enc.encode(v) : v;
        parts.push(u);
        len += u.length;
    };
    const obj = (n: number, body: string): void => {
        offs[n] = len;
        put(`${n} 0 obj\n${body}\nendobj\n`);
    };

    put('%PDF-1.4\n');
    /* 二进制标记：告诉传输层「这里开始是二进制」，避免被当成文本处理 */
    put(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, `<< /Type /Pages /Kids [3 0 R] /Count 1 >>`);
    obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${px(fit.page.w)} ${px(fit.page.h)}]`
        + ` /Resources << /XObject << /Im0 4 0 R >> /ProcSet [/PDF /ImageC] >> /Contents 5 0 R >>`);
    offs[4] = len;
    put(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${Math.round(imgW)}`
        + ` /Height ${Math.round(imgH)} /ColorSpace /DeviceRGB /BitsPerComponent 8`
        + ` /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`);
    put(jpeg);
    put('\nendstream\nendobj\n');
    const content = `q\n${px(fit.w)} 0 0 ${px(fit.h)} ${px(fit.x)} ${px(fit.y)} cm\n/Im0 Do\nQ\n`;
    obj(5, `<< /Length ${enc.encode(content).length} >>\nstream\n${content}endstream`);

    const xrefPos = len;
    let xref = 'xref\n0 6\n0000000000 65535 f \n';
    for (let i = 1; i <= 5; i++) xref += String(offs[i]).padStart(10, '0') + ' 00000 n \n';
    put(xref);
    put(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);

    const out = new Uint8Array(len);
    let p = 0;
    for (const u of parts) { out.set(u, p); p += u.length; }
    return out;
}
