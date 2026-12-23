/**
 * Loads playlists, segments and keys for server-side consumers such as the downloader.
 *
 * Our own `/api/proxy/*` URLs are dispatched to their route handlers in-process. Requesting them
 * over the network would mean trusting the client's Host header to say where this server lives.
 */
import { NextRequest } from "next/server";
import axios from "axios";
import { GET as keyGET } from "@/app/api/proxy/key/route";
import { GET as m3u8GET } from "@/app/api/proxy/m3u8/route";
import { GET as segmentGET } from "@/app/api/proxy/segment/route";
import { GET as tsGET } from "@/app/api/proxy/ts/route";
import { MAX_MEDIA_BYTES, assertSafeUrl, createGuardedAxiosConfig } from "@/lib/ssrf-guard";

export interface StreamResource {
  ok: boolean;
  status: number;
  /** Final URL, used as the base for relative playlist entries. */
  url: string;
  body: Buffer;
}

const PROXY_HANDLERS = new Map<string, (request: NextRequest) => Promise<Response>>([
  ["/api/proxy/key", keyGET],
  ["/api/proxy/m3u8", m3u8GET],
  ["/api/proxy/segment", segmentGET],
  ["/api/proxy/ts", tsGET],
]);

const externalAxios = axios.create({
  ...createGuardedAxiosConfig(),
  responseType: "arraybuffer",
  maxContentLength: MAX_MEDIA_BYTES,
  validateStatus: () => true,
});

export async function fetchStreamResource(url: string, signal: AbortSignal): Promise<StreamResource> {
  const handler = PROXY_HANDLERS.get(new URL(url).pathname);
  if (handler) {
    const res = await handler(new NextRequest(url, { signal }));
    return { ok: res.ok, status: res.status, url, body: Buffer.from(await res.arrayBuffer()) };
  }

  assertSafeUrl(url);
  const res = await externalAxios.get(url, { signal });
  return {
    ok: res.status >= 200 && res.status < 300,
    status: res.status,
    url: res.request?.res?.responseUrl || url,
    body: Buffer.from(res.data),
  };
}
