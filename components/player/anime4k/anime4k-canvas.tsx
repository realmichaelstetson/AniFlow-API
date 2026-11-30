"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  AnimeUpscaleSettings,
  buildAnime4KShaderUrls,
} from "./presets";
import {
  MpvShaderPass,
  combineMpvPasses,
  parseMpvShaderFile,
} from "./mpv-shader-parser";
import {
  Anime4KWebGLRenderer,
  RenderFrameResult,
  checkAnime4KWebGL2Support,
} from "./webgl2-renderer";

// In-memory cache for fetched & parsed mpv GLSL shader files
const shaderPassCache = new Map<string, Promise<MpvShaderPass[]>>();

function loadParsedShader(url: string): Promise<MpvShaderPass[]> {
  let cached = shaderPassCache.get(url);
  if (!cached) {
    cached = fetch(url)
      .then((res) => {
        if (!res.ok) {
          throw new Error(`Failed to load shader (${res.status}): ${url}`);
        }
        return res.text();
      })
      .then((text) => parseMpvShaderFile(text, url))
      .catch((err) => {
        shaderPassCache.delete(url);
        throw err;
      });
    shaderPassCache.set(url, cached);
  }
  return cached;
}

export interface Anime4KCanvasProps {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  containerRef: React.RefObject<HTMLDivElement | null>;
  enabled: boolean;
  settings: AnimeUpscaleSettings;
  streamUrl: string | null;
  onUnsupported?: (reason: string) => void;
  onRenderInfo?: (info: RenderFrameResult | null) => void;
}

function computeTargetDimensions(
  video: HTMLVideoElement,
  container: HTMLDivElement | null,
  targetScale: AnimeUpscaleSettings["targetScale"],
  maxTexSize: number
): { width: number; height: number } {
  const vw = video.videoWidth || 1280;
  const vh = video.videoHeight || 720;
  const aspect = vw / vh;

  if (targetScale === "2x") {
    const capW = Math.min(3840, maxTexSize);
    const capH = Math.min(2160, maxTexSize);
    let outW = vw * 2;
    let outH = vh * 2;
    if (outW > capW) {
      outW = capW;
      outH = Math.round(outW / aspect);
    }
    if (outH > capH) {
      outH = capH;
      outW = Math.round(outH * aspect);
    }
    return { width: Math.max(1, outW), height: Math.max(1, outH) };
  }

  const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 2.5) : 1;
  const rect = container?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    return {
      width: Math.min(vw, maxTexSize),
      height: Math.min(vh, maxTexSize),
    };
  }

  const cw = rect.width;
  const ch = rect.height;
  const containerAspect = cw / ch;

  let fittedCssW: number;
  let fittedCssH: number;
  if (containerAspect > aspect) {
    fittedCssH = ch;
    fittedCssW = ch * aspect;
  } else {
    fittedCssW = cw;
    fittedCssH = cw / aspect;
  }

  const outW = Math.max(1, Math.min(maxTexSize, Math.round(fittedCssW * dpr)));
  const outH = Math.max(1, Math.min(maxTexSize, Math.round(fittedCssH * dpr)));
  return { width: outW, height: outH };
}

export function Anime4KCanvas({
  videoRef,
  containerRef,
  enabled,
  settings,
  streamUrl,
  onUnsupported,
  onRenderInfo,
}: Anime4KCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<Anime4KWebGLRenderer | null>(null);
  const [hasFirstFrame, setHasFirstFrame] = useState(false);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const onUnsupportedRef = useRef(onUnsupported);
  onUnsupportedRef.current = onUnsupported;
  const onRenderInfoRef = useRef(onRenderInfo);
  onRenderInfoRef.current = onRenderInfo;

  useEffect(() => {
    if (!enabled || settings.mode === "off") {
      setHasFirstFrame(false);
      onRenderInfoRef.current?.(null);
      if (rendererRef.current) {
        rendererRef.current.dispose();
        rendererRef.current = null;
      }
      return;
    }

    const support = checkAnime4KWebGL2Support();
    if (!support.supported) {
      setHasFirstFrame(false);
      onRenderInfoRef.current?.(null);
      onUnsupportedRef.current?.(
        support.reason || "WebGL2 float buffers are unsupported in this browser"
      );
      return;
    }

    const canvas = canvasRef.current;
    const video = videoRef.current;
    if (!canvas || !video) return;

    if (video.readyState < 2) {
      setHasFirstFrame(false);
    }

    let cancelled = false;
    let renderer = rendererRef.current;
    if (!renderer) {
      try {
        renderer = new Anime4KWebGLRenderer(canvas);
        rendererRef.current = renderer;
      } catch (err: any) {
        onUnsupportedRef.current?.(err?.message || "Failed to initialize WebGL2");
        return;
      }
    }

    const shaderUrls = buildAnime4KShaderUrls(settings);
    let pipelineReady = false;
    let rvfcId: number | null = null;
    let rafId: number | null = null;
    let lastInfoEmit = 0;
    let lastVideoTime = -1;
    let hasRenderedThisPipeline = false;

    const renderNow = () => {
      if (cancelled || !renderer || !pipelineReady) return;
      if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
      try {
        const { width, height } = computeTargetDimensions(
          video,
          containerRef.current,
          settingsRef.current.targetScale,
          renderer.maxTextureSize
        );
        const result = renderer.renderFrame(video, width, height);
        if (result) {
          if (!hasRenderedThisPipeline) {
            hasRenderedThisPipeline = true;
            setHasFirstFrame(true);
          }
          const now = performance.now();
          if (now - lastInfoEmit > 450 || lastInfoEmit === 0) {
            lastInfoEmit = now;
            onRenderInfoRef.current?.(result);
          }
        }
      } catch (err: any) {
        cancelled = true;
        setHasFirstFrame(false);
        onRenderInfoRef.current?.(null);
        onUnsupportedRef.current?.(
          err?.name === "SecurityError"
            ? "Video stream CORS prevents WebGL upscaling on this server"
            : err?.message || "Anime4K rendering error"
        );
      }
    };

    const videoWithRvfc = video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
      cancelVideoFrameCallback?: (handle: number) => void;
    };

    const scheduleLoop = () => {
      if (cancelled) return;
      if (typeof videoWithRvfc.requestVideoFrameCallback === "function") {
        const onFrame = () => {
          if (cancelled) return;
          renderNow();
          rvfcId = videoWithRvfc.requestVideoFrameCallback!(onFrame);
        };
        rvfcId = videoWithRvfc.requestVideoFrameCallback(onFrame);
      } else {
        const onRaf = () => {
          if (cancelled) return;
          if (!video.paused || video.currentTime !== lastVideoTime || !hasRenderedThisPipeline) {
            lastVideoTime = video.currentTime;
            renderNow();
          }
          rafId = requestAnimationFrame(onRaf);
        };
        rafId = requestAnimationFrame(onRaf);
      }
    };

    const handleVideoEvent = () => {
      lastInfoEmit = 0;
      renderNow();
    };

    const resizeObserver =
      typeof ResizeObserver !== "undefined" && containerRef.current
        ? new ResizeObserver(() => {
            lastInfoEmit = 0;
            renderNow();
          })
        : null;
    if (resizeObserver && containerRef.current) {
      resizeObserver.observe(containerRef.current);
    }

    video.addEventListener("loadeddata", handleVideoEvent);
    video.addEventListener("canplay", handleVideoEvent);
    video.addEventListener("playing", handleVideoEvent);
    video.addEventListener("seeked", handleVideoEvent);
    video.addEventListener("resize", handleVideoEvent);

    Promise.all(shaderUrls.map(loadParsedShader))
      .then((passLists) => {
        if (cancelled || !renderer) return;
        const combined = combineMpvPasses(passLists);
        renderer.setPasses(combined);
        pipelineReady = true;
        renderNow();
        scheduleLoop();
      })
      .catch((err: any) => {
        if (cancelled) return;
        setHasFirstFrame(false);
        onUnsupportedRef.current?.(err?.message || "Failed to compile Anime4K shaders");
      });

    return () => {
      cancelled = true;
      if (rvfcId !== null && typeof videoWithRvfc.cancelVideoFrameCallback === "function") {
        videoWithRvfc.cancelVideoFrameCallback(rvfcId);
      }
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
      }
      resizeObserver?.disconnect();
      video.removeEventListener("loadeddata", handleVideoEvent);
      video.removeEventListener("canplay", handleVideoEvent);
      video.removeEventListener("playing", handleVideoEvent);
      video.removeEventListener("seeked", handleVideoEvent);
      video.removeEventListener("resize", handleVideoEvent);
    };
  }, [
    enabled,
    settings.mode,
    settings.tier,
    settings.targetScale,
    settings.clampHighlights,
    settings.darkenLines,
    settings.thinLines,
    streamUrl,
    videoRef,
    containerRef,
  ]);

  // Dispose WebGL resources on unmount
  useEffect(() => {
    return () => {
      if (rendererRef.current) {
        rendererRef.current.dispose();
        rendererRef.current = null;
      }
    };
  }, []);

  if (!enabled || settings.mode === "off") return null;

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={
        hasFirstFrame
          ? "absolute inset-0 w-full h-full object-contain pointer-events-none z-[1]"
          : "hidden"
      }
    />
  );
}
