/* 3D LUT 导出（`.cube`，P1-26 A4）
 *
 * 目标只有一个：**导出的 LUT 与应用内导出逐格一致**。
 *
 * 为什么不是"从 256 项一维 lut 抄出来"：色阶与曲线确实是一维的，可以抄；
 * 但高光/阴影（按亮度查增益）与饱和度/自然饱和度（三通道互相依赖）**不是逐通道函数**，
 * 抄一维表就会把这两段整段丢掉 —— 用户拿到 LUT 放进别的软件里，画面和本程序不一样，
 * 而这是 B10（预览一套、输出另一套）的同一个病，只是换了个出口。
 *
 * 所以这里采样的是**整条链**：toneTables() → applyTone1()。
 * 这两个函数就是预览（GLSL 同算式）与导出（applyTone）用的那两个，
 * 也就是说 LUT 不是"第三份实现"，是同一份代码在 33³ 个点上取的值。
 *
 * 33 的来历：`.cube` 的事实标准尺寸（Resolve / OBS / ffmpeg 都用它）。
 * 17 太粗（陡一点的 S 形会成折线），65 的文件是 33 的 7.6 倍（约 7MB）而肉眼看不出差别。
 *
 * 误差要说清楚（写在这里，因为使用者一定会问"为什么和原图差一点"）：
 * 33³ 的网格 + 三线性插值只能逼近，逼近误差与**曲线的二阶导**成正比。
 * 一条温和的曲线在 33 格上误差 <1/255；把曲线拉到接近竖直时能到 2~3/255。
 * 这不是 bug，是 33³ 的固有分辨率；要更准就导 65³（cubeOf 收参数）。
 */
'use strict';

import { toneTables, applyTone1, type ToneParams } from './tone';

/** 默认尺寸。`.cube` 的事实标准 */
export const CUBE_SIZE = 33;
/** 允许的尺寸区间。2 以下没有意义（三线性要 8 个角），65 以上文件太大且超过 8MB 写盘上限 */
export const CUBE_MIN = 2;
export const CUBE_MAX = 65;

export function cubeSize(n: unknown): number {
    const v = typeof n === 'number' && Number.isFinite(n) ? Math.round(n) : CUBE_SIZE;
    return v < CUBE_MIN ? CUBE_MIN : v > CUBE_MAX ? CUBE_MAX : v;
}

/**
 * 采样成网格。返回 n³×3 的 0..1 浮点数组。
 *
 * **排布是 `.cube` 的约定：红变化最快，蓝最慢**（下标 = ((b·n + g)·n + r)·3 + 通道）。
 * 这条约定写反了文件照样能被读进去，只是颜色全串位 —— 所以判据里那条
 * 「按网格导出后逐格对比」是专门钉它的（tonecv/lut-grid）。
 */
export function cubeOf(p: ToneParams, size: number = CUBE_SIZE): Float32Array {
    const n = cubeSize(size);
    const t = toneTables(p);
    const out = new Float32Array(n * n * n * 3);
    const step = 255 / (n - 1);
    let k = 0;
    for (let bi = 0; bi < n; bi++) {
        const b = bi * step;
        for (let gi = 0; gi < n; gi++) {
            const g = gi * step;
            for (let ri = 0; ri < n; ri++) {
                const c = applyTone1(t, ri * step, g, b);
                out[k++] = c[0];
                out[k++] = c[1];
                out[k++] = c[2];
            }
        }
    }
    return out;
}

/**
 * 生成 `.cube` 文本。
 *
 * 三条与"能被别的软件读进去"有关的决定：
 *   · **不写 `#` 注释行**。Resolve/ffmpeg 会跳过，但小型解析器（也有人拿 Excel/Python 读）
 *     不一定 —— 一个读不进去的 LUT 比没有出处说明坏得多。出处写在 `TITLE` 里，那是标准字段。
 *   · 数值用 `toFixed(6)`。float32 的有效位约 7 位十进制，6 位小数在 0..1 上刚好够，
 *     再多就是打印噪声（文件也会大一倍）。
 *   · `DOMAIN_MIN/MAX` 显式写出来。标准默认就是 0/1，但默认靠的是"读的人愿意补"，
 *     写出来零成本。
 */
export function cubeText(p: ToneParams, opts: { size?: number; title?: string } = {}): string {
    const n = cubeSize(opts.size);
    const data = cubeOf(p, n);
    const title = cleanTitle(opts.title);
    const lines: string[] = [];
    lines.push(`TITLE "${title}"`);
    lines.push(`LUT_3D_SIZE ${n}`);
    lines.push('DOMAIN_MIN 0.0 0.0 0.0');
    lines.push('DOMAIN_MAX 1.0 1.0 1.0');
    lines.push('');
    const f = (v: number): string => (v <= 0 ? '0.000000' : v >= 1 ? '1.000000' : v.toFixed(6));
    for (let i = 0; i < data.length; i += 3) {
        lines.push(`${f(data[i])} ${f(data[i + 1])} ${f(data[i + 2])}`);
    }
    /* 末尾留一个换行：没有它，某些解析器把最后一行当成"还没结束"。
       代价是文件末尾多一个 \n，任何读法都不受影响。 */
    return lines.join('\n') + '\n';
}

/** 标题清洗：引号会提前结束 `TITLE "..."`，控制字符会让整行变成乱码。
 *  空标题不出空引号（`TITLE ""` 有的解析器会当成没写）。 */
function cleanTitle(s: unknown): string {
    const t = String(s == null ? '' : s).replace(/["\r\n\t]/g, ' ').trim().slice(0, 60);
    return t || 'Tone';
}

/** 一个 `.cube` 文本里的数据行数是不是 n³（判据用；也给将来的导入做校验） */
export function cubeLineCount(text: string): number {
    const ls = String(text).split('\n');
    let n = 0;
    for (const l of ls) {
        const s = l.trim();
        if (!s) continue;
        if (s.startsWith('#')) continue;
        if (/^[A-Za-z_]/.test(s)) continue;
        n++;
    }
    return n;
}
