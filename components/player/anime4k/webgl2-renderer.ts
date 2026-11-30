import {
  MpvShaderPass,
  TextureDimensions,
  evalMpvRpn,
} from "./mpv-shader-parser";

interface CompiledPass {
  pass: MpvShaderPass;
  program: WebGLProgram;
  uniforms: Array<{
    bindName: string;
    texLoc: WebGLUniformLocation | null;
    sizeLoc: WebGLUniformLocation | null;
    ptLoc: WebGLUniformLocation | null;
  }>;
}

interface PingPongSlot {
  textures: [WebGLTexture, WebGLTexture];
  framebuffers: [WebGLFramebuffer, WebGLFramebuffer];
  sizes: [TextureDimensions, TextureDimensions];
  activeIndex: 0 | 1;
}

export interface RenderFrameResult {
  nativeWidth: number;
  nativeHeight: number;
  outputWidth: number;
  outputHeight: number;
  activePassCount: number;
  frameTimeMs: number;
}

export interface Anime4KSupportCheck {
  supported: boolean;
  reason?: string;
  maxTextureSize: number;
}

const QUAD_VERTICES = new Float32Array([
  -1, -1,
   1, -1,
  -1,  1,
   1,  1,
]);

const FULLSCREEN_VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec2 aPosition;
out vec2 vTexCoord;
void main() {
  vTexCoord = aPosition * 0.5 + 0.5;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`;

const BLIT_FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 vTexCoord;
out vec4 fragColor;
uniform sampler2D u_tex;
void main() {
  vec3 rgb = texture(u_tex, vec2(vTexCoord.x, 1.0 - vTexCoord.y)).rgb;
  fragColor = vec4(clamp(rgb, 0.0, 1.0), 1.0);
}
`;

let cachedSupport: Anime4KSupportCheck | null = null;

export function checkAnime4KWebGL2Support(): Anime4KSupportCheck {
  if (cachedSupport) return cachedSupport;
  if (typeof document === "undefined") {
    return { supported: false, reason: "No DOM environment", maxTextureSize: 4096 };
  }

  try {
    const testCanvas = document.createElement("canvas");
    testCanvas.width = 2;
    testCanvas.height = 2;
    const gl = testCanvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
    });
    if (!gl) {
      cachedSupport = {
        supported: false,
        reason: "WebGL2 is not supported in this browser",
        maxTextureSize: 4096,
      };
      return cachedSupport;
    }

    const hasColorBufferFloat = Boolean(
      gl.getExtension("EXT_color_buffer_float") ||
        gl.getExtension("EXT_color_buffer_half_float")
    );
    const maxTex = (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number) || 4096;

    if (!hasColorBufferFloat) {
      cachedSupport = {
        supported: false,
        reason: "WebGL2 float color buffers are not supported",
        maxTextureSize: maxTex,
      };
      return cachedSupport;
    }

    // Verify RGBA16F framebuffer completeness
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 2, 2, 0, gl.RGBA, gl.HALF_FLOAT, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(tex);

    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      cachedSupport = {
        supported: false,
        reason: "RGBA16F framebuffer is incomplete on this GPU",
        maxTextureSize: maxTex,
      };
      return cachedSupport;
    }

    cachedSupport = { supported: true, maxTextureSize: maxTex };
    return cachedSupport;
  } catch (err: any) {
    cachedSupport = {
      supported: false,
      reason: err?.message || "WebGL2 initialization failed",
      maxTextureSize: 4096,
    };
    return cachedSupport;
  }
}

export class Anime4KWebGLRenderer {
  private gl: WebGL2RenderingContext;
  private quadVao: WebGLVertexArrayObject;
  private quadVbo: WebGLBuffer;
  private vertexShader: WebGLShader;
  private blitProgram: WebGLProgram;
  private blitTexLoc: WebGLUniformLocation | null;
  private nativeTexture: WebGLTexture;
  private nativeSize: TextureDimensions = { width: 0, height: 0 };
  private slots = new Map<string, PingPongSlot>();
  private programCache = new Map<string, CompiledPass>();
  private activePipeline: CompiledPass[] = [];
  private disposed = false;
  public readonly maxTextureSize: number;

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "high-performance",
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      throw new Error("WebGL2 context unavailable");
    }
    this.gl = gl;

    const extFloat =
      gl.getExtension("EXT_color_buffer_float") ||
      gl.getExtension("EXT_color_buffer_half_float");
    if (!extFloat) {
      throw new Error("WebGL2 floating-point color buffers are unavailable");
    }

    this.maxTextureSize = (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number) || 4096;

    // Fullscreen quad VAO/VBO
    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (!vao || !vbo) {
      throw new Error("Failed to allocate WebGL2 geometry");
    }
    this.quadVao = vao;
    this.quadVbo = vbo;

    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, QUAD_VERTICES, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    this.vertexShader = this.compileShader(gl.VERTEX_SHADER, FULLSCREEN_VERTEX_SHADER);
    this.blitProgram = this.linkFragment(BLIT_FRAGMENT_SHADER);
    this.blitTexLoc = gl.getUniformLocation(this.blitProgram, "u_tex");

    const nativeTex = gl.createTexture();
    if (!nativeTex) {
      throw new Error("Failed to create native video texture");
    }
    this.nativeTexture = nativeTex;
    this.configureTexture(nativeTex);
  }

  private configureTexture(tex: WebGLTexture) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  private compileShader(type: number, source: string): WebGLShader {
    const gl = this.gl;
    const shader = gl.createShader(type);
    if (!shader) throw new Error("Failed to create WebGLShader");
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) || "Unknown shader error";
      gl.deleteShader(shader);
      throw new Error(`GLSL compile failed: ${log}`);
    }
    return shader;
  }

  private linkFragment(fragmentSource: string): WebGLProgram {
    const gl = this.gl;
    const frag = this.compileShader(gl.FRAGMENT_SHADER, fragmentSource);
    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(frag);
      throw new Error("Failed to create WebGLProgram");
    }
    gl.attachShader(program, this.vertexShader);
    gl.attachShader(program, frag);
    gl.linkProgram(program);
    gl.deleteShader(frag);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program) || "Unknown link error";
      gl.deleteProgram(program);
      throw new Error(`GLSL link failed: ${log}`);
    }
    return program;
  }

  public setPasses(passes: MpvShaderPass[]) {
    if (this.disposed) return;
    const gl = this.gl;
    const compiledList: CompiledPass[] = [];

    for (const pass of passes) {
      let compiled = this.programCache.get(pass.id);
      if (!compiled) {
        const program = this.linkFragment(pass.fragmentSource);
        const uniqueBinds = Array.from(new Set(pass.binds));
        const uniforms = uniqueBinds.map((bindName) => ({
          bindName,
          texLoc: gl.getUniformLocation(program, `u_tex_${bindName}`),
          sizeLoc: gl.getUniformLocation(program, `u_size_${bindName}`),
          ptLoc: gl.getUniformLocation(program, `u_pt_${bindName}`),
        }));
        compiled = { pass, program, uniforms };
        this.programCache.set(pass.id, compiled);
      }
      compiledList.push(compiled);
    }

    this.activePipeline = compiledList;
  }

  private getOrCreateSlot(name: string): PingPongSlot {
    const existing = this.slots.get(name);
    if (existing) return existing;

    const gl = this.gl;
    const tex0 = gl.createTexture();
    const tex1 = gl.createTexture();
    const fbo0 = gl.createFramebuffer();
    const fbo1 = gl.createFramebuffer();
    if (!tex0 || !tex1 || !fbo0 || !fbo1) {
      throw new Error(`Failed to allocate FBO slot for ${name}`);
    }
    this.configureTexture(tex0);
    this.configureTexture(tex1);

    const slot: PingPongSlot = {
      textures: [tex0, tex1],
      framebuffers: [fbo0, fbo1],
      sizes: [
        { width: 0, height: 0 },
        { width: 0, height: 0 },
      ],
      activeIndex: 0,
    };
    this.slots.set(name, slot);
    return slot;
  }

  private ensureSlotTarget(
    slot: PingPongSlot,
    targetIdx: 0 | 1,
    width: number,
    height: number
  ) {
    const cur = slot.sizes[targetIdx];
    if (cur.width === width && cur.height === height) return;

    const gl = this.gl;
    const tex = slot.textures[targetIdx];
    const fbo = slot.framebuffers[targetIdx];

    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA16F,
      width,
      height,
      0,
      gl.RGBA,
      gl.HALF_FLOAT,
      null
    );
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      tex,
      0
    );

    slot.sizes[targetIdx] = { width, height };
  }

  public renderFrame(
    video: HTMLVideoElement,
    outputWidth: number,
    outputHeight: number
  ): RenderFrameResult | null {
    if (this.disposed || video.readyState < 2) return null;
    const nativeW = video.videoWidth;
    const nativeH = video.videoHeight;
    if (!nativeW || !nativeH) return null;

    const tStart = performance.now();
    const gl = this.gl;

    const safeNativeW = Math.min(nativeW, this.maxTextureSize);
    const safeNativeH = Math.min(nativeH, this.maxTextureSize);
    const safeOutW = Math.max(1, Math.min(Math.round(outputWidth), this.maxTextureSize));
    const safeOutH = Math.max(1, Math.min(Math.round(outputHeight), this.maxTextureSize));

    // Upload video frame into NATIVE texture (GPU-to-GPU fast path for HTMLVideoElement)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
    gl.bindTexture(gl.TEXTURE_2D, this.nativeTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    this.nativeSize = { width: safeNativeW, height: safeNativeH };

    // Track current live texture handles and dimensions for this frame
    const dims = new Map<string, TextureDimensions>();
    const liveTex = new Map<string, { tex: WebGLTexture; width: number; height: number }>();

    const nativeHandle = { tex: this.nativeTexture, width: safeNativeW, height: safeNativeH };
    dims.set("NATIVE", { width: safeNativeW, height: safeNativeH });
    dims.set("OUTPUT", { width: safeOutW, height: safeOutH });
    dims.set("MAIN", { width: safeNativeW, height: safeNativeH });
    dims.set("HOOKED", { width: safeNativeW, height: safeNativeH });
    liveTex.set("NATIVE", nativeHandle);
    liveTex.set("MAIN", nativeHandle);

    gl.bindVertexArray(this.quadVao);

    let activePassCount = 0;

    for (const compiled of this.activePipeline) {
      const { pass, program, uniforms } = compiled;

      // Sync HOOKED alias to current MAIN dimensions before evaluating expressions
      const currentMain = liveTex.get("MAIN") || nativeHandle;
      dims.set("HOOKED", { width: currentMain.width, height: currentMain.height });

      if (pass.whenExpr) {
        const shouldRun = evalMpvRpn(pass.whenExpr, dims);
        if (!shouldRun) continue;
      }

      const targetW = pass.widthExpr
        ? Math.max(1, Math.min(this.maxTextureSize, Math.round(evalMpvRpn(pass.widthExpr, dims))))
        : currentMain.width;
      const targetH = pass.heightExpr
        ? Math.max(1, Math.min(this.maxTextureSize, Math.round(evalMpvRpn(pass.heightExpr, dims))))
        : currentMain.height;

      const slot = this.getOrCreateSlot(pass.save);
      const writeIdx: 0 | 1 = slot.activeIndex === 0 ? 1 : 0;
      this.ensureSlotTarget(slot, writeIdx, targetW, targetH);

      gl.bindFramebuffer(gl.FRAMEBUFFER, slot.framebuffers[writeIdx]);
      gl.viewport(0, 0, targetW, targetH);
      gl.useProgram(program);

      for (let unit = 0; unit < uniforms.length; unit++) {
        const u = uniforms[unit];
        const source =
          u.bindName === "HOOKED"
            ? liveTex.get("MAIN") || nativeHandle
            : liveTex.get(u.bindName) || nativeHandle;

        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, source.tex);
        if (u.texLoc !== null) gl.uniform1i(u.texLoc, unit);
        if (u.sizeLoc !== null) gl.uniform2f(u.sizeLoc, source.width, source.height);
        if (u.ptLoc !== null) gl.uniform2f(u.ptLoc, 1.0 / source.width, 1.0 / source.height);
      }

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      slot.activeIndex = writeIdx;
      const writtenHandle = {
        tex: slot.textures[writeIdx],
        width: targetW,
        height: targetH,
      };
      liveTex.set(pass.save, writtenHandle);
      dims.set(pass.save, { width: targetW, height: targetH });
      if (pass.save === "MAIN") {
        dims.set("HOOKED", { width: targetW, height: targetH });
      }
      activePassCount++;
    }

    // Final blit to canvas default framebuffer
    const finalMain = liveTex.get("MAIN") || nativeHandle;
    const canvas = gl.canvas as HTMLCanvasElement;
    if (canvas.width !== safeOutW || canvas.height !== safeOutH) {
      canvas.width = safeOutW;
      canvas.height = safeOutH;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, safeOutW, safeOutH);
    gl.useProgram(this.blitProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, finalMain.tex);
    if (this.blitTexLoc !== null) gl.uniform1i(this.blitTexLoc, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);

    return {
      nativeWidth: safeNativeW,
      nativeHeight: safeNativeH,
      outputWidth: safeOutW,
      outputHeight: safeOutH,
      activePassCount,
      frameTimeMs: performance.now() - tStart,
    };
  }

  public dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.gl;

    for (const compiled of this.programCache.values()) {
      gl.deleteProgram(compiled.program);
    }
    this.programCache.clear();
    this.activePipeline = [];

    for (const slot of this.slots.values()) {
      gl.deleteTexture(slot.textures[0]);
      gl.deleteTexture(slot.textures[1]);
      gl.deleteFramebuffer(slot.framebuffers[0]);
      gl.deleteFramebuffer(slot.framebuffers[1]);
    }
    this.slots.clear();

    gl.deleteTexture(this.nativeTexture);
    gl.deleteProgram(this.blitProgram);
    gl.deleteShader(this.vertexShader);
    gl.deleteBuffer(this.quadVbo);
    gl.deleteVertexArray(this.quadVao);
  }
}
