/* GL 透视预览：一次 draw call 把「源四边形」变成「正矩形」
 *
 * 为什么必须 GPU：预览位图长边 1800（约 2.2MP），JS 逐像素双线性在这里是 40–50ms/帧
 * （实测见 tools/persp-bench.js：17.7MP 400ms，线性外推 2.2MP ≈ 50ms），拖动只能 20fps。
 * GPU 上同一件事 1–3ms。旧壳就是用 2D 的 drawImage 做仿射 + JS 补透视，拖动时掉帧。
 *
 * 单 pass 的关键技巧（写在这里免得后人「优化」掉）：
 *   透视纹理映射**不能**只给四个顶点传 uv —— GPU 的 varying 插值是按 gl_Position.w
 *   做透视校正的，四个顶点 w 都是 1 时，插值就是平面仿射，源四边形是梯形时中间会鼓出来。
 *   正确做法是把 uv 用**齐次三分量** (s, t, q) 传，q 是投影分母；因为 s/t/q 都是 (x,y) 的
 *   线性函数，线性插值是精确的，片元里再做 s/q 就得到真正的透视采样。
 *   这就是 OpenGL 老的 glTexCoord4f(s,t,r,q) 那套。
 *
 * 回退：拿不到 WebGL（远程桌面/禁用 GPU）时返回 ok=false，调用方用「平均仿射」近似预览
 * 并在面板上说清楚「预览为近似，导出为准」。**不做** JS 逐像素兜底：那会把拖动变成幻灯片，
 * 比一个诚实的近似更糟。
 */

import type { BitmapSrc } from '../shared/types';

export interface Point { x: number; y: number }
export interface Size { w: number; h: number }

export interface WarpArgs {
  /** 源位图（预览分辨率）与你认为的文档尺寸 */
  bmp: BitmapSrc;
  doc: Size;
  /** 输出像素 → 源像素 的 3×3（行优先 9 元），由 shared/persp 的 outToSrc 给出 */
  m: number[];
  /** 输出尺寸（源像素意义上的「结果图」大小） */
  out: Size;
  /** 结果铺在屏幕上的位置 */
  view: { tx: number; ty: number; scale: number };
  /** 目标画布尺寸（设备像素） */
  box: Size;
}

const VS = `
attribute vec2 aPos;
attribute vec3 aQ;
varying vec3 vQ;
void main() {
  vQ = aQ;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FS = `
precision highp float;
varying vec3 vQ;
uniform sampler2D uTex;
uniform vec2 uDoc;
void main() {
  /* aQ 已经是「输出像素 → 源像素」的分子与分母，这里做投影除法 */
  vec2 s = vQ.xy / vQ.z;
  /* 不做 y 翻转（2026-12-04）：实测像素证明 texImage2D 上传 ImageBitmap 后，
     纹理 t=0 就是图片第一行，与 s.y 同向；再翻一次整块预览会上下颠倒
     （主画布左上角红 [173,31,30] 出现在预览的左下角）。 */
  vec2 uv = vec2(s.x / uDoc.x, s.y / uDoc.y);
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) discard;
  gl_FragColor = texture2D(uTex, uv);
}`;

export interface Warper {
  ok: boolean;
  reason: string;
  /** 'webgl2' / 'webgl' / '' —— 判据要能读到用的是哪一档 */
  kind: string;
  /** 实际发生过的 draw，用于判据「一次拖动只有 N 次 draw，没有偷偷多遍」 */
  draws: number;
  render(a: WarpArgs): HTMLCanvasElement | null;
  dispose(): void;
}

export function createWarper(): Warper {
  const cv = document.createElement('canvas');
  cv.width = 2;
  cv.height = 2;
  let gl: WebGLRenderingContext | null = null;
  let kind = '';
  try {
    gl = (cv.getContext('webgl2', {
      alpha: true, antialias: true, depth: false, stencil: false,
      premultipliedAlpha: false, preserveDrawingBuffer: false
    }) as WebGL2RenderingContext | null) || (cv.getContext('webgl', {
      alpha: true, antialias: true, depth: false, stencil: false,
      premultipliedAlpha: false, preserveDrawingBuffer: false
    }) as WebGLRenderingContext | null);
    if (gl) kind = gl instanceof WebGL2RenderingContext ? 'webgl2' : 'webgl';
  } catch {
    gl = null;
  }
  if (!gl) {
    return { ok: false, reason: '这台机器拿不到 WebGL', kind: '', draws: 0, render: () => null, dispose: () => {} };
  }

  const compile = (type: number, src: string): WebGLShader | null => {
    const s = gl!.createShader(type);
    if (!s) return null;
    gl!.shaderSource(s, src);
    gl!.compileShader(s);
    if (!gl!.getShaderParameter(s, gl!.COMPILE_STATUS)) {
      console.warn('[warp] shader 编译失败', gl!.getShaderInfoLog(s));
      gl!.deleteShader(s);
      return null;
    }
    return s;
  };
  const vs = compile(gl.VERTEX_SHADER, VS);
  const fs = compile(gl.FRAGMENT_SHADER, FS);
  const prog = gl.createProgram();
  if (!vs || !fs || !prog) {
    return { ok: false, reason: '着色器编译失败', kind, draws: 0, render: () => null, dispose: () => {} };
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    console.warn('[warp] link 失败', gl.getProgramInfoLog(prog));
    return { ok: false, reason: '着色器链接失败', kind, draws: 0, render: () => null, dispose: () => {} };
  }

  const aPos = gl.getAttribLocation(prog, 'aPos');
  const aQ = gl.getAttribLocation(prog, 'aQ');
  const uTex = gl.getUniformLocation(prog, 'uTex');
  const uDoc = gl.getUniformLocation(prog, 'uDoc');

  const vbo = gl.createBuffer();
  /* 4 个顶点 × (2 位置 + 3 齐次) 交错；两个三角形用索引，避免重复顶点被插值成不同值 */
  const ibo = gl.createBuffer();
  const idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
  const verts = new Float32Array(4 * 5);

  let tex: WebGLTexture | null = null;
  let texSrc: BitmapSrc | null = null;
  let docW = 1;
  let docH = 1;
  let draws = 0;

  const upload = (bmp: BitmapSrc): void => {
    if (tex && texSrc === bmp) return;
    if (!tex) {
      tex = gl!.createTexture();
      gl!.bindTexture(gl!.TEXTURE_2D, tex);
      gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_MIN_FILTER, gl!.LINEAR);
      gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_MAG_FILTER, gl!.LINEAR);
      gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_WRAP_S, gl!.CLAMP_TO_EDGE);
      gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_WRAP_T, gl!.CLAMP_TO_EDGE);
    } else {
      gl!.bindTexture(gl!.TEXTURE_2D, tex);
    }
    gl!.pixelStorei(gl!.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl!.texImage2D(gl!.TEXTURE_2D, 0, gl!.RGBA, gl!.RGBA, gl!.UNSIGNED_BYTE, bmp);
    texSrc = bmp;
  };

  function render(a: WarpArgs): HTMLCanvasElement | null {
    if (!gl) return null;
    if (!tex || texSrc !== a.bmp) upload(a.bmp);
    const bw = Math.max(1, Math.round(a.box.w));
    const bh = Math.max(1, Math.round(a.box.h));
    if (cv.width !== bw || cv.height !== bh) {
      cv.width = bw;
      cv.height = bh;
      /* 改尺寸会重置 viewport，但不会丢纹理；下一行无条件再设一次，别指望默认值 */
    }
    gl.viewport(0, 0, bw, bh);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    /* 输出矩形的四角在屏幕上的位置，再换成 NDC（y 向上） */
    const { tx, ty, scale } = a.view;
    const pts = [
      { x: tx, y: ty },
      { x: tx + a.out.w * scale, y: ty },
      { x: tx + a.out.w * scale, y: ty + a.out.h * scale },
      { x: tx, y: ty + a.out.h * scale }
    ];
    const ox = [0, a.out.w, a.out.w, 0];
    const oy = [0, 0, a.out.h, a.out.h];
    const m = a.m;
    for (let i = 0; i < 4; i++) {
      const nx = (pts[i].x / bw) * 2 - 1;
      const ny = 1 - (pts[i].y / bh) * 2;
      /* 齐次：s,t 是「源像素 × q」的分子，q = m6*x+m7*y+m8 */
      const q = m[6] * ox[i] + m[7] * oy[i] + m[8];
      const s = m[0] * ox[i] + m[1] * oy[i] + m[2];
      const t = m[3] * ox[i] + m[4] * oy[i] + m[5];
      const o = i * 5;
      verts[o] = nx;
      verts[o + 1] = ny;
      verts[o + 2] = s;
      verts[o + 3] = t;
      verts[o + 4] = q;
    }

    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(aQ);
    gl.vertexAttribPointer(aQ, 3, gl.FLOAT, false, 20, 8);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(uTex, 0);
    docW = a.doc.w;
    docH = a.doc.h;
    gl.uniform2f(uDoc, docW, docH);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    draws++;
    return cv;
  }

  return {
    ok: true,
    reason: '',
    kind,
    get draws() { return draws; },
    render,
    dispose: () => {
      if (tex && gl) gl.deleteTexture(tex);
      if (gl) { gl.deleteBuffer(vbo); gl.deleteBuffer(ibo); gl.deleteProgram(prog); }
      tex = null;
      texSrc = null;
    }
  } as Warper;
}
