import { describe, expect, it } from "vitest";
import { isLoopbackHost, validateCdpUrl } from "../../src/browse/cdp.ts";

describe("browse CDP endpoint validation", () => {
  it("recognizes loopback host forms including normalized IPv4-mapped IPv6", () => {
    for (const host of ["localhost", "LOCALHOST", "127.0.0.1", "127.1.2.3", "::1", "[::1]", "::ffff:127.0.0.1", "::ffff:7f00:1"]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    for (const host of ["example.com", "10.0.0.5", "192.168.1.10", "::ffff:8.8.8.8", "0.0.0.0"]) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });

  it("accepts ws/wss/http(s) loopback endpoints by default and maps IPv4-mapped loopback", () => {
    expect(validateCdpUrl("ws://127.0.0.1:9222/devtools/browser/x")).toBe("ws://127.0.0.1:9222/devtools/browser/x");
    expect(validateCdpUrl("http://localhost:9222")).toBe("http://localhost:9222");
    expect(validateCdpUrl("https://[::1]:9222")).toBe("https://[::1]:9222");
    expect(validateCdpUrl("ws://[::ffff:127.0.0.1]:9222/x")).toBe("ws://[::ffff:127.0.0.1]:9222/x");
  });

  it("rejects remote or non-ws/http endpoints unless allowRemote is set", () => {
    expect(() => validateCdpUrl("http://example.com:9222")).toThrow(/not loopback/);
    expect(() => validateCdpUrl("file:///tmp/devtools")).toThrow(/scheme/);
    expect(() => validateCdpUrl("ftp://127.0.0.1/x")).toThrow(/scheme/);
    expect(() => validateCdpUrl("not a url")).toThrow(/not a valid URL/);
    expect(validateCdpUrl("wss://cdp.example.com:443/devtools", true)).toBe("wss://cdp.example.com:443/devtools");
    expect(() => validateCdpUrl("file:///tmp/devtools", true)).toThrow(/scheme/);
  });
});
