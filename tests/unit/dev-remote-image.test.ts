import { describe, expect, test } from "bun:test";
import {
  fetchRemoteImage,
  isPublicAddress,
  isRemoteImageAllowed,
  parseRemoteImagePolicy,
  type RemoteImageIo,
} from "../../packages/pletivo/src/dev-remote-image";

const PUBLIC_ADDRESS = "93.184.215.14";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

/** DNS answers from `hosts`; every fetch is recorded and answered by `reply`. */
function stubIo(hosts: Record<string, string[]>, reply: (url: string) => Response = () => new Response(PNG)) {
  const fetches: { url: string; init: BunFetchRequestInit }[] = [];
  const io: RemoteImageIo = {
    lookup: async (hostname) => hosts[hostname] ?? [],
    fetch: async (url, init) => {
      fetches.push({ url, init });
      return reply(url);
    },
  };
  return { io, fetches };
}

describe("parseRemoteImagePolicy", () => {
  test("keeps string domains and well-formed patterns", () => {
    expect(
      parseRemoteImagePolicy({
        domains: ["a.example", 1, ""],
        remotePatterns: [{ protocol: "https", hostname: "**.example.com" }, "nope", null],
      }),
    ).toEqual({
      domains: ["a.example"],
      remotePatterns: [{ protocol: "https", hostname: "**.example.com", port: undefined, pathname: undefined }],
    });
  });

  test("a pattern with a field of another type is dropped whole, not read as a wildcard", () => {
    const policy = parseRemoteImagePolicy({
      remotePatterns: [{ hostname: ["img.example.test"] }, { hostname: "img.example.test", port: 8443 }, [], ["img.example.test"]],
    });
    expect(policy.remotePatterns).toEqual([]);
    expect(isRemoteImageAllowed(new URL("https://unlisted.test/a.png"), policy)).toBe(false);
    expect(isRemoteImageAllowed(new URL("https://img.example.test:9999/a.png"), policy)).toBe(false);
  });

  test("fields are read as Astro's schema reads them, so a getter or inherited restriction is kept", () => {
    class Pattern {
      get hostname() {
        return "img.example.test";
      }
    }
    const inherited = Object.create({ hostname: "img.example.test" });
    const hidden = Object.defineProperty({}, "hostname", { value: "img.example.test", enumerable: false });
    const proxied = new Proxy({}, { has: () => true, get: (_target, key) => (key === "hostname" ? "img.example.test" : undefined) });
    for (const pattern of [new Pattern(), inherited, hidden, proxied]) {
      const policy = parseRemoteImagePolicy({ remotePatterns: [pattern] });
      expect(isRemoteImageAllowed(new URL("https://img.example.test/a.png"), policy)).toBe(true);
      expect(isRemoteImageAllowed(new URL("https://unlisted.test/a.png"), policy)).toBe(false);
    }
  });

  test("an entry Astro's schema does not parse as an object is dropped", () => {
    const thenable = { then: () => {}, hostname: "img.example.test" };
    for (const pattern of [new Date(0), new Map(), new Set(), thenable]) {
      expect(parseRemoteImagePolicy({ remotePatterns: [pattern] }).remotePatterns).toEqual([]);
    }
  });

  test("an absent or malformed image config allows nothing", () => {
    for (const image of [undefined, null, "x", { domains: "a.example" }]) {
      expect(parseRemoteImagePolicy(image)).toEqual({ domains: [], remotePatterns: [] });
    }
  });
});

describe("isRemoteImageAllowed", () => {
  const allowed = (url: string, image: unknown) => isRemoteImageAllowed(new URL(url), parseRemoteImagePolicy(image));

  test("domains match the hostname exactly", () => {
    expect(allowed("https://img.example.com/a.png", { domains: ["img.example.com"] })).toBe(true);
    expect(allowed("https://cdn.img.example.com/a.png", { domains: ["img.example.com"] })).toBe(false);
    expect(allowed("https://img.example.com.evil.test/a.png", { domains: ["img.example.com"] })).toBe(false);
  });

  test("pattern wildcards follow Astro: *. one label, **. any depth, /* one segment, /** any", () => {
    const one = { remotePatterns: [{ hostname: "*.example.com", pathname: "/img/*" }] };
    expect(allowed("https://a.example.com/img/x.png", one)).toBe(true);
    expect(allowed("https://a.b.example.com/img/x.png", one)).toBe(false);
    expect(allowed("https://example.com/img/x.png", one)).toBe(false);
    expect(allowed("https://a.example.com/img/x/y.png", one)).toBe(false);
    expect(allowed("https://a.example.com/other/img/x.png", one)).toBe(false);
    const any = { remotePatterns: [{ hostname: "**.example.com", pathname: "/img/**" }] };
    expect(allowed("https://a.b.example.com/img/x/y.png", any)).toBe(true);
    expect(allowed("https://example.com/img/x.png", any)).toBe(false);
  });

  test("a pattern's protocol and port must match when given", () => {
    const image = { remotePatterns: [{ protocol: "https", hostname: "example.com", port: "8443" }] };
    expect(allowed("https://example.com:8443/a.png", image)).toBe(true);
    expect(allowed("http://example.com:8443/a.png", image)).toBe(false);
    expect(allowed("https://example.com/a.png", image)).toBe(false);
  });

  test("an empty policy allows nothing", () => {
    expect(allowed("https://example.com/a.png", undefined)).toBe(false);
  });
});

describe("isPublicAddress", () => {
  test("refuses loopback, private, link-local and other non-public ranges", () => {
    for (const address of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "::",
      "fe80::1",
      "fd00::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "64:ff9b::a00:1",
      "64:ff9b::7f00:1",
      "64:ff9b:1::a00:1",
      "not-an-ip",
    ]) {
      expect({ address, public: isPublicAddress(address) }).toEqual({ address, public: false });
    }
  });

  test("accepts public addresses", () => {
    for (const address of [PUBLIC_ADDRESS, "8.8.8.8", "2606:4700::6810:1", "64:ff9b::808:808"]) {
      expect({ address, public: isPublicAddress(address) }).toEqual({ address, public: true });
    }
  });
});

describe("fetchRemoteImage", () => {
  const policy = parseRemoteImagePolicy({ remotePatterns: [{ hostname: "**.example.com" }] });

  test("fetches an allowed image from the checked address, keeping the name for Host and TLS", async () => {
    const { io, fetches } = stubIo({ "img.example.com": [PUBLIC_ADDRESS] }, () =>
      new Response(PNG, { headers: { "Content-Type": "image/png" } }),
    );

    const result = await fetchRemoteImage("https://img.example.com/photo.png?v=1", policy, io);

    expect(result).toEqual({ ok: true, bytes: PNG, contentType: "image/png" });
    expect(fetches).toHaveLength(1);
    expect(fetches[0]!.url).toBe(`https://${PUBLIC_ADDRESS}/photo.png?v=1`);
    expect(fetches[0]!.init).toMatchObject({
      headers: { Host: "img.example.com" },
      redirect: "manual",
      tls: { serverName: "img.example.com" },
    });
  });

  test("refuses an allowed host that resolves to a private or loopback address, without fetching", async () => {
    for (const addresses of [["10.0.0.5"], ["127.0.0.1"], ["169.254.169.254"], [PUBLIC_ADDRESS, "192.168.0.10"]]) {
      const { io, fetches } = stubIo({ "internal.example.com": addresses });
      const result = await fetchRemoteImage("http://internal.example.com/a.png", policy, io);
      expect({ addresses, result, fetches: fetches.length }).toEqual({
        addresses,
        result: { ok: false, status: 403, message: "Remote image host resolves to a non-public address" },
        fetches: 0,
      });
    }
  });

  test("refuses a loopback address literal, resolved by the real resolver", async () => {
    const literals = parseRemoteImagePolicy({ domains: ["127.0.0.1", "[::1]", "localhost"] });
    for (const source of ["http://127.0.0.1:9/a.png", "http://[::1]:9/a.png", "http://localhost:9/a.png"]) {
      const result = await fetchRemoteImage(source, literals);
      expect({ source, status: result.ok ? 200 : result.status }).toEqual({ source, status: 403 });
    }
  });

  test("refuses a host the policy does not list, without resolving it", async () => {
    const { io, fetches } = stubIo({ "evil.test": [PUBLIC_ADDRESS] });
    const result = await fetchRemoteImage("https://evil.test/a.png", policy, io);
    expect(result).toMatchObject({ ok: false, status: 403 });
    expect(fetches).toHaveLength(0);
  });

  test("checks every redirect hop: a redirect to a private address or an unlisted host is refused", async () => {
    const cases: [string, Record<string, string[]>][] = [
      ["http://metadata.example.com/latest", { "metadata.example.com": ["169.254.169.254"] }],
      ["https://elsewhere.test/a.png", { "elsewhere.test": [PUBLIC_ADDRESS] }],
    ];
    for (const [location, hosts] of cases) {
      const { io, fetches } = stubIo({ "img.example.com": [PUBLIC_ADDRESS], ...hosts }, () =>
        new Response(null, { status: 302, headers: { Location: location } }),
      );
      const result = await fetchRemoteImage("https://img.example.com/a.png", policy, io);
      expect({ location, status: result.ok ? 200 : result.status, fetches: fetches.length }).toEqual({
        location,
        status: 403,
        fetches: 1,
      });
    }
  });

  test("follows a redirect to another allowed, public host", async () => {
    const { io, fetches } = stubIo({ "a.example.com": [PUBLIC_ADDRESS], "b.example.com": ["8.8.8.8"] }, (url) =>
      url.includes(PUBLIC_ADDRESS)
        ? new Response(null, { status: 301, headers: { Location: "https://b.example.com/final.png" } })
        : new Response(PNG),
    );
    const result = await fetchRemoteImage("https://a.example.com/a.png", policy, io);
    expect(result).toMatchObject({ ok: true, bytes: PNG });
    expect(fetches.map((f) => f.url)).toEqual([`https://${PUBLIC_ADDRESS}/a.png`, "https://8.8.8.8/final.png"]);
  });
});
