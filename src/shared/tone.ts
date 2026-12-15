/* 调色内核（Tone）—— 纯函数，不碰 DOM、不碰 GPU
 *
 * 这个文件存在的**唯一理由**是消除 B10：
 *   旧壳拖动时用 CSS 滤镜近似预览（亮度系数 0.72），应用时用 Worker 逐像素
 *   （系数 0.85），拉满亮度预览 220、应用后 237，差 17/255。
 *   用户看到的就是「点应用之后画面变了」。
 *
 * 修法不是「把两个数调成一样」，是让**非线性部分只有一份代码**：
 *
 *   Stage A  逐通道一维曲线：曝光 → 白平衡（色温/色调）→ 亮度 → 对比 → 黑白场
 *            → 折成一张 256×3 的表（lut）。8 位输入是离散的 256 个值，
 *              所以这张表是**精确**的，不是抽样近似。
 *   Stage B  亮度增益：高光/阴影。依赖亮度，没法进一维表，折成 256 项的增益表（gain），
 *            按 round(Y*255) 查。
 *   Stage C  色彩混合：饱和度、自然饱和度。三通道互相依赖，只能是几行算式。
 *
 * 三样东西都由这里算出来：
 *   · 预览（renderer/tone-gl.ts）把 lut/gain 传成一张 256×2 的浮点纹理，片元里查表；
 *   · 导出（main.js 的 tone op）把同一组数组当查表用；
 *   · 拿不到 WebGL 时预览退回这里的 CPU 版 applyTone —— **与导出逐字节相同**，只是慢。
 *
 * 也就是说：A 与 B 两端共用同一张表（不是「两份实现调到一样」），
 * C 那几行算式 GLSL 与 JS 各写一遍，由 PSNR 判据（>45dB）钉住。
 *
 * 色彩空间：全程在 **sRGB 编码值**（0..1，非线性）上做，不转线性光。
 *   这是消费级「亮度/对比/饱和度」滑杆的惯例，也是旧壳的手感；转线性光会让
 *   同样的滑杆数值看起来暗得多。代价是数学上「不物理」，写在这里免得后人以为漏了。
 */
'use strict';

/** 色阶：输入黑/白场、gamma、输出黑/白场。默认 0/255/1/0/255 = 不动。
 *  为什么单独一个对象而不是 5 个扁平键：色阶是**一个控件**，撤销/复位/预设
 *  要么整组生效要么整组不生效，摊平之后每处赋值都要记得改 5 个（漏一个就是
 *  「复位之后还留着一半色阶」，而这种脏数据在画面上很难看出来）。 */
export interface Levels {
    /** 输入黑场 0..254（把比它暗的压成 0） */
    inB: number;
    /** 输入白场 1..255（把比它亮的顶成 1） */
    inW: number;
    /** 中间调 gamma 0.1..10，1 = 线性（>1 提亮） */
    gamma: number;
    /** 输出黑场 0..255 */
    outB: number;
    /** 输出白场 0..255（必须 ≥ outB，否则整份作废 —— 见 sanitizeLevels） */
    outW: number;
}

/** 曲线控制点，x/y 都是 0..1 归一化 */
export interface CurvePt { x: number; y: number }
/** 曲线通道。rgb 是复合（先作用），r/g/b 是单通道（后作用，与 PS 同序） */
export type CurveCh = 'rgb' | 'r' | 'g' | 'b';
export const CURVE_CH: readonly CurveCh[] = ['rgb', 'r', 'g', 'b'];
/** 每通道控制点上限。16 是 PS 的一半，但足够拉出一条常用的 S 形；
 *  上限存在的理由是**序列化与撤销栈的体积**：一个工程里几十张图各带 4 条曲线。 */
export const CURVE_MAX = 16;
export interface Curves { rgb: CurvePt[]; r: CurvePt[]; g: CurvePt[]; b: CurvePt[] }

export interface ToneParams {
    /** 曝光，单位 EV（−3..3）。P1 的滑杆，预设里也会用到 */
    exposure: number;
    /** 亮度 −100..100：加性偏移，+100 ≈ +0.35（约 89/255） */
    brightness: number;
    /** 对比度 −100..100：绕 0.5 的轴，+100 → 1.9×，−100 → 0.25× */
    contrast: number;
    /** 黑场 0..100：抬高黑位（把暗部压死），100 → 0.30 */
    black: number;
    /** 白场 0..100：压白位（提亮亮部到饱和），100 → 0.70 */
    white: number;
    /** 色温 −100..100：正数偏暖（R↑ B↓），±100 ≈ ±0.15 */
    temperature: number;
    /** 色调 −100..100：正数偏洋红（R B↑ G↓） */
    tint: number;
    /** 高光 −100..100：只作用于亮部，按 Y² 加权 */
    highlights: number;
    /** 阴影 −100..100：只作用于暗部，按 (1−Y)² 加权 */
    shadows: number;
    /** 饱和度 −100..100：−100 = 全灰，+100 = 2× */
    saturation: number;
    /** 自然饱和度 −100..100：低饱和的像素被推得多、已经很艳的推得少 */
    vibrance: number;
    /** 色阶（P1-26）。在链尾、曲线之前 */
    levels: Levels;
    /** 曲线（P1-26）。在色阶之后，仍折进同一张 lut */
    curves: Curves;
}

/** 数值型参数的键。levels / curves 是对象，单独校验（见 sanitizeTone）。
 *  这个类型是「扁平」的那一半 —— 凡是 `for (const k of TONE_KEYS)` 的地方都只该碰它。 */
export type ToneNumKey = Exclude<keyof ToneParams, 'levels' | 'curves'>;

export const TONE_KEYS: readonly ToneNumKey[] = [
    'exposure', 'brightness', 'contrast', 'black', 'white',
    'temperature', 'tint', 'highlights', 'shadows', 'saturation', 'vibrance'
];

/** 每个量的合法区间。导出侧拿到的 op 是**不可信输入**（可能是旧版本存的、也可能是手改的），
 *  一律按这里夹取 —— 一个 NaN 进来会把整幅变成黑图，那比「参数没生效」难查得多。 */
export const TONE_RANGE: Record<ToneNumKey, [number, number]> = {
    exposure: [-3, 3],
    brightness: [-100, 100],
    contrast: [-100, 100],
    black: [0, 100],
    white: [0, 100],
    temperature: [-100, 100],
    tint: [-100, 100],
    highlights: [-100, 100],
    shadows: [-100, 100],
    saturation: [-100, 100],
    vibrance: [-100, 100]
};

export const LEVELS0: Levels = { inB: 0, inW: 255, gamma: 1, outB: 0, outW: 255 };
/** 恒等曲线的规范形式：只有两个端点。所有「没调过曲线」都必须能折成这一份，
 *  否则 isNeutral 与预设反查都会把「两个点的恒等曲线」当成「调过色」。 */
const ID_PTS = (): CurvePt[] => [{ x: 0, y: 0 }, { x: 1, y: 1 }];

export const TONE0: ToneParams = {
    exposure: 0, brightness: 0, contrast: 0, black: 0, white: 0,
    temperature: 0, tint: 0, highlights: 0, shadows: 0, saturation: 0, vibrance: 0,
    levels: { ...LEVELS0 },
    curves: { rgb: ID_PTS(), r: ID_PTS(), g: ID_PTS(), b: ID_PTS() }
};

/** 深拷贝。**必须用它**，不许再写 `{ ...toneP }`：
 *  curves 是对象数组，浅拷贝之后「撤销栈里的那一份」与「当前参数」共用同一个数组，
 *  拖一下控制点，历史里的那个点也跟着动 —— 撤销回到一个从没存在过的状态。
 *  这类脏数据不会立刻报错，只会在用户来回拖几次之后显形，所以只能靠「一处写法」。 */
export function cloneTone(p: ToneParams): ToneParams {
    return {
        ...p,
        levels: { ...p.levels },
        curves: {
            rgb: p.curves.rgb.map((q) => ({ x: q.x, y: q.y })),
            r: p.curves.r.map((q) => ({ x: q.x, y: q.y })),
            g: p.curves.g.map((q) => ({ x: q.x, y: q.y })),
            b: p.curves.b.map((q) => ({ x: q.x, y: q.y }))
        }
    };
}

const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);

/** 数字、有限、夹取。其余（NaN/Infinity/'12'/undefined）一律当 0 ——
 *  '12' 也当 0 是故意的：滑杆的值只可能来自数字，字符串进来就是坏数据。 */
export function clampParam(k: ToneNumKey, v: unknown): number {
    const n = typeof v === 'number' && Number.isFinite(v) ? v : 0;
    const r = TONE_RANGE[k];
    return clamp(n, r[0], r[1]);
}

/**
 * 色阶校验。两条语义约束，违反就**整份退回默认**：
 *   · `inW > inB`：反过来的话分母 ≤ 0，公式会除零/翻符号（不是「反转」而是坏数据）；
 *   · `outW ≥ outB`：输出白场低于黑场等于要求「负的跨度」。PS 允许这么填（做出负片），
 *     但本产品的色阶是「范围映射」语义，负片请用曲线或饱和度 −100。宁可拒绝，不做半懂。
 * 这些是**语义**判断，不是夹取 —— 夹取只能保证每个数在合法区间内，保证不了组合有意义。
 */
export function sanitizeLevels(v: unknown): Levels {
    const s = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
    const num = (x: unknown, d: number): number => (typeof x === 'number' && Number.isFinite(x) ? x : d);
    const lv: Levels = {
        inB: clamp(num(s.inB, LEVELS0.inB), 0, 254),
        inW: clamp(num(s.inW, LEVELS0.inW), 1, 255),
        gamma: clamp(num(s.gamma, LEVELS0.gamma), 0.1, 10),
        outB: clamp(num(s.outB, LEVELS0.outB), 0, 255),
        outW: clamp(num(s.outW, LEVELS0.outW), 0, 255)
    };
    if (!(lv.inW > lv.inB) || !(lv.outW >= lv.outB)) return { ...LEVELS0 };
    return lv;
}

/** 一条曲线是否「不动」：采样 17 点逐点比 x。比「长度 2 且端点是 (0,0)/(1,1)」宽 ——
 *  用户可能留了三四个共线的点，那按像素说是恒等，按钮不该亮。 */
export function curveIsIdentity(pts: CurvePt[]): boolean {
    if (!pts.length) return true;
    for (let i = 0; i <= 16; i++) {
        const x = i / 16;
        if (Math.abs(curveEval(pts, x) - x) > 1e-4) return false;
    }
    return true;
}

/** 曲线校验。不合法 → 该通道退回恒等；四条里有一条不合法 → **整份**退回默认。
 *  「能用一半」是最坏的一种：用户在曲线上看到一条斜线，实际只生效了红通道。 */
export function sanitizeCurves(v: unknown): Curves {
    const s = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
    const out: Curves = { rgb: ID_PTS(), r: ID_PTS(), g: ID_PTS(), b: ID_PTS() };
    for (const ch of CURVE_CH) {
        const raw = s[ch];
        if (raw === undefined) continue;                 // 缺这个通道 = 恒等（向前兼容旧工程）
        const pts = oneCurve(raw);
        if (!pts) return { rgb: ID_PTS(), r: ID_PTS(), g: ID_PTS(), b: ID_PTS() };
        out[ch] = pts;
    }
    return out;
}

function oneCurve(raw: unknown): CurvePt[] | null {
    if (!Array.isArray(raw)) return null;
    if (raw.length < 2 || raw.length > CURVE_MAX) return null;
    const pts: CurvePt[] = [];
    for (const r of raw) {
        const o = (r && typeof r === 'object' ? r : null) as Record<string, unknown> | null;
        if (!o) return null;
        const x = o.x, y = o.y;
        if (typeof x !== 'number' || !Number.isFinite(x)) return null;
        if (typeof y !== 'number' || !Number.isFinite(y)) return null;
        pts.push({ x: clamp(x, 0, 1), y: clamp(y, 0, 1) });
    }
    pts.sort((a, b) => a.x - b.x);
    /* 同一个 x 上两个 y = 垂直段，不是函数。去重保留后写入的那个（用户最后拖的） */
    const ded: CurvePt[] = [];
    for (const q of pts) {
        const last = ded[ded.length - 1];
        if (last && Math.abs(last.x - q.x) < 1e-4) ded[ded.length - 1] = q;
        else ded.push(q);
    }
    return ded.length >= 2 ? ded : null;
}

/** 校验一份 op 里的参数。缺字段按默认补、未知字段丢掉（不是原样透传）。
 *
 *  历史：这里原来是「所有键都当数字夹取」。加了色阶之后，`outW` 的默认值是 255
 *  而不是 0，所以 `isNeutral` 不能再用「都等于 0」判 —— 见 isNeutral。 */
export function sanitizeTone(p: unknown): ToneParams {
    const src = (p && typeof p === 'object' ? p : {}) as Record<string, unknown>;
    const out = cloneTone(TONE0);
    for (const k of TONE_KEYS) out[k] = clampParam(k, src[k]);
    out.levels = sanitizeLevels(src.levels);
    out.curves = sanitizeCurves(src.curves);
    return out;
}

/** 与默认值逐项相等 = 不动像素。
 *  导出侧见到这个可以直接跳过整条 op（24MP 一次 raw 往返不是免费的）。
 *
 *  为什么不用「每项都等于 0」：色阶的默认值里 inW=255、gamma=1，曲线是两点的恒等线。
 *  改成「都等于 TONE0」之后，未来任何参数改默认值都不用再来改这里 ——
 *  这类「默认值散落在两处」的账，最后总有一处会忘。 */
export function sameTone(a: ToneParams, b: ToneParams): boolean {
    for (const k of TONE_KEYS) if (a[k] !== b[k]) return false;
    if (a.levels.inB !== b.levels.inB || a.levels.inW !== b.levels.inW
        || a.levels.gamma !== b.levels.gamma
        || a.levels.outB !== b.levels.outB || a.levels.outW !== b.levels.outW) return false;
    for (const ch of CURVE_CH) {
        /* `|| []` 不是防御式编程的洁癖：这个函数也会被界面/判据拿半份参数调用
           （比如只给 curves.rgb 的补丁）。缺通道就是「与默认不同」，不该抛。 */
        const x = a.curves[ch] || [], y = b.curves[ch] || [];
        /* 先按**像素语义**比一次：两边都恒等就算相等。
           只比结构的话，一条三个共线点的恒等曲线会被判成「调过色」——
           后果不只是面板上多一句「自定义」，导出还会多付一次 24MP raw 往返。 */
        if (curveIsIdentity(x) && curveIsIdentity(y)) continue;
        if (x.length !== y.length) return false;
        for (let i = 0; i < x.length; i++) {
            if (x[i].x !== y[i].x || x[i].y !== y[i].y) return false;
        }
    }
    return true;
}

export function isNeutral(p: ToneParams): boolean {
    return sameTone(p, TONE0);
}

export interface TonePreset {
    id: string;
    name: string;
    /** null = 自动（要读图统计，见 autoTone） */
    p: ToneParams | null;
}

const P = (o: Partial<ToneParams>): ToneParams => cloneTone({ ...TONE0, ...o });

/* 9 个预设，与旧壳同名同序（用户手上的肌肉记忆不该因为重写就变）。
 * 「原图」不是「一个预设」而是复位 —— 但它占一格，因为用户就是按位置找它。 */
export const PRESETS: readonly TonePreset[] = [
    { id: 'none', name: '原图', p: P({}) },
    { id: 'auto', name: '自动', p: null },
    { id: 'bright', name: '明亮', p: P({ brightness: 14, contrast: 6, saturation: 4, temperature: 2, highlights: -6, shadows: 4 }) },
    { id: 'soft', name: '柔和', p: P({ brightness: 7, contrast: -14, saturation: -10, temperature: 4, highlights: -4, shadows: 10 }) },
    { id: 'vivid', name: '鲜艳', p: P({ brightness: 3, contrast: 16, saturation: 30, temperature: 3, highlights: -4, vibrance: 10 }) },
    { id: 'mono', name: '黑白', p: P({ brightness: 2, contrast: 10, saturation: -100 }) },
    { id: 'warm', name: '暖调', p: P({ brightness: 6, contrast: 4, saturation: 8, temperature: 32, shadows: 4 }) },
    { id: 'cool', name: '冷调', p: P({ brightness: 4, contrast: 6, saturation: 6, temperature: -32 }) },
    { id: 'film', name: '复古', p: P({ brightness: 2, contrast: -8, saturation: -20, temperature: 14, highlights: -8, shadows: 18 }) }
];

export function presetOf(id: string): ToneParams | null {
    const p = PRESETS.find((x) => x.id === id);
    return p ? (p.p ? cloneTone(p.p) : null) : null;
}

/* ---------------- 我的预设（P1-26 A4） ----------------
 *
 * 与内置预设的区别不是"名字里有个我字"，是**它必须能存下曲线与色阶**。
 * 内置那 9 条只有 11 个数字（`P({...})` 里写死），而用户辛苦调出来的 S 形曲线
 * 与色阶两端是最该留下来的东西 —— 只存 11 个数等于"存了个大概"。
 *
 * 存盘形状就是 ToneParams 的 JSON。**不存**派生值（toneTables/lut）：
 * 表是参数的函数，存下来就会出现"参数改了但表还是旧的"这种两份真相。
 */
export interface MyTonePreset {
    /** `u` + 序号，与内置 id（none/auto/…）不会撞 */
    id: string;
    name: string;
    p: ToneParams;
}

/** 上限 24：再多的话面板上那一排会占掉半屏，而用户找第 25 个预设的方式
 *  通常是"重新调一遍"。超出的部分丢掉并报回条数（与输出预设同一个口径）。 */
export const MY_PRESET_MAX = 24;
export const MY_PRESET_NAME_MAX = 16;

/** id 合法性。内置预设的 id 全是小写单词，`u` 前缀天然不撞；
 *  仍然显式排除一遍 —— 撞上的话点"明亮"会走到用户预设上去，那种错非常难查。 */
const MY_ID = /^u[0-9a-zA-Z_-]{1,12}$/;

export function isMyPresetId(id: unknown): id is string {
    return typeof id === 'string' && MY_ID.test(id) && !PRESETS.some((x) => x.id === id);
}

/** 下一个没被占的 id。上层不用自己数到几了 —— 数错就会覆盖别人的预设。 */
export function nextMyPresetId(used: readonly { id: string }[]): string {
    const has = new Set(used.map((x) => x.id));
    for (let i = 1; i < 1000; i++) {
        const id = 'u' + i;
        if (!has.has(id)) return id;
    }
    return 'u999';
}

/**
 * 洗一份用户预设列表。**坏条目丢掉 + 报条数**，不整份作废：
 * 一条坏预设不该让用户另外 20 条一起消失（与输出预设 normalizePresets 同一条取舍）。
 *
 * 「坏」的定义（每条都要能说出为什么）：
 *   · id 不合规 / 与内置撞车 / 重复 ——— 后者会静默覆盖前一条；
 *   · name 空 ——— 面板上会变成一个点不出所以然的空格子；
 *   · p 不是对象 ——— 没有参数就没有预设，补默认值等于造出一条"原图"。
 * 参数本身走 sanitizeTone（夹取 + 曲线校验），所以 NaN/坏曲线进不来。
 */
export function normalizeMyPresets(raw: unknown): { list: MyTonePreset[]; dropped: number } {
    if (!Array.isArray(raw)) return { list: [], dropped: raw === undefined || raw === null ? 0 : 1 };
    const out: MyTonePreset[] = [];
    const seen = new Set<string>();
    let dropped = 0;
    for (const it of raw) {
        if (!it || typeof it !== 'object') { dropped++; continue; }
        const o = it as Record<string, unknown>;
        const id = typeof o.id === 'string' ? o.id.trim() : '';
        const name = typeof o.name === 'string' ? o.name.trim().slice(0, MY_PRESET_NAME_MAX) : '';
        if (!isMyPresetId(id) || !name || seen.has(id) || !o.p || typeof o.p !== 'object') { dropped++; continue; }
        seen.add(id);
        out.push({ id, name, p: sanitizeTone(o.p) });
        if (out.length >= MY_PRESET_MAX) {
            /* 到上限就停，剩下的全记成 dropped —— 静默截断会让用户以为存进去了 */
            dropped += Math.max(0, raw.length - out.length - dropped);
            break;
        }
    }
    return { list: out, dropped };
}

/** 与某组参数完全一致时返回预设 id（UI 上那个按钮该亮着）；不一致返回 ''。
 *  用 sameTone 而不是只比 11 个数字：预设将来带曲线/色阶时，「名字亮着但画面不同」
 *  比「都不亮」更容易误导。 */
export function matchPreset(p: ToneParams): string {
    for (const x of PRESETS) {
        if (!x.p) continue;
        if (sameTone(p, x.p)) return x.id;
    }
    return '';
}

/* ---------------- 表 ---------------- */

export interface ToneTables {
    /** 256 × 3，行优先：i*3 + ch。Float32 而不是 Uint8 —— 见文件头，
     *  量化留到最后一步（写入像素）做，中间量化会做出 1/255 的台阶，暗部一眼看得出来。 */
    lut: Float32Array;
    /** 256 项：按亮度查的标量增益（高光/阴影） */
    gain: Float32Array;
    /** 饱和度倍数（−100 → 0，0 → 1，+100 → 2） */
    sat: number;
    /** 自然饱和度系数（−100 → −0.8，0 → 0，+100 → +0.8） */
    vib: number;
    neutral: boolean;
}

/** 逐通道曲线。x 是 sRGB 编码值 0..1。 */
function curveAt(x: number, ch: number, t: {
    ev: number; wb: number[]; bri: number; k: number; bl: number; wspan: number;
}): number {
    x *= t.ev;               // 曝光
    x += t.wb[ch];           // 白平衡（加性，与旧壳同手感）
    x += t.bri;              // 亮度
    x = (x - 0.5) * t.k + 0.5;  // 对比
    x = (x - t.bl) / t.wspan;   // 黑白场
    return x;
}

/**
 * 白平衡吸管（P1-26 的一部分）：给一个「应该是中性灰」的像素，算出把它三通道拉平
 * 所需的**绝对**色温与色调。
 *
 * 推导（不用迭代，因为模型是加性线性的）：
 *   wb = [tw + 0.5·tg, −0.6·tg, −tw + 0.5·tg]，tw = temp/100·0.15，tg = tint/100·0.10
 *   要求 r+wb_r = g+wb_g = b+wb_b
 *   (r+wb_r) − (b+wb_b) = 0 → r − b + 2tw = 0        → tw = (b − r)/2
 *   (r+wb_r) − (g+wb_g) = 0 → (tw + 0.5tg) − (−0.6tg) = g − r → tg = (g − r − tw)/1.1
 *   两式与第三式自洽（把 (1)+(3) 与 (2) 联立得到同一结果），所以是闭式解、唯一解。
 *
 * 为什么用**源像素**而不是屏幕像素：整条链（曝光/亮度/对比/黑白场）对三通道是同一个
 * 仿射变换，它保持「通道差为零」这个性质，但也把差值缩放了。拿屏幕像素解出来的是
 * 「在当前参数之上的增量」，用户改一个滑杆这个增量就失效；拿源像素解出来的绝对量，
 * 改别的滑杆仍然成立。所以吸管给的是绝对色温/色调，会**覆盖**原来的色温/色调。
 *
 * 返回 null 表示这一点取不准（太暗 / 接近中性 / 已经到边界还不够），由界面说清楚。
 */
export function whiteBalanceFrom(r: number, g: number, b: number): {
  temperature: number; tint: number; clamped: boolean;
} | null {
  const R = Math.max(0, Math.min(255, r)) / 255;
  const G = Math.max(0, Math.min(255, g)) / 255;
  const B = Math.max(0, Math.min(255, b)) / 255;
  /* 太暗的像素：差值全在 1–2/255 的量级，解出来的是噪声放大后的数 */
  if (Math.max(R, G, B) < 0.06) return null;
  /* 已经中性：不产生一个「看着变了其实没变」的参数 */
  if (Math.abs(R - B) < 2 / 255 && Math.abs(G - (R + B) / 2) < 2 / 255) {
    return { temperature: 0, tint: 0, clamped: false };
  }
  const tw = (B - R) / 2;
  const tg = (G - R - tw) / 1.1;
  const rawT = (tw / 0.15) * 100;
  const rawG = (tg / 0.10) * 100;
  const temperature = Math.max(-100, Math.min(100, rawT));
  const tint = Math.max(-100, Math.min(100, rawG));
  const clamped = Math.abs(rawT - temperature) > 0.5 || Math.abs(rawG - tint) > 0.5;
  return {
    temperature: Math.round(temperature * 10) / 10,
    tint: Math.round(tint * 10) / 10,
    clamped
  };
}

/**
 * 色阶映射。`x` 是 0..1；公式与 PS 的色阶一致：
 *   y = outB + ((clamp((x−inB)/(inW−inB), 0, 1))^(1/gamma)) · (outW−outB)
 *
 * gamma 的方向：`^ (1/gamma)`，所以 gamma=2 提亮（0.5 → 0.707）。这与 PS 的
 * 「中间调滑杆往左拉提亮」同向，也与用户对「gamma」这个词的直觉一致。
 */
export function levelsAt(x: number, lv: Levels): number {
    const span = lv.inW - lv.inB;
    /* span ≤ 0 的输入已经在 sanitizeLevels 被拒了，这里仍守一次：
       这个函数会给判据与将来的 LUT 导出直接用，不能假设调用方校验过。 */
    if (!(span > 0)) return x;
    const t = clamp((x * 255 - lv.inB) / span, 0, 1);
    const g = lv.gamma === 1 ? t : Math.pow(t, 1 / lv.gamma);
    return (lv.outB + g * (lv.outW - lv.outB)) / 255;
}

/**
 * 单调三次插值（Fritsch–Carlson）。为什么不用普通 Catmull-Rom：
 * 普通三次样条在陡峭的段上会**过冲**（y 超出相邻两点的范围），曲线编辑器上表现为
 * 「拉一个点，旁边鼓出一个包」；而鼓包在画面上就是暗部凭空亮一块。PS 的曲线不过冲，
 * 这里也不许。
 *
 * 做法：先算段斜率 d_i，再把节点切线 m_i 限制到不产生局部极值的范围（下方 s > 9 那段）。
 */
export function curveEval(pts: CurvePt[], x: number): number {
    const n = pts.length;
    if (!n) return x;
    if (n === 1) return pts[0].y;
    if (x <= pts[0].x) return pts[0].y;
    if (x >= pts[n - 1].x) return pts[n - 1].y;
    const m = tangents(pts);
    let i = 0;
    while (i < n - 2 && x > pts[i + 1].x) i++;
    const h = pts[i + 1].x - pts[i].x;
    if (!(h > 0)) return pts[i].y;
    const t = (x - pts[i].x) / h;
    const t2 = t * t, t3 = t2 * t;
    /* 三次 Hermite 基：h00 = 2t³−3t²+1、h10 = t³−2t²+t、h01 = −2t³+3t²、h11 = t³−t² */
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    return h00 * pts[i].y + h10 * h * m[i] + h01 * pts[i + 1].y + h11 * h * m[i + 1];
}

function tangents(pts: CurvePt[]): Float64Array {
    const n = pts.length;
    const d = new Float64Array(n - 1);
    for (let i = 0; i < n - 1; i++) {
        const h = pts[i + 1].x - pts[i].x;
        d[i] = h > 0 ? (pts[i + 1].y - pts[i].y) / h : 0;
    }
    const m = new Float64Array(n);
    m[0] = d[0];
    m[n - 1] = d[n - 2];
    for (let i = 1; i < n - 1; i++) m[i] = (d[i - 1] + d[i]) / 2;
    for (let i = 0; i < n - 1; i++) {
        if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
        const a = m[i] / d[i], b = m[i + 1] / d[i];
        const s = a * a + b * b;
        if (s > 9) {
            const t = 3 / Math.sqrt(s);
            m[i] = t * a * d[i];
            m[i + 1] = t * b * d[i];
        }
    }
    return m;
}

/** 把一条曲线采样成 n 项（默认 256，与 8 位输入一一对应）。
 *  返回 null 表示这条曲线是恒等的 —— 调用方可以整段跳过，省掉 768 次查表插值。 */
export function curveTable(pts: CurvePt[], n = 256): Float32Array | null {
    if (curveIsIdentity(pts)) return null;
    const t = new Float32Array(n);
    for (let i = 0; i < n; i++) t[i] = clamp(curveEval(pts, i / (n - 1)), 0, 1);
    return t;
}

/** 在采样表上取值（线性插值）。x 先夹到 0..1：有曲线时链上游的值可能超过 1
 *  （曝光 +3 会到 8 倍白），而曲线的定义域只到 1 —— 超出部分按「曲线右端点」处理，
 *  与 PS 一致（PS 的曲线之外就是白的）。 */
export function curveLookup(t: Float32Array, x: number): number {
    const u = clamp(x, 0, 1) * (t.length - 1);
    const i = Math.floor(u);
    if (i >= t.length - 1) return t[t.length - 1];
    const f = u - i;
    return t[i] + (t[i + 1] - t[i]) * f;
}

function levelsNeutral(lv: Levels): boolean {
    return lv.inB === 0 && lv.inW === 255 && lv.gamma === 1 && lv.outB === 0 && lv.outW === 255;
}

export function toneTables(pIn: ToneParams): ToneTables {
    const p = sanitizeTone(pIn);
    if (isNeutral(p)) {
        const lut = new Float32Array(768);
        const gain = new Float32Array(256);
        for (let i = 0; i < 256; i++) {
            const v = i / 255;
            lut[i * 3] = v; lut[i * 3 + 1] = v; lut[i * 3 + 2] = v;
            gain[i] = 1;
        }
        return { lut, gain, sat: 1, vib: 0, neutral: true };
    }

    const ev = Math.pow(2, p.exposure);
    const tw = (p.temperature / 100) * 0.15;
    const tg = (p.tint / 100) * 0.10;
    const wb = [tw + tg * 0.5, -tg * 0.6, -tw + tg * 0.5];
    const bri = (p.brightness / 100) * 0.35;
    const k = p.contrast >= 0 ? 1 + (p.contrast / 100) * 0.9 : 1 + (p.contrast / 100) * 0.75;
    const bl = (p.black / 100) * 0.30;
    const wh = 1 - (p.white / 100) * 0.30;
    /* 跨度保底 0.08：black=100 且 white=100 时跨度为 0.4，不会出事；
       但坏数据（将来的曲线/色阶）可能算到 0 附近，除零会把整幅变成 NaN。 */
    const wspan = Math.max(0.08, wh - bl);

    const lut = new Float32Array(768);
    /* 色阶与曲线（P1-26）**折进同一张 lut**，所以：
       · tone-gl.ts 的片元查表一行都不用改（它只知道「有一张 256×3 的表」）；
       · 导出侧 main.js 的 tone op 也不用改（它调的是同一个 toneTables）；
       · tone/export-eq-preview（PSNR > 45dB）自动覆盖了新参数 —— 预览与导出仍然是
         **同一份代码算出来的同一张表**，不是两份实现对到一样。
       代价：它们必须是一维函数（逐通道、只看本通道的输入值）。色阶与曲线都是。 */
    const lvOn = !levelsNeutral(p.levels);
    const tRgb = curveTable(p.curves.rgb);
    const tCh = [curveTable(p.curves.r), curveTable(p.curves.g), curveTable(p.curves.b)];
    for (let i = 0; i < 256; i++) {
        const x = i / 255;
        for (let ch = 0; ch < 3; ch++) {
            let v = curveAt(x, ch, { ev, wb, bri, k, bl, wspan });
            if (lvOn) v = levelsAt(v, p.levels);
            /* 复合曲线先、单通道后 —— 与 PS 的「RGB 在上、单通道在下」同序。
               反过来做，单通道拉出的偏色会被复合曲线再按亮度不均匀地缩放一次。 */
            if (tRgb) v = curveLookup(tRgb, v);
            const tc = tCh[ch];
            if (tc) v = curveLookup(tc, v);
            lut[i * 3 + ch] = v;
        }
    }

    const gain = new Float32Array(256);
    const sh = p.shadows / 100;
    const hi = p.highlights / 100;
    for (let i = 0; i < 256; i++) {
        const y = i / 255;
        let g = 1;
        if (sh) g += sh * 0.62 * (1 - y) * (1 - y);
        if (hi) g += hi * 0.50 * y * y;
        gain[i] = g;
    }

    return {
        lut, gain,
        sat: Math.max(0, 1 + p.saturation / 100),
        vib: (p.vibrance / 100) * 0.8,
        neutral: false
    };
}

/**
 * 整套链的**浮点单像素参考**：lut（逐通道）→ 按亮度查增益 → 在 Y 周围推饱和度。
 *
 * 为什么需要它（三个用处，都不是"顺手加一个 API"）：
 *   ① LUT 导出（cubeOf）要在**任意** RGB 上取值，而 8 位输入只有 256 个；
 *   ② 判据要能拿一个「不经过 Q8 定点」的答案，判断 applyTone 的 ±1/255 误差是不是
 *      真的只有 1/255（tools/tone-cv-spec 的 F 组就是这么对的账）；
 *   ③ 它是 applyTone / GLSL 的**同一算式**的文字版。三处中任何一处改了，另外两处
 *      必须跟着改 —— 这与文件头的「只有一份代码」是同一条纪律，只是精度不同。
 *
 * 输入是 **0..255 尺度**（可以是小数：LUT 网格点就落在两个字节之间）。
 * 一维 lut 在两格之间做线性插值 —— 对整数输入退化成硬查表，与 applyTone 逐字节同解。
 * 增益**不插值**：applyTone 与 GLSL 都是 round(Y*255) 硬查，插值会造出第三套语义。
 *
 * 返回 0..1 且已夹取（applyTone 在写字节前夹，这里提前夹，结果一样）。
 */
export function applyTone1(t: ToneTables, r: number, g: number, b: number): [number, number, number] {
    const ch = (i: number, x: number): number => {
        const u = clamp(x, 0, 255);
        const k = Math.floor(u);
        if (k >= 255) return t.lut[765 + i];
        const f = u - k;
        const a = t.lut[k * 3 + i], b2 = t.lut[(k + 1) * 3 + i];
        return a + (b2 - a) * f;
    };
    const c0 = ch(0, r), c1 = ch(1, g), c2 = ch(2, b);
    /* y 取**增益之前**的亮度：applyTone 与 GLSL 都是这样，混色绕着它做。
       用增益之后的 y 会让高光/阴影一带的饱和度被二次缩放 —— 差得不多，
       但那是「两套语义」，而这一整个文件的主题就是不许有两套。 */
    const y = LUMA_R * c0 + LUMA_G * c1 + LUMA_B * c2;
    const gk = t.gain[gainIndex(y)];
    let d0 = c0 * gk - y, d1 = c1 * gk - y, d2 = c2 * gk - y;
    if (t.vib) {
        const m = Math.max(Math.abs(d0), Math.abs(d1), Math.abs(d2));
        const w = clamp(1 - m * 2, 0, 1);
        const k = 1 + t.vib * w;
        d0 *= k; d1 *= k; d2 *= k;
    }
    if (t.sat !== 1) { d0 *= t.sat; d1 *= t.sat; d2 *= t.sat; }
    return [clamp(y + d0, 0, 1), clamp(y + d1, 0, 1), clamp(y + d2, 0, 1)];
}

/** 亮度（Rec.601 系数，与旧壳和 canvas 的 `filter: grayscale` 同一套权重）。
 *  为什么不用 Rec.709：整套滑杆的手感是照着旧壳调的，换权重会让同样的
 *  数值看起来不一样 —— 那是肉眼能看出来的「重写之后变味了」。 */
export const LUMA_R = 0.299;
export const LUMA_G = 0.587;
export const LUMA_B = 0.114;

/** 亮度增益表的索引。JS 与 GLSL 必须**用同一条取整规则**，否则相邻格之间的
 *  像素两边会差一个 gain 值 —— 单看是 1/255，一片就是可见的差异。 */
export function gainIndex(y: number): number {
    const i = Math.floor(clamp(y, 0, 1) * 255 + 0.5);
    return i < 0 ? 0 : i > 255 ? 255 : i;
}

/* ---------------- Q8 定点表 ----------------
 *
 * applyTone 走定点而不是浮点，唯一的理由是**写 8 位数组贵**。逐段消融过
 * （24MP = 24M px，本机 2026-11-30，各跑两次取最小，全部同一份随机数据）：
 *
 *   E1  只查表                            4.9 ns/px
 *   E2  全套浮点算式，不夹取不取整          9.7 ns/px
 *   E4  E2 + `|0`（只取整）                9.3 ns/px   ← 取整几乎不要钱
 *   E3  E4 + Math.min/max 夹取            35.6 ns/px   ← 夹取是悬崖
 *   E5  全定点，不夹取                     11.1 ns/px
 *   E6  E5 + 三元夹取                     21.9 ns/px
 *   E7  E5 + Math.min/max 夹取            22.8 ns/px
 *   E8  E5 + 纯整数无分支夹取              15.4 ns/px   ← 本实现
 *
 * 两个结论，都靠上面的数说话：
 *   1. 贵的是**夹取**，不是浮点：E4→E3 一步涨 26 ns/px，而 E4→E2 只差 0.4。
 *      原因是 V8 只有在能证明值落在 0..255 时才走快路径，夹取一加，每个通道
 *      都得再做一次范围检查；`Math.min/max` 在 double 上还要换表示，比三元更贵。
 *   2. 所以夹取写成纯整数的无分支形式（E8，比三元快 6.5 ns/px），
 *      并且整条链保持在 int32 上，不出现 double。
 *
 * 精度：中间量是「0..255 尺度的 8 位小数」（Q8），只在最后一步取整到 8 位，
 * 单通道误差 ≤ 1/255 —— 由 `tools/f7-spec.js` 的 F 组判据与浮点复刻实现逐像素对账
 * （spec 里的 `refTone` 是改动前那版浮点算式，只用于对账，不在产品路径上）。
 * 这不是 B10 的复发：B10 是**两条公式**（预览 0.72 / 应用 0.85），
 * 这里是**同一条公式的两种算术精度**，误差从 17/255 降到 1/255。
 *
 * 关于 24MP 的耗时，把话说清楚（免得后人以为这版已经"优化过了"）：
 * 门禁实测（`gate --only=tone`，2026-11-30，`docs/gate-tone-r1.json`）：
 *   tone 段 532ms = raw 往返 144ms + 逐像素 388ms（16.2 ns/px × 24M px）
 * 改动前是 925ms（raw 157 + 逐像素 768，即 32 ns/px），本版快 1.7 倍。
 * 但 **400ms 这条验收线仍然没达到**，而且不是"再优化一点"的事：
 * 剩余 388ms 已经贴着纯 JS 单线程的底线（上面 E8 是 15.4，加上拆半乘的亮度就是
 * 16.2），raw 往返那 144ms 是解码本身、任何 op 都要付。要真进 400ms
 * 只能并行（worker_threads）或换实现语言。详见 `docs/f7-tone-2026-11-30.md`。
 */
const Q = 8;              // 小数位数
const QONE = 1 << Q;      // 256
/** 亮度系数（Q15）。三个和必须正好 32768，否则整体亮度会偏。
 *  为什么 Q15 而不是 Q16：Q16 的系数（19595）在 lut 值超过 428 级（1.68 倍白）时
 *  就会把 int32 顶爆（imul 回绕成负数）；Q15 抬到 855 级。两种都会在极端参数下
 *  遇到上限，所以真正的解法是下面「拆高低两半乘」，系数选 Q15 只是让余量更大。 */
const QKR = 9798;                               // round(0.299 * 32768)
const QKG = 19235;                              // round(0.587 * 32768)
const QKB = 32768 - QKR - QKG;                  // 3735 = round(0.114 * 32768)
/* 亮度为什么拆成高低两半乘：
 *   lut 值可以到 12.5M（曝光 3 档 + 亮度 + 对比 + 黑白场同时拉满时，曲线输出
 *   到 192 倍白），12.5M * 9798 = 1.2e11，Math.imul 会被截成 int32 变成负数。
 *   把 r 拆成 r = 256*h + l，则 r*KR/2^15 = (h*KR)>>7 + (l*KR)>>15，
 *   两个乘积分别只有 4.8e8 与 2.5e6，永远安全 —— 于是**不需要给表设上限**。
 *   这是刻意的：给表设上限（比如截到 3.2 倍白）会让极端参数下的亮度变小，
 *   进而把「红通道该压到 0」算成「该提到 255」，那是语义改动而不是精度损失。
 *   实测拆开只多 1~2 ns/px（6 次 imul 对 3 次），换的是「任何参数下都与浮点同解」。 */

interface QTone {
    lut: Int32Array;   // 768：每通道 256 项，值是 lut[i] * 255 * 256
    gain: Int32Array;  // 256：gain[i] * 256
    sat: number;       // sat * 256
    vib: number;       // vib * 256
    doMix: boolean;
}

/** 把浮点表降到 Q8。每次调用重建（1024 次乘加，约 2µs）——
 *  比缓存一张「跟着 t 走」的表更不容易出错，而且 applyTone 本来就要遍历 24M 次。 */
function q8Of(t: ToneTables): QTone {
    const lut = new Int32Array(768);
    const src = t.lut;
    for (let i = 0; i < 768; i++) lut[i] = Math.round(src[i] * 255 * QONE);
    const gain = new Int32Array(256);
    for (let i = 0; i < 256; i++) gain[i] = Math.round(t.gain[i] * QONE);
    return {
        lut, gain,
        sat: Math.round(t.sat * QONE),
        vib: Math.round(t.vib * QONE),
        doMix: t.sat !== 1 || t.vib !== 0
    };
}

/**
 * CPU 版整幅执行（导出用；也是预览在没有 WebGL 时的兜底）。
 *
 * `data` 是 RGBA8（sharp 的 ensureAlpha 之后一定是 4 通道）。
 * alpha 原样不动 —— 调色是颜色操作，不该动不透明度。
 *
 * 逐像素的顺序与 GLSL 一致：查表 → 按亮度查增益 → 在 Y 周围推饱和度。
 * 三者共用同一份表（`toneTables`），所以「预览与导出算得一样」是**结构上的**，
 * 不是「两份实现调到一样」。
 *
 * 夹取必须自己做：`data` 可能是普通 `Uint8Array`（sharp 的 raw 就是），
 * 靠 Uint8ClampedArray 兜底的那条路在导出时根本不存在，越界会回绕成雪花点。
 */
export function applyTone(data: Uint8Array | Uint8ClampedArray, len: number, t: ToneTables): void {
    if (t.neutral) return;
    const q = q8Of(t);
    const lut = q.lut, gain = q.gain, sat = q.sat, vib = q.vib, doMix = q.doMix;
    for (let i = 0; i < len; i += 4) {
        /* 三个通道各自查自己那一格：lut 的排布是 [输入值*3 + 通道]，
           所以下标要分别用 data[i]、data[i+1]、data[i+2] 去算。
           （第一版写成 k0、k0+1、k0+2，等于拿一个输入值的三个通道互相顶替 ——
           恒等表下看不出来，饱和度一拉就整幅变灰，B3/B4/B5 三条同时红。） */
        let r = lut[data[i] * 3], g = lut[data[i + 1] * 3 + 1], b = lut[data[i + 2] * 3 + 2];
        /* 亮度：拆高低两半乘（见上面那段），三项之和最大 ~1.1e7，安全。
           移位量写成字面量 7 / 15，不写 `15 - Q`：变量移位 V8 折不成常量，实测多 5 ns/px。 */
        const y = (Math.imul(r >> 8, QKR) >> 7) + (Math.imul(r & 255, QKR) >> 15)
            + (Math.imul(g >> 8, QKG) >> 7) + (Math.imul(g & 255, QKG) >> 15)
            + (Math.imul(b >> 8, QKB) >> 7) + (Math.imul(b & 255, QKB) >> 15);
        let yi = (y + 128) >> Q;
        if (yi < 0) yi = 0; else if (yi > 255) yi = 255;
        const gk = gain[yi];
        r = Math.imul(r, gk) >> Q; g = Math.imul(g, gk) >> Q; b = Math.imul(b, gk) >> Q;
        if (doMix) {
            let dr = r - y, dg = g - y, db = b - y;
            if (vib) {
                /* w = clamp(1 - 2*max|d|, 0, 1)，d 是归一化到 0..1 的偏差。
                   这里的 dr 是「0..255 尺度再乘 256」，所以 max|d| = m/(255*256)，
                   于是 w(Q8) = 256 − 2m/255。第一版把 m 当成「0..1 尺度的 Q8」直接
                   乘 2，等于把权重放大 255 倍 —— 全都被夹成 0，自然饱和度彻底失效
                   （B5 红、而 B3/B4 绿，正好把范围指到这一支）。 */
                const adr = dr < 0 ? -dr : dr, adg = dg < 0 ? -dg : dg, adb = db < 0 ? -db : db;
                const m = adr > adg ? (adr > adb ? adr : adb) : (adg > adb ? adg : adb);
                let w = QONE - ((((m << 1) / 255) | 0));
                if (w < 0) w = 0; else if (w > QONE) w = QONE;
                const k = QONE + (Math.imul(vib, w) >> Q);
                dr = Math.imul(dr, k) >> Q; dg = Math.imul(dg, k) >> Q; db = Math.imul(db, k) >> Q;
            }
            if (sat !== QONE) {
                dr = Math.imul(dr, sat) >> Q;
                dg = Math.imul(dg, sat) >> Q;
                db = Math.imul(db, sat) >> Q;
            }
            r = y + dr; g = y + dg; b = y + db;
        }
        /* 取整 + 夹取，全在整数上做：
             先 `+ 半个单位再右移`（对非负数就是四舍五入），
             再 `v & ~(v >> 31)` 把负数收成 0，
             最后 `v -= (v - 255) & ~((v - 255) >> 31)`：v>255 时右边等于 v-255，
             减掉正好落到 255；否则右边是 0，不动。全程没有分支也没有 min/max ——
             见文件头那张表，夹取写成三元要慢 6.5 ns/px。 */
        let v = (r + 128) >> Q;
        v = v & ~(v >> 31);
        data[i] = v - ((v - 255) & ~((v - 255) >> 31));
        v = (g + 128) >> Q;
        v = v & ~(v >> 31);
        data[i + 1] = v - ((v - 255) & ~((v - 255) >> 31));
        v = (b + 128) >> Q;
        v = v & ~(v >> 31);
        data[i + 2] = v - ((v - 255) & ~((v - 255) >> 31));
    }
}

/* ---------------- 直方图 ---------------- */

export interface HistStats {
    /** 每通道 256 格；下标 0..255 */
    r: Uint32Array;
    g: Uint32Array;
    b: Uint32Array;
    /** 亮度直方图（画灰度那条） */
    y: Uint32Array;
    /** 参与统计的像素数（跳过了 alpha < 20 的） */
    n: number;
    mean: number;
    std: number;
    /** 最亮的 1% 与最暗的 1% 落在哪（画过曝/欠曝提示用） */
    p99: number;
    p1: number;
    /** 完全过曝/欠曝的比例（0..1） */
    clipHigh: number;
    clipLow: number;
}

export function histogramOf(data: Uint8Array | Uint8ClampedArray, len: number): HistStats {
    const r = new Uint32Array(256);
    const g = new Uint32Array(256);
    const b = new Uint32Array(256);
    const y = new Uint32Array(256);
    let n = 0, sum = 0, sum2 = 0;
    for (let i = 0; i < len; i += 4) {
        if (data[i + 3] < 20) continue;
        const R = data[i], G = data[i + 1], B = data[i + 2];
        r[R]++; g[G]++; b[B]++;
        const L = (LUMA_R * R + LUMA_G * G + LUMA_B * B) | 0;
        y[L < 0 ? 0 : L > 255 ? 255 : L]++;
        sum += L; sum2 += L * L; n++;
    }
    if (!n) {
        return { r, g, b, y, n: 0, mean: 0, std: 0, p99: 0, p1: 0, clipHigh: 0, clipLow: 0 };
    }
    const mean = sum / n;
    const std = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
    /* 分位数用累积计数找，不排序 24M 个数 */
    const pct = (q: number): number => {
        const want = n * q;
        let acc = 0;
        for (let i = 0; i < 256; i++) { acc += y[i]; if (acc >= want) return i; }
        return 255;
    };
    return {
        r, g, b, y, n, mean, std,
        p1: pct(0.01), p99: pct(0.99),
        clipHigh: y[255] / n, clipLow: y[0] / n
    };
}

/**
 * 自动：把直方图的均值往 134 推、把标准差往 56 推（旧壳同一套目标值，手感一致）。
 * 推不动就少推 —— 一条全黑的图不该被「自动」拉成灰噪点。
 */
export function autoTone(s: HistStats | null, base?: ToneParams): ToneParams {
    /* cloneTone 而不是展开：返回出去的对象会被界面当成「当前参数」直接原地改曲线点，
       浅拷贝会让它改到 TONE0 的那两个数组 —— 一次「自动」之后所有新图的默认曲线都变了。 */
    const p: ToneParams = cloneTone({ ...TONE0, ...(base || {}) });
    if (!s || !s.n) return p;
    p.brightness = clamp((134 - s.mean) / 2.4, -34, 34);
    p.contrast = clamp((56 - s.std) / 1.8, -18, 32);
    /* 两头都被压死时给一点阴影/高光补偿：这是「自动」与「只拉曲线」的区别 */
    if (s.clipLow > 0.02) p.shadows = clamp(40 * s.clipLow * 10, 0, 24);
    if (s.clipHigh > 0.02) p.highlights = clamp(-40 * s.clipHigh * 10, -24, 0);
    return p;
}
