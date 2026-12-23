/**
 * Shared Validation and Security Helpers
 */
import { BlockList, isIP } from "net";

const blockedIpv4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.168.0.0", 16], // private
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) {
  blockedIpv4.addSubnet(network, prefix, "ipv4");
}
// 198.18.0.0/15 is deliberately absent: fake-IP VPN clients (Clash, sing-box) resolve every
// public hostname into it, so blocking it would break the proxy on those machines.

const blockedIpv6 = new BlockList();
for (const [network, prefix] of [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // deprecated site-local
  ["ff00::", 8], // multicast
] as const) {
  blockedIpv6.addSubnet(network, prefix, "ipv6");
}

/** Returns the IPv4 address carried inside an IPv4-mapped, NAT64 or 6to4 IPv6 address. */
function embeddedIpv4(address: string): string | null {
  let groups: string[];
  try {
    // The URL parser canonicalises every IPv6 spelling to compressed lowercase hex groups
    const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
    const [head, tail] = canonical.split("::");
    const left = head ? head.split(":") : [];
    const right = tail ? tail.split(":") : [];
    groups = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  } catch {
    return null;
  }

  const words = groups.map((g) => parseInt(g, 16));
  const toIpv4 = (hi: number, lo: number) => [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");

  const leadingZeros = words.slice(0, 5).every((w) => w === 0);
  if (leadingZeros && (words[5] === 0xffff || words[5] === 0)) return toIpv4(words[6], words[7]);
  if (words[0] === 0x64 && words[1] === 0xff9b) return toIpv4(words[6], words[7]);
  if (words[0] === 0x2002) return toIpv4(words[1], words[2]);
  return null;
}

function isLoopbackAddress(address: string): boolean {
  if (isIP(address) === 4) return address.startsWith("127.");
  return address === "::1" || Boolean(embeddedIpv4(address)?.startsWith("127."));
}

/** Loopback targets are reachable only when explicitly enabled for local testing. */
function isLocalProxyAllowed(): boolean {
  return process.env.ALLOW_LOCAL_PROXY === "true";
}

/**
 * Whether a resolved IP address may be contacted on behalf of a client.
 */
export function isPublicAddress(rawAddress: string): boolean {
  const address = rawAddress.split("%")[0].toLowerCase();
  const family = isIP(address);
  if (family === 0) return false;
  if (isLocalProxyAllowed() && isLoopbackAddress(address)) return true;
  if (family === 4) return !blockedIpv4.check(address, "ipv4");
  if (blockedIpv6.check(address, "ipv6")) return false;

  const ipv4 = embeddedIpv4(address);
  return !ipv4 || !blockedIpv4.check(ipv4, "ipv4");
}

/**
 * Validates whether a given URL is safe for server-side fetching (SSRF Protection).
 * Blocks internal hostnames, private IPv4/IPv6 networks, cloud metadata endpoints,
 * and dangerous protocols.
 *
 * This only inspects the URL itself. Requests must also go through the agents in
 * `lib/ssrf-guard`, which check what the hostname resolves to and where it redirects.
 */
export function isSafePublicUrl(urlString: string): boolean {
  if (!urlString || typeof urlString !== "string") return false;

  let url: URL;
  try {
    url = new URL(urlString.trim());
  } catch {
    return false;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return false;

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(hostname)) return isPublicAddress(hostname);

  if (hostname === "localhost" || hostname.endsWith(".localhost")) return isLocalProxyAllowed();

  // Single-label and internal-suffix names only ever resolve inside a private network
  return hostname.includes(".") && !/\.(local|internal|intranet|lan|home\.arpa)$/.test(hostname);
}
