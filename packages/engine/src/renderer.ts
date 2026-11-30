// WebGL2 instanced renderer (render-engine.md). The draw path is the POC's, unchanged: chunk culling,
// LOD impostors, run merging, one instanced draw per run, outline pass, GPU drag preview, remote drag
// slots (ADR 0501). Since E1 the renderer holds no CPU copy of instances: the Emitter (derive.ts)
// uploads finished chunk stages through uploadInstances / uploadFlags / uploadImpostors, and buffers
// grow on the GPU (copyBufferSubData), so nothing is re-derived on growth.

import { FS_BAKE, VS, VS_BAKE, VS_REMOTE, fragmentShader } from './shaders.ts';
import { BIG_SLOTS, CHUNK, CHUNK_SHIFT, IMP_SLOTS, STRIDE_BYTES, REMOTE_SLOTS, type Affine } from './prims.ts';
import type { GpuSink } from './derive.ts';
import type { RenderScene } from './scene.ts';
import type { Camera } from './camera.ts';
import { FONT } from './font.ts';

export interface RenderStats {
  drawCalls: number;
  instances: number;
  impostors: number;
  uploadBytes: number;
  uploadMs: number;
}

const MERGE_GAP = 8; // draw through up to N culled chunks rather than issuing another draw call
/**
 * LOD: a chunk is drawn as its big primitives plus one averaged-color quad per group of <= 64 small
 * primitives instead of 1024 instances once no quad would cover more than this many CSS px²
 * (~6x6 px, or a thin text line).
 */
const LOD_MAX_SUB_PX2 = 36;
/** Spare capacity on first allocation, so a few appends (drawing, pasting) do not reallocate. */
const INITIAL_SLACK_CHUNKS = 16;
const NO_HOVER_BASE = -(1 << 30);
/** Block size of GPU-side chunk moves (moveChunks): two copies per block through a buffer this big. */
const MOVE_BLOCK_BYTES = 8 << 20;
const UNIFORMS = [
  'u_camHi', 'u_camLo', 'u_zoom', 'u_view', 'u_px', 'u_pass', 'u_xfOn', 'u_xfA', 'u_xfS', 'u_xfT',
  'u_hover', 'u_base', 'u_selColor', 'u_atlas',
];

interface TimerExt {
  TIME_ELAPSED_EXT: number;
  GPU_DISJOINT_EXT: number;
}

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader error');
  return s;
}

export class Renderer implements GpuSink {
  readonly canvas: HTMLCanvasElement;
  readonly gl: WebGL2RenderingContext;
  private prog: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private mainBuf: WebGLBuffer;
  private flagsBuf: WebGLBuffer;
  private impBuf: WebGLBuffer;
  private impFlagsBuf: WebGLBuffer;
  /** GPU capacity in instances (multiple of CHUNK) and in chunks (LOD slots). */
  primCap = 0;
  chunkCap = 0;
  private atlasTex: WebGLTexture;
  private u: Record<string, WebGLUniformLocation | null> = {};
  /** VS_REMOTE program (ADR 0501), linked on the first frame with a live remote slot. */
  private remoteProg: WebGLProgram | null = null;
  private ru: Record<string, WebGLUniformLocation | null> = {};
  /** Uniform locations of the program bound for the current draw (the default or the VS_REMOTE one). */
  private cu: Record<string, WebGLUniformLocation | null> = {};
  private runs = new Int32Array(0);
  private chunkMode = new Uint8Array(0);
  private timer: TimerExt | null;
  private queries: WebGLQuery[] = [];
  private activeQuery: WebGLQuery | null = null;
  gpuMs = -1;
  lod = true;
  onGpuTime: ((ms: number) => void) | null = null;
  stats: RenderStats = { drawCalls: 0, instances: 0, impostors: 0, uploadBytes: 0, uploadMs: 0 };
  readonly renderer: string;
  /** GPU allocations by part (bufferData / texImage2D sizes), for Engine.memoryReport(). */
  readonly gpuBytes = { instances: 0, instanceFlags: 0, impostors: 0, impostorFlags: 0, quad: 0, atlas: 0 };
  /** Remote drag preview slots (ADR 0501): bit s set = slot s is live; affines in rxA/rxS/rxT. */
  remoteMask = 0;
  private rxA = new Float32Array(REMOTE_SLOTS * 2);
  private rxS = new Float32Array(REMOTE_SLOTS * 2);
  private rxT = new Float32Array(REMOTE_SLOTS * 2);

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      antialias: false,
      alpha: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 is not available in this browser');
    this.gl = gl;

    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    this.renderer = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));

    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, fragmentShader()));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'link error');
    this.prog = prog;
    for (const name of UNIFORMS) {
      this.u[name] = gl.getUniformLocation(prog, name);
    }

    const atlas = gl.createTexture()!;
    this.atlasTex = atlas;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, atlas);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, FONT.width, FONT.height, 0, gl.RED, gl.UNSIGNED_BYTE, FONT.data);
    this.gpuBytes.atlas = FONT.width * FONT.height;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.useProgram(prog);
    gl.uniform1i(this.u.u_atlas, 0);

    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);
    const quad = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    this.gpuBytes.quad = 32;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.mainBuf = gl.createBuffer()!;
    this.flagsBuf = gl.createBuffer()!;
    this.impBuf = gl.createBuffer()!;
    this.impFlagsBuf = gl.createBuffer()!;
    for (const i of [1, 2, 3, 5, 6]) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribDivisor(i, 1);
    }
    gl.bindVertexArray(null);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);

    this.timer = gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExt | null;
    this.startBakeProgram();
  }

  get hasGpuTimer(): boolean {
    return this.timer !== null;
  }

  /**
   * Grows the GPU buffers to hold `needPrims` instances and `needChunks` chunks of LOD slots, keeping
   * the first `keepPrims` instances (and their chunks' slots) by copying on the GPU. Never shrinks.
   */
  ensureCapacity(needPrims: number, needChunks: number, keepPrims: number): number {
    if (needPrims <= this.primCap && needChunks <= this.chunkCap) return this.primCap;
    const want = this.primCap === 0 ? needPrims + INITIAL_SLACK_CHUNKS * CHUNK : Math.max(needPrims, Math.floor(this.primCap * 1.25));
    const cap = Math.max(CHUNK, Math.ceil(Math.max(want, needChunks * CHUNK) / CHUNK) * CHUNK);
    const chunks = cap / CHUNK;
    const keepChunks = Math.min(this.chunkCap, Math.ceil(keepPrims / CHUNK));
    this.mainBuf = this.regrow(this.mainBuf, cap * STRIDE_BYTES, Math.min(keepPrims, this.primCap) * STRIDE_BYTES);
    this.flagsBuf = this.regrow(this.flagsBuf, cap * 4, Math.min(keepPrims, this.primCap) * 4);
    this.impBuf = this.regrow(this.impBuf, chunks * IMP_SLOTS * STRIDE_BYTES, keepChunks * IMP_SLOTS * STRIDE_BYTES);
    this.impFlagsBuf = this.regrow(this.impFlagsBuf, chunks * IMP_SLOTS * 4, keepChunks * IMP_SLOTS * 4);
    this.gpuBytes.instances = cap * STRIDE_BYTES;
    this.gpuBytes.instanceFlags = cap * 4;
    this.gpuBytes.impostors = chunks * IMP_SLOTS * STRIDE_BYTES;
    this.gpuBytes.impostorFlags = chunks * IMP_SLOTS * 4;
    this.primCap = cap;
    this.chunkCap = chunks;
    return cap;
  }

  /** Drops all instance storage (doc swap); the next layout allocates exactly. */
  resetBuffers() {
    const gl = this.gl;
    for (const b of [this.mainBuf, this.flagsBuf, this.impBuf, this.impFlagsBuf]) gl.deleteBuffer(b);
    this.mainBuf = gl.createBuffer()!;
    this.flagsBuf = gl.createBuffer()!;
    this.impBuf = gl.createBuffer()!;
    this.impFlagsBuf = gl.createBuffer()!;
    this.primCap = 0;
    this.chunkCap = 0;
    this.gpuBytes.instances = this.gpuBytes.instanceFlags = this.gpuBytes.impostors = this.gpuBytes.impostorFlags = 0;
  }

  /** A new buffer of `bytes` with the first `keep` bytes of `old` (GPU-side copy). */
  private regrow(old: WebGLBuffer, bytes: number, keep: number): WebGLBuffer {
    const gl = this.gl;
    const nb = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, nb);
    gl.bufferData(gl.ARRAY_BUFFER, bytes, gl.DYNAMIC_DRAW);
    if (keep > 0) {
      gl.bindBuffer(gl.COPY_READ_BUFFER, old);
      gl.bindBuffer(gl.COPY_WRITE_BUFFER, nb);
      gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, 0, keep);
      gl.bindBuffer(gl.COPY_READ_BUFFER, null);
      gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
    }
    gl.deleteBuffer(old);
    return nb;
  }

  uploadInstances(firstPrim: number, count: number, inst: Uint8Array, flags: Uint8Array) {
    if (count <= 0) return;
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.mainBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, firstPrim * STRIDE_BYTES, inst, 0, count * STRIDE_BYTES);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.flagsBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, firstPrim * 4, flags, 0, count * 4);
    this.stats.uploadBytes += count * (STRIDE_BYTES + 4);
  }

  uploadFlags(firstPrim: number, count: number, flags: Uint8Array) {
    if (count <= 0) return;
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.flagsBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, firstPrim * 4, flags, 0, count * 4);
    this.stats.uploadBytes += count * 4;
  }

  uploadImpostors(firstChunk: number, nChunks: number, imp: Uint8Array, impFlags: Uint8Array, flagsOnly: boolean) {
    if (nChunks <= 0) return;
    const gl = this.gl;
    const slots = nChunks * IMP_SLOTS;
    if (!flagsOnly) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.impBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, firstChunk * IMP_SLOTS * STRIDE_BYTES, imp, 0, slots * STRIDE_BYTES);
      this.stats.uploadBytes += slots * STRIDE_BYTES;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.impFlagsBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, firstChunk * IMP_SLOTS * 4, impFlags, 0, slots * 4);
    this.stats.uploadBytes += slots * 4;
  }

  /**
   * Chunk insertion (ADR 0504): moves chunks [c, n) of every instance buffer up by k chunks on the GPU
   * (through a small temporary buffer, back to front, since copyBufferSubData cannot overlap within
   * one buffer) and hides the opened chunks (c, c + k). Capacity was ensured by the caller.
   */
  moveChunks(c: number, k: number, n: number) {
    if (c >= n) return;
    const gl = this.gl;
    const tmp = gl.createBuffer()!;
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, tmp);
    gl.bufferData(gl.COPY_WRITE_BUFFER, MOVE_BLOCK_BYTES, gl.STREAM_COPY);
    const move = (buf: WebGLBuffer, unit: number) => {
      const src = c * unit;
      const end = n * unit;
      const by = k * unit;
      for (let e = end; e > src; ) {
        const b = Math.max(src, e - MOVE_BLOCK_BYTES);
        gl.bindBuffer(gl.COPY_READ_BUFFER, buf);
        gl.bindBuffer(gl.COPY_WRITE_BUFFER, tmp);
        gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, b, 0, e - b);
        gl.bindBuffer(gl.COPY_READ_BUFFER, tmp);
        gl.bindBuffer(gl.COPY_WRITE_BUFFER, buf);
        gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, b + by, e - b);
        e = b;
      }
    };
    move(this.mainBuf, CHUNK * STRIDE_BYTES);
    move(this.flagsBuf, CHUNK * 4);
    move(this.impBuf, IMP_SLOTS * STRIDE_BYTES);
    move(this.impFlagsBuf, IMP_SLOTS * 4);
    gl.bindBuffer(gl.COPY_READ_BUFFER, null);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
    gl.deleteBuffer(tmp);
    if (k > 1) {
      // opened chunks hold no content yet: hidden (they may be drawn through as a culled gap)
      const hidden = new Uint8Array((k - 1) * CHUNK * 4);
      for (let i = 0; i < hidden.length; i += 4) hidden[i] = 2;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.flagsBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, (c + 1) * CHUNK * 4, hidden);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.impFlagsBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, (c + 1) * IMP_SLOTS * 4, hidden.subarray(0, (k - 1) * IMP_SLOTS * 4));
    }
    this.stats.uploadBytes += (n - c) * (CHUNK * (STRIDE_BYTES + 4) + IMP_SLOTS * (STRIDE_BYTES + 4));
  }

  /**
   * TRANSFORM bake (ADR 0505): adds (dx, dy) to the centre of instances on the GPU with transform
   * feedback, never touching them on the CPU. `inst` holds [start, end) instance ranges and `imp`
   * [c0, c1) chunk ranges of LOD slots (nInst / nImp pairs). With `selectedOnly`, only instances (and
   * LOD slots) whose flags have the selected bit move, over the whole buffers (the ranges are ignored).
   * Each block goes through a small temporary buffer and is copied back.
   */
  bakeTranslate(inst: Int32Array, nInst: number, imp: Int32Array, nImp: number, dx: number, dy: number, selectedOnly: boolean) {
    const gl = this.gl;
    const prog = this.bakeProgram();
    const tmp = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, tmp);
    gl.bufferData(gl.ARRAY_BUFFER, MOVE_BLOCK_BYTES, gl.STREAM_COPY);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.useProgram(prog);
    gl.uniform2f(this.bakeU.u_d, dx, dy);
    gl.uniform1i(this.bakeU.u_sel, selectedOnly ? 1 : 0);
    if (!this.bakeVao) this.bakeVao = gl.createVertexArray()!;
    if (!this.bakeTf) this.bakeTf = gl.createTransformFeedback()!;
    gl.bindVertexArray(this.bakeVao);
    gl.enable(gl.RASTERIZER_DISCARD);
    const per = Math.floor(MOVE_BLOCK_BYTES / STRIDE_BYTES);
    const run = (main: WebGLBuffer, flags: WebGLBuffer, s: number, e: number) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, main);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, STRIDE_BYTES, 0);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 3, gl.FLOAT, false, STRIDE_BYTES, 16);
      gl.enableVertexAttribArray(3);
      gl.vertexAttribIPointer(3, 2, gl.UNSIGNED_INT, STRIDE_BYTES, 28);
      gl.enableVertexAttribArray(4);
      gl.vertexAttribIPointer(4, 1, gl.UNSIGNED_INT, STRIDE_BYTES, 36);
      gl.bindBuffer(gl.ARRAY_BUFFER, flags);
      gl.enableVertexAttribArray(6);
      gl.vertexAttribIPointer(6, 1, gl.UNSIGNED_INT, 4, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      for (let b = s; b < e; b += per) {
        const n = Math.min(per, e - b);
        gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, this.bakeTf);
        gl.bindBufferRange(gl.TRANSFORM_FEEDBACK_BUFFER, 0, tmp, 0, n * STRIDE_BYTES);
        gl.beginTransformFeedback(gl.POINTS);
        gl.drawArrays(gl.POINTS, b, n);
        gl.endTransformFeedback();
        gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
        gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
        gl.bindBuffer(gl.COPY_READ_BUFFER, tmp);
        gl.bindBuffer(gl.COPY_WRITE_BUFFER, main);
        gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, b * STRIDE_BYTES, n * STRIDE_BYTES);
        gl.bindBuffer(gl.COPY_READ_BUFFER, null);
        gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
        this.stats.uploadBytes += n * STRIDE_BYTES;
      }
    };
    if (selectedOnly) {
      run(this.mainBuf, this.flagsBuf, 0, this.primCap);
      run(this.impBuf, this.impFlagsBuf, 0, this.chunkCap * IMP_SLOTS);
    } else {
      for (let i = 0; i < nInst; i++) run(this.mainBuf, this.flagsBuf, inst[i * 2], inst[i * 2 + 1]);
      for (let i = 0; i < nImp; i++) run(this.impBuf, this.impFlagsBuf, imp[i * 2] * IMP_SLOTS, imp[i * 2 + 1] * IMP_SLOTS);
    }
    gl.disable(gl.RASTERIZER_DISCARD);
    gl.bindVertexArray(null);
    gl.deleteBuffer(tmp);
  }

  private bakeProg: WebGLProgram | null = null;
  private bakeU: Record<string, WebGLUniformLocation | null> = {};
  private bakeVao: WebGLVertexArrayObject | null = null;
  private bakeTf: WebGLTransformFeedback | null = null;

  private bakeLinked = false;

  /**
   * Starts compiling and linking the bake program without waiting for it (the GPU process does the
   * work; only the status query would block), so the first bake does not pay ~50 ms for it.
   */
  private startBakeProgram() {
    const gl = this.gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS_BAKE));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS_BAKE));
    gl.transformFeedbackVaryings(prog, ['o_geom', 'o_geom2', 'o_colors', 'o_meta'], gl.INTERLEAVED_ATTRIBS);
    gl.linkProgram(prog);
    this.bakeProg = prog;
  }

  private bakeProgram(): WebGLProgram {
    if (!this.bakeProg) this.startBakeProgram();
    const gl = this.gl;
    const prog = this.bakeProg!;
    if (!this.bakeLinked) {
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'link error');
      this.bakeU.u_d = gl.getUniformLocation(prog, 'u_d');
      this.bakeU.u_sel = gl.getUniformLocation(prog, 'u_sel');
      this.bakeLinked = true;
    }
    return prog;
  }

  /**
   * Re-uploads the font atlas and relinks both programs (the fragment shader embeds per-glyph ink
   * values) after the bundled font replaced the fallback glyphs (font.ts loadBundledFont).
   */
  refreshAtlas() {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, FONT.width, FONT.height, 0, gl.RED, gl.UNSIGNED_BYTE, FONT.data);
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, fragmentShader()));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'link error');
    gl.deleteProgram(this.prog);
    this.prog = prog;
    for (const name of UNIFORMS) this.u[name] = gl.getUniformLocation(prog, name);
    gl.useProgram(prog);
    gl.uniform1i(this.u.u_atlas, 0);
    if (this.remoteProg) {
      gl.deleteProgram(this.remoteProg);
      this.remoteProg = null;
    }
  }

  /** Draws the scene; [hs, he) = instance range of the hovered node (outlined), empty for none. */
  draw(scene: RenderScene, cam: Camera, xf: Affine | null, hs: number, he: number) {
    const gl = this.gl;
    const st = this.stats;
    st.drawCalls = 0;
    st.instances = 0;
    st.impostors = 0;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0.961, 0.961, 0.961, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (scene.chunkCount === 0 || scene.liveCount === 0) {
      this.pollTimer();
      return;
    }
    this.beginTimer();
    // a live remote drag slot selects the VS_REMOTE variant; otherwise the unchanged POC program
    const remote = this.remoteMask !== 0;
    gl.useProgram(remote ? this.remoteProgram() : this.prog);
    gl.bindVertexArray(this.vao);
    const u = remote ? this.ru : this.u;
    this.cu = u;
    const hiX = Math.fround(cam.x);
    const hiY = Math.fround(cam.y);
    gl.uniform2f(u.u_camHi, hiX, hiY);
    gl.uniform2f(u.u_camLo, cam.x - hiX, cam.y - hiY);
    gl.uniform1f(u.u_zoom, cam.zoom);
    gl.uniform2f(u.u_view, cam.vw, cam.vh);
    gl.uniform1f(u.u_px, 1 / (cam.zoom * cam.dpr));
    gl.uniform4f(u.u_selColor, 13 / 255, 153 / 255, 1, 1);
    if (xf) {
      gl.uniform1i(u.u_xfOn, 1);
      gl.uniform2f(u.u_xfA, xf.ax, xf.ay);
      gl.uniform2f(u.u_xfS, xf.sx, xf.sy);
      gl.uniform2f(u.u_xfT, xf.tx, xf.ty);
    } else {
      gl.uniform1i(u.u_xfOn, 0);
    }
    if (remote) {
      gl.uniform1i(u.u_rxMask, this.remoteMask);
      gl.uniform2fv(u.u_rxA, this.rxA);
      gl.uniform2fv(u.u_rxS, this.rxS);
      gl.uniform2fv(u.u_rxT, this.rxT);
    }
    gl.uniform2i(u.u_hover, hs, he);

    this.classify(scene, cam, xf, hs, he);
    gl.uniform1i(u.u_pass, 0);
    this.drawRuns(scene, this.buildRuns(scene, false));
    if (scene.selCount || he > hs) {
      gl.uniform1i(u.u_pass, 1);
      this.drawRuns(scene, this.buildRuns(scene, true));
    }
    gl.bindVertexArray(null);
    this.endTimer();
  }

  /**
   * Remote drag preview (ADR 0501): slot `slot` draws its primitives (Scene.setRemoteSlot) moved by `xf`
   * (same affine form and math as the local drag preview), or stops when `xf` is null. The caller
   * requests a render; nothing is uploaded.
   */
  setRemoteXf(slot: number, xf: Affine | null) {
    if (slot < 0 || slot >= REMOTE_SLOTS) return;
    if (!xf) {
      this.remoteMask &= ~(1 << slot);
      return;
    }
    const k = slot * 2;
    this.rxA[k] = xf.ax;
    this.rxA[k + 1] = xf.ay;
    this.rxS[k] = xf.sx;
    this.rxS[k + 1] = xf.sy;
    this.rxT[k] = xf.tx;
    this.rxT[k + 1] = xf.ty;
    this.remoteMask |= 1 << slot;
  }

  private remoteProgram(): WebGLProgram {
    if (this.remoteProg) return this.remoteProg;
    const gl = this.gl;
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS_REMOTE));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, fragmentShader()));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'link error');
    for (const name of [...UNIFORMS, 'u_rxMask', 'u_rxA', 'u_rxS', 'u_rxT']) this.ru[name] = gl.getUniformLocation(prog, name);
    gl.useProgram(prog);
    gl.uniform1i(this.ru.u_atlas, 0);
    this.remoteProg = prog;
    return prog;
  }

  /** Reads instances [first, first + count) and their flags back from the GPU (tests and tools only: a sync readback). */
  readBack(first: number, count: number): { inst: Uint8Array; flags: Uint8Array } {
    const gl = this.gl;
    const inst = new Uint8Array(count * STRIDE_BYTES);
    const flags = new Uint8Array(count * 4);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.mainBuf);
    gl.getBufferSubData(gl.ARRAY_BUFFER, first * STRIDE_BYTES, inst);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.flagsBuf);
    gl.getBufferSubData(gl.ARRAY_BUFFER, first * 4, flags);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    return { inst, flags };
  }

  /** CPU typed-array bytes by part, for Engine.memoryReport() (no instance or LOD copies since E1). */
  memoryParts(): Record<string, number> {
    return {
      scratch: this.runs.buffer.byteLength + this.chunkMode.buffer.byteLength + this.rxA.byteLength + this.rxS.byteLength + this.rxT.byteLength,
    };
  }

  /** Per chunk: 0 = culled, 1 = draw real primitives, 2 = draw LOD impostor. */
  private classify(scene: RenderScene, cam: Camera, xf: Affine | null, hs: number, he: number) {
    const n = scene.chunkCount;
    if (this.chunkMode.length < n) this.chunkMode = new Uint8Array(scene.chunkCap);
    const mode = this.chunkMode;
    const { cLive, cSel, cMinX, cMinY, cMaxX, cMaxY, cSubArea, cBigN } = scene;
    // chunks with primitives in a live remote slot move like a local drag: never culled, never LOD
    const rem = this.remoteMask !== 0 ? scene.cRem : null;
    const pad = 4 / cam.zoom;
    const x0 = cam.x - pad;
    const y0 = cam.y - pad;
    const x1 = cam.x + cam.vw / cam.zoom + pad;
    const y1 = cam.y + cam.vh / cam.zoom + pad;
    const dz = cam.zoom;
    const hc0 = he > hs ? hs >> CHUNK_SHIFT : 1;
    const hc1 = he > hs ? (he - 1) >> CHUNK_SHIFT : 0;
    this.hoverC0 = hc0;
    this.hoverC1 = hc1;
    for (let c = 0; c < n; c++) {
      const live = cLive[c];
      if (live === 0) {
        mode[c] = 0;
        continue;
      }
      const sel = cSel[c];
      const moving = xf !== null && sel > 0;
      const remote = rem !== null && rem[c] > 0;
      if (!moving && !remote && (cMaxX[c] < x0 || cMinX[c] > x1 || cMaxY[c] < y0 || cMinY[c] > y1)) {
        mode[c] = 0;
        continue;
      }
      let m = 1;
      if (this.lod && (c < hc0 || c > hc1) && (!moving || sel === live) && !remote) {
        if (cSubArea[c] * dz * dz < LOD_MAX_SUB_PX2 && cBigN[c] <= BIG_SLOTS) m = 2;
      }
      mode[c] = m;
    }
  }

  /** Groups chunks into [start, end, mode] runs, drawing through small culled gaps. */
  private buildRuns(scene: RenderScene, outlines: boolean): number {
    const n = scene.chunkCount;
    if (this.runs.length < n * 3) this.runs = new Int32Array(scene.chunkCap * 3);
    const runs = this.runs;
    const mode = this.chunkMode;
    const { cSel } = scene;
    let k = 0;
    let lastEnd = -MERGE_GAP - 2;
    let lastMode = -1;
    for (let c = 0; c < n; c++) {
      let m = mode[c];
      if (m === 0) continue;
      if (outlines) {
        // sub-pixel shapes have no outlines; only real chunks with selection (or the hovered one)
        if (m === 2) continue;
        if (cSel[c] === 0 && !this.isHoverChunk(c)) continue;
        m = 1;
      }
      if (k > 0 && m === lastMode && c - lastEnd <= MERGE_GAP) {
        runs[k - 2] = c + 1;
      } else {
        runs[k++] = c;
        runs[k++] = c + 1;
        runs[k++] = m;
      }
      lastEnd = c + 1;
      lastMode = m;
    }
    return k / 3;
  }

  private hoverC0 = 1;
  private hoverC1 = 0;
  private isHoverChunk(c: number): boolean {
    return c >= this.hoverC0 && c <= this.hoverC1;
  }

  private drawRuns(scene: RenderScene, nRuns: number) {
    const gl = this.gl;
    const st = this.stats;
    const runs = this.runs;
    for (let r = 0; r < nRuns; r++) {
      const c0 = runs[r * 3];
      const c1 = runs[r * 3 + 1];
      if (runs[r * 3 + 2] === 2) {
        this.bindInstances(this.impBuf, this.impFlagsBuf, c0 * IMP_SLOTS);
        gl.uniform1i(this.cu.u_base, NO_HOVER_BASE);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, (c1 - c0) * IMP_SLOTS);
        st.drawCalls++;
        st.impostors += c1 - c0;
        continue;
      }
      const p0 = c0 << CHUNK_SHIFT;
      const p1 = Math.min(c1 << CHUNK_SHIFT, scene.primCount);
      if (p1 <= p0) continue;
      this.bindInstances(this.mainBuf, this.flagsBuf, p0);
      gl.uniform1i(this.cu.u_base, p0);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, p1 - p0);
      st.drawCalls++;
      st.instances += p1 - p0;
    }
  }

  // WebGL2 has no baseInstance, so each run re-points the instance attributes at its offset.
  private bindInstances(main: WebGLBuffer, flags: WebGLBuffer, start: number) {
    const gl = this.gl;
    const base = start * STRIDE_BYTES;
    gl.bindBuffer(gl.ARRAY_BUFFER, main);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, STRIDE_BYTES, base);
    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, STRIDE_BYTES, base + 16);
    gl.vertexAttribIPointer(3, 2, gl.UNSIGNED_INT, STRIDE_BYTES, base + 28);
    gl.vertexAttribIPointer(5, 4, gl.UNSIGNED_BYTE, STRIDE_BYTES, base + 36);
    gl.bindBuffer(gl.ARRAY_BUFFER, flags);
    gl.vertexAttribIPointer(6, 4, gl.UNSIGNED_BYTE, 4, start * 4);
  }

  private beginTimer() {
    const t = this.timer;
    if (!t || this.queries.length >= 4) return;
    const q = this.gl.createQuery();
    if (!q) return;
    this.gl.beginQuery(t.TIME_ELAPSED_EXT, q);
    this.activeQuery = q;
  }

  private endTimer() {
    if (this.timer && this.activeQuery) {
      this.gl.endQuery(this.timer.TIME_ELAPSED_EXT);
      this.queries.push(this.activeQuery);
      this.activeQuery = null;
    }
    this.pollTimer();
  }

  pollTimer() {
    const t = this.timer;
    if (!t) return;
    const gl = this.gl;
    while (this.queries.length) {
      const q = this.queries[0];
      const avail = gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE) as boolean;
      const disjoint = gl.getParameter(t.GPU_DISJOINT_EXT) as boolean;
      if (!avail && !disjoint) break;
      if (avail && !disjoint) {
        this.gpuMs = (gl.getQueryParameter(q, gl.QUERY_RESULT) as number) / 1e6;
        this.onGpuTime?.(this.gpuMs);
      }
      gl.deleteQuery(q);
      this.queries.shift();
    }
  }
}
