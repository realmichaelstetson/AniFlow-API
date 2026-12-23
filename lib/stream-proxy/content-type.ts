const SAFE_CONTENT_TYPE =
  /^(?:(?:video|audio)\/[\w.+-]+|image\/(?!svg)[\w.+-]+|text\/(?:plain|vtt)|application\/(?:octet-stream|json|vnd\.apple\.mpegurl|x-mpegurl|mp4))\s*(?:;|$)/i;

/**
 * Content type to use when relaying an upstream response from our own origin.
 *
 * Types a browser would render or execute (HTML, SVG, XML, scripts) are served as a plain
 * download, so a proxied page can never run as if it were part of this site.
 */
export function relayContentType(contentType: string | null | undefined): string {
  const value = (contentType || "").trim();
  return SAFE_CONTENT_TYPE.test(value) ? value : "application/octet-stream";
}
