/* 动图播放器（P1-01）
 *
 * 为什么不用 `<img src="x.gif">` 让它自己动：那是浏览器的事，我们拿不到三样东西 ——
 *   ① 帧数（要显示「3/48」）；② 暂停在**当前这一帧**（换成静态图会跳回第一帧）；
 *   ③ 内存上限。原生解码的内存由 Chromium 管，一个 1080p 300 帧的 GIF
 *      按 300 × 1280×720×4 ≈ 1.1GB 全解，我们既量不到也拦不住。
 *
 * 分工（与 src/main/anim.cjs 一起看）：
 *   主进程  anim.cjs     解出 JPEG 帧数组（帧数 240 / 字节 24MB / 长边 1280 三重上限，
 *                        超了就等间隔抽帧，总时长不变），只回字节，不解码成位图。
 *   渲染层  本文件       把 JPEG 帧**按需**解成 ImageBitmap，只保留当前帧附近的一小窗。
 *
 * 为什么渲染层还要再设一道上限：主进程那 24MB 是 **JPEG 字节**，一张 1080p 帧解码后
 * 是 1280×720×4 = 3.7MB，240 帧全解就是 880MB —— 比原生还糟。所以这里只留一个滑动窗口：
 * 窗口大小按「64MB 预算 / 单帧字节」算，最少 4 帧、最多 12 帧。播放时向前预解 3 帧，
 * 停顿与否都不影响正确性：要显示的那一帧一定会在显示前解好。
 *
 * 播放口径（2026-12-01 用户拍板，见 docs/p1-01-anim-2026-12-01.md）：
 *   · 打开即自动播放（与浏览器、系统预览一致）
 *   · 循环遵循文件里的 loop 字段：loop=0 → 无限循环；loop=N → 播 N 遍后停在末帧
 *   · 进入编辑（裁剪/调色/扫描/抠图/旋转/拉平/透视/导出）就**停在首帧**并暂停：
 *     我们只对首帧做编辑与导出，让画面继续动会让人以为编辑的是当前那一帧
 */

export interface AnimInfoRes {
  ok: boolean;
  animated?: boolean;
  pages?: number;
  delay?: number[];
  loop?: number;
  w?: number;
  h?: number;
  fmt?: string;
  error?: string;
}

export interface AnimLoadRes extends AnimInfoRes {
  kept?: number;
  sampled?: boolean;
  slow?: boolean;
  totalBytes?: number;
  /** 帧的编码类型：带 alpha 的是 image/png，否则 image/jpeg */
  mime?: string;
  frames?: Uint8Array[];
  maxEdge?: number;
  ms?: number;
}

export interface AnimState {
  /** 当前这张是不是动图（false 时整块控件应当隐藏） */
  on: boolean;
  /** 整包解码还在路上：此时先显示首帧，不显示播放控件 */
  loading: boolean;
  playing: boolean;
  /** 当前帧下标（0 起）；对外的「3/48」= i+1 / n */
  i: number;
  /** 已解出的帧数（抽帧后）；等于 pages 时说明一帧没丢 */
  n: number;
  /** 文件里真实的帧数 */
  pages: number;
  sampled: boolean;
  loop: number;
  /** 已经播完几遍（loop>0 时用它判断该不该停） */
  loops: number;
  slow: boolean;
  bytes: number;
  error: string;
  w: number;
  h: number;
}

const EMPTY: AnimState = {
  on: false, loading: false, playing: false, i: 0, n: 0, pages: 0,
  sampled: false, loop: 0, loops: 0, slow: false, bytes: 0, error: '', w: 0, h: 0
};

/** 解码后位图的预算（字节）。窗口大小由它和单帧尺寸算出来 */
const DECODE_BUDGET = 64 * 1024 * 1024;
const WIN_MAX = 12;
const WIN_MIN = 4;
/** 播放时向前预解几帧。3 帧 ≈ 300ms 的余量，够盖住一次 GC 停顿 */
const AHEAD = 3;

export interface AnimPlayer {
  /** 打开新图时调用。非动图会在 info 之后静默返回，不留状态 */
  start(p: string): Promise<void>;
  /** 换图/关文档：释放全部位图与定时器 */
  dispose(): void;
  /** 播放/暂停（只在 armed 时有意义）。返回切换后的 playing */
  toggle(): boolean;
  /** 跳到第 i 帧（0 起）并暂停 */
  seek(i: number): void;
  /** 当前应当显示在画面上的位图；null = 让调用方走原来的 cur 路径 */
  current(): ImageBitmap | null;
  state(): AnimState;
  /** 留给驱动/门禁：强制重画一次（seek 之后不必等下一帧） */
  redraw(): void;
}

export interface AnimDeps {
  info(p: string): Promise<AnimInfoRes>;
  load(p: string, opts?: { maxEdge?: number }): Promise<AnimLoadRes>;
  /** 请求重画一帧 */
  draw(): void;
  /** 现在允许动图占据画面吗（浏览态 + 没有任何编辑面板） */
  live(): boolean;
  /** 目标显示尺寸（= 首帧位图的尺寸）。null 表示还没有图 */
  dims(): { w: number; h: number } | null;
  /** 状态变化（每次播放/暂停/换帧都会调，实现方自己做去重） */
  onState(s: AnimState): void;
}

export function createAnimPlayer(dep: AnimDeps): AnimPlayer {
  let st: AnimState = { ...EMPTY };
  /** 代数：dispose/start 都 +1，异步回来的结果对不上就丢弃 */
  let gen = 0;

  let blobs: Blob[] = [];
  let delay: number[] = [];
  let target = { w: 0, h: 0 };
  let needResize = false;
  let win = WIN_MIN;

  /** 已解好的位图。key 是帧下标 */
  const bmp = new Map<number, ImageBitmap>();
  /** 正在解的帧（同一帧不能解两次：预解和显示会同时要它） */
  const pending = new Map<number, Promise<ImageBitmap | null>>();

  let timer = 0;
  let shownBmp: ImageBitmap | null = null;

  const emit = (): void => { dep.onState({ ...st }); };

  function stopTimer(): void {
    if (timer) { clearTimeout(timer); timer = 0; }
  }

  function evict(keepAround: number): void {
    /* 淘汰「离当前帧最远」的，而不是最久没用的：环形播放里最久没用的恰好是
       下一圈最先要用的，按 LRU 淘汰会让每一帧都重新解码一遍。 */
    while (bmp.size > win) {
      let far = -1;
      let farD = -1;
      for (const k of bmp.keys()) {
        const d = Math.min(Math.abs(k - keepAround), st.n - Math.abs(k - keepAround));
        if (d > farD) { farD = d; far = k; }
      }
      if (far < 0) break;
      const b = bmp.get(far);
      bmp.delete(far);
      try { b?.close(); } catch { /* 已关过 */ }
    }
  }

  /** 取第 i 帧的位图；需要就现解（解好之前返回 null，不让 draw 里 await） */
  function frame(i: number): ImageBitmap | null {
    const hit = bmp.get(i);
    if (hit) return hit;
    if (!pending.has(i)) {
      const b = blobs[i];
      if (!b) return null;
      /* 代数必须**在发起这一刻**取下来。第一版比较的是模块级的 myGen（dispose 才更新），
         于是「上一张图还在解码、用户已经换到下一张」时，旧帧解完那一刻
         gen 与 myGen 都是新值、判断通过，旧位图被塞进新图的缓存，
         画面直接显示了上一张的内容（探针截图抓到：alpha3.webp 的位置上显示着 many300 的帧）。 */
      const myG = gen;
      const p = createImageBitmap(
        b,
        needResize
          ? { resizeWidth: target.w, resizeHeight: target.h, resizeQuality: 'medium' as const }
          : undefined
      ).then((bm) => {
        if (myG !== gen) { try { bm.close(); } catch { /* 忽略 */ } return null; }
        pending.delete(i);
        bmp.set(i, bm);
        evict(st.i);
        return bm;
      }, (e) => {
        pending.delete(i);
        if (myG !== gen) return null;
        st.error = `第 ${i + 1} 帧解不开：${String((e as Error)?.message || e)}`;
        emit();
        return null;
      });
      pending.set(i, p);
    }
    return null;
  }

  /** 预解 i 之后的 AHEAD 帧（不回绕过头，环形播放回绕处交给下一轮） */
  function prefetch(i: number): void {
    for (let k = 1; k <= AHEAD; k += 1) {
      const j = (i + k) % Math.max(1, st.n);
      if (!bmp.has(j) && !pending.has(j)) frame(j);
    }
  }

  function schedule(): void {
    stopTimer();
    if (!st.playing || !st.n) return;
    const d = Math.max(20, delay[st.i] || 100);
    timer = window.setTimeout(tick, d) as unknown as number;
  }

  function tick(): void {
    timer = 0;
    if (!st.playing || !st.n) return;
    /* 编辑面板打开时暂停推进（不销毁状态）：关掉面板继续播，而不是回到第一帧 */
    if (!dep.live()) { st.playing = false; emit(); return; }

    const last = st.i >= st.n - 1;
    if (last) {
      st.loops += 1;
      /* loop>0：播满 N 遍停末帧。loop=0 是 GIF 里最常见的「无限循环」 */
      if (st.loop > 0 && st.loops >= st.loop) {
        st.playing = false;
        emit();
        dep.draw();
        return;
      }
    }
    const next = last ? 0 : st.i + 1;
    const b = frame(next);
    if (!b) {
      /* 还没解好：这一帧先不推进，50ms 后再看。比「卡在上一帧干等解码 promise」
         好，因为 draw 是同步的，等 promise 会让整条计时链断掉。 */
      timer = window.setTimeout(tick, 50) as unknown as number;
      return;
    }
    st.i = next;
    shownBmp = b;
    prefetch(next);
    emit();
    dep.draw();
    schedule();
  }

  async function start(p: string): Promise<void> {
    dispose();
    const my = gen;
    if (!dep.info || !dep.load) return;

    let info: AnimInfoRes;
    try {
      info = await dep.info(p);
    } catch (e) {
      return; // 问不到元信息就当静图：不弹提示，不挡开图
    }
    if (my !== gen) return;
    if (!info || !info.ok || !info.animated || (info.pages || 1) < 2) return;

    st = {
      ...EMPTY, on: true, loading: true, pages: info.pages || 0, loop: Number(info.loop) || 0,
      w: info.w || 0, h: info.h || 0
    };
    emit();

    const d = dep.dims();
    target = d ? { w: d.w, h: d.h } : { w: info.w || 0, h: info.h || 0 };

    let res: AnimLoadRes;
    try {
      res = await dep.load(p, {});
    } catch (e) {
      if (my !== gen) return;
      st.loading = false;
      st.error = String((e as Error)?.message || e);
      emit();
      return;
    }
    if (my !== gen) return;
    if (!res || !res.ok || !res.frames || !res.frames.length) {
      st.loading = false;
      st.error = (res && res.error) || '解码失败';
      emit();
      return;
    }

    blobs = res.frames.map((u8) => new Blob([u8 as unknown as BlobPart],
      { type: res.mime === 'image/png' ? 'image/png' : 'image/jpeg' }));
    delay = Array.isArray(res.delay) ? res.delay.slice(0, blobs.length) : [];
    st.n = blobs.length;
    st.sampled = !!res.sampled;
    st.slow = !!res.slow;
    st.bytes = res.totalBytes || 0;
    st.pages = res.pages || st.pages;
    st.loop = Number.isFinite(res.loop as number) ? Number(res.loop) : st.loop;
    st.loading = false;
    st.i = 0;
    st.loops = 0;

    /* 单帧解码后的大小决定窗口：720p 是 3.7MB，能留 12 帧；4K 抽下来的 1280 长边也是
       1280×720 上限，所以窗口基本恒为 12。留这条算式是为了将来放宽 MAX_EDGE 时不炸。 */
    const px = Math.max(1, target.w * target.h * 4);
    win = Math.max(WIN_MIN, Math.min(WIN_MAX, Math.floor(DECODE_BUDGET / px)));

    /* 第一帧先解出来（显示要用），不需要 resize 时记下来，省掉后面每帧一次重采样 */
    const first = await (async () => {
      try {
        return await createImageBitmap(blobs[0]);
      } catch { return null; }
    })();
    if (my !== gen) { try { first?.close(); } catch { /* 忽略 */ } return; }
    if (!first) {
      st.error = '首帧解不开';
      emit();
      return;
    }
    needResize = !(first.width === target.w && first.height === target.h);
    if (needResize) {
      /* 尺寸对不上（首帧预览与动图解码的取整差 1px 就会让缩放比在帧间抖动）：
         统一按首帧位图尺寸重解一次，之后每一帧都走 resize 分支 */
      try { first.close(); } catch { /* 忽略 */ }
      const again = frame(0);
      if (!again) {
        /* frame() 只是发起解码，结果在 pending 里；这里等它 */
        await pending.get(0);
      }
    } else {
      bmp.set(0, first);
    }
    if (my !== gen) return;
    shownBmp = bmp.get(0) || null;

    /* 自动播放：只在浏览态。用户已经切进编辑面板时（极短的动图才会遇上）
       就不播，等回到浏览态时由 resume 逻辑接手 —— 现在没有 resume 钩子，
       所以这种情况下保持暂停，避免「打开就播但看不见」的白烧 CPU。 */
    st.playing = dep.live();
    emit();
    prefetch(0);
    dep.draw();
    if (st.playing) schedule();
  }

  function dispose(): void {
    gen += 1;
    stopTimer();
    for (const b of bmp.values()) { try { b.close(); } catch { /* 忽略 */ } }
    bmp.clear();
    pending.clear();
    blobs = [];
    delay = [];
    shownBmp = null;
    st = { ...EMPTY };
    emit();
  }

  return {
    start,
    dispose,
    toggle(): boolean {
      if (!st.on || !st.n) return false;
      if (st.playing) { st.playing = false; stopTimer(); emit(); return false; }
      /* 停在末帧且只播一遍的图：再点播放就从头来，否则按下去没有任何反应 */
      if (st.loop > 0 && st.loops >= st.loop && st.i >= st.n - 1) { st.i = 0; st.loops = 0; }
      st.playing = true;
      emit();
      const b = frame(st.i);
      if (b) shownBmp = b;
      dep.draw();
      schedule();
      return true;
    },
    seek(i: number): void {
      if (!st.on || !st.n) return;
      const k = Math.max(0, Math.min(st.n - 1, Math.round(i)));
      st.i = k;
      st.playing = false;
      stopTimer();
      const b = frame(k);
      if (b) shownBmp = b;
      emit();
      dep.draw();
    },
    current(): ImageBitmap | null {
      /* 编辑态一律回到首帧（cur）：动图只对第一帧做编辑与导出，
         让画面继续动会让人以为改的是当前这一帧 */
      if (!st.on || !st.n || !dep.live()) return null;
      /* 文档被换成另一张位图了（撤销、裁剪完成都会改 cur），而播放器手里还是旧的一组帧：
         尺寸对不上就不能再显示，否则会按新文档的缩放比去画旧帧 —— 画面先跳一下再变形。
         直接停掉，不用错误状态（用户没做错事，只是那张动图已经不在了）。 */
      const dd = dep.dims();
      if (dd && target.w && (dd.w !== target.w || dd.h !== target.h)) {
        stopTimer();
        st = { ...st, on: false, playing: false };
        emit();
        return null;
      }
      const b = bmp.get(st.i);
      return b || shownBmp;
    },
    state(): AnimState { return { ...st }; },
    redraw(): void { dep.draw(); }
  };
}
