/**
 * 文件名校验与批量改名计划（F2 · 浏览全部）
 *
 * 为什么是纯函数、为什么放 shared：
 *   旧壳的改名在 `gallery.js` 里就着 DOM 写，`x.png → x.png.jpg` 这种 bug
 *   只能靠用户点到才发现。把「能不能叫这个名字」与「真的去 rename」分开，
 *   前者就能用 20 条边界直接判（`tools/g2-spec.js`，node 里跑，秒级），
 *   后者只剩一件事：拿到 `write=true` 的条目去 fs.rename。
 *
 * 关键设计：`exists` / `readonly` 是**注入**的，不要在这里 require('fs')。
 *   理由有两个：① spec 不需要造一堆真实文件就能判冲突；② 主进程与渲染进程
 *   都能用同一份（渲染层手里只有 readdir 结果，没有 fs 权限）。
 */

/** 拒绝原因。新增一个码必须同时加 spec 用例，否则就是「测不到的拒绝」 */
export type NameCode =
  | 'ok'
  | 'noop'                 // 与原名完全一致：什么也不做，不算错
  | 'skipped'              // 逐张确认时用户跳过（批量专用）
  | 'empty'
  | 'path-escape'          // 含 / 或 \，或整体是 . / ..（用户想移动，不是改名）
  | 'illegal-char'         // : * ? " < > | 或控制字符
  | 'reserved'             // CON / PRN / AUX / NUL / COM1-9 / LPT1-9（带扩展名也算）
  | 'trailing-dot'         // 结尾的点：Windows 会静默截掉，必须明确拒绝
  | 'dup'                  // 这一批里两行要改成同一个名字（按格填之后才会出现）
  | 'trailing-space'       // 结尾的空格：同上
  | 'only-ext'             // 只有扩展名（.jpg）
  | 'too-long'             // 名字本身超过 255 个 UTF-16 码元
  | 'path-too-long'        // 目录 + 名字超过 260
  | 'ext-mismatch'         // 改了扩展名但与真实格式不符（需要二次确认）
  | 'conflict'             // 目标已存在
  | 'readonly';            // 文件只读，改名必失败，提前拦住

export type NameVerdict = {
  ok: boolean;
  code: NameCode;
  msg: string;
  /** 归一化后的名字（只去首尾空白，不动结尾的点 —— 那是要拒绝的，不是要修的） */
  normalized: string;
  /** conflict 时给的建议名：`b.jpg` → `b (2).jpg` */
  suggestion?: string;
  /**
   * 仅大小写变化（`a.jpg` → `A.JPG`）。Windows 文件系统大小写不敏感，
   * 一步 rename 会报「已存在」，必须先改成临时名再改回来。
   */
  needTwoStep?: boolean;
};

export type NameCtx = {
  /** 所在目录（判 path-too-long 用） */
  dir: string;
  /** 原名。给了才能判 noop / 仅大小写变化 */
  self?: string;
  /** 文件真实扩展名（含点，小写）。给了才判 ext-mismatch */
  actualExt?: string;
  /** 目标是否存在。缺省视为不存在（调用方没给就别拦） */
  exists?: (fullPath: string) => boolean;
  readonly?: boolean;
  /** MAX_PATH，默认 260 */
  maxPath?: number;
};

/** 判定优先级（写死，顺序有语义；spec 的组合用例依赖它） */
export const NAME_CHECK_ORDER: NameCode[] = [
  'readonly', 'empty', 'path-escape', 'illegal-char', 'reserved',
  'trailing-dot', 'trailing-space', 'only-ext', 'too-long', 'path-too-long',
  'ext-mismatch', 'conflict'
];

/**
 * 判一个名字能不能用。
 *
 * 几条容易写错、spec 逐条盯着的：
 *   - `abc ` 与 `abc.` **拒绝**，不要「顺手 trim 掉」：Windows 会静默截断，
 *     用户在别处看到的名字就和输入的不一样，属于典型的静默失败。
 *   - `CON.txt` 也是保留名（主名匹配，不看扩展名）。
 *   - `a.jpg` → `A.JPG` 是合法的，但要标 needTwoStep。
 *   - 目标与自身同名 → `ok:true, code:'noop'`，不报错也不落盘。
 */
/* 只在这里出现一次分隔符：判长度、判冲突都要拼出「目录 + 名字」。
   产品只跑 Windows，用反斜杠；不引 path 模块是因为渲染进程里也要用。 */
function joinPath(dir: string, name: string): string {
  if (!dir) return name;
  return dir.replace(/[\\/]+$/, '') + '\\' + name;
}

/** `a.b.jpg` → `{ stem:'a.b', ext:'.jpg' }`；`.jpg` → `{ stem:'', ext:'.jpg' }` */
function splitExt(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf('.');
  if (dot > 0) return { stem: name.slice(0, dot), ext: name.slice(dot) };
  if (dot === 0) return { stem: '', ext: name };
  return { stem: name, ext: '' };
}

export function validateName(raw: string, ctx: NameCtx): NameVerdict {
  const c = ctx || ({} as NameCtx);
  const dir = c.dir || '';
  const maxPath = c.maxPath || 260;
  const src = raw == null ? '' : String(raw);
  const normalized = src.trim();
  const bad = (code: NameCode, msg: string): NameVerdict => ({ ok: false, code, msg, normalized });
  const good = (code: NameCode, msg: string, extra?: Partial<NameVerdict>): NameVerdict =>
    ({ ok: true, code, msg, normalized, ...extra });

  /* 顺序与 NAME_CHECK_ORDER 一致。改顺序等于改判据：组合用例（比如
     「只读 + 空名」到底报哪个）全押在这上面，spec 会立刻红一片。 */
  if (c.readonly) return bad('readonly', '文件只读，改名会失败');
  if (!normalized) return bad('empty', '名字不能为空');
  if (/[\\/]/.test(src) || normalized === '.' || normalized === '..') {
    return bad('path-escape', '名字里不能有路径分隔符（想移动文件请用剪切/粘贴）');
  }

  /* 非法字符查的是**原始输入**，不是 trimmed：`a\u0001` 与 ` a\u0001` 都该在
     「名字里有控制字符」这一步被拦住，而不是先被 trim 掉再报别的。 */
  const hit = src.match(/[:*?"<>|\u0000-\u001f\u007f]/);
  if (hit) {
    const ch = hit[0];
    return bad('illegal-char', ch.charCodeAt(0) < 32 ? '不能包含控制字符' : `不能包含 ${ch}`);
  }

  const { stem, ext } = splitExt(normalized);

  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(stem.trim())) {
    return bad('reserved', `「${stem.trim()}」是 Windows 保留名`);
  }
  if (normalized.endsWith('.')) return bad('trailing-dot', '名字不能以点结尾（Windows 会静默截掉）');
  if (src.endsWith(' ') || src.endsWith('\t')) {
    return bad('trailing-space', '名字不能以空格结尾（Windows 会静默截掉）');
  }
  if (!stem) return bad('only-ext', '只有扩展名，没有名字');
  if (normalized.length > 255) return bad('too-long', `名字 ${normalized.length} 个字符，超过 255`);
  if (joinPath(dir, normalized).length > maxPath) {
    return bad('path-too-long', `完整路径 ${joinPath(dir, normalized).length} 个字符，超过 ${maxPath}`);
  }

  /* 真实格式来自文件头（主进程读的），不是扩展名 —— 这里只做比对。
     `IMG.JPG` 改成 `IMG.PNG` 会被拦下，因为字节还是 JPEG。 */
  if (c.actualExt && ext.toLowerCase() !== String(c.actualExt).toLowerCase()) {
    return bad('ext-mismatch', `扩展名 ${ext || '（无）'} 与真实格式 ${c.actualExt} 不符，改完会打不开`);
  }

  /* 与自身比较必须放在冲突之前：Windows 大小写不敏感，`a.jpg` → `A.JPG`
     在 exists() 眼里就是「已存在」，但那不是冲突，是要分两步改名。 */
  if (c.self) {
    if (normalized === c.self) return good('noop', '与原名相同');
    if (normalized.toLowerCase() === String(c.self).toLowerCase()) {
      return good('ok', '仅大小写变化，需两步改名', { needTwoStep: true });
    }
  }

  if (c.exists && c.exists(joinPath(dir, normalized))) {
    let n = 2;
    let cand = '';
    do {
      cand = `${stem} (${n})${ext}`;
      n++;
    } while (c.exists(joinPath(dir, cand)) && n < 200);
    return { ...bad('conflict', '目标已存在'), suggestion: cand };
  }

  return good('ok', '');
}

export type BatchOp = {
  from: string;
  to: string;
  ok: boolean;
  code: NameCode;
  msg?: string;
  /** 是否要落盘。false 的条目只是给界面显示「跳过 / 有问题」 */
  write: boolean;
};

export type BatchCtx = NameCtx & {
  /** {n} 的起始值，默认 1 */
  start?: number;
  /** {n} 的补零宽度，默认 0（不补零） */
  pad?: number;
  /**
   * 逐行的所在目录（第3条：批量改名不再限制「同一批必须同目录」）。
   * 给了就按行取，缺省（或该行没给）用 `dir`。
   * 为什么必须按行：{path-too-long} 是「目录 + 名字」的判定，冲突检查也是「同目录里有没有
   * 同名文件」—— 跨目录时统一用一个 dir 会把 A 目录的名字判到 B 目录头上。
   */
  dirs?: string[];
  /** 逐张确认时用户点了「跳过」的原名 */
  cancel?: string[];
  /** 逐文件的只读判定（批量里每个文件不一样，不能用一个布尔） */
  readonlyOf?: (name: string) => boolean;
  /**
   * 按格填：下标 → 用户手填的新名字（含扩展名）。给了就用它，没给就走模板。
   * 下标对齐 `names`；数组可以比 names 短（用户只改了前几行）。
   */
  renames?: Array<string | undefined>;
};

/**
 * 批量改名计划。模板支持 `{name}` `{n}` `{ext}`；`{ext}` 含点。
 * 模板里没有 `{ext}` 时自动保留原扩展名（`{name}_{n}` → `img_001.jpg`）。
 *
 * **批量是原子的**：任何一条不合法（含冲突），整批 `blocked=true` 且所有 write=false。
 * 理由：改了一半再报错，用户面对的是「一部分改了、一部分没改」，
 * 比整批不动难处理得多 —— 旧壳批量转换转错目录（B6）就是这种半成品状态。
 */
export function planBatch(
  names: string[], template: string, ctx: BatchCtx
): { ops: BatchOp[]; blocked: boolean } {
  const c = ctx || ({} as BatchCtx);
  const start = c.start == null ? 1 : c.start;
  const pad = c.pad == null ? 0 : c.pad;
  const cancel = new Set(c.cancel || []);
  const tpl = String(template || '');
  const ops: BatchOp[] = [];
  let blocked = false;
  /**
   * {n} 的**计数器**，不是下标。
   *
   * 用户的原话：「多选图片重命名时，会存在有的图片手写，有的图片非手写 →
   * 非手写的序号可以跳过手写图片。比如第一张图是手写，序号就从第二张开始；
   * 第二张是手写，序号就跳过第二张，第一张的 1，第三张是 2。」
   *
   * 所以只有**真的用模板生成名字**的那一行才消耗一个号：
   *   · 手写行（renames[k] 有值）→ 不占号
   *   · 被跳过的行（cancel）→ 不占号（用户明确说这张不动，它不该在别人名字里留个洞）
   * 没有手写、没有跳过时，计数器的每一个值都等于 `start + k` —— 与老行为完全一致，
   * 所以既有用例（包括 spec 里按 start + 下标写死的期望）不受影响。
   */
  let seq = start;

  (names || []).forEach((name, k) => {
    /* 跳过的行先处理：它**不占 {n} 的号**（不然别人名字里会留一个洞）。
       以前这条判断在算完 to 之后，序号就已经被它吃掉了。 */
    if (cancel.has(name)) {
      ops.push({ from: name, to: name, ok: true, code: 'skipped', write: false, msg: '已跳过' });
      return;
    }
    const { stem, ext } = splitExt(name);
    const given = c.renames && c.renames[k];
    /* 这一行的目录：跨目录批量时每行不一样（见 BatchCtx.dirs） */
    const dir = (c.dirs && c.dirs[k]) || c.dir;
    /* `given != null` 就是「这一格归用户」，**包括他把它清空**：
       清空之后再拿模板名填回去，用户会看到格子是空的、预览却写着别的名字，
       而提交时又会按预览改 —— 两边不一致是这个面板最不该有的状态。
       清空就走 validateName 的 'empty'，红一行，说清为什么。 */
    const hasGiven = given != null;
    let to;
    if (hasGiven) {
      to = String(given).trim();
    } else {
      const n = seq;
      seq += 1;
      to = tpl
        .replace(/\{name\}/g, stem)
        .replace(/\{n\}/g, String(n).padStart(pad, '0'));
    }
    /* 模板里写了 `{ext}` 就按模板给的位置放；没写就补在末尾。
       补之前先看末尾是不是已经有同一个扩展名 —— 否则 `{name}.jpg` 会变成
       `img.jpg.jpg`（旧壳 x.png → x.png.jpg 就是这个坑）。
       手填的那一格走同一条补法，但只在「连一个点都没有」时补：
       用户把 `封面` 填进去，本意显然不是「去掉扩展名让文件打不开」；
       而填了 `照片.v2` 这种带点的，就当他写全了，不猜。 */
    if (hasGiven) {
      if (to && ext && !to.includes('.')) to += ext;
    } else if (/\{ext\}/.test(tpl)) to = to.replace(/\{ext\}/g, ext);
    else if (ext && !to.toLowerCase().endsWith(ext.toLowerCase())) to += ext;

    const ro = c.readonlyOf ? !!c.readonlyOf(name) : !!c.readonly;
    /* self 传原名：于是「模板算出来和原名一样」落到 noop（不写盘、不算错），
       用户对已排好序的目录再套一次同样的模板不会被拦。
       dir 必须显式覆盖：跨目录批量时 path-too-long 要按各自目录量。 */
    const v = validateName(to, { ...c, dir, self: name, readonly: ro, actualExt: ext || c.actualExt });
    if (!v.ok) blocked = true;
    ops.push({ from: name, to: v.normalized, ok: v.ok, code: v.code, msg: v.msg, write: v.ok });
  });

  /* 批内重名（按格填之后才会出现）：两行要改成同一个名字时，后一行会覆盖前一行 ——
     而这个错误在预览里长这样：两行都是绿的、都写着「photo_001.jpg」。文件系统层面
     renameMany 会先改一个再改另一个（两步走），最后只剩一个文件，用户丢一张图。
     所以先把「会被写成同一个名字」的行全标出来，整批拦下。
     只数**会落盘或原地不动**的行：marked skipped 的那行本来就不参与，不算占位。
     第 3 条：键带目录 —— 跨目录批量时，「A\\a.jpg」和「B\\a.jpg」不冲突，
     只按名字比会把一批合法的改名拦成「和这一批里另一行同名」。 */
  const seen = new Map<string, number[]>();
  ops.forEach((op, i) => {
    if (op.code === 'skipped' || !op.ok) return;
    const dir = (c.dirs && c.dirs[i]) || c.dir || '';
    const key = dir.replace(/[\\/]+$/, '').toLowerCase() + '\u0000' + op.to.toLowerCase();
    const arr = seen.get(key);
    if (arr) arr.push(i); else seen.set(key, [i]);
  });
  for (const idx of seen.values()) {
    if (idx.length < 2) continue;
    blocked = true;
    for (const i of idx) {
      ops[i] = { ...ops[i], ok: false, write: false, code: 'dup', msg: '和这一批里另一行同名' };
    }
  }
  /* 批量原子：有一条不合法，整批 write=false。
     改了 3 个再报错，用户面对的是「一半新名一半旧名」，比整批不动难收拾得多。 */
  if (blocked) for (const op of ops) op.write = false;
  return { ops, blocked };
}
