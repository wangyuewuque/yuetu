/* 自定义光标形状（设计尺寸 28，2× 超采样出图）
 *
 * 为什么需要这个文件：系统光标在 Windows 深色主题下是「白底黑线」，放到深灰画布上
 * 几乎看不见；`crosshair` 的热点还在箭头尖、不在交叉点，用户对准一条 1px 线点击会偏 3px。
 * 这里按物理像素画成 PNG，热点写死，形状自己定。
 *
 * 描边策略（2026-12-08 按用户反馈改过一版）：
 *   原来是「4.2px 30% 黑 halo + 1.4px 纯黑轮廓」，用户说"太黑、笨重"。现在压到
 *   「3.0px 13% 黑 halo + 1.0px 88% 黑轮廓」，视觉重量降一半，白底黑底都还分得清。
 *   不要再往上加粗：白填充 + 1px 深轮廓本身就是双色可读的，粗 halo 只是让它变脏。
 *
 * 尺寸：设计 28，canvas 56（2× 超采样）。150%/200% 缩放下不会糊；Chromium 上限 128。
 *
 * 可辨识度是硬指标，不是审美问题：
 *  - 「框外十字」和「裁剪十字」必须长得不一样，否则用户分不清「我在画框」还是「我在框里」；
 *  - 手柄的方向必须**沿对角线**，不能是水平三角硬凑 —— 缩到 28px 时方向感全靠三角的朝向；
 *  - 手和拳必须一眼分开，因为这是「能拖 / 正在拖」的唯一提示。
 */

const PX = 28;      /* 设计坐标系：所有绘制坐标都按这个写 */

/* ===== 总开关 =====
   置 true：**一律用系统原生光标**。形状、画布尺寸、热点、是否跟随系统辅助功能里
   设置的指针大小，全部交给 Windows —— 用户感知到的就是"这就是系统鼠标"。
   下面那一整套 canvas 自绘（26 个形状、32×32 画布、1px 描边、LW 线宽补偿）全部
   不进渲染路径，只是留着，改回 false 就恢复。

   `DRAW` 表里每一项的 fb 字段本身就是"最接近的系统光标"，走系统模式时直接用它。 */
const USE_SYSTEM = true;

const OUT = 40;     /* 画布尺寸 = Windows 系统光标标准（仅 USE_SYSTEM=false 时生效） */
const BODY = 26;    /* 图形本体尺寸（不含四周留白） */
const C = PX / 2;
const HOT = 20;     /* 画布中心，正好画布中心 */

/* 20px 级画布上画 1px 线，缩放后亚像素会把线打断成虚线。LW 反过来放大线宽，
   让缩小之后正好落回 1 个物理像素 —— 这是 osu/PS 那类小尺寸光标的标准做法。 */
let LW = 1;

type Draw = (g: CanvasRenderingContext2D) => void;

const cache = new Map<string, string>();

/** 三层描边：极淡 halo → 白填充 → 细深轮廓。halo 只负责在杂乱背景上分离轮廓 */
function paint(g: CanvasRenderingContext2D, p: Path2D, fill: string | null = '#fff'): void {
  g.lineJoin = 'round';
  g.lineCap = 'round';
  g.strokeStyle = 'rgba(0,0,0,.13)';
  g.lineWidth = (3.0) * LW;
  g.stroke(p);
  if (fill) {
    g.fillStyle = fill;
    g.fill(p);
  }
  g.strokeStyle = 'rgba(0,0,0,.88)';
  g.lineWidth = (1.0) * LW;
  g.stroke(p);
}

/** 联合轮廓：多个形状先铺一层深色偏移剪影，再整体填白。
 *  内部交叠处被白色盖住，只留下真正的外轮廓，不会在指根/掌根出现黑缝。 */
function paintUnion(g: CanvasRenderingContext2D, ps: Path2D[], fill = '#fff'): void {
  g.lineJoin = 'round';
  g.lineCap = 'round';
  const r = 0.65 * LW;
  g.fillStyle = 'rgba(0,0,0,.80)';
  for (let i = 0; i < 8; i += 1) {
    const a = (i * Math.PI) / 4;
    g.save();
    g.translate(Math.cos(a) * r, Math.sin(a) * r);
    for (const p of ps) g.fill(p);
    g.restore();
  }
  g.fillStyle = fill;
  for (const p of ps) g.fill(p);
}

/** 线形描边（十字、手指这些没有填充的笔画） */
function stroke3(g: CanvasRenderingContext2D, p: Path2D, w = 1.9): void {
  g.lineJoin = 'round';
  g.lineCap = 'round';
  g.strokeStyle = 'rgba(0,0,0,.13)';
  g.lineWidth = (w + 1.2) * LW;
  g.stroke(p);
  g.strokeStyle = '#fff';
  g.lineWidth = (w) * LW;
  g.stroke(p);
  g.strokeStyle = 'rgba(0,0,0,.88)';
  g.lineWidth = (Math.max(0.8, w - 0.85)) * LW;
  g.stroke(p);
}

/** 三角箭头：尖端在 (x,y)，`ang` 是**指向**（0=右，-π/2=上） */
function headAt(g: CanvasRenderingContext2D, x: number, y: number, ang: number, len = 4.9, half = 3.0): void {
  const c = Math.cos(ang);
  const s = Math.sin(ang);
  const bx = x - c * len;
  const by = y - s * len;
  const px = -s * half;
  const py = c * half;
  const p = new Path2D();
  p.moveTo(x, y);
  p.lineTo(bx + px, by + py);
  p.lineTo(bx - px, by - py);
  p.closePath();
  paint(g, p);
}

/** 粗线（三层描边） */
function line(g: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number, w = 1.9): void {
  const p = new Path2D();
  p.moveTo(x1, y1);
  p.lineTo(x2, y2);
  g.lineJoin = 'round';
  g.lineCap = 'round';
  g.strokeStyle = 'rgba(0,0,0,.13)';
  g.lineWidth = (w + 1.5) * LW;
  g.stroke(p);
  g.strokeStyle = '#fff';
  g.lineWidth = (w) * LW;
  g.stroke(p);
  g.strokeStyle = 'rgba(0,0,0,.88)';
  g.lineWidth = (Math.max(0.8, w - 0.85)) * LW;
  g.stroke(p);
}

function make(name: string, draw: Draw, fb: string, hx = HOT, hy = HOT): string {
  const hit = cache.get(name);
  if (hit) return hit;
  let css = fb;
  try {
    const c = document.createElement('canvas');
    /* 画布 = 系统标准 32×32；图形本体 21px 居中绘制 —— 见 OUT / BODY 注释 */
    c.width = OUT;
    c.height = OUT;
    const g = c.getContext('2d');
    if (g) {
      const k = BODY / PX;
      LW = 1 / k;
      const pad = (OUT - BODY) / 2;
      g.translate(pad, pad);
      g.scale(k, k);
      draw(g);
      css = `url("${c.toDataURL('image/png')}") ${hx} ${hy}, ${fb}`;
    }
  } catch {
    /* 画不出来就用系统兜底，别让一个光标把整个面板搞崩 */
  }
  cache.set(name, css);
  return css;
}

/* ---------------- 十字 ---------------- */

/** 通用细十字：**短臂 + 中心留空**，不贯穿画布。
 *  这是 Photoshop 十字准星的画法 —— 臂短才不会盖住落点周围的内容，也显得轻。 */
function drawCross(g: CanvasRenderingContext2D): void {
  const p = new Path2D();
  const gap = 2.7;
  const arm = 6.6;
  p.moveTo(C, C - gap - arm); p.lineTo(C, C - gap);
  p.moveTo(C, C + gap); p.lineTo(C, C + gap + arm);
  p.moveTo(C - gap - arm, C); p.lineTo(C - gap, C);
  p.moveTo(C + gap, C); p.lineTo(C + gap + arm, C);
  stroke3(g, p, 1.6);
}

/** 带中心点的短臂十字（标注用）：那个点就是落点，用户不用猜 */
function drawCrossDot(g: CanvasRenderingContext2D): void {
  const p = new Path2D();
  const gap = 2.9;
  const arm = 6.2;
  p.moveTo(C, C - gap - arm); p.lineTo(C, C - gap);
  p.moveTo(C, C + gap); p.lineTo(C, C + gap + arm);
  p.moveTo(C - gap - arm, C); p.lineTo(C - gap, C);
  p.moveTo(C + gap, C); p.lineTo(C + gap + arm, C);
  stroke3(g, p, 1.5);
  const dot = new Path2D();
  dot.arc(C, C, 1.5, 0, Math.PI * 2);
  paint(g, dot);
}

/** 画新裁剪框：短臂十字 + 四角小括号。
 *  和纯十字**必须**有区别 —— 一个是「我在取点」，一个是「我要画一个框」。 */
function drawCropNew(g: CanvasRenderingContext2D): void {
  const p = new Path2D();
  const gap = 2.9;
  const arm = 5.6;
  p.moveTo(C, C - gap - arm); p.lineTo(C, C - gap);
  p.moveTo(C, C + gap); p.lineTo(C, C + gap + arm);
  p.moveTo(C - gap - arm, C); p.lineTo(C - gap, C);
  p.moveTo(C + gap, C); p.lineTo(C + gap + arm, C);
  stroke3(g, p, 1.4);

  /* 右下角的剪刀（2026-12-12 用户第 9 条）：两片刀刃 + 两个指环。 */
  const q = new Path2D();
  q.arc(18.4, 23.0, 2.0, 0, Math.PI * 2);
  q.arc(22.6, 25.0, 2.0, 0, Math.PI * 2);
  q.moveTo(19.7, 21.6); q.lineTo(25.8, 16.0);
  q.moveTo(21.2, 23.4); q.lineTo(26.2, 18.2);
  stroke3(g, q, 1.3);
}

/* ---------------- 单轴 / 对角 / 四向 ---------------- */

function drawNS(g: CanvasRenderingContext2D): void {
  line(g, C, 7.8, C, PX - 7.8, 1.9);
  headAt(g, C, 2.8, -Math.PI / 2);
  headAt(g, C, PX - 2.8, Math.PI / 2);
}

function drawEW(g: CanvasRenderingContext2D): void {
  line(g, 7.8, C, PX - 7.8, C, 1.9);
  headAt(g, 2.8, C, Math.PI);
  headAt(g, PX - 2.8, C, 0);
}

/** 对角：三角**沿 45° 摆**，不是水平三角硬凑 —— 方向感全靠这个 */
function drawDiag(g: CanvasRenderingContext2D, ang: number): void {
  const d = 8.4;
  const ux = Math.cos(ang);
  const uy = Math.sin(ang);
  line(g, C - ux * d, C - uy * d, C + ux * d, C + uy * d, 1.9);
  headAt(g, C - ux * (d + 1.2), C - uy * (d + 1.2), ang + Math.PI);
  headAt(g, C + ux * (d + 1.2), C + uy * (d + 1.2), ang);
}

/** 四向移动：四臂拉长到边，中心一个**实心小方块**。
 *  不要画圆环 —— 环会让整体变成"靶心/星形"，用户看不出这是"抓着画面拖"。 */
function drawMove(g: CanvasRenderingContext2D): void {
  line(g, C, 8.8, C, PX - 8.8, 1.9);
  line(g, 8.8, C, PX - 8.8, C, 1.9);
  headAt(g, C, 2.6, -Math.PI / 2);
  headAt(g, C, PX - 2.6, Math.PI / 2);
  headAt(g, 2.6, C, Math.PI);
  headAt(g, PX - 2.6, C, 0);
  const dot = new Path2D();
  dot.rect(C - 1.4, C - 1.4, 2.8, 2.8);
  paint(g, dot);
}

/* ---------------- 旋转 ---------------- */

/** 旋转柄：开口弧 + 沿切线的箭头。`live` 时弧转成强调蓝 */
function drawRotate(g: CanvasRenderingContext2D, live: boolean): void {
  const r = 8.0;
  const a0 = -Math.PI * 0.94;
  const a1 = Math.PI * 0.58;
  const p = new Path2D();
  p.arc(C, C, r, a0, a1, false);
  g.lineJoin = 'round';
  g.lineCap = 'round';
  g.strokeStyle = 'rgba(0,0,0,.13)';
  g.lineWidth = (3.4) * LW;
  g.stroke(p);
  g.strokeStyle = live ? '#4A8CFF' : '#fff';
  g.lineWidth = (2.0) * LW;
  g.stroke(p);
  g.strokeStyle = 'rgba(0,0,0,.88)';
  g.lineWidth = (0.95) * LW;
  g.stroke(p);

  const hx = C + Math.cos(a0) * r;
  const hy = C + Math.sin(a0) * r;
  headAt(g, hx + 1.4, hy - 1.0, a0 + Math.PI / 2, 1.4, 3.8);
}

/** 旋转柄：准心 + 右下角一枚小旋转环。
 *  和裁剪/抠图工具同一套「十字 + 右下角工具符号」语言；
 *  原来系统模式直接回 grab，用户看到的是一只手，不是旋转。 */
function drawCrossRotate(g: CanvasRenderingContext2D, live: boolean): void {
  drawCrossDot(g);
  g.save();
  g.translate(22.2, 22.2);
  g.scale(0.62, 0.62);
  g.translate(-C, -C);
  drawRotate(g, live);
  g.restore();
}

/* ---------------- 边界 ---------------- */

/** 拖到图片外沿：横向双向 + 内侧红色短齿（预告「到头了」） */
function drawBound(g: CanvasRenderingContext2D): void {
  line(g, 7.8, C, PX - 7.8, C, 1.9);
  headAt(g, 2.8, C, Math.PI);
  headAt(g, PX - 2.8, C, 0);
  const p = new Path2D();
  for (let i = 0; i < 3; i += 1) {
    p.moveTo(5.8, 7.8 + i * 2.3);
    p.lineTo(8.8, 7.8 + i * 2.3);
  }
  g.lineCap = 'round';
  g.strokeStyle = '#E5484D';
  g.lineWidth = (1.5) * LW;
  g.stroke(p);
}

/* ---------------- 平移手 ---------------- */

/** 张开的手：参考 Windows 的“抓手”，但手指是**有宽度的白色柱状体**，
 *  不是四条黑线。每根手指单独描边（白填充 + 1px 深轮廓），画完手指后再盖掌心，
 *  指根被掌心压住，不会出现“手指被切断”的白缝；四指长短/高低略错开才像手，
 *  等长等距会变成梳子。 */
function drawHand(g: CanvasRenderingContext2D): void {
  const shapes: Path2D[] = [];
  /* 四指长短错开，指根伸进掌心；联合轮廓避免掌根出现横向黑缝。 */
  const fingers: Array<[number, number, number]> = [
    [7.8, 5.2, 4.0],
    [12.2, 2.8, 4.3],
    [16.6, 4.2, 4.1],
    [20.7, 7.6, 3.7],
  ];
  for (const [x, top, w] of fingers) {
    const p = new Path2D();
    p.roundRect(x - w / 2, top, w, 18.2 - top, w / 2);
    shapes.push(p);
  }

  /* 掌心：上缘承接指根，左右略收，下缘收成手腕。 */
  const palm = new Path2D();
  palm.moveTo(4.8, 16.6);
  palm.bezierCurveTo(4.5, 14.4, 6.4, 13.5, 8.1, 14.2);
  palm.bezierCurveTo(10.0, 13.2, 11.4, 13.2, 12.9, 14.1);
  palm.bezierCurveTo(14.7, 13.2, 16.1, 13.2, 17.6, 14.1);
  palm.bezierCurveTo(19.6, 13.2, 21.4, 13.7, 22.4, 15.3);
  palm.bezierCurveTo(23.6, 17.6, 23.4, 20.0, 22.2, 21.7);
  palm.bezierCurveTo(20.8, 23.6, 18.6, 24.4, 16.0, 24.4);
  palm.bezierCurveTo(12.4, 24.4, 9.2, 23.6, 7.4, 21.8);
  palm.bezierCurveTo(5.8, 20.3, 4.9, 18.4, 4.8, 16.6);
  shapes.push(palm);

  /* 拇指：明确向左上翘，而不是贴在掌侧的小圆点。 */
  const tb = new Path2D();
  tb.roundRect(-2.1, -3.3, 4.2, 6.6, 2.1);
  const th = new Path2D();
  th.addPath(tb, new DOMMatrix().translate(5.6, 17.4).rotate(-48));
  shapes.push(th);

  paintUnion(g, shapes);
}

/* ---------------- 切图箭头 ---------------- */

/** 左右切图：双线 chevron，和媒体播放器的「上一张/下一张」同一套语言 */
function drawChevron(g: CanvasRenderingContext2D, dir: 'l' | 'r'): void {
  const p = new Path2D();
  if (dir === 'l') {
    p.moveTo(19.4, 4.4);
    p.lineTo(8.2, C);
    p.lineTo(19.4, PX - 4.4);
  } else {
    p.moveTo(PX - 19.4, 4.4);
    p.lineTo(PX - 8.2, C);
    p.lineTo(PX - 19.4, PX - 4.4);
  }
  stroke3(g, p, 2.4);
}

/* ---------------- 标注：8 个工具的右下角小记号 ---------------- */

/** 右下角 8×8 的工具记号（约十字臂长的一半，用户能一眼认出当前工具）。
 *  2026-12-12 第4条：原来只有 5.4，缩到 28px 系统光标后只剩 4px，
 *  用户反馈「看不清、调整笔刷大小后像只剩一个十字」。现在放大到 8.8，并整体外移。 */
function drawAnnotGlyph(g: CanvasRenderingContext2D, kind: string): void {
  const bx = 18.4;
  const by = 18.4;
  const S = 8.8;
  const p = new Path2D();
  if (kind === 'rect') p.rect(bx, by + 1.6, S, S - 3.2);
  else if (kind === 'ellipse') p.ellipse(bx + S / 2, by + S / 2, S / 2, S / 2 - 1.0, 0, 0, Math.PI * 2);
  else if (kind === 'line') { p.moveTo(bx, by + S); p.lineTo(bx + S, by + 1.2); }
  else if (kind === 'arrow') {
    p.moveTo(bx, by + S); p.lineTo(bx + S, by + 1.2);
    p.moveTo(bx + S, by + 1.2); p.lineTo(bx + 3.0, by + 2.0);
    p.moveTo(bx + S, by + 1.2); p.lineTo(bx + 7.8, by + 6.4);
  } else if (kind === 'pen') {
    p.moveTo(bx, by + 7.0); p.lineTo(bx + 6.8, by + 1.2); p.lineTo(bx + S, by + 2.6); p.lineTo(bx + 2.0, by + S);
  } else if (kind === 'text') {
    p.moveTo(bx + 0.8, by + 1.4); p.lineTo(bx + S, by + 1.4);
    p.moveTo(bx + S / 2, by + 1.4); p.lineTo(bx + S / 2, by + S);
  } else if (kind === 'mosaic') {
    p.rect(bx, by + 1.0, 3.6, 3.6); p.rect(bx + 5.2, by + 4.2, 3.6, 3.6);
  } else if (kind === 'highlight') {
    p.moveTo(bx, by + 7.8); p.lineTo(bx + S, by + 1.8);
    p.moveTo(bx, by + 4.2); p.lineTo(bx + 3.8, by + 1.2);
  } else {
    p.rect(bx, by + 1.0, S, S - 1.4);
  }
  stroke3(g, p, 1.45);
  if (kind === 'mosaic') {
    const f = new Path2D();
    f.rect(bx, by + 1.0, 3.6, 3.6);
    f.rect(bx + 5.2, by + 4.2, 3.6, 3.6);
    paint(g, f);
  }
}

/** 标注光标：带中心点的十字 + 右下角工具记号 */
export function annotCursor(kind: string): string {
  /* 文字工具用系统 I 形光标（2026-12-12 用户第 9 条：文字除外）。 */
  if (kind === 'text') return 'text';
  /* 强制自绘：用户第 9 条要求编辑工具统一「十字 + 右下角符号」，
     即使系统光标总开关为 true 也不能退回原生 crosshair。 */
  return make(`an:${kind}`, (g) => {
    drawCrossDot(g);
    drawAnnotGlyph(g, kind);
  }, 'crosshair');
}

/* ---------------- 抠图：4 个工具的整枚形状 ---------------- */

/** 笔刷：细十字 + 中心小圆（圆 = 笔头，十字 = 准心） */
function drawBrush(g: CanvasRenderingContext2D): void {
  /* 笔刷符号（只画右下角那枚小图，十字由 matteCursor 统一加）：
     斜柄 + 金属箍 + 刷毛，缩到 0.34 后仍能看出是刷子。 */
  g.save();
  g.translate(C, C);
  g.rotate(-0.7);
  const handle = new Path2D();
  handle.moveTo(-1.2, 11);
  handle.lineTo(-1.2, -2.5);
  handle.lineTo(1.2, -2.5);
  handle.lineTo(1.2, 11);
  paint(g, handle, null);
  const ferrule = new Path2D();
  ferrule.rect(-2.2, -5.5, 4.4, 3.2);
  paint(g, ferrule, null);
  const bristles = new Path2D();
  bristles.moveTo(-3.2, -2.3);
  bristles.lineTo(3.2, -2.3);
  bristles.lineTo(2.2, 4.4);
  bristles.lineTo(-2.2, 4.4);
  bristles.closePath();
  paint(g, bristles, null);
  g.restore();
}

/** 擦除：一个圈 + 一道斜杠（国际通用） */
function drawErase(g: CanvasRenderingContext2D): void {
  /* 橡皮符号：斜放的圆角块 + 一条分色线。不做「禁止」圆圈斜杠。 */
  g.save();
  g.translate(C, C);
  g.rotate(-0.65);
  const body = new Path2D();
  body.roundRect(-6.4, -4.2, 12.8, 8.4, 2.2);
  paint(g, body, null);
  g.strokeStyle = '#22252c';
  g.lineWidth = 1.2;
  g.beginPath();
  g.moveTo(-6.4, 0.6);
  g.lineTo(6.4, 0.6);
  g.stroke();
  g.restore();
}

/** 魔棒：四角星（8 个顶点，长短交替） */
function drawWand(g: CanvasRenderingContext2D): void {
  const p = new Path2D();
  const R = 9.6;
  const r = 2.6;
  for (let i = 0; i < 8; i += 1) {
    const a = -Math.PI / 2 + (i * Math.PI) / 4;
    const rad = i % 2 ? r : R;
    const x = C + Math.cos(a) * rad;
    const y = C + Math.sin(a) * rad;
    if (i === 0) p.moveTo(x, y); else p.lineTo(x, y);
  }
  p.closePath();
  paint(g, p);
}

/** 套索：一个斜椭圆 + 一截甩出来的绳头 */
function drawLasso(g: CanvasRenderingContext2D): void {
  const p = new Path2D();
  p.ellipse(C, C - 1.6, 7.8, 5.6, -0.45, 0, Math.PI * 2);
  stroke3(g, p, 1.9);
  line(g, C - 5.8, C + 4.8, C - 8.0, C + 9.8, 1.7);
}

/** 抠图光标：整枚形状，不再叠十字（笔刷除外） */
export function matteCursor(kind: string): string {
  /* 抠图同样强制自绘（用户第 9 条）。 */
  const draw = kind === 'brush' ? drawBrush
    : kind === 'erase' ? drawErase
      : kind === 'wand' ? drawWand
        : drawLasso;
  /* 2026-12-12 用户第 9 条：抠图也要「十字 + 右下角工具符号」，不再整枚大图标。
     笔刷/橡皮/魔棒/套索缩到右下角，中心仍是准心。
     第 4 条：0.52 太小（缩到 28px 只剩 4px），放大到 0.66 并外移到 22.2；
     刷子最高点约 29.5、最右约 29.5，仍在 40px 画布内，不会裁掉。 */
  return make(`mt:${kind}`, (g) => {
    drawCrossDot(g);
    g.save();
    g.translate(22.2, 22.2);
    g.scale(0.66, 0.66);
    g.translate(-C, -C);
    draw(g);
    g.restore();
  }, 'crosshair');
}

/** 把笔刷圈直接画进系统光标图里。
 *
 *  why：`#brushRing` 是页面里的一层 DOM，系统十字准心由 Windows 画；两层之间
 *  至少差一个合成帧，快速移动时圈会明显落后（用户 2026-12-12 两张截图）。
 *  `pointerrawupdate` 在本机 Electron 43 / Chromium 150 并不存在（已实测
 *  `'onpointerrawupdate' in window === false`），所以只能把圈和准心放进同一张
 *  cursor 图，让 Windows 一起画，才能做到零层间延迟。
 *
 *  限制：Chromium 自定义光标图上限 128×128 CSS；这里按半径生成 100–128 的方图
 *  （半径 48 → 100，半径 62 → 128），圈外留 2px 给 1px 描边 + 黑晕。半径 >62 时
 *  返回 null，由调用方继续用 DOM 圈。本机 125% 缩放下 128px 图实测 Windows 给出
 *  160×160 的 cursor bitmap，说明 128 CSS 上限是按 DIP 算的，不是按物理像素。
 */
const ringCursorCache = new Map<string, string>();
export function matteRingCursor(kind: string, radius: number): string | null {
  if (kind !== 'brush' && kind !== 'erase') return null;
  if (!(radius > 0) || radius > 62) return null;
  /* 128 CSS px 在 150% 缩放下是 192 物理像素；本机只在 125%（160 物理）实测过，
     更高缩放没有把握，直接退回 DOM 圈，别让 cursor 被静默丢弃、圈反而消失。 */
  if (typeof devicePixelRatio === 'number' && devicePixelRatio > 1.25) return null;
  const key = `mtRing:${kind}:${radius}`;
  const hit = ringCursorCache.get(key);
  if (hit) return hit;
  try {
    const size = Math.max(100, Math.min(128, Math.ceil(radius * 2 + 4)));
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const g = c.getContext('2d');
    if (!g) return null;
    const cx = size / 2;
    const cy = size / 2;
    const ring = new Path2D();
    ring.arc(cx, cy, radius, 0, Math.PI * 2);
    g.lineJoin = 'round';
    /* 与 #brushRing 的 CSS 同序：外黑晕 → 彩色 1px → 内黑细线 */
    g.strokeStyle = 'rgba(0,0,0,.55)';
    g.lineWidth = 2.0;
    g.stroke(ring);
    g.strokeStyle = kind === 'erase' ? 'rgba(255,120,120,.95)' : 'rgba(255,255,255,.95)';
    g.lineWidth = 1.0;
    g.stroke(ring);
    g.strokeStyle = 'rgba(0,0,0,.35)';
    g.lineWidth = 0.7;
    g.stroke(ring);

    const k = BODY / PX;
    const oldLW = LW;
    LW = 1 / k;
    g.save();
    g.translate(cx, cy);
    g.scale(k, k);
    g.translate(-C, -C);
    drawCrossDot(g);
    g.save();
    g.translate(22.2, 22.2);
    g.scale(0.66, 0.66);
    g.translate(-C, -C);
    (kind === 'brush' ? drawBrush : drawErase)(g);
    g.restore();
    g.restore();
    LW = oldLW;

    const css = `url("${c.toDataURL('image/png')}") ${cx} ${cy}, crosshair`;
    ringCursorCache.set(key, css);
    return css;
  } catch {
    return null;
  }
}

/* ---------------- 对外 ---------------- */

export type CurName =
  | 'cropNew' | 'cropMove' | 'cropRot' | 'cropRotLive' | 'cropBound'
  | 'cross'
  | 'ns' | 'ew' | 'nwse' | 'nesw'
  | 'pan' | 'panning'
  | 'prev' | 'next';

const DRAW: Record<CurName, { fb: string; d: Draw; hx?: number; hy?: number }> = {
  cropNew: { fb: 'crosshair', d: drawCropNew },
  cropMove: { fb: 'move', d: drawMove },
  cropRot: { fb: 'grab', d: (g) => drawCrossRotate(g, false) },
  cropRotLive: { fb: 'crosshair', d: (g) => drawCrossRotate(g, true) },
  cropBound: { fb: 'ew-resize', d: drawBound },
  cross: { fb: 'crosshair', d: drawCross },
  ns: { fb: 'ns-resize', d: drawNS },
  ew: { fb: 'ew-resize', d: drawEW },
  nwse: { fb: 'nwse-resize', d: (g) => drawDiag(g, Math.PI / 4) },
  nesw: { fb: 'nesw-resize', d: (g) => drawDiag(g, -Math.PI / 4) },
  /* 手形的热点取**掌心**，不是画布中心 —— 拖动画布时"抓住的那一点"就是掌心，
     放在上方会让人觉得图比鼠标偏下。14/13 是掌心在 21px 输出里的位置。 */
  pan: { fb: 'grab', d: drawHand, hx: 20, hy: 21 },
  panning: { fb: 'grab', d: drawHand, hx: 20, hy: 21 },
  prev: { fb: 'pointer', d: (g) => drawChevron(g, 'l') },
  next: { fb: 'pointer', d: (g) => drawChevron(g, 'r') }
};

/** 取一条可以直接赋给 `cursor` 的 CSS 值。同名只画一次。 */
export function cur(name: CurName): string {
  const it = DRAW[name];
  if (!it) return 'default';
  /* 系统模式：直接用表里的 fb —— 但裁剪新框（十字+剪刀）和旋转柄（十字+旋转）
     必须自绘，否则原生只有 crosshair / grab，用户认不出工具。 */
  if (USE_SYSTEM && name !== 'cropNew' && name !== 'cropRot' && name !== 'cropRotLive') return it.fb;
  return make(name, it.d, it.fb, it.hx ?? HOT, it.hy ?? HOT);
}

/** 强制自绘的手形（不受 USE_SYSTEM 影响）。
 *  系统模式下其他光标仍用原生，只有“抓手/正在抓”两枚用手绘图 ——
 *  原生 grab 在深色画布上偏扁，用户明确要求换掉。 */
export function handCursor(_closed: boolean): string {
  /* 全软件不再出现握拳。closed 参数保留只为兼容旧调用点，
     实际始终返回张开手；点按/拖动时手形不变。 */
  return make('hand:open', drawHand, 'grab', 20, 21);
}

/** 把两条手形变量写到 :root。CSS 里 #stage 用 var(--cur-pan, grab)。
 *  必须在任何画布交互之前调用；重复调用只是覆盖同值，代价可忽略。 */
export function installHandCursor(): void {
  const root = document.documentElement;
  root.style.setProperty('--cur-pan', handCursor(false));
  root.style.setProperty('--cur-panning', handCursor(true));
}

/** 把常用的几条写进 :root 变量，供 CSS 直接引用（#stage 那种不经过 JS 的地方） */
export function installCursorVars(): void {
  const root = document.documentElement;
  root.style.setProperty('--cur-pan', cur('pan'));
  root.style.setProperty('--cur-panning', cur('panning'));
  root.style.setProperty('--cur-prev', cur('prev'));
  root.style.setProperty('--cur-next', cur('next'));
  /* 两条十字必须分开：cropnew 带四角括号（画框），cross 是纯十字（取点/吸管） */
  root.style.setProperty('--cur-cropnew', cur('cropNew'));
  root.style.setProperty('--cur-cross', cur('cross'));
}
