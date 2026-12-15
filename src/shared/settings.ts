/**
 * 设置（F11 · 设置 / 快捷键）
 *
 * 「一份代码」原则的又一次应用：设置的**形状**（有哪些键、每个键合法范围、旧版本怎么迁上来）
 * 只在这里定义一次。主进程负责读盘写盘，渲染层负责画控件，谁都不许自己写
 * `if (edge > 4096) edge = 4096` 这种夹取 —— 夹取只有一处，否则两处迟早不一样。
 *
 * 为什么要有 schemaVersion：
 *   老版本写出来的 settings.json 里没有这个字段（v0）。用户升级后程序读到 v0，
 *   必须能把它**迁成**当前形状并保留他原来的选择 —— 而不是「读不懂就全丢掉」。
 *   一个看图软件的设置丢了，用户第二天会发现主题、最近打开的文件夹、窗口位置全没了，
 *   而他什么都没做错。
 *
 * 为什么要保留未知键：
 *   用户可能在新版本里用了几天，又退回到旧版本跑一次（或者两台机器共用一个 data 目录）。
 *   旧版本不认识新键，如果它「校验」时把不认识的键删掉，再存一次就把新版本的选择抹了。
 *   所以策略是：**认识的键做夹取，不认识的键原样带着走**，只在 notes 里记一笔。
 *   代价是文件里可能有垃圾键，收益是「降级再升级不丢设置」。
 */

/* 调色预设（P1-26 A4）的形状与洗法在 tone.ts：它要校验曲线与色阶，
   而那两样只有 tone.ts 知道合法形状。设置里再写一份就是第二份口径。 */
import { normalizeMyPresets } from './tone';

/** 当前 schema 版本。加键不算（有默认值就够），改语义或改形状才 +1 */
export const SCHEMA_VERSION = 2;

/**
 * 主题只有这四套。主进程要用它算窗口底色（加载前就得有颜色，否则浅色主题会先闪一帧深灰），
 * 渲染层要用它选 CSS 变量表 —— 所以名单只能有一份，放在这里而不是各写一遍。
 */
export const THEME_NAMES = ['dark', 'midnight', 'warm', 'light'] as const;

/**
 * 预览解码的目标长边，三档。
 *
 * 为什么只有三档、不是任意数字：这是解码分辨率，直接影响首帧。
 * S4 实测 48MP 时 1200/1600/2000 的端到端耗时几乎相同（316~322ms），
 * 瓶颈在解码不在缩放；但 2560 会明显变慢（多一次更大的 bitmap 上传）。
 * 所以给「省内存 / 默认 / 更清楚」三档，而不是让用户填 1–99999。
 *
 * 1600 是给「内存紧张的老机器」的：预览位图 1600×1067×4 ≈ 6.8MB，
 * 2000 是 16MB，2560 是 26MB。三档之间是 2–4 倍关系，不是 10% 的差别。
 */
export const PREVIEW_EDGES = [1600, 2000, 2560] as const;

/* 界面缩放四档（P1-59）。用 Chromium 的 zoom 因子而不是改字号：
   全站 49 处 font-size 是 px 硬写的，按钮/状态栏高度也是 px，只放大文字会立刻裁切；
   zoom 连布局一起放，是浏览器与系统「放大显示」的同一种行为。
   档位写死成白名单，不接受任意小数 —— 理由见 migrate 里的注释。 */
export const ZOOM_STEPS = [1, 1.15, 1.3, 1.5] as const;

/** 胶片格尺寸范围（px，CSS 像素）。下限给「一屏塞很多张」，上限给「看清单张缩略图」 */
export const GRID_MIN = 60;
export const GRID_MAX = 400;

/* ------------------------------------------------------------------ *
 * 快捷键
 * ------------------------------------------------------------------ */

/**
 * 可改的快捷键清单。
 *
 * 为什么不是「所有按键都能改」：方向键在裁剪里是挪框、在视图里是翻页，
 * 同一个键在不同工具态下语义不同（这是有意的，见主键盘处理器的注释）。
 * 能被改的是**动作**，不是「某个键在某处的行为」。所以这里只列动作，
 * 每个动作带一个默认键位；工具内部的微调键（方向键 1px、Shift 10px）不进这张表。
 */
export type ShortcutAction = { id: string; label: string; def: string; group: string };

export const SHORTCUT_ACTIONS: ShortcutAction[] = [
  { id: 'prev', label: '上一张', def: 'ArrowLeft', group: '浏览' },
  { id: 'next', label: '下一张', def: 'ArrowRight', group: '浏览' },
  { id: 'first', label: '第一张', def: 'Home', group: '浏览' },
  { id: 'last', label: '最后一张', def: 'End', group: '浏览' },
  { id: 'film', label: '胶片条', def: 'L', group: '浏览' },
  /* 动图的播放/暂停（P1-01）。默认 K 而不是空格：空格已经是「下一张」（硬编码的
     肌肉记忆，见 main.ts 的键位分派），K 是视频播放器里「播放/暂停」的通用位置。 */
  { id: 'play', label: '播放/暂停动图', def: 'K', group: '浏览' },
  { id: 'fullscreen', label: '全屏', def: 'F11', group: '浏览' },
  { id: 'crop', label: '裁剪', def: 'C', group: '工具' },
  { id: 'rotate', label: '旋转', def: 'R', group: '工具' },
  { id: 'level', label: '拉平', def: 'T', group: '工具' },
  { id: 'persp', label: '透视', def: 'P', group: '工具' },
  { id: 'annot', label: '标注', def: 'A', group: '工具' },
  { id: 'tone', label: '调色', def: 'U', group: '工具' },
  { id: 'scan', label: '扫描', def: 'S', group: '工具' },
  { id: 'matte', label: '抠图', def: 'M', group: '工具' },
  { id: 'export', label: '导出', def: 'E', group: '工具' },
  { id: 'undo', label: '撤销', def: 'Ctrl+Z', group: '文件' },
  { id: 'redo', label: '重做', def: 'Ctrl+Y', group: '文件' },
  { id: 'save', label: '保存', def: 'Ctrl+S', group: '文件' },
  { id: 'saveAs', label: '另存为', def: 'Ctrl+Shift+S', group: '文件' },
  { id: 'open', label: '打开文件', def: 'Ctrl+O', group: '文件' },
  { id: 'help', label: '快捷键一览', def: 'F1', group: '帮助' }
];

/** id → 默认键位 */
export function defaultShortcuts(): Record<string, string> {
  const m: Record<string, string> = {};
  for (const a of SHORTCUT_ACTIONS) m[a.id] = a.def;
  return m;
}

const MOD_ALIAS: Record<string, string> = {
  ctrl: 'Ctrl', control: 'Ctrl', cmdorctrl: 'Ctrl',
  shift: 'Shift',
  alt: 'Alt', option: 'Alt',
  meta: 'Meta', cmd: 'Meta', command: 'Meta', win: 'Meta', super: 'Meta'
};

/** 单个按键名的规范写法。认不出来返回 null（调用方要报错，不能静默当没填） */
function canonKey(k: string): string | null {
  const s = String(k || '').trim();
  if (!s) return null;
  const low = s.toLowerCase();
  if (low === 'space' || s === ' ') return 'Space';
  if (low === 'esc' || low === 'escape') return 'Escape';
  if (low === 'enter' || low === 'return') return 'Enter';
  if (low === 'del' || low === 'delete') return 'Delete';
  if (low === 'backspace') return 'Backspace';
  if (low === 'tab') return 'Tab';
  if (low === 'home') return 'Home';
  if (low === 'end') return 'End';
  if (low === 'pageup') return 'PageUp';
  if (low === 'pagedown') return 'PageDown';
  if (low === 'arrowup' || low === 'up') return 'ArrowUp';
  if (low === 'arrowdown' || low === 'down') return 'ArrowDown';
  if (low === 'arrowleft' || low === 'left') return 'ArrowLeft';
  if (low === 'arrowright' || low === 'right') return 'ArrowRight';
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(low)) return low.toUpperCase();
  if (/^[0-9]$/.test(s)) return s;
  if (/^[a-z]$/.test(low)) return low.toUpperCase();
  /* 标点与符号：只认键盘上确实有、且不带修饰键也有意义的那些 */
  if (/^[,\-./;'\[\]\\`=]$/.test(s)) return s;
  return null;
}

/**
 * 把用户写的键位规范化成唯一形式：`"ctrl + shift + s"` → `"Ctrl+Shift+S"`。
 *
 * 规范化的意义是**比较**。用户可能写 `Ctrl+S`、`ctrl+s`、`Control+S`，
 * 这三者必须被判成同一个键，否则冲突检测会漏，然后两个动作抢同一个键、
 * 谁生效取决于代码里 if 的先后 —— 这种 bug 用户报不出来，只会觉得「有时候按了没反应」。
 *
 * 修饰键顺序固定 Ctrl → Shift → Alt → Meta。这是 Windows 的通行写法。
 * 返回 null 表示这个键位不合法（未知键名、空串、只有修饰键），调用方应该拒绝保存并提示。
 */
export function canonicalKey(spec: string): string | null {
  const rawIn = String(spec == null ? '' : spec);
  /* 空格键必须在这里先认出来：它的写法本身就是一个空格，trim 之后就没了 ——
     先 trim 再判会让「把下一张绑成空格」这种合理诉求变成「键位不合法」。 */
  if (rawIn === ' ') return 'Space';
  const raw = rawIn.trim();
  if (!raw) return null;
  const parts = raw.split('+').map((p) => p.trim()).filter((p) => p.length > 0);
  if (!parts.length) return null;
  const mods = new Set<string>();
  let key: string | null = null;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const m = MOD_ALIAS[p.toLowerCase()];
    /* 只有最后一段可以是非修饰键；写到中间说明用户把顺序搞错了（"S+Ctrl"），按非法处理 */
    const isLast = i === parts.length - 1;
    if (m) {
      if (isLast) return null;          // 只有修饰键，没有真按键
      mods.add(m);
    } else {
      if (!isLast) return null;
      key = canonKey(p);
      if (!key) return null;
    }
  }
  if (!key) return null;
  const order = ['Ctrl', 'Shift', 'Alt', 'Meta'].filter((m) => mods.has(m));
  return [...order, key].join('+');
}

/** 给用户看的样子：`"ArrowLeft"` → `"←"`，`"Ctrl+S"` → `"Ctrl+S"` */
export function keyLabel(spec: string): string {
  const c = canonicalKey(spec) || String(spec || '');
  return c
    .replace(/\bArrowLeft\b/g, '←')
    .replace(/\bArrowRight\b/g, '→')
    .replace(/\bArrowUp\b/g, '↑')
    .replace(/\bArrowDown\b/g, '↓')
    .replace(/\bSpace\b/g, '空格');
}

/** 这个键位已经被哪个动作占了（不含自己）。没被占返回 null */
export function conflictOf(map: Record<string, string>, id: string, spec: string): string | null {
  const want = canonicalKey(spec);
  if (!want) return null;
  for (const k of Object.keys(map)) {
    if (k === id) continue;
    if (canonicalKey(map[k]) === want) return k;
  }
  return null;
}

/**
 * 改一个键位。冲突时**不改**并返回冲突的动作 id —— 由界面提示用户先改那个。
 *
 * 为什么不自动解绑对方：自动解绑等于「你改 A 把 B 弄没了」，而 B 原来的键位是用户
 * 自己设的，程序没有资格替他清空。宁可让这一次改失败，也不要静默丢配置。
 */
export function setShortcut(map: Record<string, string>, id: string, spec: string):
  { map: Record<string, string>; conflict: string | null; error: string } {
  if (!SHORTCUT_ACTIONS.some((a) => a.id === id)) {
    return { map, conflict: null, error: `未知动作：${id}` };
  }
  const canon = canonicalKey(spec);
  if (!canon) return { map, conflict: null, error: `键位写法不认识：${spec || '(空)'}` };
  const hit = conflictOf(map, id, canon);
  if (hit) return { map, conflict: hit, error: `已经被「${labelOf(hit)}」占用` };
  return { map: { ...map, [id]: canon }, conflict: null, error: '' };
}

export function labelOf(id: string): string {
  const a = SHORTCUT_ACTIONS.find((x) => x.id === id);
  return a ? a.label : id;
}

/* ------------------------------------------------------------------ *
 * 迁移 + 校验
 * ------------------------------------------------------------------ */

export type MigrateResult = {
  value: Record<string, unknown>;
  /** 原文件的 schemaVersion（没有则该字段视为 0） */
  from: number;
  /** 改了什么，给人看的。空数组表示原样可用 */
  notes: string[];
};

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function strList(v: unknown, max: number): string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const x of v) {
    if (typeof x !== 'string' || !x) continue;
    if (seen.has(x)) continue;
    seen.add(x);
    out.push(x);
  }
  return out.slice(0, max);
}

/**
 * 把任意一份 settings.json 迁成当前形状。
 *
 * 三种输入都要能处理，且都不能抛异常（设置读失败不该让程序起不来）：
 *   ① 空/坏 JSON → 主进程已经 catch 成 {}，这里按「全新安装」处理；
 *   ② v0（没有 schemaVersion 的老文件）→ 补版本号、补新键默认值、保留用户原选择；
 *   ③ 未来版本（schemaVersion > 当前）→ **不降级、不覆盖**，原样返回并在 notes 里说明。
 *      这是「降级再升级不丢设置」的另一半：旧程序读到新文件，别把人家改小。
 */
export function migrate(raw: unknown): MigrateResult {
  const notes: string[] = [];
  const src = isObj(raw) ? raw : {};
  if (!isObj(raw) && raw !== undefined && raw !== null) notes.push('设置文件不是对象，按全新安装处理');

  const rawVer = src.schemaVersion;
  const from = typeof rawVer === 'number' && Number.isFinite(rawVer) ? Math.floor(rawVer) : 0;

  if (from > SCHEMA_VERSION) {
    return {
      value: { ...src },
      from,
      notes: [`文件来自更新的版本（v${from} > v${SCHEMA_VERSION}），本次不迁移也不改写`]
    };
  }
  if (from === 0) notes.push('v0（没有版本号）→ v' + SCHEMA_VERSION + '：补版本号与新键默认值，保留原有选择');

  /* 认识的键：逐个夹取。不认识的一律原样带走（见文件头「为什么要保留未知键」） */
  const out: Record<string, unknown> = { ...src };
  const KNOWN = new Set(['schemaVersion', 'theme', 'previewEdge', 'shortcuts',
    'lastDir', 'folders', 'bounds', 'gridSize', 'exifOrient', 'zoom',
    'tonePresets', 'dataDir', 'libState', 'cropShapes']);
  for (const k of Object.keys(out)) if (!KNOWN.has(k)) notes.push(`保留未知键 ${k}（可能来自更新的版本）`);

  /* 主题 */
  if (typeof out.theme !== 'string' || !(THEME_NAMES as readonly string[]).includes(out.theme)) {
    if (out.theme !== undefined) notes.push(`主题 ${JSON.stringify(out.theme)} 不认识 → dark`);
    out.theme = 'dark';
  }
  /* 已废弃的旧设置键：它们曾经是程序自己写的、现在没有任何消费者。
     刻意与「未知键原样保留」区分开——旧键留着只会被当成未来版本的键
     永远写回磁盘，所以在迁移时明确丢掉并记一笔。 */
  /* 加了 `recent`：首页按用户要求不再显示「最近打开」，链表只剩写入没有读取，
     整条拆掉（touchRecent / app:info / #emptyRecent 一起删）。旧文件里那个数组留着
     只会被当成未知键永远写回，所以在这里明确丢掉。 */
  const OBSOLETE_KEYS = ['shell', 'viewMode', 'outPresets', 'recent'] as const;
  for (const k of OBSOLETE_KEYS) {
    if (k in out) {
      delete out[k];
      notes.push(`已删除废弃设置 ${k}`);
    }
  }
  /* 预览长边：只接受三档。写别的数（比如手改文件写 4000）就回默认档 */
  const pe = Number(out.previewEdge);
  if (!PREVIEW_EDGES.includes(pe as 1600 | 2000 | 2560)) {
    if (out.previewEdge !== undefined) notes.push(`预览长边 ${JSON.stringify(out.previewEdge)} 不在 ${PREVIEW_EDGES.join('/')} → 2000`);
    out.previewEdge = 2000;
  } else {
    out.previewEdge = pe;
  }
  /* 胶片格尺寸 */
  const gs = Number(out.gridSize);
  if (!Number.isFinite(gs)) out.gridSize = 112;
  else {
    const c = Math.min(GRID_MAX, Math.max(GRID_MIN, Math.round(gs)));
    if (c !== Math.round(gs)) notes.push(`胶片格 ${Math.round(gs)}px 越界 → ${c}px`);
    out.gridSize = c;
  }
  /* EXIF 摆正（P1-12）。
     默认 true —— 与所有看图软件一致，也是本程序此前唯一的行为（解码阶段无条件转正）。
     false 是给两种人：要把「文件里真实存的像素」拿去比对的（修图/取证），
     以及 EXIF 被相机或别的软件写坏的（转正之后画面是歪的，反而看不出原始构图）。
     **只认布尔**：手改文件写成 "false" / 0 / null 都回默认并在 notes 里说一句，
     而不是按 JS 真值猜 —— "false" 是字符串真值，猜出来的结果正好是用户想要的反面。 */
  if (typeof out.exifOrient !== 'boolean') {
    if (out.exifOrient !== undefined) notes.push(`EXIF 摆正 ${JSON.stringify(out.exifOrient)} 不是布尔 → 跟随 EXIF`);
    out.exifOrient = true;
  }
  /* 界面缩放（P1-59）：只接受四档之一。
     为什么要夹取而不是「取个 0.5–3 的任意数」：这是无障碍设置，值一旦跑飞
     （手改文件写 8、或者旧版本留下小数）用户会看到半个界面，而且找不到怎么改回来。
     四档之一是白名单，写错就回 100% 并在 notes 里说一句。 */
  const zm = Number(out.zoom);
  if (!(ZOOM_STEPS as readonly number[]).includes(zm)) {
    if (out.zoom !== undefined) notes.push(`界面缩放 ${JSON.stringify(out.zoom)} 不在 ${ZOOM_STEPS.join('/')} → 100%`);
    out.zoom = 1;
  } else {
    out.zoom = zm;
  }
  /* 文件夹工作台 */
  const fol = strList(out.folders, 200);
  out.folders = fol === null ? [] : fol;

  /* 数据目录（2026-12-05 用户要求：缓存不要固定在 C 盘）。
     空串 = 默认位置（安装模式下的用户目录，或便携模式的 data\）。
     只收绝对路径：相对路径取决于进程的工作目录，写进设置之后没法解释。 */
  if (typeof out.dataDir !== 'string' || (out.dataDir !== '' && !/^[A-Za-z]:[\\/]|^\\\\/.test(out.dataDir))) {
    if (out.dataDir !== undefined && out.dataDir !== '') notes.push('数据目录不是绝对路径 → 回到默认位置');
    out.dataDir = '';
  }

  /* 工作台视图状态（选中 / 展开 / 隐藏的子树）。只是路径清单，
     条数设上限：一个巨大的目录树不该把 settings.json 撑成几 MB。 */
  const ls = out.libState;
  if (!isObj(ls)) {
    out.libState = { sel: '', expanded: [], hidden: [] };
  } else {
    const l = ls as Record<string, unknown>;
    const ex = strList(l.expanded, 400);
    const hd = strList(l.hidden, 400);
    out.libState = {
      sel: typeof l.sel === 'string' ? l.sel : '',
      expanded: ex === null ? [] : ex,
      hidden: hd === null ? [] : hd
    };
  }

  /* 保存的裁剪形状（2026-12-05，最多 3 个）。形状是归一化顶点，
     上限 64 个点、坐标必须在 0..1 —— 越界顶点会让导出蒙版跑到图外。 */
  const cs = out.cropShapes;
  out.cropShapes = Array.isArray(cs)
    ? cs.slice(0, 3).map((it) => {
      const o = isObj(it) ? it as Record<string, unknown> : {};
      const pts = Array.isArray(o.pts) ? o.pts : [];
      /* 形状也记大小（文档像素）。上限夹到 1e5，防止一条坏记录把框摆到天外。 */
      const w = Math.min(1e5, Math.max(0, Math.round(Number(o.w) || 0)));
      const h = Math.min(1e5, Math.max(0, Math.round(Number(o.h) || 0)));
      return {
        name: typeof o.name === 'string' ? o.name.slice(0, 12) : '形状',
        shape: typeof o.shape === 'string' ? o.shape : 'poly',
        w, h,
        pts: pts.slice(0, 64).map((p) => {
          const q = Array.isArray(p) ? p : [0.5, 0.5];
          const x = Math.min(1, Math.max(0, Number(q[0]) || 0));
          const y = Math.min(1, Math.max(0, Number(q[1]) || 0));
          return [x, y] as [number, number];
        })
      };
    }).filter((it) => typeof it.name === 'string')
    : [];

  if (typeof out.lastDir !== 'string') out.lastDir = '';

  /* 窗口位置：四个数都得是有限数、宽高为正，否则丢掉（丢了就居中打开，比开出屏幕外好） */
  const b = out.bounds;
  const okB = isObj(b) && ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(Number((b as Record<string, unknown>)[k])))
    && Number((b as Record<string, unknown>).width) > 0 && Number((b as Record<string, unknown>).height) > 0;
  if (b !== undefined && !okB) notes.push('窗口位置不合法 → 丢掉（下次居中打开）');
  out.bounds = okB ? {
    x: Math.round(Number((b as Record<string, unknown>).x)),
    y: Math.round(Number((b as Record<string, unknown>).y)),
    width: Math.round(Number((b as Record<string, unknown>).width)),
    height: Math.round(Number((b as Record<string, unknown>).height)),
    /* content: true 表示宽高是客户区。createWindow 靠这个标记区分旧格式；
       这里漏掉它会让每次启动都被当成旧外框，窗口先缩一圈再改回来。 */
    content: (b as Record<string, unknown>).content === true
  } : null;

  /* 调色预设（P1-26 A4）。只存**用户存的**，
     内置那 9 条永远来自 tone.ts 的 PRESETS —— 落一份副本就会在升级后变成
     「新版改了内置参数、用户端还是旧的」，而用户从没改过它。
     洗法在 tone.ts（要校验曲线与色阶），这里只负责接进迁移。 */
  const tp = normalizeMyPresets(out.tonePresets);
  if (tp.dropped) notes.push(`调色预设里有 ${tp.dropped} 条不合法 → 丢掉（其余 ${tp.list.length} 条保留）`);
  out.tonePresets = tp.list;

  /* 快捷键：以默认表为底，逐个覆盖；不合法的键位回默认并记一笔 */
  const defs = defaultShortcuts();
  const given = isObj(out.shortcuts) ? out.shortcuts : {};
  if (out.shortcuts !== undefined && !isObj(out.shortcuts)) notes.push('快捷键不是对象 → 全部回默认');
  const map: Record<string, string> = {};
  for (const a of SHORTCUT_ACTIONS) {
    const v = given[a.id];
    if (typeof v !== 'string') { map[a.id] = defs[a.id]; continue; }
    const c = canonicalKey(v);
    if (!c) { map[a.id] = defs[a.id]; notes.push(`快捷键「${a.label}」写法不认识（${v}）→ 回默认 ${defs[a.id]}`); continue; }
    map[a.id] = c;
  }
  /* 迁移前就可能撞车（手改文件、或旧版本的默认值变了）。撞了把**用户改的那个**回默认，
     并在 notes 里点名 —— 静默保留撞车会让「按了没反应」变成无解之谜。
     两条规则：
       ① 占别人默认键的，一律回自己的默认（默认键位是安全网，不能被用户改动挤掉）；
       ② 两个用户改动撞在一起，先出现的那个保留，后出现的回默认。
     为什么必须有 ①：只做 ② 的话，`{crop:"R"}` 这种输入会死锁 ——
     crop 先占到 R，rotate 想让位却只能回到自己的默认 R，两个人还是同一个键，
     而且 notes 里写着「已回默认」，看起来已经修好了。这个死锁是 f11-spec 的 J12 抓出来的。 */
  const defCanon: Record<string, string> = {};
  for (const a of SHORTCUT_ACTIONS) defCanon[a.id] = canonicalKey(defs[a.id]) || defs[a.id];
  const takenBy = new Map<string, string>();
  for (const a of SHORTCUT_ACTIONS) {
    const c = map[a.id];
    const dc = defCanon[a.id];
    if (c === dc) {
      const other = takenBy.get(c);
      if (other) notes.push(`快捷键「${a.label}」与「${labelOf(other)}」都绑在 ${c}，请到设置里改一个`);
      takenBy.set(c, a.id);
      continue;
    }
    const other = takenBy.get(c);
    const stealDefault = SHORTCUT_ACTIONS.find((x) => x.id !== a.id && defCanon[x.id] === c);
    if (other || stealDefault) {
      map[a.id] = dc;
      notes.push(`快捷键「${a.label}」想用 ${c} 但被${other ? `「${labelOf(other)}」` : `「${labelOf(stealDefault!.id)}」的默认键`}占着 → 回默认 ${defs[a.id]}`);
      takenBy.set(dc, a.id);
    } else {
      takenBy.set(c, a.id);
    }
  }
  out.shortcuts = map;

  out.schemaVersion = SCHEMA_VERSION;
  return { value: out, from, notes };
}

/* ------------------------------------------------------------------ *
 * 数据目录（便携模式）
 * ------------------------------------------------------------------ */

/**
 * 数据目录选哪个：便携模式落 `./data/`，安装版落 `userData`。
 *
 * 判定规则只有一条，且**只看目录存不存在**，不写任何配置：
 *   exe 同级已经有 `data\` 目录 → 便携；否则用 userData。
 *
 * 为什么不用「配置文件里存一个 portable=true」：那个开关本身也得存在某个地方，
 * 而如果它存在 userData 里，用户把 U 盘插到另一台机器上就读不到它了 —— 便携就白做了。
 * 「目录存在即便携」是唯一不需要外部状态的判定：拷整个文件夹走，行为跟着走。
 *
 * 为什么不看 `portable.txt`：多一个要用户手动创建的文件就多一步；
 * 而 data 目录是程序自己会创建的，用户看不到额外概念。
 *
 * 代价（写进文档与 P1）：如果用户手动在安装目录下建了 data 文件夹，就会意外进便携模式。
 * 这个代价是可接受的 —— 安装目录通常在 Program Files，普通用户建不了。
 */
export function dataDirFor(exeDir: string, userDataDir: string, dataDirExists: boolean): string {
  if (!exeDir) return userDataDir;
  /* 分隔符先归一再拼。为什么不直接拼：exeDir 在 Windows 上斜杠两种写法都有
     （process.execPath 是反斜杠，但从命令行/快捷方式传进来可能是正斜杠），
     拼出 "C:/app\data" 这种混写的路径虽然多数 API 认，但字符串比较与显示都很难看，
     而且 isPortableDir 那边是要做归一比较的 —— 两边口径必须一样。 */
  const base = String(exeDir).replace(/[\\/]+/g, '\\').replace(/\\+$/, '');
  return dataDirExists ? base + '\\data' : userDataDir;
}

/** 安装器写下的数据目录（`<程序目录>\data-dir.txt`，NSIS 用 UTF-16LE 写，可能带 BOM）。
 *
 *  为什么不把这段解析写在 main.js 里：主进程那条线只能靠「装一遍、看一眼」验证，
 *  而它要处理的三件事（BOM、多余空行、不是绝对路径）恰好都是最容易写错的边界。
 *  放成纯函数，pack-check 可以直接拿编译产物喂样例。
 *
 *  留空/不合法一律返回 '' = 用默认位置（userData）。**不要**在这里猜盘符 ——
 *  猜错就是把用户的数据写到一个他找不到的地方。 */
export function parseInstallDataDir(raw: string): string {
  const s = String(raw || '').replace(/^\uFEFF/, '').split(/\r?\n/)[0].trim();
  if (!s) return '';
  if (!/^[A-Za-z]:[\\/]|^\\\\/.test(s)) return '';
  return s.replace(/[\\/]+$/, '');
}

/** 这个路径看起来是不是便携数据目录（界面要显示「当前：便携模式」） */
export function isPortableDir(dir: string, exeDir: string): boolean {
  if (!dir || !exeDir) return false;
  const norm = (s: string) => String(s).replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase();
  return norm(dir) === norm(String(exeDir) + '\\data');
}
