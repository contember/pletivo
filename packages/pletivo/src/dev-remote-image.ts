import dns from "node:dns";
import net from "node:net";

/**
 * Guards the remote sources of the dev server's `/cdn-cgi/image/<options>/<http(s) URL>`
 * route. The URL is request input, so without a check the dev server fetches anything it can
 * reach for anyone who can reach it, services on the local network included.
 *
 * A remote source is fetched only when Astro's `image.domains` or `image.remotePatterns`
 * allow it. pletivo's own config has no such list, so a project without an Astro config has
 * an empty policy and only local sources are served. An allowed host is still refused when
 * any address it resolves to is not public (loopback, private, link-local, …). The fetch
 * connects to the address that was checked, so a second DNS answer cannot swap it, and
 * redirects are followed by hand, each hop checked the same way.
 */

export interface RemotePattern {
  protocol?: string;
  hostname?: string;
  port?: string;
  pathname?: string;
}

export interface RemoteImagePolicy {
  domains: string[];
  remotePatterns: RemotePattern[];
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** What Astro's schema (zod) parses as an object: not an array, Date, Map, Set or thenable. */
function isSchemaObject(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value) || value instanceof Date || value instanceof Map || value instanceof Set) return false;
  return !("then" in value && typeof value.then === "function");
}

/** A pattern whose every field is absent or a string, as Astro's schema requires; else null. */
function parseRemotePattern(pattern: unknown): RemotePattern | null {
  if (!isSchemaObject(pattern)) return null;
  // Unconditional property reads, as zod does them: getters, inherited and non-enumerable
  // fields and Proxy `get` traps all count.
  const fields: { protocol?: unknown; hostname?: unknown; port?: unknown; pathname?: unknown } = pattern;
  const values = {
    protocol: fields.protocol,
    hostname: fields.hostname,
    port: fields.port,
    pathname: fields.pathname,
  };
  if (Object.values(values).some((value) => value !== undefined && typeof value !== "string")) return null;
  return {
    protocol: optionalString(values.protocol),
    hostname: optionalString(values.hostname),
    port: optionalString(values.port),
    pathname: optionalString(values.pathname),
  };
}

/**
 * Astro's `image` config as loaded from the user's file, which nothing has validated.
 * A malformed entry is dropped whole, never read as a wildcard, so it can only narrow
 * what is allowed.
 */
export function parseRemoteImagePolicy(image: unknown): RemoteImagePolicy {
  if (typeof image !== "object" || image === null) return { domains: [], remotePatterns: [] };
  const domains = "domains" in image && Array.isArray(image.domains) ? image.domains : [];
  const patterns = "remotePatterns" in image && Array.isArray(image.remotePatterns) ? image.remotePatterns : [];
  const remotePatterns: RemotePattern[] = [];
  for (const pattern of patterns) {
    const parsed = parseRemotePattern(pattern);
    if (parsed === null) console.warn(`  image.remotePatterns entry ignored, its fields must be strings: ${JSON.stringify(pattern)}`);
    else remotePatterns.push(parsed);
  }
  return {
    domains: domains.filter((domain): domain is string => typeof domain === "string" && domain !== ""),
    remotePatterns,
  };
}

// Matching follows Astro's `isRemoteAllowed` (@astrojs/internal-helpers/remote): `domains`
// match the hostname exactly; a pattern's `*.` / `**.` hostname and `/*` / `/**` pathname
// wildcards match one / any number of labels or segments.

function matchHostname(hostname: string, pattern: string | undefined, allowWildcard: boolean): boolean {
  if (!pattern) return true;
  if (!allowWildcard || !pattern.startsWith("*")) return pattern === hostname;
  if (pattern.startsWith("**.")) {
    const suffix = pattern.slice(2);
    return hostname !== suffix && hostname.endsWith(suffix);
  }
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1);
    if (!hostname.endsWith(suffix)) return false;
    const label = hostname.slice(0, -suffix.length);
    return label !== "" && !label.includes(".");
  }
  return false;
}

function matchPathname(pathname: string, pattern: string | undefined): boolean {
  if (!pattern) return true;
  if (!pattern.endsWith("*")) return pattern === pathname;
  if (pattern.endsWith("/**")) {
    const prefix = pattern.slice(0, -2);
    return pathname !== prefix && pathname.startsWith(prefix);
  }
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -1);
    if (!pathname.startsWith(prefix)) return false;
    return pathname.slice(prefix.length).split("/").filter(Boolean).length === 1;
  }
  return false;
}

export function isRemoteImageAllowed(url: URL, policy: RemoteImagePolicy): boolean {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return (
    policy.domains.some((domain) => matchHostname(url.hostname, domain, false)) ||
    policy.remotePatterns.some(
      (pattern) =>
        (!pattern.protocol || pattern.protocol === url.protocol.slice(0, -1)) &&
        matchHostname(url.hostname, pattern.hostname, true) &&
        (!pattern.port || pattern.port === url.port) &&
        matchPathname(url.pathname, pattern.pathname),
    )
  );
}

/** Addresses that are not the public internet: this host, the local network, special use. */
const NON_PUBLIC = new net.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata services
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) {
  NON_PUBLIC.addSubnet(network, prefix, "ipv4");
  // The same range behind the well-known NAT64 prefix, which a NAT64 gateway translates to it.
  NON_PUBLIC.addSubnet(`64:ff9b::${network}`, 96 + prefix, "ipv6");
}
for (const [network, prefix] of [
  ["::", 96], // unspecified, loopback, IPv4-compatible
  ["64:ff9b:1::", 48], // local-use NAT64
  ["100::", 64], // discard
  ["2001:db8::", 32], // documentation
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local
  ["ff00::", 8], // multicast
] as const) {
  NON_PUBLIC.addSubnet(network, prefix, "ipv6");
}

/** Whether `address` (an IP literal) is on the public internet. IPv4-mapped IPv6 counts as IPv4. */
export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 0) return false;
  return !NON_PUBLIC.check(address, family === 4 ? "ipv4" : "ipv6");
}

export interface RemoteImageIo {
  /** Every address `hostname` resolves to. */
  lookup(hostname: string): Promise<string[]>;
  fetch(url: string, init: BunFetchRequestInit): Promise<Response>;
}

const defaultIo: RemoteImageIo = {
  async lookup(hostname) {
    const answers = await dns.promises.lookup(hostname, { all: true, verbatim: true });
    return answers.map((answer) => answer.address);
  },
  fetch: (url, init) => fetch(url, init),
};

export type RemoteImageResult =
  | { ok: true; bytes: Uint8Array<ArrayBuffer>; contentType: string | null }
  | { ok: false; status: 403 | 404; message: string };

const MAX_REDIRECTS = 5;

/** Fetches `source` if `policy` allows it and every hop resolves to public addresses only. */
export async function fetchRemoteImage(
  source: string,
  policy: RemoteImagePolicy,
  io: RemoteImageIo = defaultIo,
): Promise<RemoteImageResult> {
  let url = URL.canParse(source) ? new URL(source) : null;
  for (let hop = 0; url !== null && hop <= MAX_REDIRECTS; hop++) {
    if (!isRemoteImageAllowed(url, policy)) {
      return { ok: false, status: 403, message: "Remote image host is not in image.domains or image.remotePatterns" };
    }
    // `URL.hostname` keeps the brackets of an IPv6 literal.
    const hostname = url.hostname.replace(/^\[(.*)\]$/, "$1");
    const addresses = await io.lookup(hostname).catch(() => []);
    if (addresses.length === 0) return { ok: false, status: 404, message: "Image source not found" };
    if (!addresses.every(isPublicAddress)) {
      return { ok: false, status: 403, message: "Remote image host resolves to a non-public address" };
    }
    const address = addresses[0]!;
    const pinned = new URL(url);
    pinned.hostname = net.isIPv6(address) ? `[${address}]` : address;
    const response = await io
      .fetch(pinned.href, {
        headers: { Host: url.host },
        redirect: "manual",
        // The certificate is checked against the name, not the address connected to.
        tls: net.isIP(hostname) === 0 ? { serverName: hostname } : undefined,
      })
      .catch(() => null);
    if (response === null) return { ok: false, status: 404, message: "Image source not found" };
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      url = location !== null && URL.canParse(location, url) ? new URL(location, url) : null;
      continue;
    }
    if (!response.ok) return { ok: false, status: 404, message: "Image source not found" };
    return {
      ok: true,
      bytes: new Uint8Array(await response.arrayBuffer()),
      contentType: response.headers.get("content-type"),
    };
  }
  return { ok: false, status: 404, message: "Image source not found" };
}
