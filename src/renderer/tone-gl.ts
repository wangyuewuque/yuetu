/* 调色预览：一次 draw call 把整幅图按参数表重画
 *
 * 为什么不能像旧壳那样用 CSS 滤镜近似：那正是 B10 —— 预览一套系数、导出另一套，
 * 拉满亮度差 17/255，用户点「应用」的瞬间画面就变了。
 * 也不能用 Canvas2D 的 `ctx.filter`：它只有 brightness/contrast/saturate 这几个，
 * 而且它们的数学（尤其 contrast 的轴、saturate 的权重）与我们要的口径不一致 ——
 * 「差不多」在这里等于 B10 复现。
 *
 * 所以：同一张 256×2 的浮点纹理。
 *   · 第 0 行 = 逐通道曲线（曝光/白平衡/亮度/对比/黑白场），索引 = 输入字节值；
 *   · 第 1 行 = 亮度增益（高光/阴影），索引 = round(Y*255)。
 * 这两张表由 shared/tone.ts 算出来，导出时主进程用的是**同一组数组**。
 * 片元里只剩饱和/自然饱和那几行 —— 与 applyTone 的 Stage C 逐行对应。
 *
 * 精度：表用 RGBA32F（WebGL2 核心功能；WebGL1 要 OES_texture_float）。
 * 用 8 位表会先把曲线输出量化一次，暗部出现 1/255 的台阶 —— 一片渐变上就是可见的色带。
 * 拿不到浮点纹理就整条退回 CPU（shared/tone.applyTone），**不降级成近似**：
 * 慢一点是对的，画错是错的。
 */
'use strict';

import type { ToneTables } from '../shared/tone';

const VS = `
attribute vec2 aPos;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FS = `
precision highp float;
uniform sampler2D uTex;
uniform sampler2D uLut;
uniform vec2 uSize;
uniform float uSat;
uniform float uVib;
uniform float uNeutral;

const float LR = 0.299;
const float LG = 0.587;
const float LB = 0.114;

/* 查表的取样点必须在**纹素中心**，且用 NEAREST：
   写成「偏半格」的近似位置、配上 LINEAR，会把相邻两格插值出来，
   于是曲线在格子交界处变成斜坡 —— 而导出侧是硬查表，两边就对不上了。 */
float lutX(float idx) { return (idx + 0.5) / 256.0; }

void main() {
  /* 纵向手动翻一次：texImage2D 传图不做 UNPACK_FLIP_Y（与 gl-warp 同一约定），
     图的第一行落在 t=0；而 gl_FragCoord.y=0 是**帧缓冲的下边**。
     不翻的话整幅预览上下颠倒 —— 这种错误在缩略图上很容易被当成「设备方向问题」。 */
  vec2 uv = vec2(gl_FragCoord.x / uSize.x, 1.0 - gl_FragCoord.y / uSize.y);
  vec4 src = texture2D(uTex, uv);
  if (uNeutral > 0.5) {
    gl_FragColor = src;
    return;
  }
  float r8 = floor(src.r * 255.0 + 0.5);
  float g8 = floor(src.g * 255.0 + 0.5);
  float b8 = floor(src.b * 255.0 + 0.5);
  vec3 c = vec3(
    texture2D(uLut, vec2(lutX(r8), 0.25)).r,
    texture2D(uLut, vec2(lutX(g8), 0.25)).g,
    texture2D(uLut, vec2(lutX(b8), 0.25)).b
  );
  float y = LR * c.r + LG * c.g + LB * c.b;
  float gi = floor(clamp(y, 0.0, 1.0) * 255.0 + 0.5);
  float g = texture2D(uLut, vec2(lutX(gi), 0.75)).r;
  c *= g;

  /* Stage C：与 shared/tone.ts 的 applyTone 同一套算式，改一处必须改另一处 */
  vec3 d = c - vec3(y);
  if (uVib != 0.0) {
    float m = max(abs(d.r), max(abs(d.g), abs(d.b)));
    float w = clamp(1.0 - m * 2.0, 0.0, 1.0);
    d *= 1.0 + uVib * w;
  }
  d *= uSat;
  c = vec3(y) + d;

  gl_FragColor = vec4(clamp(c, 0.0, 1.0), src.a);
}`;

export interface ToneGl {
    ok: boolean;
    reason: string;
    /** 'webgl2' / 'webgl' —— 判据要能读到用的是哪一档 */
    kind: string;
    /** 真正发生过的 draw 次数：判据用它钉「拖动一次只重画一次」 */
    draws: number;
    /** 把 bmp 按表重画到内部画布（尺寸 = w×h），返回该画布 */
    render(bmp: CanvasImageSource, w: number, h: number, t: ToneTables): HTMLCanvasElement | null;
    dispose(): void;
}

export function createToneGl(): ToneGl {
    const cv = document.createElement('canvas');
    cv.width = 2;
    cv.height = 2;
    /* preserveDrawingBuffer：这张画布会被 2D 上下文反复 drawImage。
       不开的话，合成器可能在下一帧前把颜色缓冲清掉，读到的是黑图 —— 而且是
       「偶尔黑」，最难查的那一类。 */
    const attrs: WebGLContextAttributes = {
        alpha: true, antialias: false, depth: false, stencil: false,
        premultipliedAlpha: false, preserveDrawingBuffer: true
    };
    let gl: WebGLRenderingContext | WebGL2RenderingContext | null = null;
    let kind = '';
    try {
        gl = cv.getContext('webgl2', attrs) as WebGL2RenderingContext | null;
        if (gl) kind = 'webgl2';
        else {
            gl = cv.getContext('webgl', attrs) as WebGLRenderingContext | null;
            if (gl) kind = 'webgl';
        }
    } catch {
        gl = null;
    }
    const fail = (reason: string): ToneGl => ({
        ok: false, reason, kind, draws: 0, render: () => null, dispose: () => {}
    });
    if (!gl) return fail('这台机器拿不到 WebGL');

    /* 浮点纹理：WebGL2 核心支持 RGBA32F；WebGL1 要扩展，拿不到就整条退回 CPU。
       不做 8 位表兜底 —— 见文件头，量化会让暗部出色带。 */
    let texFmt: { internal: number; type: number } | null = null;
    if (kind === 'webgl2') {
        texFmt = { internal: (gl as WebGL2RenderingContext).RGBA32F, type: gl.FLOAT };
    } else if (gl.getExtension('OES_texture_float')) {
        texFmt = { internal: gl.RGBA, type: gl.FLOAT };
    }
    if (!texFmt) return fail('没有浮点纹理扩展（曲线表要 32 位精度）');

    const compile = (type: number, src: string): WebGLShader | null => {
        const s = gl!.createShader(type);
        if (!s) return null;
        gl!.shaderSource(s, src);
        gl!.compileShader(s);
        if (!gl!.getShaderParameter(s, gl!.COMPILE_STATUS)) {
            console.warn('[tone] shader 编译失败', gl!.getShaderInfoLog(s));
            gl!.deleteShader(s);
            return null;
        }
        return s;
    };
    const vs = compile(gl.VERTEX_SHADER, VS);
    const fs = compile(gl.FRAGMENT_SHADER, FS);
    const prog = gl.createProgram();
    if (!vs || !fs || !prog) return fail('着色器编译失败');
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        console.warn('[tone] link 失败', gl.getProgramInfoLog(prog));
        return fail('着色器链接失败');
    }
    /* 全屏三角形：三个顶点 (−1,−1)(3,−1)(−1,3)，比两个三角形的四边形少一条插值缝 */
    const aPos = gl.getAttribLocation(prog, 'aPos');
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);

    const uTex = gl.getUniformLocation(prog, 'uTex');
    const uLut = gl.getUniformLocation(prog, 'uLut');
    const uSize = gl.getUniformLocation(prog, 'uSize');
    const uSat = gl.getUniformLocation(prog, 'uSat');
    const uVib = gl.getUniformLocation(prog, 'uVib');
    const uNeutral = gl.getUniformLocation(prog, 'uNeutral');

    const tex = gl.createTexture();
    const lutTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, lutTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    let texSrc: CanvasImageSource | null = null;
    let texW = 0;
    let texH = 0;
    let lastLut: Float32Array | null = null;
    let draws = 0;

    /** 表打包成 256×2 RGBA32F：row0 = 三通道曲线，row1.r = 亮度增益 */
    const packLut = (t: ToneTables): Float32Array => {
        const out = new Float32Array(256 * 2 * 4);
        for (let i = 0; i < 256; i++) {
            const o = i * 4;
            out[o] = t.lut[i * 3];
            out[o + 1] = t.lut[i * 3 + 1];
            out[o + 2] = t.lut[i * 3 + 2];
            out[o + 3] = 1;
            const o2 = (256 + i) * 4;
            out[o2] = t.gain[i];
            out[o2 + 1] = 0; out[o2 + 2] = 0; out[o2 + 3] = 1;
        }
        return out;
    };

    function render(bmp: CanvasImageSource, w: number, h: number, t: ToneTables): HTMLCanvasElement | null {
        if (!gl) return null;
        const bw = Math.max(1, Math.round(w));
        const bh = Math.max(1, Math.round(h));
        if (cv.width !== bw || cv.height !== bh) {
            cv.width = bw;
            cv.height = bh;
        }
        /* 源纹理：内容或尺寸变了才重传。拖动滑杆时源不变，只换 2KB 的表。 */
        if (texSrc !== bmp || texW !== bw || texH !== bh) {
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp as TexImageSource);
            texSrc = bmp;
            texW = bw;
            texH = bh;
        }
        if (lastLut !== t.lut) {
            gl.bindTexture(gl.TEXTURE_2D, lutTex);
            gl.texImage2D(gl.TEXTURE_2D, 0, texFmt!.internal, 256, 2, 0, gl.RGBA, texFmt!.type, packLut(t));
            lastLut = t.lut;
        }
        gl.viewport(0, 0, bw, bh);
        gl.disable(gl.BLEND);
        gl.useProgram(prog);
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.enableVertexAttribArray(aPos);
        gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 8, 0);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.uniform1i(uTex, 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, lutTex);
        gl.uniform1i(uLut, 1);
        gl.uniform2f(uSize, bw, bh);
        gl.uniform1f(uSat, t.sat);
        gl.uniform1f(uVib, t.vib);
        gl.uniform1f(uNeutral, t.neutral ? 1 : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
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
            if (!gl) return;
            gl.deleteTexture(tex);
            gl.deleteTexture(lutTex);
            gl.deleteBuffer(vbo);
            gl.deleteProgram(prog);
            texSrc = null;
            lastLut = null;
        }
    };
}
