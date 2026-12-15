/**
 * 目录排序（F2 ② 数据层）
 *
 * 为什么从 main.js 里那一行 localeCompare 抽出来：
 *   现在排序是 `files.sort((a,b)=>a.name.localeCompare(b.name,'zh-CN',{numeric:true}))`，
 *   一行内联在 IPC 里。F2 要加「按日期 / 大小 / 类型」排序菜单，继续内联就会变成
 *   「四份比较函数散在两处」，而这类代码没法用眼睛验：`img2` 和 `img10` 谁在前、
 *   `阿.jpg` 和 `波.jpg` 按什么排、大小写不同的同名文件两次打开顺序是否一致 ——
 *   每一条都得靠人盯着列表看。抽成纯函数后，tools/order-spec.js 8 条秒级判完。
 *
 * 与 readdir 的关系：这里只排「已经拿到的条目」，不碰 fs。
 * 目录优先、缺失值垫底这些规则是**产品决定**，不是文件系统的行为，所以要显式写。
 */

export type SortBy = 'name' | 'mtime' | 'size' | 'ext';
export type SortDir = 'asc' | 'desc';

export type SortEntry = {
  name: string;
  path: string;
  isDir: boolean;
  /** 懒加载时可能还没有（light 模式给 0 或 undefined），缺失的排最后 */
  size?: number;
  mtime?: number;
  ext?: string;
};

export type SortOpts = {
  by: SortBy;
  dir: SortDir;
  /** 文件夹永远在前（默认 true）。false 时按同一把尺子混排 */
  foldersFirst?: boolean;
};

/** 名字比较必须是**全序**，不能只靠 localeCompare 判等 */
const byName = (a: SortEntry, b: SortEntry): number => {
  const c = a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' });
  if (c !== 0) return c;
  /* sensitivity:'base' 让 A.jpg 与 a.jpg 相等。若到这里就返回 0，
     顺序就取决于 readdir 给的原始顺序（NTFS 通常按名字，但不保证），
     于是「同一个文件夹两次打开顺序不一样」。码点比较做 tie-break，结果确定。 */
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
};

const num = (v: number | undefined): number | null =>
  (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * 数值字段比较。**缺失永远排最后，不跟着 dir 翻转**：
 * 把「不知道多大」当成 0 塞进升序最前面，用户会以为那是个 0 字节文件。
 */
const byNum = (x: number | undefined, y: number | undefined, dir: SortDir): number => {
  const a = num(x), b = num(y);
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return dir === 'asc' ? a - b : b - a;
};

const keyCmp = (a: SortEntry, b: SortEntry, o: SortOpts): number => {
  switch (o.by) {
    case 'mtime': return byNum(a.mtime, b.mtime, o.dir);
    case 'size': return byNum(a.size, b.size, o.dir);
    case 'ext': {
      const ea = (a.ext || '').toLowerCase(), eb = (b.ext || '').toLowerCase();
      const c = ea < eb ? -1 : ea > eb ? 1 : 0;
      return o.dir === 'asc' ? c : -c;
    }
    default: {
      const c = byName(a, b);
      return o.dir === 'asc' ? c : -c;
    }
  }
};

/**
 * 返回**新数组**，不修改入参（调用方常常还要用原始 readdir 顺序做 diff）。
 * 同值时用名字兜底，保证「任意两次排序结果一致」—— 不稳定排序会让外部增删后
 * 网格里的位置乱跳，用户以为文件被移动了。
 */
export function sortEntries<T extends SortEntry>(items: T[], opts: SortOpts): T[] {
  const o: SortOpts = { foldersFirst: true, ...opts };
  return items.slice().sort((a, b) => {
    if (o.foldersFirst && a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    const c = keyCmp(a, b, o);
    if (c !== 0) return c;
    if (o.by !== 'name') {
      const n = byName(a, b);
      if (n !== 0) return n;
    }
    return 0;
  });
}

/* ---------------- 工作台清单的分组排序 ----------------
 *
 * 2026-12-06 用户对「排序」的原话：
 *   「按照文件夹的顺序显示，文件夹和文件夹里的图片不要混了。
 *     每个文件夹里的所有图片都是相邻的。」
 *
 * 所以工作台**没有**名字/日期/大小这几档混排：一份清单就是若干个「文件夹块」，
 * 块的顺序 = 文件夹在树里的顺序，块里按文件名。两种做法都做不到这句话：
 *   · 全局按名字排 —— 同一个文件夹的图被别的文件夹的行夹在中间；
 *   · 全局按日期排 —— 一次导入到十个文件夹的图会按秒混在一起，用户找「那个文件夹」
 *     得先在脑子里按时间切片。
 *
 * 为什么还要单独做一次分组，而不是「相信上游已经是这个顺序」：
 *   上游（dirTree）确实是「父目录的图 → 子目录1 → 子目录2」这样拼的，但那是**实现细节**：
 *   以后谁给 filesFor 加一条「最近打开」或「收藏置顶」，块就会被打散，而不会有人发现 ——
 *   只有用户会看到图片乱序。这个函数把规则写死在一处，并有 tools/order-spec.js 的
 *   用例盯着（块相邻、块间顺序 = 首次出现顺序、块内按名字）。
 *
 * 稳定性：块顺序取「首次出现的顺序」，不重排 —— 树里父目录在子目录前面这件事由树决定，
 * 这里只保证「同一文件夹的项一定连在一起」。传入的块内顺序也不再改动（上游 listImages
 * 已按名字排好；再排一次只会把调用方特意摆好的顺序抹掉）。
 */
export function groupByFolder<T extends { name: string }>(
  items: T[],
  folderOf: (f: T) => string
): T[] {
  const order: string[] = [];
  const buckets = new Map<string, T[]>();
  for (const f of items) {
    const k = (folderOf(f) || '').toLowerCase();
    let b = buckets.get(k);
    if (!b) { b = []; buckets.set(k, b); order.push(k); }
    b.push(f);
  }
  /* 单块（单目录视图）直接返回拷贝：多一次遍历纯属浪费，而且下面那个
     合并循环会在 2000 张的目录里白建一遍数组。 */
  if (order.length <= 1) return items.slice();
  const out: T[] = [];
  for (const k of order) out.push(...buckets.get(k)!);
  return out;
}
