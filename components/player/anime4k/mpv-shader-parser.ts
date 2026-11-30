export type MpvHookStage = "MAIN" | "PREKERNEL";

export interface MpvShaderPass {
  id: string;
  desc: string;
  hook: MpvHookStage;
  binds: string[];
  save: string;
  widthExpr: string | null;
  heightExpr: string | null;
  whenExpr: string | null;
  components: number;
  fragmentSource: string;
}

export interface TextureDimensions {
  width: number;
  height: number;
}

/**
 * Evaluates an mpv RPN directive expression (used in //!WIDTH, //!HEIGHT, //!WHEN).
 */
export function evalMpvRpn(
  expr: string,
  dims: Map<string, TextureDimensions>
): number {
  const tokens = expr.trim().split(/\s+/);
  const stack: number[] = [];

  for (const tok of tokens) {
    if (!tok) continue;

    if (tok.endsWith(".w") || tok.endsWith(".h")) {
      const dotIdx = tok.lastIndexOf(".");
      const name = tok.slice(0, dotIdx);
      const axis = tok.slice(dotIdx + 1);
      const dim = dims.get(name);
      stack.push(dim ? (axis === "w" ? dim.width : dim.height) : 0);
      continue;
    }

    switch (tok) {
      case "+": {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a + b);
        break;
      }
      case "-": {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a - b);
        break;
      }
      case "*": {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a * b);
        break;
      }
      case "/": {
        const b = stack.pop() ?? 1;
        const a = stack.pop() ?? 0;
        stack.push(b === 0 ? 0 : a / b);
        break;
      }
      case "<": {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a < b ? 1 : 0);
        break;
      }
      case ">": {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a > b ? 1 : 0);
        break;
      }
      case "<=": {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a <= b ? 1 : 0);
        break;
      }
      case ">=": {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a >= b ? 1 : 0);
        break;
      }
      case "=":
      case "==": {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a === b ? 1 : 0);
        break;
      }
      case "!=": {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a !== b ? 1 : 0);
        break;
      }
      case "&":
      case "and": {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a !== 0 && b !== 0 ? 1 : 0);
        break;
      }
      case "|":
      case "or": {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a !== 0 || b !== 0 ? 1 : 0);
        break;
      }
      case "!":
      case "not": {
        const a = stack.pop() ?? 0;
        stack.push(a === 0 ? 1 : 0);
        break;
      }
      default: {
        const n = Number.parseFloat(tok);
        stack.push(Number.isFinite(n) ? n : 0);
        break;
      }
    }
  }

  return stack.pop() ?? 0;
}

function buildWebGL2FragmentShader(
  binds: string[],
  hook: MpvHookStage,
  body: string
): string {
  const uniqueBinds = Array.from(new Set(binds));
  const lines: string[] = [
    "#version 300 es",
    "precision highp float;",
    "precision highp int;",
    "",
    "in vec2 vTexCoord;",
    "out vec4 fragColor;",
    "",
  ];

  for (const name of uniqueBinds) {
    lines.push(
      `uniform sampler2D u_tex_${name};`,
      `uniform vec2 u_size_${name};`,
      `uniform vec2 u_pt_${name};`,
      `#define ${name}_pos vTexCoord`,
      `#define ${name}_size u_size_${name}`,
      `#define ${name}_pt u_pt_${name}`,
      `#define ${name}_tex(pos) texture(u_tex_${name}, (pos))`,
      `#define ${name}_texOff(off) texture(u_tex_${name}, vTexCoord + vec2(off) * u_pt_${name})`,
      ""
    );
  }

  // Clamp_Highlights Pass 1 binds HOOKED and calls MAIN_texOff without binding MAIN explicitly.
  if (
    (hook === "MAIN" || hook === "PREKERNEL") &&
    uniqueBinds.includes("HOOKED") &&
    !uniqueBinds.includes("MAIN")
  ) {
    lines.push(
      "#define MAIN_pos HOOKED_pos",
      "#define MAIN_size HOOKED_size",
      "#define MAIN_pt HOOKED_pt",
      "#define MAIN_tex(pos) HOOKED_tex(pos)",
      "#define MAIN_texOff(off) HOOKED_texOff(off)",
      ""
    );
  }

  lines.push(body.trim(), "", "void main() {", "  fragColor = hook();", "}");
  return lines.join("\n");
}

interface RawPassAccumulator {
  desc: string;
  hook: MpvHookStage;
  binds: string[];
  save: string | null;
  widthExpr: string | null;
  heightExpr: string | null;
  whenExpr: string | null;
  components: number;
  bodyLines: string[];
  hasSeenHook: boolean;
  hasBodyCode: boolean;
}

function createEmptyAccumulator(): RawPassAccumulator {
  return {
    desc: "Anime4K Pass",
    hook: "MAIN",
    binds: [],
    save: null,
    widthExpr: null,
    heightExpr: null,
    whenExpr: null,
    components: 4,
    bodyLines: [],
    hasSeenHook: false,
    hasBodyCode: false,
  };
}

/**
 * Parses an mpv user-shader GLSL file from bloc97/Anime4K into ordered WebGL2 passes.
 */
export function parseMpvShaderFile(
  source: string,
  fileKey: string
): MpvShaderPass[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const rawPasses: RawPassAccumulator[] = [];
  let current = createEmptyAccumulator();

  const flushCurrent = () => {
    if (current.hasSeenHook && current.bodyLines.length > 0) {
      rawPasses.push(current);
    }
    current = createEmptyAccumulator();
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (trimmed.startsWith("//!")) {
      // Transitioning from shader body to a new pass header
      if (current.hasBodyCode) {
        flushCurrent();
      }

      const content = trimmed.slice(3).trim();
      const spaceIdx = content.search(/\s/);
      const directive =
        spaceIdx === -1 ? content.toUpperCase() : content.slice(0, spaceIdx).toUpperCase();
      const arg = spaceIdx === -1 ? "" : content.slice(spaceIdx + 1).trim();

      switch (directive) {
        case "DESC":
          current.desc = arg || current.desc;
          break;
        case "HOOK":
          current.hasSeenHook = true;
          current.hook = arg.toUpperCase() === "PREKERNEL" ? "PREKERNEL" : "MAIN";
          break;
        case "BIND":
          if (arg) current.binds.push(arg);
          break;
        case "SAVE":
          if (arg) current.save = arg;
          break;
        case "WIDTH":
          if (arg) current.widthExpr = arg;
          break;
        case "HEIGHT":
          if (arg) current.heightExpr = arg;
          break;
        case "WHEN":
          if (arg) current.whenExpr = arg;
          break;
        case "COMPONENTS": {
          const parsed = Number.parseInt(arg, 10);
          if (parsed >= 1 && parsed <= 4) current.components = parsed;
          break;
        }
      }
      continue;
    }

    if (!current.hasSeenHook) {
      // Skip license headers / comments before the first pass
      continue;
    }

    if (trimmed.length > 0 && !trimmed.startsWith("//")) {
      current.hasBodyCode = true;
    }
    current.bodyLines.push(rawLine);
  }

  flushCurrent();

  return rawPasses.map((p, index) => {
    const saveTarget = p.save || "MAIN";
    const body = p.bodyLines.join("\n");
    return {
      id: `${fileKey}::${index}`,
      desc: p.desc,
      hook: p.hook,
      binds: p.binds,
      save: saveTarget,
      widthExpr: p.widthExpr,
      heightExpr: p.heightExpr,
      whenExpr: p.whenExpr,
      components: p.components,
      fragmentSource: buildWebGL2FragmentShader(p.binds, p.hook, body),
    };
  });
}

/**
 * Orders passes across multiple mpv shaders by hook stage:
 * all MAIN passes in order, then all PREKERNEL passes in order.
 */
export function combineMpvPasses(shaderPassLists: MpvShaderPass[][]): MpvShaderPass[] {
  const mainPasses: MpvShaderPass[] = [];
  const prekernelPasses: MpvShaderPass[] = [];

  for (const list of shaderPassLists) {
    for (const pass of list) {
      if (pass.hook === "PREKERNEL") {
        prekernelPasses.push(pass);
      } else {
        mainPasses.push(pass);
      }
    }
  }

  return [...mainPasses, ...prekernelPasses];
}
