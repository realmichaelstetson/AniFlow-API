export type Anime4KMode =
  | "off"
  | "mode-a"
  | "mode-b"
  | "mode-c"
  | "mode-aa"
  | "mode-bb"
  | "mode-ca";

export type Anime4KTier = "fast" | "balanced" | "hq";

export type Anime4KTargetScale = "auto" | "2x";

export interface AnimeUpscaleSettings {
  mode: Anime4KMode;
  tier: Anime4KTier;
  targetScale: Anime4KTargetScale;
  clampHighlights: boolean;
  darkenLines: boolean;
  thinLines: boolean;
}

export const DEFAULT_UPSCALE_SETTINGS: AnimeUpscaleSettings = {
  mode: "off",
  tier: "fast",
  targetScale: "auto",
  clampHighlights: true,
  darkenLines: false,
  thinLines: false,
};

export interface Anime4KModeOption {
  id: Anime4KMode;
  label: string;
  shortLabel: string;
  hint: string;
}

export const ANIME4K_MODE_OPTIONS: Anime4KModeOption[] = [
  { id: "off", label: "Off", shortLabel: "Off", hint: "Original" },
  { id: "mode-a", label: "Mode A", shortLabel: "Mode A", hint: "1080p · Sharp" },
  { id: "mode-b", label: "Mode B", shortLabel: "Mode B", hint: "720p · Anti-Ring" },
  { id: "mode-c", label: "Mode C", shortLabel: "Mode C", hint: "480p · Denoise" },
  { id: "mode-aa", label: "Mode A+A", shortLabel: "A+A", hint: "Max Detail" },
  { id: "mode-bb", label: "Mode B+B", shortLabel: "B+B", hint: "Soft Detail" },
  { id: "mode-ca", label: "Mode C+A", shortLabel: "C+A", hint: "Denoise + Line" },
];

export const ANIME4K_TIER_OPTIONS: Array<{
  id: Anime4KTier;
  label: string;
  hint: string;
}> = [
  { id: "fast", label: "Fast", hint: "M / S" },
  { id: "balanced", label: "Balanced", hint: "L / M" },
  { id: "hq", label: "HQ", hint: "VL / M" },
];

export function getAnime4KModeShortLabel(mode: Anime4KMode): string {
  return ANIME4K_MODE_OPTIONS.find((m) => m.id === mode)?.shortLabel ?? "Off";
}

export function getAnime4KModeLabel(mode: Anime4KMode): string {
  return ANIME4K_MODE_OPTIONS.find((m) => m.id === mode)?.label ?? "Off";
}

export function sanitizeUpscaleSettings(raw: unknown): AnimeUpscaleSettings {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_UPSCALE_SETTINGS };
  const obj = raw as Record<string, unknown>;
  const validModes = new Set<Anime4KMode>(ANIME4K_MODE_OPTIONS.map((m) => m.id));
  const validTiers = new Set<Anime4KTier>(["fast", "balanced", "hq"]);
  const validScales = new Set<Anime4KTargetScale>(["auto", "2x"]);

  return {
    mode: validModes.has(obj.mode as Anime4KMode)
      ? (obj.mode as Anime4KMode)
      : DEFAULT_UPSCALE_SETTINGS.mode,
    tier: validTiers.has(obj.tier as Anime4KTier)
      ? (obj.tier as Anime4KTier)
      : DEFAULT_UPSCALE_SETTINGS.tier,
    targetScale: validScales.has(obj.targetScale as Anime4KTargetScale)
      ? (obj.targetScale as Anime4KTargetScale)
      : DEFAULT_UPSCALE_SETTINGS.targetScale,
    clampHighlights:
      typeof obj.clampHighlights === "boolean"
        ? obj.clampHighlights
        : DEFAULT_UPSCALE_SETTINGS.clampHighlights,
    darkenLines:
      typeof obj.darkenLines === "boolean"
        ? obj.darkenLines
        : DEFAULT_UPSCALE_SETTINGS.darkenLines,
    thinLines:
      typeof obj.thinLines === "boolean"
        ? obj.thinLines
        : DEFAULT_UPSCALE_SETTINGS.thinLines,
  };
}

const SHADER_BASE = "/shaders/anime4k";

function shaderUrl(filename: string): string {
  return `${SHADER_BASE}/${filename}`;
}

/**
 * Builds the ordered list of bloc97/Anime4K v4.x GLSL shader files
 * matching the official mpv presets (Low-end M/S, Balanced L/M, High-end VL/M).
 */
export function buildAnime4KShaderUrls(settings: AnimeUpscaleSettings): string[] {
  if (settings.mode === "off") return [];

  const primary =
    settings.tier === "hq" ? "VL" : settings.tier === "balanced" ? "L" : "M";
  const secondary =
    settings.tier === "hq" || settings.tier === "balanced" ? "M" : "S";

  const urls: string[] = [];

  if (settings.clampHighlights) {
    urls.push(shaderUrl("Anime4K_Clamp_Highlights.glsl"));
  }
  if (settings.thinLines) {
    urls.push(shaderUrl("Anime4K_Thin_Fast.glsl"));
  }
  if (settings.darkenLines) {
    urls.push(shaderUrl("Anime4K_Darken_Fast.glsl"));
  }

  switch (settings.mode) {
    case "mode-a":
      urls.push(
        shaderUrl(`Anime4K_Restore_CNN_${primary}.glsl`),
        shaderUrl(`Anime4K_Upscale_CNN_x2_${primary}.glsl`),
        shaderUrl("Anime4K_AutoDownscalePre_x2.glsl"),
        shaderUrl("Anime4K_AutoDownscalePre_x4.glsl"),
        shaderUrl(`Anime4K_Upscale_CNN_x2_${secondary}.glsl`)
      );
      break;

    case "mode-b":
      urls.push(
        shaderUrl(`Anime4K_Restore_CNN_Soft_${primary}.glsl`),
        shaderUrl(`Anime4K_Upscale_CNN_x2_${primary}.glsl`),
        shaderUrl("Anime4K_AutoDownscalePre_x2.glsl"),
        shaderUrl("Anime4K_AutoDownscalePre_x4.glsl"),
        shaderUrl(`Anime4K_Upscale_CNN_x2_${secondary}.glsl`)
      );
      break;

    case "mode-c":
      urls.push(
        shaderUrl(`Anime4K_Upscale_Denoise_CNN_x2_${primary}.glsl`),
        shaderUrl("Anime4K_AutoDownscalePre_x2.glsl"),
        shaderUrl("Anime4K_AutoDownscalePre_x4.glsl"),
        shaderUrl(`Anime4K_Upscale_CNN_x2_${secondary}.glsl`)
      );
      break;

    case "mode-aa":
      urls.push(
        shaderUrl(`Anime4K_Restore_CNN_${primary}.glsl`),
        shaderUrl(`Anime4K_Upscale_CNN_x2_${primary}.glsl`),
        shaderUrl("Anime4K_AutoDownscalePre_x2.glsl"),
        shaderUrl("Anime4K_AutoDownscalePre_x4.glsl"),
        shaderUrl(`Anime4K_Restore_CNN_${secondary}.glsl`),
        shaderUrl(`Anime4K_Upscale_CNN_x2_${secondary}.glsl`)
      );
      break;

    case "mode-bb":
      urls.push(
        shaderUrl(`Anime4K_Restore_CNN_Soft_${primary}.glsl`),
        shaderUrl(`Anime4K_Upscale_CNN_x2_${primary}.glsl`),
        shaderUrl("Anime4K_AutoDownscalePre_x2.glsl"),
        shaderUrl("Anime4K_AutoDownscalePre_x4.glsl"),
        shaderUrl(`Anime4K_Restore_CNN_Soft_${secondary}.glsl`),
        shaderUrl(`Anime4K_Upscale_CNN_x2_${secondary}.glsl`)
      );
      break;

    case "mode-ca":
      urls.push(
        shaderUrl(`Anime4K_Upscale_Denoise_CNN_x2_${primary}.glsl`),
        shaderUrl("Anime4K_AutoDownscalePre_x2.glsl"),
        shaderUrl("Anime4K_AutoDownscalePre_x4.glsl"),
        shaderUrl(`Anime4K_Restore_CNN_${secondary}.glsl`),
        shaderUrl(`Anime4K_Upscale_CNN_x2_${secondary}.glsl`)
      );
      break;
  }

  return urls;
}
