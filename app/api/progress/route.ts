import { NextRequest, NextResponse } from "next/server";
import { BoundedMap } from "@/lib/bounded-map";

export const dynamic = "force-dynamic";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
}

interface ProgressRecord {
  currentTime: number;
  duration: number;
  percent: number;
  anilistId: number | null;
  malId: number | null;
  episode: number;
  audio: string;
  completed: boolean;
  updatedAt: number;
}

// In-memory progress cache, keyed by title + episode + audio (shared by all viewers)
const progressStore = new BoundedMap<string, ProgressRecord>(10000);

/** Coerces a client value to a finite number, so records and keys stay small and predictable. */
function toNumber(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

function normalizeAudio(value: unknown): string {
  return String(value || "sub").slice(0, 32);
}

function progressKey(id: unknown, episode: unknown, audio: unknown): string {
  return `${toNumber(id) || "unknown"}_${toNumber(episode) || 1}_${normalizeAudio(audio)}`;
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { currentTime, duration, percent, anilistId, malId, episode, audio, completed } = body;

    const record: ProgressRecord = {
      currentTime: toNumber(currentTime),
      duration: toNumber(duration),
      percent: toNumber(percent),
      anilistId: toNumber(anilistId) || null,
      malId: toNumber(malId) || null,
      episode: toNumber(episode) || 1,
      audio: normalizeAudio(audio),
      completed: Boolean(completed),
      updatedAt: Date.now(),
    };

    progressStore.set(progressKey(anilistId || malId, episode, audio), record);

    return NextResponse.json(
      {
        success: true,
        saved: true,
        data: record,
      },
      { status: 200, headers: CORS_HEADERS }
    );
  } catch {
    return NextResponse.json(
      { success: false, error: "Failed to save progress" },
      { status: 400, headers: CORS_HEADERS }
    );
  }
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const anilistId = searchParams.get("anilistId") || searchParams.get("anilist_id");
  const malId = searchParams.get("malId") || searchParams.get("mal_id");
  const episode = searchParams.get("episode") || "1";
  const audio = searchParams.get("audio") || "sub";

  const record = progressStore.get(progressKey(anilistId || malId, episode, audio));

  return NextResponse.json(
    {
      success: true,
      data: record || null,
    },
    { status: 200, headers: CORS_HEADERS }
  );
}
