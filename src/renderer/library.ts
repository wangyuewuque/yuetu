/**
 * 文件夹工作台（2026-12-04，从 2.1.0 的 `app/js/library.js` 移植到新壳）
 *
 * 为什么要有它：新壳一直是「一次一个目录」的模型 —— `scanDir` 只读一层，
 * 打开父文件夹看不到子文件夹里的图，也没法同时看好几个文件夹。
 * 那是 3.0 换壳时丢掉的一整块能力，旧壳里原样活着（`dir:tree` / `dir:mkdir`
 * 两个 IPC 至今还在主进程里），所以这里是**接回来**，不是重写：
 * 树、选中过滤、新建/删除、刷新，语义都按旧壳对齐。
 *
 * 三个刻意的取舍：
 *
 * 1. **不做「虚拟合并清单」之外的抽象**。用户点一个节点，得到的就是那棵子树里
 *    的全部图片（父节点含子节点，和旧壳一致）。翻页、胶片条、网格、批量操作
 *    全都继续吃这份扁平清单 —— 它们在 3.0 里已经验收过，不给它们加第二种形态。
 *
 * 2. **树只在内存里，盘上只存根路径**（`settings.folders`，与 2.1.0 共用）。
 *    存整棵树的话，用户在资源管理器里改了目录结构，下次打开看到的是一棵陈旧的树，
 *    而他没有任何入口知道「这是缓存」。根路径重扫一遍的代价是几百毫秒，换的是不会骗人。
 *
 * 3. **状态与 DOM 分开**：`select()` 只改状态并返回清单，由 main.ts 决定「开第一张、
 *    还是刷新网格」；DOM 重画交给 `render()`。这样门禁可以在不点 DOM 的情况下
 *    直接断言 `filesFor()` 的结果。
 */
import type { GridFile } from './grid';
import { groupByFolder } from '../shared/order';

/** 树里的一张图：在网格项的基础上多带「它属于哪个文件夹」——多根目录时这是必要信息 */
export interface LibFile extends GridFile {
  folder: string;
  folderName: string;
}

export interface LibNode {
  path: string;
  name: string;
  files: LibFile[];
  children: LibNode[];
}

export interface LibStat {
  roots: number;
  folders: number;
  files: number;
  /** 当前过滤的路径；空串 = 全部 */
  selected: string;
  /** 正在展开的节点数（诊断用：树塌了通常是它没恢复） */
  expanded: number;
}

/** 主进程 `dir:tree` 返回的原始节点（没有 folder 字段，folder 在递归时补） */
export interface LibRawNode {
  path: string;
  name: string;
  files: Array<{ path: string; name: string; size?: number; mtime?: number; ext?: string }>;
  children?: LibRawNode[];
}

export interface LibraryApi {
  dirTree?(p: string, opt?: { maxDepth?: number; budget?: number; keepEmpty?: boolean }): Promise<
    { ok: boolean; node?: LibRawNode; nodes?: number; error?: string } | null
  >;
  mkdir?(parent: string, name: string): Promise<{ ok: boolean; path?: string; error?: string } | null>;
  /** 文件夹改名（2026-12-05）。和文件改名共用主进程的校验规则。 */
  renameDir?(path: string, name: string): Promise<{ ok: boolean; path?: string; error?: string } | null>;
  trash?(paths: string[]): Promise<{
    ok?: boolean; done?: string[]; failed?: Array<{ path: string; error: string }>;
  } | null>;
  moveFiles?(src: string[], destDir: string): Promise<{
    ok?: boolean; done?: string[]; failed?: Array<{ path: string; error: string }>;
  } | null>;
  getLibFolders?(): Promise<string[]>;
  setLibFolders?(list: string[]): Promise<{ ok: boolean } | null>;
  /** 记住「上次选中的节点 / 展开的节点」（2026-12-05，用户要求工作台恢复上次内容）。
   *  只存路径，节点没了在 load() 里自然失效 —— 不存整棵树，免得盘上改了目录结构后
   *  界面上是一棵陈旧的树。 */
  getLibState?(): Promise<{ sel?: string; expanded?: string[]; hidden?: string[] } | null>;
  setLibState?(s: { sel: string; expanded: string[]; hidden: string[] }): Promise<unknown>;
}

export interface LibraryHooks {
  /** 选中了一个节点（或「全部」）：清单已算好，交给调用方决定怎么显示 */
  onPick?: (files: LibFile[], node: LibNode | null) => void;
  /** 树里发生了一次操作后的提示（新建成功、删除失败……） */
  onNotice?: (msg: string, kind: 'ok' | 'err') => void;
  /** 右键落在某个节点：菜单由 main.ts 用自己那套 DOM 菜单弹（跟主题走） */
  onMenu?: (node: LibNode | null, x: number, y: number) => void;
  /** 图片被拖到某个文件夹节点上（paths 来自网格的拖动） */
  onDrop?: (paths: string[], destDir: string) => void;
  /** 每次重画后的状态：调用方据此置灰底部按钮（没有根目录时「新建」没有落点） */
  onState?: (s: LibStat) => void;
}

/** 树里的两个图标：单色描边，跟顶栏那一套同源（stroke-width 1.6、圆角连接） */
const ICON_FOLDER = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.8 4.4A1.3 1.3 0 0 1 3.1 3.1h2.4l1.4 1.5h5.9a1.3 1.3 0 0 1 1.3 1.3v5.6a1.3 1.3 0 0 1-1.3 1.3H3.1a1.3 1.3 0 0 1-1.3-1.3z"/></svg>';
const ICON_ALL = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="2.2" width="4.4" height="4.4" rx="1"/><rect x="9.4" y="2.2" width="4.4" height="4.4" rx="1"/><rect x="2.2" y="9.4" width="4.4" height="4.4" rx="1"/><rect x="9.4" y="9.4" width="4.4" height="4.4" rx="1"/></svg>';

/* ---------------- 路径归一 ----------------
 * 同一个目录在四处出现时大小写/分隔符都可能不同：系统对话框给 `C:\A\B`，
 * 目录树扫描给 `C:\A\B\sub`，用户从资源管理器拖来可能是 `C:/A/B`。
 * 只做「分隔符统一 + 去尾斜杠 + 忽略大小写」，不做 resolve —— 渲染层没有 path 模块，
 * 也不该猜 `..` 或短名（同 main.ts 的 samePath，两处规则必须一样）。 */
function norm(p: string): string {
  if (!p) return '';
  let s = String(p).replace(/\//g, '\\');
  if (/^[A-Za-z]:\\?$/.test(s)) return s.slice(0, 2).toUpperCase() + '\\';
  s = s.replace(/\\+$/, '');
  return s;
}

function same(a: string, b: string): boolean {
  return norm(a).toLowerCase() === norm(b).toLowerCase();
}

/* 当前图所在的文件夹蓝标。
   不能只看本层 n.files：用户要的是**能看见的最底层** —— 父级收起时标父级，
   展开后标子级；子目录被「从工作台移除」时，父级要接管，不能谁都不标。 */

function baseName(p: string): string {
  const s = norm(p);
  const i = s.lastIndexOf('\\');
  return i >= 0 ? s.slice(i + 1) : s;
}

/** 父目录（根目录返回空串，调用方据此判断「到头了」） */
function dirOf(p: string): string {
  const s = norm(p);
  const i = s.lastIndexOf('\\');
  if (i <= 2) return i === 2 ? s.slice(0, 3) : '';
  return s.slice(0, i);
}

/** 工作台的两种「打开」上下文。
 *  · folder = 通过「打开文件夹 / 添加文件夹」进来：根按整棵树列（含子文件夹、空文件夹），
 *    总标题叫「文件夹图片」；
 *  · image  = 通过「打开图片」进来：根只列本层图片（不展开子文件夹），总标题叫「图片」。
 *  先打开图片、再添加文件夹时，模式仍是 image —— 用户原话就是「也显示『图片』」。 */
export type LibMode = 'folder' | 'image';

export interface Library {
  load(): Promise<void>;
  /** 启动用的空态（2026-12-05 R2 通用 8）：不读盘、不恢复上次的树与选中 */
  reset(): void;
  stat(): LibStat;
  roots(): LibNode[];
  nodeAt(path: string): LibNode | null;
  /** 选中一个节点（'' = 全部），返回该子树下的清单 */
  select(path: string): LibFile[];
  /** 当前选中路径 */
  selected(): string;
  /** 某个节点（'' = 全部）下的清单，不改选中状态 */
  filesFor(path: string): LibFile[];
  addFolders(paths: string[]): Promise<number>;
  /** 把整个工作台换成这份内容（「打开图片 / 打开文件夹」= 顶掉旧内容）。 */
  replacePaths(paths: string[], mode: LibMode): Promise<number>;
  /** 已扫好的树直接装进来（打开文件夹时复用 scanTree 的那一次扫描，不再扫第二遍） */
  replaceTree(raw: LibRawNode | null, mode: LibMode): Promise<boolean>;
  mode(): LibMode;
  /** 左栏「全部」那一行显示的标题：图片 / 文件夹图片 */
  label(): string;
  /** 当前图/选中图所在的文件路径。树只负责把「能看见的最底层文件夹」标蓝。 */
  setActiveFiles(paths: string[]): void;
  /** 探针读回当前标记源（文件路径，不是文件夹） */
  activeFiles(): string[];
  removeRoot(path: string): Promise<void>;
  /** 从工作台移除一个节点：根 = 移除整棵树；子目录 = 从树里隐藏该子树（2026-12-05）。 */
  removeNode(path: string): Promise<void>;
  refresh(path?: string): Promise<void>;
  newFolder(parent: string, name: string): Promise<{ ok: boolean; path?: string; error?: string }>;
  renameFolder(path: string, name: string): Promise<{ ok: boolean; path?: string; error?: string }>;
  trashFolder(path: string): Promise<{ ok: boolean; error?: string }>;
  moveInto(paths: string[], dest: string): Promise<{ ok: boolean; moved: number; error?: string }>;
  /** 重画树（调用方负责切换侧栏可见性） */
  render(): void;
  /** 「全部」那一行的高亮也跟着走 */
  isExpanded(path: string): boolean;
  toggle(path: string, force?: boolean): void;
}

export function createLibrary(cfg: {
  list: HTMLElement;
  empty: HTMLElement;
  api: LibraryApi;
  hooks?: LibraryHooks;
}): Library {
  const { list, empty, api, hooks } = cfg;

  let roots: LibNode[] = [];
  /** 当前是「图片」还是「文件夹图片」上下文（见 LibMode 的说明）。 */
  let mode: LibMode = 'folder';
  /** 只列本层图片的根（打开图片进来的那个文件夹）。刷新时按它决定 maxDepth=0。 */
  const flatRoots = new Set<string>();
  const expanded = new Set<string>();
  /** 从工作台移除的子目录（2026-12-05）：用户明确要求「所有文件夹右键都能移除」。
   *  子目录不能真从树里删 —— 父目录下次重扫它又会回来。所以记在这里，
   *  渲染、查找、清单三条路径都跳过。根目录仍然走 roots 移除。 */
  const hidden = new Set<string>();
  let sel = '';
  /** 当前画面/选中图对应的文件路径（只存文件，不存文件夹）。
   *  渲染时反查「包含这张图的最底层可见文件夹」，展开/收起会自然迁移。 */
  let active: string[] = [];
  const activeKeys = new Set<string>();
  /** 本轮渲染要蓝标的文件夹 key（由 active + 当前展开/隐藏状态算出） */
  let currentFolders = new Set<string>();
  /** 正在扫描的根（避免用户连点「添加」把同一个目录扫两遍） */
  const loading = new Set<string>();

  const keyOf = (p: string): string => norm(p).toLowerCase();
  const isHiddenPath = (p: string): boolean => {
    const k = keyOf(p);
    if (!k) return false;
    for (const h of hidden) {
      if (k === h || k.startsWith(h + '\\')) return true;
    }
    return false;
  };

  /* ---------------- 结构 ---------------- */

  function mkNode(r: LibRawNode, folder: string): LibNode {
    const self = norm(r.path) || folder;
    return {
      path: self,
      name: r.name || baseName(self),
      /* files 里补 folder：网格铺开多个文件夹的图时，磁贴要知道自己属于谁 */
      files: (r.files || []).map((f) => ({
        path: f.path,
        name: f.name,
        size: Number(f.size) || 0,
        mtime: Number(f.mtime) || 0,
        ext: f.ext || '',
        folder: self,
        folderName: baseName(self)
      })),
      children: (r.children || []).map((c) => mkNode(c, self))
    };
  }

  function eachNode(nodes: LibNode[], fn: (n: LibNode, depth: number) => void, depth = 0): void {
    for (const n of nodes) {
      fn(n, depth);
      if (n.children.length) eachNode(n.children, fn, depth + 1);
    }
  }

  function findNode(path: string): LibNode | null {
    let hit: LibNode | null = null;
    eachNode(roots, (n) => { if (!hit && !isHiddenPath(n.path) && same(n.path, path)) hit = n; });
    return hit;
  }

  function subtreeFiles(n: LibNode, out: LibFile[]): LibFile[] {
    for (const f of n.files) out.push(f);
    for (const c of n.children) {
      if (isHiddenPath(c.path)) continue;
      subtreeFiles(c, out);
    }
    return out;
  }

  /** 同一条路径只留第一次出现（按小写比较）。
   *  这是「一张图在网格里出现两份」的第二道保险：父子目录重叠（第 9 条）、
   *  目录联接（junction）、大小写别名，任何一种都会让同一张图进两次清单。
   *  第一道是 addFolders 的父子去重 —— 但树的来源不止那一处（refresh 重扫、
   *  settings 里的旧根），所以出清单时再兜一层。 */
  function dedupeByPath(list: LibFile[]): LibFile[] {
    if (list.length < 2) return list;
    const seen = new Set<string>();
    const out: LibFile[] = [];
    for (const f of list) {
      const k = f.path.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(f);
    }
    return out;
  }

  const allFiles = (): LibFile[] => {
    const out: LibFile[] = [];
    for (const r of roots) subtreeFiles(r, out);
    /* 分块（2026-12-06）：同一文件夹的图必须连在一起，见 shared/order.ts 的说明。
       多根目录时尤其要紧 —— 根 A 的图、根 B 的图混着排，用户以为文件搬错了家。 */
    return groupByFolder(dedupeByPath(out), (f) => f.folder);
  };

  function countNode(n: LibNode): { files: number; folders: number } {
    let files = n.files.length;
    let folders = 0;
    for (const c of n.children) {
      if (isHiddenPath(c.path)) continue;
      const s = countNode(c);
      files += s.files;
      folders += s.folders + 1;
    }
    return { files, folders };
  }

  /** 树里真正会画出来的子节点（隐藏的子树不算）。展开箭头、递归、计数都用它。 */
  function visibleKids(n: LibNode): LibNode[] {
    return n.children.filter((c) => !isHiddenPath(c.path));
  }

  /* ---------------- 扫描 ---------------- */

  /* 深度与预算比原来放宽（默认 3 层 / 400 节点）。
     用户要求「父文件夹和子文件夹以及空文件夹都要显示」，3 层一过就断在树中间；
     但也不能无上限 —— 网络盘上一个几万目录的父目录会把首帧拖住，所以封在 16 层 / 1200 节点。 */
  const TREE_MAX_DEPTH = 16;
  const TREE_BUDGET = 1200;

  async function scan(path: string, flat = false): Promise<LibNode | null> {
    if (!api.dirTree) return null;
    /* keepEmpty（2026-12-05 用户要求「父文件夹下没有图片的所有子文件夹都要显示」）：
       没有图的子目录也要挂出来 —— 用户要在树里对它们新建/改名/移动图片，
       一个只在「有图时」才出现的目录，等于告诉他「这个文件夹不存在」。
       flat = 打开图片的上下文，maxDepth 0 就是「只要这一层」——
       不能用「扫完整棵树再砍掉子节点」，那会把子文件夹里的图先扫进来（白花 IO）。 */
    const r = await api.dirTree(path, flat
      ? { keepEmpty: true, maxDepth: 0 }
      : { keepEmpty: true, maxDepth: TREE_MAX_DEPTH, budget: TREE_BUDGET }).catch(() => null);
    if (!r || !r.ok || !r.node) return null;
    return mkNode(r.node, '');
  }

  async function save(): Promise<void> {
    if (!api.setLibFolders) return;
    await api.setLibFolders(roots.map((r) => r.path)).catch(() => null);
  }

  /** 选中 / 展开 / 隐藏 —— 2026-12-05 R2 通用 8 起**不再落盘**。
   *  用户原话：「关闭软件清空记忆，不记录任何内容」。上一轮做的是反过来的（记住上次的样子），
   *  这次按新口径撤掉。函数留着是因为 select/toggle/removeNode/renameFolder 十来处都在调它，
   *  删签名要改一大片，而「什么都不做」正是新语义。 */
  async function saveState(): Promise<void> {
    /* 有意留空：见上。 */
  }

  async function load(): Promise<void> {
    /* 2026-12-05 R2 通用 8 改的是**启动路径**，不是这里：
       用户要「关闭软件清空记忆」，所以启动时走 reset() 从空开始；
       而 reload()（重新扫描当前根）必须还能从盘上读根 —— 否则树会凭空消失，
       那是「刷新一下工作台就空了」的另一种坏法。
       这里也不再恢复 libState（选中/展开/隐藏），那是上一轮的记忆功能，已撤。 */
    const saved = api.getLibFolders ? await api.getLibFolders().catch(() => []) : [];
    const paths = (saved || []).filter((p) => typeof p === 'string' && p);
    const next: LibNode[] = [];
    for (const p of paths) {
      if (isHiddenPath(p)) continue;
      const n = await scan(p);
      if (n) next.push(n);
    }
    roots = next;
    /* 从盘上恢复的根一律按「文件夹」语义（整棵树）—— 盘上只存路径，
       不存「这一棵是打开图片进来的」，猜错会把子文件夹藏掉。 */
    mode = 'folder';
    flatRoots.clear();
    /* 选中的那个文件夹可能已经不在新树里了（盘上删了 / 换了根 / 那个临时目录早没了）。
       不清掉的话 filesFor(sel) 返回 [] —— 工作台打开是一块空白，左栏却明明有图，
       用户没有任何线索（gate 的 find/*、wb/memo 就是栽在这里）。
       退回「全部文件夹」是唯一说得通的落点。 */
    if (sel && !findNode(sel)) sel = '';
    /* 根默认展开：用户加一个文件夹是想看它里面有什么，不是想看一行折叠的名字。 */
    for (const r of roots) expanded.add(norm(r.path).toLowerCase());
    render();
  }

  /** 启动时用（2026-12-05 R2 通用 8）：一屏空态，不记上一次的任何东西。
   *  「工作台是这次要处理的文件夹，不是上次处理到哪的存档」。 */
  function reset(): void {
    roots = [];
    sel = '';
    expanded.clear();
    hidden.clear();
    flatRoots.clear();
    mode = 'folder';
    render();
  }

  /* ---------------- 选择 ---------------- */

  function filesFor(path: string): LibFile[] {
    if (!path) return allFiles();
    const n = findNode(path);
    if (!n) return [];
    /* 选中一个节点 = 它那棵子树；子目录的图整块接在父目录后面，不跟父目录的图掺着排。 */
    return groupByFolder(dedupeByPath(subtreeFiles(n, [])), (f) => f.folder);
  }

  function select(path: string): LibFile[] {
    sel = path ? (findNode(path)?.path || '') : '';
    render();
    void saveState();
    const files = filesFor(sel);
    hooks?.onPick?.(files, sel ? findNode(sel) : null);
    return files;
  }

  /* ---------------- 操作 ---------------- */

  async function addFolders(paths: string[]): Promise<number> {
    let added = 0;
    /* 被「父目录替换掉」的子根数量。它和 added 分开记：即使新根扫描失败，
       也必须 save + render —— 否则内存里已经摘掉了子根，界面上还挂着，
       两边状态就分家了。 */
    let replaced = 0;
    for (const raw of paths) {
      const p = norm(raw);
      if (!p) continue;
      /* 这个路径（或它的上级）以前被「从工作台移除」过 —— 那是加进 hidden 的标记，
         不在这里剔掉的话，重新添加会被 isHiddenPath 过滤成一棵空树：
         用户看到的正是「移除了就再也加不回来」（2026-12-05 R2 通用 14）。
         重新添加 = 明确要它回来，所以连它下面的隐藏记录一起清掉。 */
      const low = p.toLowerCase();
      const dropPrefix = (s: string): boolean => {
        const k = s.toLowerCase();
        return k === low || k.startsWith(low + '\\');
      };
      /* 已经在库里（含「某个根的子树里」）：不重复加。
         只比根不够 —— 用户先加了 D:\照片，再单独加 D:\照片\2024，
         两棵树会各显示一遍同一批图，删一张两边都变，看起来像幽灵。
         F1：**「之前被移除过」也算已在库里**。移除子目录只是把它记进 hidden，
         树上找不到它，`findNode` 自然是 null —— 少了这一条就会当成新目录再扫一棵，
         而 hidden 里那条旧记录还在，同一棵树里就出现两份（用户截图里的
         「pixnio… 出现两次，都是 61 张」）。 */
      const wasHidden = Array.from(hidden).some((k) => k.toLowerCase() === p.toLowerCase());
      /* R9：先处理**父子关系**，再判「已经在库里」。
         原来的顺序漏了一种情况：用户先加 D:\照片\2024，再加父目录 D:\照片 ——
         `findNode('D:\照片')` 找不到（它不在任何一棵树里，它是树的外面一层），
         于是被当成新根加进去，两棵树都含 2024 那批图：
         左栏出现两个同名文件夹、网格里每张图两份（第 9 / 10 条的根源）。 */
      const under = (child: string, parent: string): boolean => {
        const c = child.toLowerCase().replace(/\\+$/, '');
        const q = parent.toLowerCase().replace(/\\+$/, '');
        return c !== q && c.startsWith(q + '\\');
      };
      /* ① 新路径是某些根的**祖先** → 用新根替换那些子根，只留一条。
         先摘掉再走「新增」流程，所以下面的 already 判定天然是 false。
         展开态跟着子根一起清：子根这一层在新树里是全新扫描出来的节点。 */
      const subRoots = roots.filter((r) => under(norm(r.path), p));
      if (subRoots.length) {
        for (const r of subRoots) {
          const i = roots.indexOf(r);
          if (i >= 0) roots.splice(i, 1);
          expanded.delete(norm(r.path).toLowerCase());
          flatRoots.delete(norm(r.path).toLowerCase());
        }
        replaced += subRoots.length;
        /* 选中的正是被摘掉的那棵（或它下面）：选择保持原 path ——
           新根扫完之后同一 path 仍然在树里，findNode 找得到，不用清。 */
      }
      const already = roots.some((r) => same(r.path, p)) || !!findNode(p) || wasHidden;
      let unhid = 0;
      for (const k of Array.from(hidden)) if (dropPrefix(k)) { hidden.delete(k); unhid += 1; }
      /* 只有**新增**一棵根时才清掉它下面的展开记录：重新添加一棵以前拿掉过的树，
         展开态是上一次的残留，留着会在重扫后指向旧节点。
         重复添加一个已经在库里的文件夹时不能清 —— 那会把用户展开好的子目录全折叠。 */
      if (!already) for (const k of Array.from(expanded)) if (dropPrefix(k)) expanded.delete(k);
      if (already) {
        expanded.add(p.toLowerCase());
        /* 2026-12-05 R2 通用 12：**重新打开父文件夹 = 它下面被移掉的子目录全部回来**。
           上面已经把这些隐藏记录清掉了，但树里还是上次扫出来的那一棵（缺的仍然缺）——
           必须重扫一次，否则清了个寂寞。这也是「移除一个子文件夹之后，
           重新添加父文件夹又看不到它」的直接原因。
           与通用 8 不冲突：8 说的是关掉软件后不记忆，12 说的是同一次会话里
           用户又明确把这个文件夹加了一遍 —— 那就该是完整的一棵。 */
        if (unhid) await refresh(p);
        else render();
        continue;
      }
      if (loading.has(p.toLowerCase())) continue;
      loading.add(p.toLowerCase());
      const n = await scan(p);
      loading.delete(p.toLowerCase());
      if (!n) {
        hooks?.onNotice?.(`打不开「${baseName(p)}」：目录不存在或没有读取权限`, 'err');
        continue;
      }
      roots.push(n);
      /* 添加进来的是「文件夹」：即使当前是「图片」上下文，这一棵也按整棵树显示
         （用户原话：先打开图片、再添加文件夹，标题仍叫「图片」，但添加的是文件夹）。 */
      flatRoots.delete(keyOf(n.path));
      expanded.add(norm(n.path).toLowerCase());
      added++;
    }
    if (added || replaced) {
      await save();
      render();
    }
    /* 父目录替换子根的情况下 added 也可能是 1，正常返回；
       扫描失败时 added=0 但 replaced>0 —— 仍然要 save（见函数开头 replaced 的说明）。 */
    return added;
  }

  /** 把工作台整体换成这一份。
   *
   *  「打开图片 / 打开文件夹」的原话都是「重新打开」：旧内容必须被顶掉 ——
   *  以前这两个入口都走 addFolders，用户开过 A 再开 B，工作台里 A 还在，
   *  网格里两份图混着，看起来像「打开没生效」。
   */
  async function replaceWith(nodes: LibNode[], nextMode: LibMode): Promise<void> {
    roots = nodes;
    sel = '';
    expanded.clear();
    hidden.clear();
    flatRoots.clear();
    mode = nextMode;
    for (const n of roots) {
      expanded.add(keyOf(n.path));
      if (nextMode === 'image') flatRoots.add(keyOf(n.path));
    }
    await save();
    render();
  }

  async function replacePaths(paths: string[], nextMode: LibMode): Promise<number> {
    const nodes: LibNode[] = [];
    for (const raw of paths || []) {
      const p = norm(raw);
      if (!p || loading.has(p.toLowerCase())) continue;
      loading.add(p.toLowerCase());
      const n = await scan(p, nextMode === 'image');
      loading.delete(p.toLowerCase());
      if (n) nodes.push(n);
      else hooks?.onNotice?.(`打不开「${baseName(p)}」：目录不存在或没有读取权限`, 'err');
    }
    await replaceWith(nodes, nextMode);
    return nodes.length;
  }

  async function replaceTree(raw: LibRawNode | null, nextMode: LibMode): Promise<boolean> {
    /* 只服务「打开文件夹」：已经有一棵扫好的完整树，直接装，不再扫第二遍。
       图片上下文不能拿整棵树（那会把子文件夹的图带进来），返回 false 让调用方走 scan。 */
    if (!raw || nextMode === 'image') return false;
    await replaceWith([mkNode(raw, '')], nextMode);
    return true;
  }

  async function removeRoot(path: string): Promise<void> {
    const i = roots.findIndex((r) => same(r.path, path));
    if (i < 0) return;
    roots.splice(i, 1);
    await save();
    /* 移掉的正是当前选中的那棵树（或它的子节点）：视图必须跟着退到「全部」，
       否则屏幕上是「已移除目录里的图」，而左栏里这个目录已经没了 —— 鬼影。 */
    const away = sel && (same(sel, path) || norm(sel).toLowerCase().startsWith(norm(path).toLowerCase() + '\\'));
    if (away) sel = '';
    render();
    void saveState();
    /* 2026-12-05 修：以前只在 away 时才回调，于是「移除的不是当前选中项」
       图片还在网格里（用户报的「移除文件夹了，图片还在显示」）。移除任何根之后，
       清单都可能变少 —— 无条件按当前选中重算一次，让调用方重铺。 */
    hooks?.onPick?.(filesFor(sel), sel ? findNode(sel) : null);
  }

  /**
   * 从工作台移除（2026-12-05）。
   *
   * 根 → 整棵树拿掉（settings.folders 里也删）；
   * 子目录 → 只在这棵树上隐藏（父目录下次重扫还会把它找回来，所以隐藏集合要持久化）。
   * 两种情况都要重算清单：用户点的是「别看这个文件夹了」，图片区不能还留着它的图。
   */
  async function removeNode(path: string): Promise<void> {
    if (!path) return;
    if (roots.some((r) => same(r.path, path))) { await removeRoot(path); return; }
    hidden.add(keyOf(path));
    const away = sel && isHiddenPath(sel);
    if (away) sel = '';
    render();
    void saveState();
    hooks?.onPick?.(filesFor(sel), sel ? findNode(sel) : null);
  }

  async function refresh(path?: string): Promise<void> {
    if (!roots.length) return;
    if (!path) {
      const next: LibNode[] = [];
      for (const r of roots) {
        const n = await scan(r.path, flatRoots.has(keyOf(r.path)));
        if (n) next.push(n);
      }
      roots = next;
    } else {
      /* 只重扫目标所在的根：整棵重扫会让「刚展开的那层」闪一下 */
      const root = roots.find((r) => same(r.path, path) || norm(path).toLowerCase().startsWith(norm(r.path).toLowerCase() + '\\'));
      if (!root) return;
      /* 图片上下文的根即使点「刷新（含子文件夹）」也只扫本层 ——
         否则刷一次就冒出子文件夹，标签还是「图片」，两边对不上。 */
      const n = await scan(root.path, flatRoots.has(keyOf(root.path)));
      if (!n) return;
      const i = roots.indexOf(root);
      roots[i] = n;
    }
    /* 以前展开过的节点继续展开：重扫之后树突然全折叠，用户会以为「刷新把我的目录弄丢了」 */
    eachNode(roots, (n) => { if (n.children.length && expanded.has(norm(n.path).toLowerCase())) expanded.add(norm(n.path).toLowerCase()); });
    /* 选中的节点已经不在了（被删/被外部改名）：退回「全部」，否则调用方拿旧路径会得到空清单。 */
    if (sel && !findNode(sel)) sel = '';
    render();
    /* 这里**不**回调 onPick：刷新只该更新树上的计数，不该把用户正在看的那张换掉。
       重铺清单由调用方决定（见 main.ts 的 refreshLibraryView —— 它要按 keepPath 找回索引）。 */
  }

  async function newFolder(parent: string, name: string): Promise<{ ok: boolean; path?: string; error?: string }> {
    if (!api.mkdir) return { ok: false, error: '当前壳没有新建文件夹通道' };
    const base = parent || (roots[0]?.path ?? '');
    if (!base) return { ok: false, error: '还没有打开任何文件夹' };
    const r = await api.mkdir(base, name).catch(() => null);
    if (!r) return { ok: false, error: '新建失败' };
    if (!r.ok) return { ok: false, error: r.error || '新建失败' };
    const target = r.path || '';
    /* 直接把这个空目录插进树，**不靠重扫**：`dirTree` 只保留「子树里至少有一张图」的
       目录（否则 node_modules 这类空壳会塞满树），刚建的空文件夹会被它过滤掉 ——
       用户点了「新建」、名字也建成功了，树里却没有，看起来就是「没成功」。
       重扫带来的那点新鲜度不值得这个误解：它下一次刷新再消失是另一回事（那时至少
       用户已经知道这个文件夹在哪了）。 */
    const parentNode = findNode(base) || roots.find((x) => same(x.path, base)) || null;
    if (parentNode && target && !parentNode.children.some((c) => same(c.path, target))) {
      parentNode.children.push({ path: target, name: baseName(target), files: [], children: [] });
    }
    /* 父节点要展开，否则新建完看不见 */
    expanded.add(norm(base).toLowerCase());
    render();
    return { ok: true, path: target };
  }

  /** 文件夹改名（2026-12-05 用户要求）。改完立刻重扫父目录：树上的名字、
   *  路径、计数都来自扫描结果，就地改字符串只会让「显示的名字」和「真实的路径」分家。 */
  async function renameFolder(path: string, name: string): Promise<{ ok: boolean; path?: string; error?: string }> {
    if (!api.renameDir) return { ok: false, error: '当前壳没有文件夹改名通道' };
    const parent = dirOf(path);
    const r = await api.renameDir(path, name).catch(() => null);
    if (!r) return { ok: false, error: '改名失败' };
    if (!r.ok) return { ok: false, error: r.error || '改名失败' };
    const target = r.path || '';
    const from = keyOf(path);
    const to = keyOf(target);
    if (to) {
      /* 选中/展开/隐藏里凡是落在这棵子树下的键都要跟着换前缀 ——
         否则改名之后「刚才选中的那个文件夹」凭空取消选中。 */
      const remap = (k: string): string => (k === from ? to : (k.startsWith(from + '\\') ? to + k.slice(from.length) : k));
      for (const k of Array.from(expanded)) {
        if (k === from || k.startsWith(from + '\\')) { expanded.delete(k); expanded.add(remap(k)); }
      }
      for (const k of Array.from(hidden)) {
        if (k === from || k.startsWith(from + '\\')) { hidden.delete(k); hidden.add(remap(k)); }
      }
      if (sel) sel = remap(keyOf(sel)) === keyOf(sel) ? sel : target;
      expanded.add(to);
    }
    await refresh(parent);
    void saveState();
    return { ok: true, path: target };
  }

  async function trashFolder(path: string): Promise<{ ok: boolean; error?: string }> {
    if (!api.trash) return { ok: false, error: '当前壳没有删除通道' };
    const r = await api.trash([path]).catch(() => null);
    const fail = r && r.failed && r.failed[0];
    if (!r || fail) return { ok: false, error: (fail && fail.error) || '删除失败' };
    const parent = dirOf(path);
    const wasRoot = roots.some((x) => same(x.path, path));
    if (wasRoot) {
      /* removeRoot 自己会清掉落在被删树里的 sel 并调用 onPick 重铺网格。 */
      await removeRoot(path);
    } else {
      await refresh(parent);
      if (sel && (same(sel, path) || norm(sel).toLowerCase().startsWith(norm(path).toLowerCase() + '\\'))) sel = '';
      render();
      /* R57 第 6 条：删子文件夹成功后也通知调用方重铺当前选中清单。
         旧代码只 refresh(parent) 且只在 sel 落在被删路径下才 onPick ——
         选中父文件夹删掉子文件夹时，网格里子文件夹的图还挂着。 */
      hooks?.onPick?.(filesFor(sel), sel ? findNode(sel) : null);
    }
    return { ok: true };
  }

  async function moveInto(paths: string[], dest: string): Promise<{ ok: boolean; moved: number; error?: string }> {
    if (!api.moveFiles) return { ok: false, moved: 0, error: '当前壳没有移动通道' };
    const src = (paths || []).filter(Boolean);
    if (!src.length) return { ok: false, moved: 0, error: '没有要移动的图片' };
    const r = await api.moveFiles(src, dest).catch(() => null);
    const done = (r && r.done) || [];
    const fail = (r && r.failed && r.failed[0]) || null;
    if (done.length) {
      /* R57 第 3 条：多根之间移动后源根计数也要更新，所以重扫全部根。 */
      await refresh();
      hooks?.onPick?.(filesFor(sel), sel ? findNode(sel) : null);
    }
    return { ok: !fail, moved: done.length, error: fail ? fail.error : undefined };
  }

  /* ---------------- DOM ---------------- */

  function rowEl(node: LibNode | null, depth: number): HTMLElement {
    const isAll = node === null;
    const path = isAll ? '' : node.path;
    const row = document.createElement('div');
    row.className = 'lr' + (same(sel, path) ? ' on' : '');
    row.setAttribute('role', 'treeitem');
    row.dataset.path = path;
    row.dataset.depth = String(depth);
    row.setAttribute('aria-selected', same(sel, path) ? 'true' : 'false');
    row.style.paddingLeft = `${6 + depth * 14}px`;

    const kids = isAll ? roots : visibleKids(node);
    const open = isAll ? true : expanded.has(norm(node.path).toLowerCase());
    if (node && currentFolders.has(activeFolderKey(node.path))) row.classList.add('current');
    /* 第 12 条：**「全部图片」不给倒三角**。
       它的 open 恒为 true（不能收起），三角形是「可展开/可折叠」的语义符号 ——
       留着等于在每个用户面前放一个按了没反应的箭头（实测反馈：总想点一下把它收起来）。
       去掉之后不补占位：图标与文字自然左移一格，正好是用户要的「往左移」，
       其余行（`.lc` / `.lc.gap`）一个字不动。 */
    if (isAll) {
      /* 故意什么都不加 */
    } else if (kids.length) {
      row.setAttribute('aria-expanded', open ? 'true' : 'false');
      const car = document.createElement('button');
      car.type = 'button';
      car.className = 'lc' + (open ? ' open' : '');
      car.tabIndex = -1;
      car.setAttribute('aria-label', open ? '折叠' : '展开');
      car.addEventListener('click', (e) => {
        e.stopPropagation();
        toggle(path, !open);
      });
      row.appendChild(car);
    } else {
      const gap = document.createElement('span');
      gap.className = 'lc gap';
      row.appendChild(gap);
    }

    const ico = document.createElement('span');
    ico.className = 'li';
    /* 内联 SVG 而不是 emoji：📁 是彩色位图，在四套主题里都有自己的一套颜色
       （浅色主题里尤其跳），而顶栏那一排全是单色描边图标 —— 一块彩色 emoji
       会看起来像「从别的软件粘过来的」。树里节点数最多 400，但只有展开的行会建 DOM，
       实测量级是几十，这点 SVG 不影响滚动。 */
    ico.innerHTML = isAll ? ICON_ALL : ICON_FOLDER;
    row.appendChild(ico);

    const nm = document.createElement('span');
    nm.className = 'lnm';
    /* 总标题跟着「怎么打开的」走 ——
       打开图片 = 「图片」（只有这一层的图），打开/添加文件夹 = 「文件夹图片」（整棵树）。 */
    nm.textContent = isAll ? label() : node.name;
    nm.title = isAll
      ? (mode === 'image' ? '打开图片时所在文件夹里的图片（不含子文件夹）' : '所有已打开文件夹里的图片（含子文件夹）')
      : node.path;
    row.appendChild(nm);

    const cnt = document.createElement('b');
    cnt.className = 'ln';
    cnt.textContent = String(isAll ? allFiles().length : countNode(node).files);
    row.appendChild(cnt);

    row.addEventListener('click', () => { select(path); });
    row.addEventListener('dblclick', () => { if (!isAll) toggle(path, !open); });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (isAll) hooks?.onMenu?.(null, e.clientX, e.clientY);
      else hooks?.onMenu?.(node, e.clientX, e.clientY);
    });

    /* 拖图到文件夹：网格拖动时写入 `text/x-pv-paths`（见 grid.ts 的 dragstart）。
       用自定义 MIME 而不是 text/plain：从资源管理器拖来的文件也会带 text/plain，
       那样「把一张图拖进树」和「拖一个外部文件」会走同一条分支，落错地方。 */
    if (!isAll) {
      row.addEventListener('dragover', (e) => {
        if (!e.dataTransfer) return;
        if (Array.from(e.dataTransfer.types || []).indexOf('text/x-pv-paths') < 0) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        row.classList.add('drop');
      });
      row.addEventListener('dragleave', () => row.classList.remove('drop'));
      row.addEventListener('drop', (e) => {
        row.classList.remove('drop');
        const raw = e.dataTransfer ? e.dataTransfer.getData('text/x-pv-paths') : '';
        if (!raw) return;
        e.preventDefault();
        e.stopPropagation();
        let paths: string[] = [];
        try { paths = JSON.parse(raw); } catch { paths = []; }
        if (paths.length) hooks?.onDrop?.(paths, node.path);
      });
    }

    return row;
  }

  /** 左栏「全部」那一行的标题。搜索框的占位文案也读它。 */
  function label(): string {
    return mode === 'image' ? '图片' : '文件夹图片';
  }

  /** main 在「换图 / 网格选中变化 / 打开工作台」时喂进来。
   *  空数组 = 没有当前图（不标蓝）。 */
  function activeFolderKey(p: string): string {
    return norm(p).toLowerCase();
  }

  /** 文件是否在该文件夹下面（不含文件 == 文件夹的异常情况） */
  function isUnderFolder(fileKey: string, folder: string): boolean {
    const d = activeFolderKey(folder);
    return fileKey.startsWith(d.endsWith('\\') ? d : d + '\\');
  }

  /** 从可见树里挑出「包含这个文件的最底层文件夹」。收起 / 隐藏的子目录不往下走：
   *  它们没有行，蓝标必须由还能看见的父级接管。 */
  function pickVisibleFolder(n: LibNode, fileKey: string): LibNode | null {
    if (!isUnderFolder(fileKey, n.path)) return null;
    if (n.files.some((item) => activeFolderKey(item.path) === fileKey)) return n;
    if (expanded.has(activeFolderKey(n.path))) {
      for (const kid of n.children) {
        if (isHiddenPath(kid.path)) continue;
        const hit = pickVisibleFolder(kid, fileKey);
        if (hit) return hit;
      }
    }
    return n;
  }

  function computeCurrentFolders(): Set<string> {
    const out = new Set<string>();
    for (const fileKey of activeKeys) {
      let best: LibNode | null = null;
      for (const root of roots) {
        if (isHiddenPath(root.path)) continue;
        const hit = pickVisibleFolder(root, fileKey);
        /* 父子根可能同时挂着：取路径更深的那个（更深的那行才是用户看见的最底层） */
        if (hit && (!best || hit.path.length > best.path.length)) best = hit;
      }
      if (best) out.add(activeFolderKey(best.path));
    }
    return out;
  }

  function setActiveFiles(paths: string[]): void {
    const next: string[] = [];
    const seen = new Set<string>();
    for (const raw of paths || []) {
      const p = norm(raw);
      if (!p) continue;
      const k = p.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      next.push(p);
    }
    const sameSet = next.length === active.length && next.every((p, i) => p.toLowerCase() === active[i].toLowerCase());
    if (sameSet) return;
    active = next;
    activeKeys.clear();
    for (const p of next) activeKeys.add(p.toLowerCase());
    render();
  }

  function statNow(): LibStat {    let folders = 0;
    let files = 0;
    eachNode(roots, (n) => { folders++; files += n.files.length; });
    return { roots: roots.length, folders, files, selected: sel, expanded: expanded.size };
  }

  function render(): void {
    if (!list) return;
    currentFolders = computeCurrentFolders();
    const keep = list.scrollTop;
    list.textContent = '';

    /* 没有根目录时**整块清单都不显示**（连「全部图片 0」也不显示）：
       那一行点了没反应，留着只会让人以为左边漏了什么；
       空态卡片也就能贴到标题栏下面，而不是被 flex:1 的清单挤到底部。 */
    if (!roots.length) {
      list.hidden = true;
      empty.hidden = false;
      hooks?.onState?.(statNow());
      return;
    }
    list.hidden = false;
    empty.hidden = true;

    list.appendChild(rowEl(null, 0));

    const walk = (nodes: LibNode[], depth: number): void => {
      for (const n of nodes) {
        if (isHiddenPath(n.path)) continue;
        list.appendChild(rowEl(n, depth));
        if (visibleKids(n).length && expanded.has(norm(n.path).toLowerCase())) walk(n.children, depth + 1);
      }
    };
    walk(roots, 1);
    list.scrollTop = keep;
    hooks?.onState?.(statNow());
  }

  function toggle(path: string, force?: boolean): void {
    const key = norm(path).toLowerCase();
    const next = force == null ? !expanded.has(key) : force;
    if (next) expanded.add(key); else expanded.delete(key);
    if (!path) { render(); return; }
    render();
    void saveState();
  }

  /* 左栏空白处右键（R9 用户第 18b 条）：以前**没有**这条绑定 ——
     文件夹行的处理器会 stopPropagation，而空白处没有任何东西接，
     于是「在左栏下缘点右键」什么都不会发生。空白处和「全部文件夹」行同一套菜单：
     刷新 / 添加文件夹… / 收起工作台。 */
  list.addEventListener('contextmenu', (e) => {
    const row = (e.target as HTMLElement | null)?.closest('.lr') as HTMLElement | null;
    if (row) return;                     // 行自己处理（并且会 stopPropagation）
    e.preventDefault();
    hooks?.onMenu?.(null, e.clientX, e.clientY);
  });

  return {
    load,
    reset,
    stat: statNow,
    roots: () => roots.slice(),
    nodeAt: (p) => findNode(p),
    select,
    selected: () => sel,
    filesFor,
    addFolders,
    replacePaths,
    replaceTree,
    mode: () => mode,
    label,
    setActiveFiles,
    activeFiles: () => active.slice(),
    removeRoot,
    removeNode,
    refresh,
    newFolder,
    renameFolder,
    trashFolder,
    moveInto,
    render,
    isExpanded: (p) => expanded.has(norm(p).toLowerCase()),
    toggle
  };
}
