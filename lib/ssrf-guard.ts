/**
 * Outbound request guards for URLs that a client, or an upstream playlist, can influence.
 *
 * Checking the URL string is not enough: a public hostname can resolve to a private address
 * and a public server can redirect to one. These helpers enforce the rules at connection
 * time, so the address that was checked is the address that gets used.
 */
import dns from "dns";
import http from "http";
import https from "https";
import type { LookupFunction } from "net";
import type { AxiosRequestConfig } from "axios";
import { isPublicAddress, isSafePublicUrl } from "@/shared/validators";

export const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
export const MAX_TEXT_BYTES = 10 * 1024 * 1024;

export class BlockedUrlError extends Error {
  constructor() {
    super("Prohibited URL (SSRF protection)");
    this.name = "BlockedUrlError";
  }
}

/** Operator-configured egress proxies often live on a private network and must stay reachable. */
const trustedProxyHosts = new Set<string>();
for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
  const value = process.env[name] || process.env[name.toLowerCase()];
  if (!value) continue;
  try {
    trustedProxyHosts.add(new URL(value).hostname.toLowerCase());
  } catch {}
}

export function assertSafeUrl(url: string): void {
  if (!isSafePublicUrl(url) || trustedProxyHosts.has(new URL(url).hostname.toLowerCase())) {
    throw new BlockedUrlError();
  }
}

/** Drop-in `dns.lookup` that refuses hostnames resolving to non-public addresses. */
export const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const trusted = trustedProxyHosts.has(hostname.toLowerCase());
    if (addresses.length === 0 || (!trusted && !addresses.every((a) => isPublicAddress(a.address)))) {
      return callback(new BlockedUrlError(), "", 0);
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

/** Like `assertSafeUrl`, but also rejects hostnames that resolve to a non-public address. */
export async function assertPublicHost(url: string): Promise<void> {
  assertSafeUrl(url);
  const { hostname } = new URL(url);
  if (hostname.startsWith("[")) return; // IPv6 literal, already checked above
  await new Promise<void>((resolve, reject) => {
    guardedLookup(hostname, { all: true }, (err) => (err ? reject(err) : resolve()));
  });
}

/**
 * Axios settings for untrusted URLs. Pair with `assertSafeUrl` on the initial URL, because
 * Node skips DNS lookup (and therefore `guardedLookup`) when the host is an IP literal.
 */
export function createGuardedAxiosConfig(agentOptions: http.AgentOptions = {}): AxiosRequestConfig {
  const options = { keepAlive: true, maxFreeSockets: 10, timeout: 30000, ...agentOptions, lookup: guardedLookup };
  return {
    httpAgent: new http.Agent(options),
    httpsAgent: new https.Agent(options),
    maxRedirects: 5,
    beforeRedirect: (redirect) => assertSafeUrl(redirect.href),
  };
}

/**
 * Equivalent settings for got-scraping. Call `assertPublicHost` on the initial URL first:
 * its HTTP/2 detection opens a TLS connection of its own that does not use `dnsLookup`.
 */
export const guardedGotOptions = {
  dnsLookup: guardedLookup,
  hooks: {
    beforeRedirect: [(options: { url?: URL | string }) => assertPublicHost(String(options.url))],
  },
};
