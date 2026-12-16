/**
 * 选择模型 `{anchor, lead, set}`（F2 · 浏览全部）
 *
 * 为什么放在 shared、而不是 renderer/core：
 *   1. 它是纯逻辑，不该依赖 DOM。放在这里，`tools/g2-spec.js` 能直接用 node require
 *      （构建成 build/shared/selection.cjs），45 条验收不用起 Electron 就能判；
 *   2. renderer 与 spec import 同一份实现。否则「spec 测一套、产品跑另一套」，
 *      绿了也不代表用户点对了 —— F1 的手工 21 条就是这么漏掉的。
 *
 * 为什么模型里只有索引、没有路径：
 *   排序 / 过滤 / 外部增删之后，路径到位置的映射由调用方（网格）重算，
 *   模型只负责「区间、焦点、锚点」三件事。把路径塞进来，模型就得同时管
 *   「文件还在不在」「排序键变了没」，两件事混在一起必然错位（旧壳 B6 的成因）。
 *
 * 三个字段的语义（全模块唯一口径）：
 *   anchor = Shift 区间的固定端。为 null 表示「还没有锚点」，此时 Shift 动作退化为普通单击。
 *   lead   = 焦点（活动项）。键盘移动、Shift 扩选都从它出发。
 *   set    = 选中索引，**永远升序、去重**。所有动作返回的 set 都必须满足，spec 每条都查。
 *
 * 状态不变量（实现时不许破；spec 每条都查）：
 *   - set 为空 ⇔ anchor 与 lead 同为 null；
 *   - set 非空时 lead 一定不为 null，但**可以不在 set 里** ——
 *     Ctrl+单击取消当前焦点项之后就是「有焦点、没选中」，资源管理器也这样，
 *     硬要求 lead ∈ set 会把焦点框画没；
 *   - anchor 在 set 非空时也可以是 null（反选之后没有锚点），
 *     此时 Shift 动作退化为普通单击。
 */

export type SelState = {
  anchor: number | null;
  lead: number | null;
  set: number[];
};

export type SelKey = 'Left' | 'Right' | 'Up' | 'Down' | 'Home' | 'End';

export type SelAction =
  /** 单击。ctrl=Ctrl 按下，shift=Shift 按下（两者可同时） */
  | { kind: 'click'; i: number; ctrl?: boolean; shift?: boolean }
  /**
   * 键盘。cols=网格列数（Up/Down 的步长；列表态传 1）。
   * Home/End 定义为「首项 / 末项」（列表语义），不是「行首 / 行尾」——
   * 网格行首另有快捷键，F2 不做，别在这里猜。
   */
  | { kind: 'key'; key: SelKey; shift?: boolean; cols?: number }
  /** Ctrl+A */
  | { kind: 'all' }
  /** 反选 */
  | { kind: 'invert' }
  /** 点空白 / Esc */
  | { kind: 'clear' }
  /**
   * 框选：from/to 是**索引**（不是像素），由网格把矩形命中的首末格换算过来。
   * 用索引而不是 DOM 节点，是为了让「跨未渲染行」的框选天然成立 ——
   * 虚拟列表里没渲染的行没有 DOM，按节点算就会漏（spec S23 专判这条）。
   */
  | { kind: 'box'; from: number; to: number; ctrl?: boolean }
  /**
   * 框选（矩形）：ids = 拖框**几何上碰到的**格子索引（可任意、不必连续；网格按矩形算好）。
   * 为什么和 box 分开：box 是「索引区间 from..to」，只适合单行；跨行时矩形碰到的是一块
   * 行列矩形，换算成索引是每行一段、中间有空洞（3 列网格里 2×2 的框 = {1,2,4,5}，不是 1..5），
   * 硬用 box 会把框外的行尾 / 下一行行首选进来。R54 修工作台框选时加。
   * 语义：ctrl = 并集（同 box）；空 ids 不带 ctrl = 清空（拖出个空框 = 没选中），带 ctrl = 不变。
   */
  | { kind: 'cells'; ids: number[]; ctrl?: boolean }
  /** 右键落在第 i 项上 */
  | { kind: 'context'; i: number }
  /** 删除（用户删除 / 外部删除都走这条，调用方决定传哪些 id） */
  | { kind: 'remove'; ids: number[] }
  /**
   * 重排：order[旧索引] = 新索引。长度必须等于 n，否则原样返回
   * （长度不符是调用方的 bug，静默改选择只会把 bug 藏起来）。
   */
  | { kind: 'reorder'; order: number[] };

/**
 * 施加一个动作，返回**新状态**（不修改入参）。
 *
 * 逐条语义见 `docs/f2-spec-2026-11-29.md`，这里只写容易走偏的几条：
 *   - 无修饰单击已选中项（多选态）→ 收敛为单选该项（S02），不是「取消选中」；
 *   - 连续 Shift+单击每次都从 anchor 重算（S07），不是从上一次的 lead 累加 ——
 *     后者就是旧壳「Shift 扩选卡在第二张」的成因；
 *   - 越界索引（i<0 或 i>=n）原样返回（S20），不钳到首/末项。
 *     钳制会让「点了网格外的空白」变成「选中最后一张」，是更坏的意外。
 */
export function selectionStep(s: SelState, a: SelAction, n: number): SelState {
  const st = normalize(s, n);

  if (!a || typeof a !== 'object') return st;
  switch (a.kind) {
    case 'click': {
      const i = a.i;
      if (!inRange(i, n)) return st;      // 越界不钳制（见上）
      if (a.shift) {
        /* 每次都从 anchor 重算；anchor 为空时把当前点当锚点。
           ctrl+shift 是并集（资源管理器同行为），不加 ctrl 是替换。 */
        const anchor = st.anchor == null ? i : st.anchor;
        const r = span(anchor, i);
        return { anchor, lead: i, set: a.ctrl ? uniq([...st.set, ...r]) : r };
      }
      if (a.ctrl) {
        /* Ctrl+单击已选中项 = 取消它。取消后 set 可能空 → 全空；
           否则 anchor 保持（在 set 里就还在，不在也不动），lead 落到刚点的项。 */
        const set = st.set.includes(i) ? st.set.filter((x) => x !== i) : uniq([...st.set, i]);
        if (!set.length) return emptySelection();
        return { anchor: st.anchor == null ? i : st.anchor, lead: i, set };
      }
      /* 无修饰单击：无论点的是不是已选中项，都收敛成单选。
         「点已选中的一项 = 取消它」是旧壳的错法，多选状态下会让整片选择消失。 */
      return { anchor: i, lead: i, set: [i] };
    }

    case 'key': {
      if (n <= 0) return emptySelection();
      const cols = Math.max(1, a.cols || 1);
      const from = st.lead == null ? -1 : st.lead;
      let to: number;
      if (a.key === 'Left') to = from - 1;
      else if (a.key === 'Right') to = from + 1;
      else if (a.key === 'Up') to = from - cols;
      else if (a.key === 'Down') to = from + cols;
      else if (a.key === 'Home') to = 0;
      else if (a.key === 'End') to = n - 1;
      else return st;
      /* 键盘移动钳到边界（与单击越界不同：方向键走到头本来就该停住，
         而「点了网格外的空白」不该选中最后一张）。 */
      to = Math.max(0, Math.min(n - 1, to));
      if (!a.shift) return { anchor: to, lead: to, set: [to] };
      const anchor = st.anchor == null ? to : st.anchor;
      return { anchor, lead: to, set: span(anchor, to) };
    }

    case 'all':
      if (n <= 0) return emptySelection();
      return { anchor: 0, lead: n - 1, set: span(0, n - 1) };

    case 'invert': {
      /* 反选后没有锚点：给 anchor 一个值，下一次 Shift+单击就会从那个
         「凭空出现的锚点」拉区间，用户没点过任何一处，行为不可预测。
         lead 必须给（第一个新选中项），否则方向键不知道从哪走。 */
      const set = span(0, n - 1).filter((i) => !st.set.includes(i));
      return { anchor: null, lead: set.length ? set[0] : null, set };
    }

    case 'clear':
      return emptySelection();

    case 'box': {
      if (n <= 0) return emptySelection();
      /* from/to 是索引。钳制在这里是**必须**的：拖到网格外的空白时，
         首末格只会是 0 与 n-1，用户不可能拖出 -3 这种索引；
         真出现了只可能是坐标换算写错，钳住比丢掉整次框选更安全。 */
      const cf = Math.max(0, Math.min(n - 1, a.from));
      const ct = Math.max(0, Math.min(n - 1, a.to));
      const r = span(cf, ct);
      if (a.ctrl) return { anchor: st.anchor == null ? cf : st.anchor, lead: ct, set: uniq([...st.set, ...r]) };
      return { anchor: cf, lead: ct, set: r };
    }

    case 'cells': {
      if (n <= 0) return emptySelection();
      /* ids 由网格按矩形算好（几何命中）；这里只做清洗（越界丢掉、升序去重）。
         空框：不带 ctrl 时清空 —— 与「把框拖没了 = 没选中」一致；带 ctrl 时保持原样。 */
      const ids = uniq((Array.isArray(a.ids) ? a.ids : []).filter((i) => i < n));
      if (!ids.length) return a.ctrl ? st : emptySelection();
      if (a.ctrl) {
        return {
          anchor: st.anchor == null ? ids[0] : st.anchor,
          lead: ids[ids.length - 1],
          set: uniq([...st.set, ...ids])
        };
      }
      return { anchor: ids[0], lead: ids[ids.length - 1], set: ids };
    }

    case 'context': {
      const i = a.i;
      if (!inRange(i, n)) return st;
      /* 右键落在已选中项上：多选不塌陷（塌陷会让「批量删除」变成「删一张」）。
         落在未选中项上：收敛为单选它，菜单动作就有了明确对象。 */
      if (st.set.includes(i)) return st;
      return { anchor: i, lead: i, set: [i] };
    }

    case 'remove': {
      const ids = new Set(a.ids || []);
      const set = st.set.filter((i) => !ids.has(i));
      if (!set.length) return emptySelection();
      /* 焦点被删掉时往后找第一个仍在的；后面没有了往前找。
         不这么做，删掉第 3 张后 lead 指向一个已不存在的位置，方向键会跳到别处。 */
      let lead = st.lead;
      if (lead == null || ids.has(lead)) {
        const from = lead == null ? -1 : lead;
        const after = set.find((i) => i > from);
        const before = set.filter((i) => i < from);
        lead = after != null ? after : (before.length ? before[before.length - 1] : set[set.length - 1]);
      }
      let anchor = st.anchor;
      if (anchor != null && ids.has(anchor)) anchor = lead;
      return { anchor, lead, set };
    }

    case 'reorder': {
      const order = a.order;
      /* 长度不符是调用方的 bug。静默改选择只会把 bug 藏起来，所以原样返回。 */
      if (!Array.isArray(order) || order.length !== n) return st;
      const map = (i: number | null): number | null => {
        if (i == null) return null;
        const v = order[i];
        return Number.isInteger(v) ? v : null;
      };
      const set = uniq(st.set.map(map).filter((x): x is number => x != null && x < n));
      if (!set.length) return emptySelection();
      let anchor = map(st.anchor);
      const lead0 = map(st.lead);
      const lead = lead0 == null || !set.includes(lead0) ? set[set.length - 1] : lead0;
      if (anchor == null || !set.includes(anchor)) anchor = lead;
      return { anchor, lead, set };
    }

    default:
      return st;
  }
}

/* ---------------- 内部工具 ---------------- */

const inRange = (i: number, n: number): boolean => Number.isInteger(i) && i >= 0 && i < n;

/** 升序、去重、只留 [0,n) 内的整数 —— 所有动作的 set 都过这一道 */
function uniq(xs: number[]): number[] {
  const out: number[] = [];
  for (const x of xs) if (Number.isInteger(x) && x >= 0 && !out.includes(x)) out.push(x);
  return out.sort((p, q) => p - q);
}

/** 含两端的闭区间（Shift 区间、Ctrl+A、框选都用它） */
function span(a: number, b: number): number[] {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const out: number[] = [];
  for (let i = lo; i <= hi; i++) out.push(i);
  return out;
}

/** 入参清洗：set 越界项丢掉、排序去重；set 空则 anchor/lead 归 null（不变量） */
function normalize(s: SelState | null | undefined, n: number): SelState {
  const set = uniq(((s && s.set) || []).filter((i) => i < n));
  if (!set.length) return emptySelection();
  const anchor = s && Number.isInteger(s.anchor) && (s.anchor as number) >= 0 && (s.anchor as number) < n
    ? (s.anchor as number) : null;
  const lead = s && Number.isInteger(s.lead) && (s.lead as number) >= 0 && (s.lead as number) < n
    ? (s.lead as number) : null;
  return { anchor, lead: lead == null ? set[set.length - 1] : lead, set };
}

/** 空状态。别用字面量 `{anchor:null,lead:null,set:[]}` 散落各处，避免某一处漏字段 */
export function emptySelection(): SelState {
  return { anchor: null, lead: null, set: [] };
}
