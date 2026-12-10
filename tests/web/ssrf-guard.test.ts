import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import type { Result } from "../../src/utils/result.ts";

/** Narrow a rejected verdict to its reason — fails loudly if the URL was accepted. */
function rejectionReason(result: Result<void, string>): string {
  if (result.ok) throw new Error("expected the URL to be rejected");
  return result.error;
}

describe("validateUrl", () => {
  let validateUrl: (url: string) => Result<void, string>;

  beforeAll(async () => {
    const mod = await import("../../src/web/ssrf-guard.ts");
    validateUrl = mod.validateUrl;
  });

  // -----------------------------------------------------------------------
  // Basic input validation
  // -----------------------------------------------------------------------

  it("rejects empty string", () => {
    const result = validateUrl("");
    expect(result.ok).toBe(false);
    expect(rejectionReason(result)).toContain("non-empty string");
  });

  it("rejects whitespace-only string", () => {
    const result = validateUrl("   ");
    expect(result.ok).toBe(false);
  });

  it("rejects URL with no protocol scheme", () => {
    const result = validateUrl("example.com/path");
    expect(result.ok).toBe(false);
    expect(rejectionReason(result)).toContain("missing a protocol scheme");
  });

  // -----------------------------------------------------------------------
  // Protocol restrictions
  // -----------------------------------------------------------------------

  it("rejects file:// protocol", () => {
    const result = validateUrl("file:///etc/passwd");
    expect(result.ok).toBe(false);
    expect(rejectionReason(result)).toContain("not allowed");
  });

  it("rejects ftp:// protocol", () => {
    const result = validateUrl("ftp://ftp.example.com/file");
    expect(result.ok).toBe(false);
    expect(rejectionReason(result)).toContain("not allowed");
  });

  it("rejects data: URIs", () => {
    const result = validateUrl("data:text/html,<script>alert('xss')</script>");
    expect(result.ok).toBe(false);
    expect(rejectionReason(result)).toContain("not allowed");
  });

  it("rejects javascript: URIs", () => {
    const result = validateUrl("javascript:alert('xss')");
    expect(result.ok).toBe(false);
    expect(rejectionReason(result)).toContain("not allowed");
  });

  // -----------------------------------------------------------------------
  // Malformed URLs
  // -----------------------------------------------------------------------

  it("rejects malformed URL that cannot be parsed", () => {
    const result = validateUrl("http://");
    expect(result.ok).toBe(false);
    expect(rejectionReason(result)).toContain("malformed");
  });

  it("rejects malformed URL with invalid characters", () => {
    const result = validateUrl("http://exa mple.com/path");
    expect(result.ok).toBe(false);
  });

  // -----------------------------------------------------------------------
  // Internal hostnames
  // -----------------------------------------------------------------------

  it("blocks localhost", () => {
    const result = validateUrl("http://localhost:8080/secret");
    expect(result.ok).toBe(false);
    expect(rejectionReason(result)).toContain("localhost");
    expect(rejectionReason(result)).toContain("internal");
  });

  it("blocks *.local hostnames", () => {
    const result = validateUrl("http://myapp.local/api");
    expect(result.ok).toBe(false);
    expect(rejectionReason(result)).toContain("internal");
  });

  it("blocks *.internal hostnames", () => {
    const result = validateUrl("http://database.internal/query");
    expect(result.ok).toBe(false);
    expect(rejectionReason(result)).toContain("internal");
  });

  it("blocks bare 'local' hostname", () => {
    const result = validateUrl("http://local/");
    expect(result.ok).toBe(false);
  });

  it("blocks bare 'internal' hostname", () => {
    const result = validateUrl("http://internal/");
    expect(result.ok).toBe(false);
  });

  // -----------------------------------------------------------------------
  // RFC 1918 Private IPv4 — Class A (10.0.0.0/8)
  // -----------------------------------------------------------------------

  it("blocks 10.0.0.0/8 RFC 1918 Class A", () => {
    const result = validateUrl("http://10.0.0.1/admin");
    expect(result.ok).toBe(false);
    expect(rejectionReason(result)).toContain("private");
  });

  it("blocks 10.255.255.255 (upper edge of Class A)", () => {
    const result = validateUrl("http://10.255.255.255/");
    expect(result.ok).toBe(false);
  });

  // -----------------------------------------------------------------------
  // RFC 1918 Private IPv4 — Class B (172.16.0.0/12)
  // -----------------------------------------------------------------------

  it("blocks 172.16.0.0/12 RFC 1918 Class B lower edge", () => {
    const result = validateUrl("http://172.16.0.1/");
    expect(result.ok).toBe(false);
  });

  it("blocks 172.31.255.255 (upper edge of Class B)", () => {
    const result = validateUrl("http://172.31.255.255/");
    expect(result.ok).toBe(false);
  });

  it("does NOT block 172.15.0.0/16 (outside Class B range)", () => {
    const result = validateUrl("http://172.15.0.1/");
    // Not in 172.16-31 range, so not private by this rule
    expect(result.ok).toBe(true);
  });

  it("does NOT block 172.32.0.0/16 (outside Class B range)", () => {
    const result = validateUrl("http://172.32.0.1/");
    expect(result.ok).toBe(true);
  });

  // -----------------------------------------------------------------------
  // RFC 1918 Private IPv4 — Class C (192.168.0.0/16)
  // -----------------------------------------------------------------------

  it("blocks 192.168.0.0/16 RFC 1918 Class C", () => {
    const result = validateUrl("http://192.168.1.1/");
    expect(result.ok).toBe(false);
  });

  it("blocks 192.168.255.255 (upper edge of Class C)", () => {
    const result = validateUrl("http://192.168.255.255/");
    expect(result.ok).toBe(false);
  });

  // -----------------------------------------------------------------------
  // Loopback IPv4
  // -----------------------------------------------------------------------

  it("blocks 127.0.0.0/8 loopback range", () => {
    const result = validateUrl("http://127.0.0.1/");
    expect(result.ok).toBe(false);
  });

  it("blocks 127.255.255.255 (upper edge of loopback)", () => {
    const result = validateUrl("http://127.255.255.255/");
    expect(result.ok).toBe(false);
  });

  // -----------------------------------------------------------------------
  // 0.0.0.0 (local binding)
  // -----------------------------------------------------------------------

  it("blocks 0.0.0.0", () => {
    const result = validateUrl("http://0.0.0.0/");
    expect(result.ok).toBe(false);
  });

  // =======================================================================
  // Link-local IPv4 (169.254.0.0/16) — RFC 3927
  // =======================================================================

  it("blocks 169.254.0.0/16 link-local (lower edge)", () => {
    const result = validateUrl("http://169.254.0.1/");
    expect(result.ok).toBe(false);
    expect(rejectionReason(result)).toContain("link-local");
  });

  it("blocks 169.254.169.254 (AWS metadata endpoint)", () => {
    const result = validateUrl("http://169.254.169.254/");
    expect(result.ok).toBe(false);
    expect(rejectionReason(result)).toContain("link-local");
  });

  it("blocks 169.254.255.255 (upper edge of link-local)", () => {
    const result = validateUrl("http://169.254.255.255/");
    expect(result.ok).toBe(false);
  });

  it("does NOT block 169.253.x.x (outside link-local range)", () => {
    const result = validateUrl("http://169.253.0.1/");
    expect(result.ok).toBe(true);
  });

  it("does NOT block 169.255.x.x (outside link-local range)", () => {
    const result = validateUrl("http://169.255.0.1/");
    expect(result.ok).toBe(true);
  });

  // -----------------------------------------------------------------------
  // IPv6 loopback
  // -----------------------------------------------------------------------

  it("blocks IPv6 loopback ::1", () => {
    const result = validateUrl("http://[::1]:8080/");
    expect(result.ok).toBe(false);
  });

  it("blocks IPv6 loopback ::1 (bracketless)", () => {
    const result = validateUrl("http://::1/");
    expect(result.ok).toBe(false);
  });

  // -----------------------------------------------------------------------
  // IPv4-mapped IPv6 private addresses
  // -----------------------------------------------------------------------

  it("blocks IPv4-mapped IPv6 for 127.0.0.1 (::ffff:127.0.0.1)", () => {
    const result = validateUrl("http://[::ffff:127.0.0.1]/");
    expect(result.ok).toBe(false);
  });

  it("blocks IPv4-mapped IPv6 for 10.0.0.1 (::ffff:10.0.0.1)", () => {
    const result = validateUrl("http://[::ffff:10.0.0.1]/");
    expect(result.ok).toBe(false);
  });

  it("blocks IPv4-mapped IPv6 for 192.168.1.1 (::ffff:192.168.1.1)", () => {
    const result = validateUrl("http://[::ffff:192.168.1.1]/");
    expect(result.ok).toBe(false);
  });

  // -----------------------------------------------------------------------
  // Valid public URLs — must pass
  // -----------------------------------------------------------------------

  it("allows valid https URL to public host", () => {
    const result = validateUrl("https://example.com/page");
    expect(result.ok).toBe(true);
  });

  it("allows http URL to public host", () => {
    const result = validateUrl("http://example.com/page");
    expect(result.ok).toBe(true);
  });

  it("allows URL with ports", () => {
    const result = validateUrl("https://api.example.com:443/v1/data");
    expect(result.ok).toBe(true);
  });

  it("allows URL with query parameters", () => {
    const result = validateUrl("https://example.com/search?q=test&page=2");
    expect(result.ok).toBe(true);
  });

  it("allows URL with path and fragment", () => {
    const result = validateUrl("https://example.com/docs#section-1");
    expect(result.ok).toBe(true);
  });

  it("allows public IPv4 addresses not in private ranges", () => {
    const result = validateUrl("http://8.8.8.8/");
    expect(result.ok).toBe(true);
  });

  it("allows public IPv4 (93.184.216.34 example.com)", () => {
    const result = validateUrl("http://93.184.216.34/");
    expect(result.ok).toBe(true);
  });

  // -----------------------------------------------------------------------
  // Edge cases
  // -----------------------------------------------------------------------

  it("blocks https localhost too (not just http)", () => {
    const result = validateUrl("https://localhost:3000/");
    expect(result.ok).toBe(false);
  });

  it("rejects protocol-relative URL without scheme", () => {
    const result = validateUrl("//example.com/path");
    expect(result.ok).toBe(false);
  });

  it("rejects bare IP with no protocol", () => {
    const result = validateUrl("10.0.0.1");
    expect(result.ok).toBe(false);
  });

  it("rejects garbage input", () => {
    const result = validateUrl("not-a-url-at-all!!!");
    expect(result.ok).toBe(false);
  });
});


// =======================================================================
// Full private/reserved range coverage (H1)
// =======================================================================

describe("validateUrl private and special ranges", () => {
  let validateUrl: (url: string) => Result<void, string>;

  beforeAll(async () => {
    const mod = await import("../../src/web/ssrf-guard.ts");
    validateUrl = mod.validateUrl;
  });

  const blockedIpv4: Array<[string, string]> = [
    ["0.0.0.1", "0/8"],
    ["100.64.0.1", "CGNAT lower edge"],
    ["100.127.255.255", "CGNAT upper edge"],
    ["192.0.0.8", "IETF protocol assignments"],
    ["192.0.2.1", "TEST-NET-1"],
    ["192.88.99.1", "6to4 relay"],
    ["198.18.0.1", "benchmark lower edge"],
    ["198.19.255.255", "benchmark upper edge"],
    ["198.51.100.7", "TEST-NET-2"],
    ["203.0.113.9", "TEST-NET-3"],
    ["224.0.0.1", "multicast"],
    ["239.255.255.255", "multicast upper edge"],
    ["240.0.0.1", "reserved"],
    ["255.255.255.255", "broadcast"],
  ];

  for (const [ip, label] of blockedIpv4) {
    it(`blocks IPv4 ${ip} (${label})`, () => {
      const result = validateUrl(`http://${ip}/path`);
      expect(result.ok, `${ip} must be rejected`).toBe(false);
    });
  }

  it("keeps public addresses adjacent to every blocked IPv4 range", () => {
    for (const ip of [
      "100.63.255.255",
      "100.128.0.1",
      "192.0.1.1",
      "192.0.3.1",
      "198.17.255.255",
      "198.20.0.1",
      "198.51.99.255",
      "198.51.101.1",
      "203.0.112.1",
      "203.0.114.1",
      "223.255.255.255",
      "172.15.255.255",
      "172.32.0.0",
      "169.253.255.255",
      "169.255.0.0",
    ]) {
      expect(validateUrl(`http://${ip}/`).ok, `${ip} must stay public`).toBe(true);
    }
  });

  it("normalizes alternate IPv4 notations before the range check", () => {
    // The URL parser canonicalizes each decimal/octal/hex spelling to 127.0.0.1.
    for (const raw of ["http://2130706433/", "http://0x7f000001/", "http://0177.0.0.1/"]) {
      expect(validateUrl(raw).ok, `${raw} must be blocked as loopback`).toBe(false);
    }
  });

  const blockedIpv6: Array<[string, string]> = [
    ["[::]", "unspecified"],
    ["[::1]", "loopback"],
    ["[::7f00:1]", "IPv4-compatible loopback"],
    ["[::ffff:127.0.0.1]", "IPv4-mapped loopback"],
    ["[::ffff:10.0.0.1]", "IPv4-mapped private"],
    ["[64:ff9b::7f00:1]", "NAT64"],
    ["[64:ff9b::808:808]", "NAT64 public embedded is still refused"],
    ["[100::1]", "discard-only"],
    ["[2001:db8::1]", "documentation"],
    ["[2001::1]", "Teredo"],
    ["[2001:10::1]", "ORCHID"],
    ["[fc00::1]", "ULA lower edge"],
    ["[fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]", "ULA upper edge"],
    ["[fe80::1]", "link-local lower edge"],
    ["[febf::1]", "link-local upper edge"],
    ["[fec0::1]", "site-local"],
    ["[ff02::1]", "multicast"],
  ];

  for (const [host, label] of blockedIpv6) {
    it(`blocks IPv6 ${host} (${label})`, () => {
      expect(validateUrl(`http://${host}/`).ok, `${host} must be rejected`).toBe(false);
    });
  }

  it("allows public IPv6 and public IPv4-mapped addresses", () => {
    for (const host of [
      "[2001:4860:4860::8888]",
      "[2606:4700:4700::1111]",
      "[::ffff:8.8.8.8]",
    ]) {
      expect(validateUrl(`https://${host}/page`).ok, `${host} must stay public`).toBe(true);
    }
  });

  it("rejects malformed IPv6 rather than treating it as a hostname", () => {
    for (const raw of [
      "http://[fc00::1/",
      "http://[::::1]/",
      "http://[1:2:3:4:5:6:7:8:9]/",
      "http://[fe80::1%25eth0]/",
    ]) {
      expect(validateUrl(raw).ok, `${raw} must be rejected`).toBe(false);
    }
  });

  it("judges the parsed host, not userinfo or a lookalike", () => {
    expect(validateUrl("http://example.com@127.0.0.1/").ok).toBe(false);
    expect(validateUrl("http://127.0.0.1@example.com/").ok).toBe(true);
    expect(validateUrl("http://sub.local.EXAMPLE/").ok).toBe(true);
    expect(validateUrl("http://SOMETHING.LOCAL/").ok).toBe(false);
  });
});

describe("validateResolvedUrl DNS preflight", () => {
  let mod: typeof import("../../src/web/ssrf-guard.ts");

  beforeAll(async () => {
    mod = await import("../../src/web/ssrf-guard.ts");
  });

  afterEach(() => {
    mod.__configureSsrfResolverForTests(null);
  });

  it("rejects a hostname when any resolved address is private", async () => {
    mod.__configureSsrfResolverForTests(async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]);
    const result = await mod.validateResolvedUrl("https://mixed.example.test/");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/resolves to a private|link-local/);
  });

  it("rejects a hostname resolving only to IPv6 ULA or link-local", async () => {
    mod.__configureSsrfResolverForTests(async () => [{ address: "fd00::1", family: 6 }]);
    expect((await mod.validateResolvedUrl("https://v6private.example.test/")).ok).toBe(false);

    mod.__configureSsrfResolverForTests(async () => [{ address: "fe80::1", family: 6 }]);
    expect((await mod.validateResolvedUrl("https://v6ll.example.test/")).ok).toBe(false);
  });

  it("accepts a hostname whose every address is public", async () => {
    mod.__configureSsrfResolverForTests(async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ]);
    expect((await mod.validateResolvedUrl("https://public.example.test/")).ok).toBe(true);
  });

  it("skips DNS for IP literals and for an already-rejected URL", async () => {
    const resolver = vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]);
    mod.__configureSsrfResolverForTests(resolver);

    expect((await mod.validateResolvedUrl("http://93.184.216.34/")).ok).toBe(true);
    expect((await mod.validateResolvedUrl("http://[2606:4700:4700::1111]/")).ok).toBe(true);
    expect((await mod.validateResolvedUrl("http://127.0.0.1/")).ok).toBe(false);
    expect((await mod.validateResolvedUrl("ftp://example.test/")).ok).toBe(false);
    expect(resolver).not.toHaveBeenCalled();
  });

  it("passes the parsed hostname to the resolver", async () => {
    const resolver = vi.fn(async (_hostname: string) => [{ address: "93.184.216.34", family: 4 }]);
    mod.__configureSsrfResolverForTests(resolver);
    await mod.validateResolvedUrl("https://MiXeD.Example.TEST:8443/a");
    expect(resolver).toHaveBeenCalledWith("mixed.example.test");
  });

  it("fails open only when DNS resolution itself errors", async () => {
    mod.__configureSsrfResolverForTests(async () => {
      throw new Error("SERVFAIL");
    });
    expect((await mod.validateResolvedUrl("https://offline.example.test/")).ok).toBe(true);
  });

  it("still rejects the literal ranges locally when the resolver throws", async () => {
    mod.__configureSsrfResolverForTests(async () => {
      throw new Error("SERVFAIL");
    });
    expect((await mod.validateResolvedUrl("http://[fc00::1]/")).ok).toBe(false);
    expect((await mod.validateResolvedUrl("http://169.254.169.254/")).ok).toBe(false);
  });

  it("ignores malformed resolver entries without crashing", async () => {
    mod.__configureSsrfResolverForTests(async () =>
      [null, { address: 42, family: 4 }, { address: "93.184.216.34", family: 4 }] as never,
    );
    expect((await mod.validateResolvedUrl("https://weird.example.test/")).ok).toBe(true);
  });
});
