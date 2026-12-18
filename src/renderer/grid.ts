/**
 * 虚拟网格（F2 ③）：一次 readdir 拿全量清单，只给可视行 ±1 建 DOM。
 *
 * 为什么按「行」虚拟化、而不是按「格」：
 *   固定行高时行就是天然的布局单位 —— rows = ceil(n/cols)，滚动位置直接换算成
 *   行区间，不需要保存每一项的 offset。按格算的话，每滚一格都要重新累计偏移，
 *   2000 项时那个循环本身就成了滚动卡顿的原因（旧壳 B6 的形态）。
 *
 * 为什么格子是固定方形、图片 cover：
 *   真实尺寸要 stat 才知道。2000 个 stat 实测 190ms（占首屏 300ms 预算的三分之二），
 *   而网格首屏一个尺寸字段都用不上。瀑布流（按真实宽高比排布）是另一个需求，
 *   等它真的要做时再付这笔 stat —— 现在付就是为不存在的消费者买单。
 *
 * 缩略图：只给可视行 ±1 请求，并发 3，dataURL 缓存在内存（上限 400 张）。
 *   重渲染会重建 DOM，但 src 来自缓存，所以滚动时不会闪白。
 *
 * 选择：状态只在 `shared/selection.ts` 的 `{anchor, lead, set}` 里。
 *   本模块只做两件事：把鼠标/键盘事件翻译成动作、把 set 画到 DOM 上。
 *   `selDom()` 读回 DOM 里的 `.sel` 序号，S25 拿它和模型对账 ——
 *   如果哪天有人在网格里偷偷存了第二份选中状态，这条会红。
 */
import { selectionStep, emptySelection } from '../shared/selection';
import type { SelAction, SelKey, SelState } from '../shared/selection';

/** 与主进程 listImages 的一项同形（light 模式下 size/mtime 是 0，不是缺失） */
export interface GridFile {
  path: string;
  name: string;
  size: number;
  mtime: number;
  ext: string;
  /** 工作台模式（F9）：这张图属于哪个文件夹。单目录时是 undefined */
  folder?: string;
  folderName?: string;
}

export interface GridApi {
  scanDir?(dir: string): Promise<{ dir: string; files: GridFile[] } | null>;
  thumbGet?(p: string): Promise<string | null>;
}

export interface GridStat {
  open: boolean;
  dir: string;
  n: number;
  /** 过滤前的总张数。没有搜索时与 n 相等；有搜索时 n 是命中的那部分 */
  total: number;
  /** 清单里（过滤后）涉及几个文件夹 —— 工作台要告诉用户「这批图来自几处」 */
  folders: number;
  /** 当前生效的搜索词（空格分隔的词已归一）。空串 = 没搜索 */
  query: string;
  cols: number;
  rows: number;
  /** 当前挂载的格子数（虚拟化的证据：它必须 < n） */
  rendered: number;
  rowsMounted: number;
  /** 已挂载的索引区间（含端点），没有格子时为 -1 */
  start: number;
  end: number;
  scrollTop: number;
  viewH: number;
  /** 视口内（不含 overscan）的格子数 */
  visible: number;
  /** 当前磁贴边长（设备像素）：尺寸档切换的判据靠它 */
  tile: number;
  /** 扫描 + 排版 + 挂载（不含缩略图） */
  layoutMs: number;
  /** 同上，再加一帧提交（首屏真正出现在屏幕上） */
  firstFrameMs: number;
  /** 第 30 张缩略图上屏的时刻；还没到就是 null */
  thumb30Ms: number | null;
  thumbs: number;
  thumbFail: number;
  /** 队列/在途/待取（诊断用：缩略图不涨时看它卡在哪） */
  queue: number;
  running: number;
  /** 发出 / 完成 / 超时（诊断：队列在动但没结果时，看是不是全卡在等 IPC） */
  started: number;
  settled: number;
  thumbTimeout: number;
  /** 缩略图缓存当前条数与上限（P1-60 判据②：必须 ≤ cacheMax，且不许单调涨） */
  cached: number;
  cacheMax: number;
  error?: string;
}

/* 磁贴尺寸四档（2026-12-04，照 2.1.0 的「小/中/大/超大」）。
 * 为什么不是固定值：用户会在两种场景里切换 —— 挑图时要「一眼看很多」（小），
 * 判断表情/细节时要「看清一张」（超大）。固定 132px 只能服务其中一种。
 * 四档跨度 104→208（4 倍面积），是旧壳 `gallery.js` 在同一台机器上试出来的手感。 */
export const TILE_SIZES = [104, 132, 168, 208] as const;
export const TILE_DEFAULT = 132;
/** 每行最多 10 格：与一次导出的上限 10 张对齐，
 *  用户在缩略图里「数横排」就能知道导出了几次。四档里只有「小」档
 *  在宽窗口下会算到 11 列，所以这个上限实际只收小档，不改中大档的现有手感。 */
const MAX_COLS = 10;
/** 下面四个是**当前**几何，随 setTile 变化。渲染、命中、虚拟化都读它们，
 *  不许某一处再写死数字（写死一处，改尺寸后框选就会错位）。 */
let TILE = TILE_DEFAULT;
let GAP = 8;
const PAD = 12;
let STEP = TILE + GAP;
/* 6 路：实测 3 路时 gallery2000 的 30 张要 611ms（前 24 张是真 24MP，
   单张缩略图 ~150ms，3 路串下来就是 5 轮）。胶片条是「一格一次请求、
   22 格同时发」（实测 525ms/22 张），网格没有理由比它更保守。
   再多也没用：主进程 thumbGate 是 8 路、池里 4 个 worker。 */
const THUMB_CONC = 6;
const CACHE_MAX = 400;
const THUMB_30 = 30;

const raf2 = (): Promise<void> => new Promise((res) => {
  requestAnimationFrame(() => requestAnimationFrame(() => res()));
});

export interface GridHooks {
  /** 双击 / Enter：打开第 i 张（回单张浏览） */
  onOpen?: (i: number) => void;
  /** 右键落在第 i 项：菜单由调用方弹（网格只管选择） */
  onContext?: (i: number, x: number, y: number) => void;
  /** 选择变化（工具栏/状态栏要显示「已选 N 张」） */
  onSelect?: (s: SelState) => void;
}

export interface Grid {
  open(dir: string): Promise<GridStat>;
  /**
   * 用**现成的清单**铺网格（工作台模式，F9）。
   *
   * 为什么不让调用方写成临时目录：工作台的一份清单是「一棵子树的图片」，
   * 它跨好几个文件夹，没有对应的目录路径。硬造一个假路径会让 refresh / 状态栏 /
   * 导出默认目录全部指向一个不存在的地方。
   *
   * again：外部变化后 refresh() 重新取清单用。不给就退化成「只重画」（清单不变）。
   */
  openList(files: GridFile[], label: string, again?: () => Promise<GridFile[]>): Promise<GridStat>;
  /** 外部增删改后重扫当前目录：保滚动位置、按 path 重映射选择、按 changed 删缩略图缓存 */
  refresh(opts?: { changed?: string[]; selectPath?: string }): Promise<GridStat>;
  close(): void;
  stat(): GridStat;
  /** 容器宽度变了（开合左栏、窗口缩放）：重算列数并按新列数重排，保住滚动位置 */
  relayout(): void;
  /** 模型 → 目录项（越界返回 null） */
  file(i: number): GridFile | null;
  /**
   * 标出「单张里正在看的那一张」（P1-04）。
   *
   * 传路径不传下标：下标会随搜索/换目录/多文件夹清单变，而用户认的是
   * 「我刚刚看的那张」。同一时刻它和选中态（`.sel`）是两件事，可以并存。
   */
  setCurrent(p: string | null): void;
  /** R57 第 8 条：多选开关。开启后单击/框选等效于按住 Ctrl，不用一直按着 Ctrl。 */
  setMultiSelect(on: boolean): void;
  multiSelect(): boolean;
  /** 当前清单（拷贝）。调用方要把它交给胶片条/翻页，不能拿着内部的数组改 */
  all(): GridFile[];
  /**
   * 搜索：只保留名字（或所在文件夹名）里含**全部**关键词的项。
   * 词按空格断开，大小写不敏感；空串清空过滤。
   *
   * 过滤在网格内部做，不是让调用方塞一份新清单进来：`refresh()` / `again()`
   * 重新取到的清单也要被同一把筛子过一遍，否则「搜着搜着按了刷新，全部图都回来了」。
   * 返回过滤后的 stat（n = 命中数，total = 总数）。
   */
  setQuery(q: string): Promise<GridStat>;
  query(): string;
  /** DOM 里 .sel 的序号（升序）。S25 拿它和模型对账 */
  selDom(): number[];
  /** 选择驱动（gate 与键盘共用同一套，不另开一条路径） */
  sel: {
    state(): SelState;
    clear(): SelState;
    click(i: number, mod?: { ctrl?: boolean; shift?: boolean }): SelState;
    key(k: SelKey, mod?: { shift?: boolean; cols?: number }): SelState;
    box(from: number, to: number, mod?: { ctrl?: boolean }): SelState;
    context(i: number): SelState;
    all(): SelState;
    invert(): SelState;
  };
  /** 键盘入口：返回 true 表示这个键被网格吃掉了 */
  handleKey(e: KeyboardEvent): boolean;
  /** 竖向滚动到第 i 项（键盘移动时保证焦点可见） */
  scrollTo(i: number): void;
  /**
   * 让第 i 格闪一下（R9 第 8 条「聚焦」）。
   *
   * 只滚过去还不够：一屏五十多格，滚完用户仍然要在一屏缩略图里找「刚才那张」。
   * 闪一下是**定位**这件事的收尾动作，不是装饰。
   * 没挂载（不在视口内）就什么都不做 —— 只加 class，不为此多铺 DOM。
   */
  flash(i: number): void;
  /** 当前滚动位置（像素）。工作台位置记忆用（R2 通用 6） */
  scrollTop(): number;
  /** 直接摆到某个滚动位置并重铺（虚拟滚动只认 scroll 事件，程序设值不一定派发） */
  setScrollTop(top: number): void;
  /** 摆回一整套选择；越界下标丢掉（不猜「最近的那张」） */
  restoreSel(s: SelState | null): void;
  /** 磁贴尺寸档（104/132/168/208）。传任意值会夹到最近的一档 */
  setTile(px: number): void;
}

export function createGrid(cfg: {
  scroll: HTMLElement;
  space: HTMLElement;
  rows: HTMLElement;
  marquee: HTMLElement;
  api: GridApi;
  hooks?: GridHooks;
}): Grid {
  const { scroll, space, rows, marquee, api, hooks } = cfg;

  let list: GridFile[] = [];
  /** 过滤前的完整清单。搜索只改 list，不动它 —— 清空搜索时不用重扫目录 */
  let raw: GridFile[] = [];
  /** 归一后的搜索词（小写、按空格断开）。空数组 = 不过滤 */
  let tokens: string[] = [];
  let dir = '';
  let cols = 1;
  let totalRows = 0;
  let sel: SelState = emptySelection();
  let last: GridStat | null = null;
  let openGen = 0;
  /** 工作台清单的再取函数（见 openList）。普通目录为 null，走 scanDir */
  let again: (() => Promise<GridFile[]>) | null = null;
  /** 清单是否跨多个文件夹：是就在磁贴上标出「来自哪个文件夹」 */
  let multiFolder = false;
  /** R57 第 8 条：多选开关。开启后单击/框选都按 Ctrl 处理 */
  let multiOn = false;

  /** 框选拖动状态（R57 第 1/2 条）：
   *  sx/sy 是按下时换算好的**网格内容坐标**，不是屏幕坐标 ——
   *  滚轮把页面拉下去之后 scrollTop 变了，起点仍钉在原来那张图上，
   *  上方已经框进来的一批不会因为滚动而丢掉。cx/cy 保存最近一次指针的
   *  客户端坐标，滚轮滚动时没有新的 pointermove 也能重算当前边的内容坐标。 */
  let down: {
    i: number;
    x: number;
    y: number;
    cx: number;
    cy: number;
    sx: number;
    sy: number;
    moved: boolean;
    ctrl: boolean;
    pointerId: number;
  } | null = null;

  /** 挂载中的行容器（复用到 maxRows 个，不随滚动新增） */
  const rowPool: HTMLElement[] = [];
  let mounted: Array<{ row: number; el: HTMLElement }> = [];

  /** path → dataURL。滚动重建 DOM 时靠它避免闪白 */
  const cache = new Map<string, string>();
  const pending = new Set<string>();
  const queue: Array<{ path: string; i: number }> = [];
  let running = 0;
  let thumbs = 0;
  let thumbFail = 0;
  let started = 0;
  let settled = 0;
  let thumbTimeout = 0;
  let thumb30At: number | null = null;
  let openAt = 0;

  /* ---------------- 搜索（过滤） ----------------
   *
   * 只对**已经拿到的清单**做筛选，不重扫目录：用户在搜索框里打字时，每敲一个字母
   * 都去 readdir 一遍是不可接受的（2000 张的目录 90ms 起，而且系统盘会抖）。
   * 代价是「搜索范围 = 当前这一屏的清单」，也就是树里选中的那个节点 ——
   * 这个边界必须写在界面上（占位文案写「在「XX」中搜索」），否则用户会以为
   * 搜的是整个硬盘。
   *
   * 匹配两个字段：文件名、所在文件夹名。匹配文件夹名是有意的 —— 输入「婚礼」
   * 就该把那个文件夹的图全列出来，而不是只找名字里带「婚礼」的文件。
   */
  const parseQuery = (q: string): string[] =>
    q.trim().toLowerCase().split(/\s+/).filter(Boolean);

  const sameTokens = (a: string[], b: string[]): boolean =>
    a.length === b.length && a.every((t, i) => t === b[i]);

  const applyFilter = (): void => {
    if (!tokens.length) { list = raw.slice(); return; }
    list = raw.filter((f) => {
      const hay = `${f.name} ${f.folderName || ''}`.toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
  };

  /** 清单里涉及几个文件夹（同一文件夹的项按规则是连续的，这里用 Set 只是为了计数） */
  const countFolders = (): number => {
    if (!list.length) return 0;
    const s = new Set<string>();
    for (const f of list) s.add((f.folder || f.folderName || '').toLowerCase());
    return s.size;
  };

  /* ---------------- 几何 ---------------- */

  const colsFor = (w: number): number => Math.min(MAX_COLS, Math.max(1, Math.floor((w - PAD * 2 + GAP) / STEP)));

  const layout = (): void => {
    const w = scroll.clientWidth || 1;
    const next = colsFor(w);
    const change = next !== cols;
    cols = next;
    totalRows = Math.ceil(list.length / cols);
    space.style.height = `${totalRows * STEP + PAD * 2}px`;
    if (change) {
      /* 列数变了（窗口缩放），已挂载的行的格子数对不上，整体重建。
         保留 scrollTop 换算成「第一个可见行」，否则窗口一窄就跳回顶部。 */
      const row = Math.floor(Math.max(0, scroll.scrollTop - PAD) / STEP);
      render();
      scroll.scrollTop = Math.max(0, row * STEP);
    }
  };

  /* ---------------- 缩略图 ---------------- */

  /** 单张缩略图最多等这么久。超时不算失败（图可能只是慢），但必须让队列继续走 ——
   *  一张卡住就把后 87 张全堵住的话，表现是「网格里只有最前面两三张有图」。 */
  const THUMB_TIMEOUT = 2500;

  const pump = (): void => {
    while (running < THUMB_CONC && queue.length) {
      const job = queue.shift()!;
      if (!api.thumbGet || cache.has(job.path)) continue;
      if (pending.has(job.path)) continue;
      pending.add(job.path);
      running++;
      started++;
      void (async () => {
        let url: string | null = null;
        let timedOut = false;
        try {
          url = await Promise.race([
            api.thumbGet!(job.path),
            new Promise<null>((res) => {
              setTimeout(() => { timedOut = true; res(null); }, THUMB_TIMEOUT);
            })
          ]);
        } catch { url = null; }
        pending.delete(job.path);
        running--;
        settled++;
        if (timedOut) thumbTimeout++;
        if (!url) {
          if (!timedOut) {
            thumbFail++;
            paintBad(job.i);
          }
        } else {
          if (cache.size >= CACHE_MAX) {
            /* 超上限丢最旧的一半：Map 的迭代顺序就是插入顺序。全清会让
               往回滚一圈全部重新请求，丢一半只影响最老的那批。 */
            let n = 0;
            for (const k of cache.keys()) { cache.delete(k); if (++n >= CACHE_MAX / 2) break; }
          }
          cache.set(job.path, url);
          thumbs++;
          if (thumbs === THUMB_30 && thumb30At === null) thumb30At = performance.now() - openAt;
          paintThumb(job.i, url);
        }
        pump();
      })();
    }
  };

  const enqueue = (i: number): void => {
    const f = list[i];
    if (!f) return;
    const hit = cache.get(f.path);
    if (hit) { paintThumb(i, hit); return; }
    if (pending.has(f.path)) return;
    if (queue.some((q) => q.i === i)) return;
    queue.push({ path: f.path, i });
    /* 入队后必须自己踢一脚：只在「上一张回来」时泵，第一次永远不启动，
       表现是首屏一张缩略图都没有、也没有任何失败 —— 看起来像缓存没命中。 */
    pump();
  };

  /** 挂载中的第 i 格（没挂载就是 null） */
  const tileOf = (i: number): HTMLElement | null => {
    const el = rows.querySelector(`[data-i="${i}"]`) as HTMLElement | null;
    return el;
  };

  /** 让第 i 格闪一下（R9 第 8 条）。900ms 后自己摘掉，不留常驻 class */
  let flashTimer = 0;
  const flash = (i: number): void => {
    const t = tileOf(i);
    if (!t) return;
    t.classList.remove('flash');
    /* 读一次 offsetWidth 强制重排：同一格连点两次「聚焦」也要重新播一遍动画 */
    void t.offsetWidth;
    t.classList.add('flash');
    if (flashTimer) window.clearTimeout(flashTimer);
    flashTimer = window.setTimeout(() => {
      flashTimer = 0;
      t.classList.remove('flash');
    }, 900);
  };

  const paintThumb = (i: number, url: string): void => {
    const t = tileOf(i);
    if (!t) return;                      // 已经滚走了：缓存留着，下次直接命中
    let img = t.querySelector('img') as HTMLImageElement | null;
    if (!img) {
      img = document.createElement('img');
      img.decoding = 'async';
      img.draggable = false;
      t.insertBefore(img, t.firstChild);
    }
    if (img.src !== url) img.src = url;
  };

  const paintBad = (i: number): void => {
    const t = tileOf(i);
    if (t) t.classList.add('bad');
  };

  /* ---------------- 渲染 ---------------- */

  function render(): void {
    const viewH = scroll.clientHeight || 1;
    const top = Math.max(0, scroll.scrollTop);
    const first = Math.max(0, Math.floor((top - PAD) / STEP) - 1);
    const lastR = Math.min(totalRows - 1, Math.ceil((top + viewH - PAD) / STEP) + 1);

    mounted = [];
    rows.textContent = '';
    let mountedCount = 0;
    let rendered = 0;

    for (let r = first; r <= lastR; r++) {
      let el = rowPool[r - first];
      if (!el) {
        el = document.createElement('div');
        el.className = 'grow';
        el.style.height = `${TILE}px`;
        rowPool[r - first] = el;
      }
      el.style.top = `${PAD + r * STEP}px`;
      el.textContent = '';
      /* 行**先挂进父节点**，再往里填格子。
       *
       * 2026-12-04 用户报「网格里开关工作台，所有图都变白」就是这个顺序造成的：
       * enqueue() 命中缓存时会同步 paintThumb()，而它按 `[data-i]` 在 #gridRows 里找人；
       * 行还没 append，查询一律落空 → 全部静默跳过。首次打开时缓存是空的，
       * 缩略图是异步回来的（那时行早已挂上）所以没事；一旦带着热缓存重排
       * （relayout：开合左栏、拖窗口、改列数），就一张都画不出来。 */
      rows.appendChild(el);
      const from = r * cols;
      const to = Math.min(list.length, from + cols);
      for (let i = from; i < to; i++) {
        const f = list[i];
        const t = document.createElement('div');
        t.className = 'tile';
        t.dataset.i = String(i);
        const meta = tileMeta(f);
        /* 悬浮提示给全名 + 体积 + 时间：磁贴上的名字会被省略号截断，
           而「找那张上周拍的」靠的就是时间。 */
        t.title = `${f.name}\n${meta ? meta + '\n' : ''}${f.path}`;
        const nm = document.createElement('span');
        nm.className = 'nm';
        nm.textContent = f.name;
        t.appendChild(nm);
        /* 体积 · 日期（2026-12-04，P1-4）：磁贴原来只有文件名，
           找图只能靠回忆文件名；补上这两个线索，hover/选中时显示。 */
        if (meta) {
          const mt = document.createElement('span');
          mt.className = 'mt';
          mt.textContent = meta;
          t.appendChild(mt);
        }
        /* 工作台里清单跨多个文件夹时，必须标出「这张在哪」：
           同一批图可能叫 IMG_0001.jpg，分属「婚礼」「毕业照」两个目录，
           只给文件名的话用户选完才发现搬错了地方。 */
        if (multiFolder && f.folderName) {
          const fd = document.createElement('span');
          fd.className = 'fd';
          fd.textContent = f.folderName;
          t.appendChild(fd);
        }
        el.appendChild(t);
        rendered++;
        enqueue(i);
      }
      mounted.push({ row: r, el });
      mountedCount++;
    }

    paintSel();
    const visible = visibleCount();
    last = {
      ...(last || emptyStat()),
      tile: TILE,
      n: list.length, cols, rows: totalRows, rendered,
      rowsMounted: mountedCount,
      start: mounted.length ? first * cols : -1,
      end: mounted.length ? Math.min(list.length - 1, (lastR + 1) * cols - 1) : -1,
      scrollTop: Math.round(top), viewH: Math.round(viewH), visible,
      thumbs, thumbFail
    };
  }

  /** 磁贴角标文字：体积 · 月-日。没数据就返回空串（不占位）。 */
  function tileMeta(f: { size?: number; mtime?: number }): string {
    const parts: string[] = [];
    const b = Number(f.size) || 0;
    if (b > 0) parts.push(b >= 1048576 ? `${(b / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(b / 1024))}KB`);
    const t = Number(f.mtime) || 0;
    if (t > 0) {
      const d = new Date(t);
      const p = (v: number) => String(v).padStart(2, '0');
      parts.push(`${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`);
    }
    return parts.join(' · ');
  }

  /** 切磁贴尺寸。锚点用「当前第一可见行」而不是绝对像素：
   *  132→208 时 1px 滚动量对应的行号会变，按像素保留会让视野跳到别处。 */
  function setTile(px: number): void {
    let next: number = TILE_SIZES[0];
    for (const v of TILE_SIZES) {
      if (Math.abs(v - px) < Math.abs(next - px)) next = v;
    }
    if (next === TILE) return;
    const row0 = Math.max(0, (scroll.scrollTop - PAD) / STEP);
    TILE = next;
    STEP = TILE + GAP;
    /* CSS 里的磁贴边长与行间距读这两个变量（shell.css：`var(--tile, 132px)`）。
       不在这里写的话，JS 认为格子是 208px、CSS 还画 132px，框选范围与视觉错位。 */
    scroll.style.setProperty('--tile', `${TILE}px`);
    scroll.style.setProperty('--gap', `${GAP}px`);
    /* 行容器的像素高度是建 DOM 时内联写死的，尺寸一变就要整池重建；
       只改 CSS 变量的话，行间距变了而行高没变，磁贴会互相压住。 */
    rowPool.length = 0;
    mounted = [];
    rows.textContent = '';
    scroll.scrollTop = Math.max(0, row0 * STEP);
    layout();
    render();
    last = { ...(last || emptyStat()), tile: TILE };
  }

  const countRendered = (): number => rows.querySelectorAll('.tile').length;

  /** 真正在视口里的格子（overscan 不算）——首屏「图齐了没」要用这个数 */
  function visibleCount(): number {
    const viewH = scroll.clientHeight || 1;
    const top = scroll.scrollTop;
    let n = 0;
    for (const m of mounted) {
      const y = PAD + m.row * STEP;
      if (y + TILE <= top || y >= top + viewH) continue;
      n += m.el.querySelectorAll('.tile').length;
    }
    return n;
  }

  const emptyStat = (): GridStat => ({
    tile: TILE,
    open: false, dir: '', n: 0, total: 0, folders: 0, query: '',
    cols: 1, rows: 0, rendered: 0, rowsMounted: 0,
    start: -1, end: -1, scrollTop: 0, viewH: 0, visible: 0,
    layoutMs: 0, firstFrameMs: 0, thumb30Ms: null, thumbs: 0, thumbFail: 0,
    queue: 0, running: 0, started: 0, settled: 0, thumbTimeout: 0,
    cached: cache.size, cacheMax: CACHE_MAX
  });

  /* ---------------- 选择 ---------------- */

  const setSel = (next: SelState): SelState => {
    sel = next;
    paintSel();
    hooks?.onSelect?.(sel);
    return sel;
  };

  const step = (a: SelAction): SelState => setSel(selectionStep(sel, a, list.length));

  function paintSel(): void {
    const has = new Set(sel.set);
    for (const m of mounted) {
      for (const t of Array.from(m.el.querySelectorAll('.tile')) as HTMLElement[]) {
        const i = Number(t.dataset.i);
        t.classList.toggle('sel', has.has(i));
        t.classList.toggle('lead', sel.lead === i);
      }
    }
    paintCurrent();
  }

  /**
   * P1-04：标出「单张里正在看的那一张」。
   *
   * 这是**第四种态**（普通 / hover / 选中 / 正在看），必须和选中分得开 ——
   * 两者会同时存在：用户勾了 12 张，其中一张是他刚在单张里看的那张。
   * 所以选中用「蓝框 + 压暗 + 实心文件名条」，正在看用「左侧 2px 竖条 + 文件名染主色」。
   * 不用 ::before/::after —— 那两个伪元素已经被「损坏图」和「焦点虚线框」占了。
   */
  let curPath = '';
  function paintCurrent(): void {
    /* 同一条路径只点亮第一格（第 10 条的保险）：清单理论上已经被 library 的
       dedupeByPath 去过重，但只要还有一条重复路径进来（junction、大小写别名），
       用户就会看到「两张都在浏览中」—— 按第一格点亮，至少不会自相矛盾。 */
    let marked = false;
    for (const m of mounted) {
      for (const t of Array.from(m.el.querySelectorAll('.tile')) as HTMLElement[]) {
        const f = list[Number(t.dataset.i)];
        const hit = !!curPath && !!f && f.path === curPath && !marked;
        if (hit) marked = true;
        t.classList.toggle('cur', hit);
      }
    }
  }
  /** 由 main 在进出工作台 / 换图时喂进来。只存路径不存下标 —— 下标会随筛选变 */
  function setCurrent(p: string | null): void {
    const next = p || '';
    if (next === curPath) return;
    curPath = next;
    paintCurrent();
  }

  /* ---------------- 鼠标 ---------------- */

  /** 多选开关等效 Ctrl；真实按住 Ctrl/Meta 仍然照常生效 */
  const effectiveCtrl = (e: { ctrlKey?: boolean; metaKey?: boolean }): boolean =>
    !!e.ctrlKey || !!e.metaKey || multiOn;

  let dragAutoRaf = 0;
  const stopAutoScroll = (): void => {
    if (dragAutoRaf) { cancelAnimationFrame(dragAutoRaf); dragAutoRaf = 0; }
  };

  /** 按 down 里的内容锚点与最近一次指针位置重画框选框、重算选中项。
   *  滚轮滚动和自动下拉都走这里，所以页面动了以后框选框与选区跟着一起更新。 */
  const drawDrag = (): void => {
    if (!down || !down.moved) return;
    const r = scroll.getBoundingClientRect();
    const curX = down.cx - r.left;
    const curY = down.cy - r.top + scroll.scrollTop;
    const x0 = Math.min(down.sx, curX);
    const x1 = Math.max(down.sx, curX);
    const y0 = Math.min(down.sy, curY);
    const y1 = Math.max(down.sy, curY);
    marquee.hidden = false;
    marquee.style.left = `${x0}px`;
    marquee.style.top = `${y0}px`;
    marquee.style.width = `${x1 - x0}px`;
    marquee.style.height = `${y1 - y0}px`;
    /* 框选按**几何矩形**走（cellsInRect），不是按 DOM 节点、也不是索引区间：
       未渲染的行照样选中（S23），跨行时只选矩形真正碰到的格子（R54）。 */
    step({ kind: 'cells', ids: cellsInRect(x0, y0, x1, y1), ctrl: down.ctrl });
  };

  /** 框选拖到视口底部/顶部时自动滚动（R57 第 1 条）。
   *  指针停在底部边缘 44px 内开始加速，超出视口继续拖也不断；滚动后立即
   *  重算选区，因此跨屏框选能一路选中还没挂载的行。 */
  const autoScrollTick = (): void => {
    dragAutoRaf = 0;
    if (!down || !down.moved) return;
    const r = scroll.getBoundingClientRect();
    const y = down.cy;
    const edge = 44;
    let dy = 0;
    if (y > r.bottom - edge) {
      const f = Math.min(1, (y - (r.bottom - edge)) / edge);
      dy = Math.round(4 + f * 26);
      if (y > r.bottom) dy += Math.min(24, Math.round((y - r.bottom) * 0.5));
    } else if (y < r.top + edge) {
      const f = Math.min(1, ((r.top + edge) - y) / edge);
      dy = -Math.round(4 + f * 26);
      if (y < r.top) dy -= Math.min(24, Math.round((r.top - y) * 0.5));
    }
    if (!dy) return;
    const maxTop = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
    const next = Math.max(0, Math.min(maxTop, scroll.scrollTop + dy));
    /* 已经滚到顶/底：停下，不再空转 rAF；指针再移动时 onMove 会重新 arm。 */
    if (next === scroll.scrollTop) return;
    scroll.scrollTop = next;
    drawDrag();
    render();
    dragAutoRaf = requestAnimationFrame(autoScrollTick);
  };
  const armAutoScroll = (): void => {
    if (!dragAutoRaf) dragAutoRaf = requestAnimationFrame(autoScrollTick);
  };

  /** 拖框的起手。i = 按下那一下落在哪一格；-1 = 空白处。
   *  R54（用户第 4 条）：空白处也进同一套 down 状态 —— 用户要从空白往图片上拖框选
   *  （以前空白处直接 return，拖不出框；还会让浏览器起文字选区，见下面的 mousedown）。 */
  const indexAt = (clientX: number, clientY: number): number => {
    if (!list.length) return -1;
    const r = scroll.getBoundingClientRect();
    const x = clientX - r.left;
    const y = clientY - r.top + scroll.scrollTop - PAD;
    const row = Math.max(0, Math.min(totalRows - 1, Math.floor(y / STEP)));
    const col = Math.max(0, Math.min(cols - 1, Math.floor((x - PAD) / STEP)));
    return Math.min(list.length - 1, row * cols + col);
  };

  /**
   * 拖框矩形（网格**内容**坐标）几何上碰到的格子，升序索引。
   *
   * 为什么按几何算、不拿首末格换算成索引区间（旧做法）：
   *   · 从空白起手没有「首格」，旧做法只从图块上起手；
   *   · 跨行时矩形在每行各是一段，索引区间会把框外的行尾 / 下一行行首选进来
   *     （3 列网格里 2×2 的框 = {1,2,4,5}，索引区间会多出 3）。
   * 仍然不看 DOM：没渲染的行也照样算（S23 的同一条理由 —— 2000 张只渲染几行）。
   * 「擦到边/角就算碰到」：格子盒子与矩形有正面积相交（left < x1 && left+TILE > x0 …）。
   */
  const cellsInRect = (x0: number, y0: number, x1: number, y1: number): number[] => {
    const out: number[] = [];
    if (!list.length || cols < 1 || totalRows < 1) return out;
    const clampCol = (c: number): number => Math.max(0, Math.min(cols - 1, c));
    const clampRow = (r: number): number => Math.max(0, Math.min(totalRows - 1, r));
    /* 先按 STEP 粗筛行列范围，再逐个用格子盒子精判（落在行缝/列缝里的会被滤掉）；
       矩形拖出网格外时，首末行列先夹到 0 / 末行末列，不会越界。 */
    const c0 = clampCol(Math.floor((x0 - PAD) / STEP));
    const c1 = clampCol(Math.floor((x1 - PAD) / STEP));
    const r0 = clampRow(Math.floor((y0 - PAD) / STEP));
    const r1 = clampRow(Math.floor((y1 - PAD) / STEP));
    for (let r = r0; r <= r1; r++) {
      const top = PAD + r * STEP;
      if (!(top < y1 && top + TILE > y0)) continue;
      for (let c = c0; c <= c1; c++) {
        const left = PAD + c * STEP;
        if (!(left < x1 && left + TILE > x0)) continue;
        const idx = r * cols + c;
        if (idx < list.length) out.push(idx);
      }
    }
    return out;
  };

  const onDown = (e: PointerEvent): void => {
    if (e.button !== 0) return;
    const t = (e.target as HTMLElement).closest('.tile') as HTMLElement | null;
    const i = t ? Number(t.dataset.i) : -1;
    const r = scroll.getBoundingClientRect();
    /* R54（用户第 4 条）：
       · 空白处起手也进拖框流程（以前直接 return，从空白往图上拖什么都没有）。
       · 按下时**不动**选择：没拖开就在 onUp 里当单击清选择（R9 第 19 条的
         「空白左键 = 取消选择」保留）；拖开了就按矩形重算 —— 和资源管理器一致。
       · down 只记坐标，命中一律走几何（cellsInRect），拖到未渲染的行也算。
       R57 第 2 条：起手点以内容坐标保存（sx/sy），滚轮滚动时不会跟着内容漂。 */
    down = {
      i, x: e.clientX, y: e.clientY,
      cx: e.clientX, cy: e.clientY,
      sx: e.clientX - r.left,
      sy: e.clientY - r.top + scroll.scrollTop,
      moved: false,
      ctrl: effectiveCtrl(e),
      pointerId: e.pointerId
    };
    scroll.setPointerCapture(e.pointerId);
  };

  const onMove = (e: PointerEvent): void => {
    if (!down) return;
    down.cx = e.clientX;
    down.cy = e.clientY;
    if (!down.moved && Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y) < 4) return;
    down.moved = true;
    drawDrag();
    const r = scroll.getBoundingClientRect();
    if (e.clientY > r.bottom - 44 || e.clientY < r.top + 44) armAutoScroll();
    else stopAutoScroll();
  };

  const onUp = (e: PointerEvent): void => {
    if (!down) return;
    const d = down;
    down = null;
    stopAutoScroll();
    marquee.hidden = true;
    try { scroll.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }
    /* 没拖动 = 单击。Ctrl/Shift 语义交给模型，网格不自己判。
       空白处单击 = 清选择（R9：和资源管理器一致）。清选择挪到 onUp 而不是 onDown：
       按下时还没拖，就先清了的话，按住空白拖框（或 Ctrl 加选）永远拖不出来。 */
    if (!d.moved) {
      if (d.i < 0) { if (sel.set.length) step({ kind: 'clear' }); }
      else step({ kind: 'click', i: d.i, ctrl: effectiveCtrl(e), shift: e.shiftKey });
    }
  };

  /* 双击打开。为什么不能只认 e.target.closest('.tile')：
     onDown 对 scroll 做了 setPointerCapture（框选要用），指针被捕获之后
     Chromium 会把后续的 click / dblclick **重定向到捕获元素**（也就是 gridScroll）。
     于是真实双击的 e.target 是容器、closest('.tile') 直接 null ——
     用户双击缩略图什么都不会发生（只有第一下点选的选中效果）。
     2026-12-02 功能巡检用 CDP 真事件复现：pointerdown 的 target 是 IMG，
     dblclick 的 target 是 gridScroll，产品这条分支从来没被走到过。
     坐标兜底与 onDown 用同一个 indexAt，两处几何一致。 */
  const onDbl = (e: MouseEvent): void => {
    const t = (e.target as HTMLElement).closest('.tile') as HTMLElement | null;
    const i = t ? Number(t.dataset.i) : indexAt(e.clientX, e.clientY);
    if (!Number.isFinite(i) || i < 0 || !list[i]) return;
    hooks?.onOpen?.(i);
  };

  const onCtx = (e: MouseEvent): void => {
    const t = (e.target as HTMLElement).closest('.tile') as HTMLElement | null;
    /* 只有真的点在缩略图上才算「对这一张下手」。
       以前没有 tile 时会退到 indexAt(x,y) 猜一个下标 —— 空白处也会猜出最近那一格，
       于是右键永远走「文件菜单」（含删除到回收站），工作台自己的菜单（刷新/添加/
       全选）一次都出不来（P2-08 复核就是卡在这里）。 */
    const i = t ? Number(t.dataset.i) : -1;
    e.preventDefault();
    if (!Number.isFinite(i) || i < 0 || !list[i]) {
      hooks?.onContext?.(-1, e.clientX, e.clientY);
      return;
    }
    step({ kind: 'context', i });
    hooks?.onContext?.(i, e.clientX, e.clientY);
  };

  scroll.addEventListener('pointerdown', onDown);
  scroll.addEventListener('pointermove', onMove);
  scroll.addEventListener('pointerup', onUp);
  scroll.addEventListener('pointercancel', onUp);
  scroll.addEventListener('dblclick', onDbl);
  scroll.addEventListener('contextmenu', onCtx);
  /* R54（用户第 4 条）：左键按下不让浏览器起「文字选区 / 原生拖动选区」。
     以前只监听 pointerdown、空白处又直接 return —— 浏览器从空白处起了文字选区，
     一拖把工具栏按钮的文字也刷进去（用户图 3），再按在选区里拖还会变成原生「拖动选区」
     把框选顶掉（用户图 2 的禁止光标）。Chromium 里选区与原生拖拽都从 mousedown 的默认
     行为来，preventDefault 掉它即可（click / dblclick 照常派发）。 */
  scroll.addEventListener('mousedown', (e) => { if (e.button === 0) e.preventDefault(); });
  /* 兜底：别处已有选区时，拖进网格也不该起原生拖拽 */
  scroll.addEventListener('dragstart', (e) => { e.preventDefault(); });

  let scrollRaf = 0;
  scroll.addEventListener('scroll', () => {
    /* R57 第 2 条：拖动框选时滚页面（滚轮/自动下拉）也要按新 scrollTop 重算选区，
       不能等下一次 pointermove —— 否则停着不动时上方已框进来的内容会停在旧坐标。 */
    if (down && down.moved) drawDrag();
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      render();
    });
  }, { passive: true });

  /* ---------------- 对外 ---------------- */

  /**
   * 状态的**即时**合并：布局字段（cols/rows/firstFrame/layoutMs）是 open 时的快照，
   * 缩略图计数器、队列长度、挂载区间必须现读。
   * 之前整个对象都是 render() 的快照，于是缩略图明明已经铺满，
   * stat() 还报「成功 3 / 在途 3 / 队列 87」—— 门禁据此判 WARN，把好状态说成坏状态。
   */
  const stat = (): GridStat => {
    const base = last || emptyStat();
    return {
      ...base,
      open: list.length > 0, dir, n: list.length,
      total: raw.length, folders: countFolders(), query: tokens.join(' '),
      cols, rows: totalRows, rendered: countRendered(), rowsMounted: mounted.length,
      scrollTop: Math.round(scroll.scrollTop), viewH: Math.round(scroll.clientHeight || 0),
      visible: visibleCount(),
      thumbs, thumbFail, queue: queue.length, running, started, settled, thumbTimeout,
      cached: cache.size, cacheMax: CACHE_MAX,
      thumb30Ms: thumb30At === null ? null : Math.round(thumb30At)
    };
  };

  const close = (): void => {
    openGen++;
    stopAutoScroll();
    down = null;
    list = [];
    raw = [];
    /* 搜索词跟着清单一起清：close 之后再看网格（别处 open / 再进工作台）时，
       旧的关键词不该继续筛新清单 —— 输入框那边由 main 负责同步。 */
    tokens = [];
    dir = '';
    again = null;
    multiFolder = false;
    sel = emptySelection();
    rows.textContent = '';
    mounted = [];
    space.style.height = '0px';
    queue.length = 0;
    marquee.hidden = true;
    last = null;
  };

  async function open(nextDir: string): Promise<GridStat> {
    const gen = ++openGen;
    close();
    openGen = gen;
    dir = nextDir;
    const t0 = performance.now();
    openAt = t0;
    thumb30At = null;
    thumbs = 0;
    thumbFail = 0;
    started = 0;
    settled = 0;
    thumbTimeout = 0;
    cache.clear();
    queue.length = 0;

    if (!api.scanDir) return { ...emptyStat(), dir: nextDir, open: false, error: '壳没有 scanDir' };
    const r = await api.scanDir(nextDir).catch(() => null);
    if (gen !== openGen) return stat();            // 又被 open 了别的目录，这次作废
    if (!r || !Array.isArray(r.files) || !r.files.length) {
      last = { ...emptyStat(), dir: nextDir, layoutMs: Math.round(performance.now() - t0) };
      return { ...last, error: '目录里没有图片' };
    }

    list = r.files;
    raw = r.files;
    /* 单目录视图不继承工作台的搜索词：搜索是工作台操作条上的控件，
       从别处进了目录视图之后它还生效的话，用户会看到「明明有 300 张，只显示 2 张」。 */
    tokens = [];
    dir = r.dir || nextDir;
    scroll.scrollTop = 0;
    layout();
    render();
    const layoutMs = performance.now() - t0;
    await raf2();
    if (gen !== openGen) return stat();
    last = {
      ...(last || emptyStat()),
      n: list.length, cols, rows: totalRows, layoutMs: Math.round(layoutMs),
      firstFrameMs: Math.round(performance.now() - t0), dir
    };
    return stat();
  }

  /**
   * 工作台模式：清单来自调用方（一棵子树的全部图片，可能跨多个目录）。
   * 与 open() 的区别只有「清单从哪来」——排版、缩略图、选择、滚动全部同一套。
   */
  async function openList(nextFiles: GridFile[], label: string, more?: () => Promise<GridFile[]>): Promise<GridStat> {
    const gen = ++openGen;
    close();
    openGen = gen;
    dir = label;
    again = more || null;
    const t0 = performance.now();
    openAt = t0;
    thumb30At = null;
    thumbs = 0;
    thumbFail = 0;
    started = 0;
    settled = 0;
    thumbTimeout = 0;
    queue.length = 0;

    if (!nextFiles.length) {
      last = { ...emptyStat(), dir: label, layoutMs: Math.round(performance.now() - t0) };
      return { ...last, error: '这个文件夹里没有图片' };
    }

    list = nextFiles;
    raw = nextFiles;
    /* 换清单时把搜索词按新清单重筛一次：正常路径上 main 会先清空搜索，
       但「刷新/换节点」两条路都在调 openList，让它自己也守住这个不变量。 */
    applyFilter();
    /* 缩略图缓存**不清**：在「全部」与某个子文件夹之间来回点时，
       同一批图不该每切一次就重新解一遍（2000 张实测每轮 3s 起）。 */
    const seen = new Set<string>();
    for (const f of raw) if (f.folder || f.folderName) seen.add((f.folder || '').toLowerCase());
    multiFolder = seen.size > 1;

    scroll.scrollTop = 0;
    layout();
    render();
    const layoutMs = performance.now() - t0;
    await raf2();
    if (gen !== openGen) return stat();
    last = {
      ...(last || emptyStat()),
      n: list.length, cols, rows: totalRows, layoutMs: Math.round(layoutMs),
      firstFrameMs: Math.round(performance.now() - t0), dir
    };
    return stat();
  }

  /**
   * 外部增删改后刷新（F2 ⑥）—— 不重新 open，保住滚动位置和选择。
   *
   * 为什么不直接 `open(dir)`：open 会把 scrollTop 归零、清掉缩略图缓存。
   * 用户在资源管理器里删了一张图，网格「唰」地跳回顶部、所有缩略图重新闪一遍，
   * 体验上等于被踢了一脚 —— 这是旧壳「删一张就整页重建」的同一个毛病。
   *
   * 缩略图缓存键只有 path（主进程那份带 mtime，渲染层这份不带），所以
   * **内容变了的路径必须显式删缓存**，否则在外面覆盖一张同名图，网格还显示旧图。
   *
   * 选择按 **path** 重映射回索引：模型里只有索引（见 shared/selection.ts 的说明），
   * 增删之后的索引已经变了，直接沿用旧的 set 会选到隔壁那张。
   */
  async function refresh(opts: { changed?: string[]; selectPath?: string } = {}): Promise<GridStat> {
    /* 读 raw.length 而不是 list.length：搜索把结果筛成 0 张时，
       清单其实是有内容的，刷新必须照样能跑（否则「搜索无结果」这个状态一旦出现，
       ⟳ 就永远出不来了）。 */
    if ((!api.scanDir && !again) || !dir || !(raw.length || again)) return stat();
    const gen = openGen;
    const keepTop = scroll.scrollTop;
    const pathAt = (i: number | null) => (i != null && list[i] ? list[i].path : null);
    const keepSet = sel.set.map(pathAt).filter((p): p is string => !!p);
    const keepAnchor = pathAt(sel.anchor);
    const keepLead = pathAt(sel.lead);
    for (const p of opts.changed || []) cache.delete(p);

    /* 工作台清单没有目录可扫，重取走 again；普通目录仍走 scanDir。 */
    const r = again
      ? { files: await again().catch(() => [] as GridFile[]) }
      : await api.scanDir!(dir).catch(() => null);
    if (gen !== openGen) return stat();          // 期间被 open 了别的目录，这次作废
    if (!r || !Array.isArray(r.files)) return stat();
    if (!r.files.length) { close(); return stat(); }

    list = r.files;
    raw = r.files;
    /* 刷新不丢搜索词：用户在搜索结果里删掉一张，期望的是「结果少了一张」，
       而不是「整个库的图又都回来了」。
       选择按 path 重映射，path 在 raw 里找还是一样 —— 先用过滤后的清单建索引，
       没命中的项自然出局。 */
    applyFilter();
    const at = new Map<string, number>();
    list.forEach((f, i) => { if (!at.has(f.path)) at.set(f.path, i); });
    const set = keepSet.map((p) => at.get(p)).filter((i): i is number => i != null)
      .sort((a, b) => a - b);
    const lead = keepLead != null ? (at.get(keepLead) ?? null) : null;
    const anchor = keepAnchor != null ? (at.get(keepAnchor) ?? null) : null;
    /* 焦点项被外部删掉时，焦点落到仍存在的第一张选中项；整片选择都没了才清空。
       这条和模型的「set 为空 ⇔ anchor/lead 同为 null」不变量对齐。 */
    sel = set.length
      ? { anchor, lead: lead == null ? set[0] : lead, set }
      : emptySelection();
    /* 改名之后旧路径没了、新路径是新项 —— 不指定的话选择会整个掉光，
       用户改完名发现「刚改的那张不见了」，其实只是没选中。 */
    if (opts.selectPath && at.has(opts.selectPath)) {
      const i = at.get(opts.selectPath)!;
      sel = { anchor: i, lead: i, set: [i] };
    }

    layout();
    scroll.scrollTop = keepTop;
    render();
    hooks?.onSelect?.(sel);
    last = {
      ...(last || emptyStat()),
      n: list.length, cols, rows: totalRows, dir,
      firstFrameMs: 0, layoutMs: 0, thumb30Ms: null
    };
    return stat();
  }

  /**
   * 设置搜索词并重铺。空串 = 取消过滤。
   *
   * 三件必须一起做的事，少一件都会出错：
   * 1. **清选择**。选择模型里存的是下标（shared/selection.ts 刻意的设计），
   *    清单从 56 张筛成 3 张之后，同一个下标指向的是另一张图 —— 留着旧 set，
   *    接着按 Delete 删掉的就是两张没人选过的图。宁可让用户重选。
   * 2. **回到顶部**。搜索是在「找东西」，结果的第一屏就是他要看的；
   *    保留原来的 scrollTop（可能是第 40 行）会落在一片空白上。
   * 3. **重算高度**。space 的高度是 totalRows*STEP，不重算的话滚动条还按旧行数
   *    撑在那里，滚下去是一片空。
   */
  async function setQuery(q: string): Promise<GridStat> {
    const next = parseQuery(q);
    if (sameTokens(next, tokens)) return stat();
    tokens = next;
    applyFilter();
    sel = emptySelection();
    hooks?.onSelect?.(sel);
    scroll.scrollTop = 0;
    layout();
    render();
    last = { ...(last || emptyStat()), n: list.length, cols, rows: totalRows };
    return stat();
  }

  /**
   * 容器宽度变了：重算列数并重排。
   *
   * 为什么单独给一个入口：网格的列数只在 open 时算一次，之后窗口变窄、左栏工作台
   * 开合都不会触发它 —— 表现是「右边一片空白」或者「格子被裁掉半列」。
   * 窗口 resize 与左栏开合都走这里，保住滚动位置（用户正在看第 12 行）。
   */
  function relayout(): void {
    if (!list.length) return;
    const keep = scroll.scrollTop;
    layout();
    render();
    scroll.scrollTop = keep;
  }

  /** 竖向滚动到第 i 项：键盘走位时保证它落在视口里 */
  function scrollTo(i: number): void {
    if (!list.length) return;
    const row = Math.floor(i / cols);
    const top = PAD + row * STEP;
    const viewH = scroll.clientHeight || 1;
    if (top < scroll.scrollTop) scroll.scrollTop = Math.max(0, top - PAD);
    else if (top + TILE > scroll.scrollTop + viewH) scroll.scrollTop = top + TILE - viewH + PAD;
  }

  function handleKey(e: KeyboardEvent): boolean {
    if (!list.length) return false;
    const k = e.key;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (k === 'a' || k === 'A')) {
      e.preventDefault(); step({ kind: 'all' }); return true;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    if (k === 'Enter') {
      e.preventDefault();
      if (sel.lead != null) hooks?.onOpen?.(sel.lead);
      return true;
    }
    if (k === 'Escape') { e.preventDefault(); step({ kind: 'clear' }); return true; }
    const map: Record<string, SelKey> = {
      ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down', Home: 'Home', End: 'End'
    };
    const key = map[k];
    if (!key) return false;
    e.preventDefault();
    const next = step({ kind: 'key', key, shift: e.shiftKey, cols });
    if (next.lead != null) scrollTo(next.lead);
    return true;
  }

  return {
    open, openList, close, refresh, relayout, stat, scrollTo, flash, setTile, setQuery, setCurrent,
    setMultiSelect(on: boolean) { multiOn = !!on; },
    multiSelect: () => multiOn,
    query: () => tokens.join(' '),
    file: (i) => list[i] || null,
    all: () => list.slice(),
    /* ---- 工作台位置记忆（2026-12-05 R2 通用 6） ----
       只存内存、不落盘：关掉软件就忘（与通用 8「不记忆工作台」一致）。
       读写分开两个原语而不是一个 snapshot/restore：
       调用方要能在「清单还是同一份」时才摆回去，判断在 main 那边。 */
    scrollTop: () => Math.round(scroll.scrollTop),
    /** 直接摆到某个滚动位置。设完要 render 一次：网格是虚拟滚动的，
        只有 scroll 事件会触发重铺，而程序设 scrollTop 不保证同帧派发。 */
    setScrollTop(top: number) {
      scroll.scrollTop = Math.max(0, Math.round(top) || 0);
      render();
    },
    /** 摆回选择。越界的下标（换过目录、少了几张图）直接丢掉，不猜「最近的那张」——
        猜错比不选更糟：用户会以为自己刚才选的是另一张。 */
    restoreSel(s: { anchor: number; lead: number; set: number[] } | null): void {
      if (!s) return;
      const max = list.length - 1;
      const ok = (n: number): number => (Number.isFinite(n) && n >= 0 && n <= max ? n : -1);
      const set = Array.from(new Set((s.set || []).map(ok).filter((i) => i >= 0))).sort((a, b) => a - b);
      const lead = ok(s.lead);
      setSel({ anchor: ok(s.anchor), lead: lead >= 0 ? lead : (set.length ? set[set.length - 1] : -1), set });
    },
    selDom() {
      const out: number[] = [];
      for (const t of Array.from(rows.querySelectorAll('.tile.sel')) as HTMLElement[]) {
        out.push(Number(t.dataset.i));
      }
      return out.sort((a, b) => a - b);
    },
    sel: {
      state: () => ({ anchor: sel.anchor, lead: sel.lead, set: sel.set.slice() }),
      clear: () => setSel(emptySelection()),
      click: (i, mod) => step({ kind: 'click', i, ctrl: !!mod?.ctrl, shift: !!mod?.shift }),
      key: (k, mod) => {
        const next = step({ kind: 'key', key: k, shift: !!mod?.shift, cols: mod?.cols || cols });
        if (next.lead != null) scrollTo(next.lead);
        return next;
      },
      box: (from, to, mod) => step({ kind: 'box', from, to, ctrl: !!mod?.ctrl }),
      context: (i) => step({ kind: 'context', i }),
      all: () => step({ kind: 'all' }),
      invert: () => step({ kind: 'invert' })
    },
    handleKey
  };
}
