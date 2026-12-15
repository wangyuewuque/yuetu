/* 编辑内容恢复（`.pvrecover`）的纯函数部分 —— 编码、校验、门控
 *
 * 方案 679 行的口径：「编辑中每 3 分钟写 `.pvrecover`，启动提示恢复」。
 * 这个文件只做**不碰 Electron、不碰磁盘**的那部分，好让判据能在 node 里直接跑，
 * 也让变异测试能拿它做实验（改一个字符看判据抓不抓得住）。
 *
 * 三条必须解释清楚的决定：
 *
 * 1. **遇到认不出的 op 就整份拒绝，不许「跳过这一条继续恢复」。**
 *    缺一步的图看起来很正常 —— 用户会以为「恢复好了」，然后在缺了一步的图上继续
 *    编辑、导出、覆盖源文件。而「恢复不了」这个消息是可以说出口的。
 *    这条与「日志宁可少记也不要记错」是同一个取舍：不确定的时候不要装作确定。
 *
 * 2. **蒙版用 base64 存，且解码后必须与 w*h 严格相等。**
 *    截断的蒙版不会报错，只会让抠图边缘变成一条竖线 —— 那种错用户很难描述，
 *    我们也很难复现。长度不符就整份拒绝，理由同上。
 *
 * 3. **只保留最新一份，文件名不带时间戳。**
 *    恢复的语义是「刚才那一次」，不是「历史上的第 N 次」。留多份会变成
 *    「让用户挑一个」—— 而用户没有能力判断哪一份更像他记得的那张图。
 *    写盘走 tmp + rename（与 settings 同一条路）：崩在写盘中间时，
 *    宁可保留上一次的快照，也不要留半个 JSON。
 */
'use strict';

/** 快照格式版本。改了字段含义就 +1；读到不认识的版本一律拒绝，不猜。 */
const VERSION = 1;

/** 单份快照的体积上限。24MP 的抠图蒙版（编辑分辨率 ≤2400 长边）base64 后约 6MB，
 *  32 步几何 op 是几 KB —— 24MB 给足了余量，同时挡住「把整张图 base64 进去」这类事故。 */
const MAX_BYTES = 24 * 1024 * 1024;

/** 几何 op 条数上限。一次会话里超过 200 步「裁→转→再裁」已经超出正常使用，
 *  更像是链被重复 push 了（那才是真 bug）。 */
const MAX_OPS = 200;

const GEO_KINDS = ['rotate', 'crop', 'persp'];
/* 裁剪形状的白名单。恢复时**不能**直接信 op.shape：这个文件是崩溃后从磁盘读回来的，
   内容可能来自上个版本或半截写入。形状 / 顶点不认识就当作没有（矩形），
   宁可少一个圆角，也不要让一次恢复把整张图导成空白。
   2026-12-05：界面上的形状只剩 自定义(rect) / 圆 / 椭圆，三角与五角菱形已撤掉；
   旧版本留下的快照里若还带着那两个 id，落到这里就按矩形恢复（宁可少一个圆角）。 */
const CROP_SHAPES = ['rect', 'circle', 'ellipse'];
const okPoly = (v) => Array.isArray(v) && v.length >= 3 && v.length <= 64
  && v.every((p) => Array.isArray(p) && p.length === 2
    && Number.isFinite(p[0]) && Number.isFinite(p[1])
    && p[0] >= -0.001 && p[0] <= 1.001 && p[1] >= -0.001 && p[1] <= 1.001);
const TOOL_KEYS = ['tone', 'scan', 'scene', 'matte'];

function fileName() { return '.pvrecover'; }

/** 快照文件的绝对路径。放 dataDir 而不是 userData：
 *  便携模式（exe 同级有 data\）下，U 盘换一台机器也该读到自己的那份。 */
function snapshotPath(dataDir, path_) {
  return path_.join(String(dataDir), fileName());
}

/** Uint8ClampedArray/Buffer → base64。
 *  分块转换：String.fromCharCode.apply 一次吃 400 万参数会栈溢出（实测 4.3MB 蒙版就是这么炸的）。 */
function toB64(u8) {
  const chunk = 0x8000;
  let s = '';
  for (let i = 0; i < u8.length; i += chunk) {
    s += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + chunk, u8.length)));
  }
  return Buffer.from(s, 'binary').toString('base64');
}

/** base64 → Uint8ClampedArray。**长度由调用方按 w*h 核对**，这里只负责解码。 */
function fromB64(b64) {
  const buf = Buffer.from(String(b64 || ''), 'base64');
  return new Uint8ClampedArray(buf.buffer, buf.byteOffset, buf.byteLength);
}

function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

/**
 * 校验并规范化一份快照。返回 `{ ok, snap?, why? }`。
 *
 * 为什么是「规范化」而不只是「校验」：解码出来的对象要原样再交给渲染层去重放，
 * 中间任何一次 `undefined` 都会在重放时变成 NaN 坐标（画布上什么都不显示，
 * 用户只会说「恢复之后图没了」）。所以这里把每个字段的类型都定死。
 */
function check(raw) {
  const bad = (why) => ({ ok: false, why });
  if (!isObj(raw)) return bad('快照不是一个对象');
  if (Number(raw.v) !== VERSION) return bad(`快照版本 ${raw.v} 与本程序（${VERSION}）不符`);
  if (typeof raw.src !== 'string' || !raw.src) return bad('快照没有源文件路径');
  if (!Number.isFinite(Number(raw.docW)) || !Number.isFinite(Number(raw.docH))) return bad('快照没有文档尺寸');
  if (Number(raw.docW) <= 0 || Number(raw.docH) <= 0) return bad('快照的文档尺寸不合法');
  if (!Array.isArray(raw.geo)) return bad('快照缺少几何链');
  if (raw.geo.length > MAX_OPS) return bad(`几何链 ${raw.geo.length} 步，超过上限 ${MAX_OPS}`);

  const geo = [];
  for (let i = 0; i < raw.geo.length; i++) {
    const op = raw.geo[i];
    if (!isObj(op) || GEO_KINDS.indexOf(op.kind) < 0) {
      /* 不跳过：缺一步的图看起来正常，用户会当成恢复成功（见文件头第 1 条） */
      return bad(`第 ${i + 1} 步几何操作不认识（${isObj(op) ? op.kind : typeof op}）`);
    }
    if (!isObj(op.out) || !(op.out.w > 0) || !(op.out.h > 0)) return bad(`第 ${i + 1} 步几何操作没有结果尺寸`);
    if (op.kind === 'crop') {
      const r = op.rect;
      if (!isObj(r) || !(r.w > 0) || !(r.h > 0) || !Number.isFinite(r.x) || !Number.isFinite(r.y)) {
        return bad(`第 ${i + 1} 步裁剪没有合法的区域`);
      }
      const shape = CROP_SHAPES.indexOf(op.shape) >= 0 ? op.shape : undefined;
      const poly = okPoly(op.poly) ? op.poly.map((p) => [Number(p[0]), Number(p[1])]) : undefined;
      geo.push({
        kind: 'crop', rect: { x: r.x, y: r.y, w: r.w, h: r.h }, out: { w: op.out.w, h: op.out.h },
        ...(shape ? { shape } : {}),
        ...(poly ? { poly } : {})
      });
    } else if (op.kind === 'rotate') {
      if (!Number.isFinite(Number(op.angle))) return bad(`第 ${i + 1} 步旋转没有角度`);
      const mirror = op.mirror === 'h' || op.mirror === 'v' ? op.mirror : null;
      /* mode/ratio/bg 不在 DocOp 里（导出用不到它们，导出只认 rect），
         但**恢复要用**：重放旋转要重新走一遍 renderToCanvas，而它按 mode/ratio 决定裁边。
         只记 rect 的话，恢复时只能靠「反推哪个 mode 能算出这个 rect」—— 那是一次猜测。 */
      geo.push({
        kind: 'rotate', angle: Number(op.angle), mirror,
        rect: isObj(op.rect) ? { x: Number(op.rect.x), y: Number(op.rect.y), w: Number(op.rect.w), h: Number(op.rect.h) } : null,
        out: { w: op.out.w, h: op.out.h },
        mode: op.mode === 'inset' || op.mode === 'ratio' ? op.mode : 'out',
        ratio: Number.isFinite(Number(op.ratio)) && op.ratio !== null && op.ratio !== undefined ? Number(op.ratio) : null,
        bg: typeof op.bg === 'string' ? op.bg : '#fff'
      });
    } else {
      const m = Array.isArray(op.m) ? op.m.map(Number) : null;
      if (!m || m.length !== 9 || m.some((x) => !Number.isFinite(x))) return bad(`第 ${i + 1} 步透视没有合法矩阵`);
      const quad = Array.isArray(op.quad) ? op.quad.map((p) => ({ x: Number(p && p.x), y: Number(p && p.y) })) : [];
      if (quad.length !== 4 || quad.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) {
        return bad(`第 ${i + 1} 步透视没有合法四角`);
      }
      geo.push({ kind: 'persp', quad, m, out: { w: op.out.w, h: op.out.h } });
    }
  }

  const tool = isObj(raw.tool) ? raw.tool : {};
  const out = {
    v: VERSION,
    at: Number(raw.at) || 0,
    src: raw.src,
    docW: Number(raw.docW),
    docH: Number(raw.docH),
    geo,
    tool: {}
  };

  if (isObj(tool.tone)) out.tool.tone = { ...tool.tone };
  if (isObj(tool.scan)) out.tool.scan = { ...tool.scan };
  /* 待烘的旋转（F10 之后它只是状态，不进 docOps）。
     不认它就会漏掉「转了角度还没烘」这一段 —— 用户视角那是最大的一块编辑。 */
  if (isObj(tool.rotate)) {
    const rt = tool.rotate;
    if (!Number.isFinite(Number(rt.angle))) return bad('旋转状态没有角度');
    out.tool.rotate = {
      angle: Number(rt.angle),
      mirror: rt.mirror === 'h' || rt.mirror === 'v' || rt.mirror === 'hv' ? rt.mirror : 'none',
      mode: rt.mode === 'inset' || rt.mode === 'ratio' ? rt.mode : 'out',
      ratio: Number.isFinite(Number(rt.ratio)) && rt.ratio !== null && rt.ratio !== undefined ? Number(rt.ratio) : null,
      bg: typeof rt.bg === 'string' ? rt.bg : 'transparent'
    };
  }
  if (Array.isArray(tool.scene)) {
    /* 场景只认对象数组：每个图元必须有 id 与 kind（重放要按 id 续号） */
    const scene = tool.scene.filter((it) => isObj(it) && it.id && it.kind);
    if (scene.length !== tool.scene.length) return bad('标注场景里有认不出的图元');
    out.tool.scene = scene;
  }
  if (isObj(tool.matte)) {
    const mt = tool.matte;
    const mw = Number(mt.w); const mh = Number(mt.h);
    if (!(mw > 0) || !(mh > 0)) return bad('抠图蒙版没有尺寸');
    /* 两种来源：渲染层给的是字节数组（IPC 直接传，省一次 base64），
       从盘上读的是 b64 文本。两个都接，免得「写」和「读」走两套校验。 */
    let data;
    if (mt.data && typeof mt.data.length === 'number') {
      data = mt.data instanceof Uint8ClampedArray ? mt.data : new Uint8ClampedArray(mt.data.buffer || mt.data, mt.data.byteOffset || 0, mt.data.length);
    } else {
      data = fromB64(mt.b64);
    }
    if (data.length !== mw * mh) {
      return bad(`抠图蒙版长度 ${data.length} 与 ${mw}×${mh}=${mw * mh} 不符（文件可能写了一半）`);
    }
    out.tool.matte = {
      w: mw, h: mh, data,
      p: { feather: Number(mt.p && mt.p.feather) || 0, bg: (mt.p && mt.p.bg) || { kind: 'transparent' } }
    };
  }

  /* 空的快照没有恢复价值：只有源文件路径、没有任何编辑，恢复出来就是「重新打开一次」 */
  const has = geo.length > 0
    || !!out.tool.tone || !!out.tool.scan || !!out.tool.matte || !!out.tool.rotate
    || (out.tool.scene && out.tool.scene.length > 0);
  if (!has) return bad('快照里没有任何编辑内容');

  return { ok: true, snap: out };
}

/** 打包成落盘文本。还原不了的快照不写（写下去只会让下次启动白提示一次）。 */
function pack(snap) {
  const r = check(snap);
  if (!r.ok) return { ok: false, why: r.why };
  const s = r.snap;
  const wire = {
    v: VERSION,
    at: s.at,
    src: s.src,
    docW: s.docW,
    docH: s.docH,
    geo: s.geo,
    tool: {
      tone: s.tool.tone || null,
      scan: s.tool.scan || null,
      rotate: s.tool.rotate || null,
      scene: s.tool.scene || null,
      matte: s.tool.matte
        ? { w: s.tool.matte.w, h: s.tool.matte.h, p: s.tool.matte.p, b64: toB64(s.tool.matte.data) }
        : null
    }
  };
  const text = JSON.stringify(wire);
  if (text.length > MAX_BYTES) return { ok: false, why: `快照 ${text.length} 字节，超过上限 ${MAX_BYTES}` };
  return { ok: true, text };
}

/** 从落盘文本还原。任何一步不对都是「恢复不了」，不是「尽量恢复」。 */
function unpack(text) {
  if (typeof text !== 'string' || !text) return { ok: false, why: '快照文件是空的' };
  if (text.length > MAX_BYTES) return { ok: false, why: `快照 ${text.length} 字节，超过上限` };
  let raw;
  try { raw = JSON.parse(text); } catch (e) { return { ok: false, why: '快照不是合法 JSON（可能写了一半）' }; }
  return check(raw);
}

module.exports = {
  VERSION, MAX_BYTES, MAX_OPS, GEO_KINDS, TOOL_KEYS,
  fileName, snapshotPath, toB64, fromB64, check, pack, unpack
};
