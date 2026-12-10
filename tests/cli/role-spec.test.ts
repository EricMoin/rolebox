import { describe, it, expect } from "vitest";
import { displayRoleSpecPart, formatRoleSpec, parseRoleSpec } from "../../src/cli/role-spec.ts";

const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;

describe("parseRoleSpec", () => {
  it("parses a plain role name", () => {
    expect(parseRoleSpec("software-architect")).toEqual({ roleId: "software-architect" });
  });

  it("parses a role with a version", () => {
    expect(parseRoleSpec("software-architect@1.0.0")).toEqual({
      roleId: "software-architect",
      version: "1.0.0",
    });
  });

  it("parses registry:role", () => {
    expect(parseRoleSpec("my-registry:custom-role")).toEqual({
      registry: "my-registry",
      roleId: "custom-role",
    });
  });

  it("parses registry:role@version", () => {
    expect(parseRoleSpec("my-registry:role@2.0.0")).toEqual({
      registry: "my-registry",
      roleId: "role",
      version: "2.0.0",
    });
  });

  it("treats only the last @ as the version separator", () => {
    expect(parseRoleSpec("some@role@1.0.0")).toEqual({
      roleId: "some@role",
      version: "1.0.0",
    });
  });

  it("parses an empty spec as an empty role id", () => {
    expect(parseRoleSpec("")).toEqual({ roleId: "" });
  });
});

describe("formatRoleSpec", () => {
  it("renders a bare role id", () => {
    expect(formatRoleSpec({ roleId: "software-architect" })).toBe("software-architect");
  });

  it("renders the version when present", () => {
    expect(formatRoleSpec({ roleId: "role", version: "2.0.0" })).toBe("role@2.0.0");
  });

  it("renders the registry when present", () => {
    expect(formatRoleSpec({ registry: "custom", roleId: "role" })).toBe("custom:role");
  });

  it("renders registry and version together", () => {
    expect(formatRoleSpec({ registry: "custom", roleId: "role", version: "2.0.0" })).toBe(
      "custom:role@2.0.0",
    );
  });

  it("round-trips every spec shape", () => {
    const specs = [
      "role",
      "role@1.0.0",
      "custom:role",
      "custom:role@2.0.0",
      "some@role@1.0.0",
    ];
    for (const spec of specs) {
      expect(formatRoleSpec(parseRoleSpec(spec))).toBe(spec);
    }
  });
});

describe("displayRoleSpecPart", () => {
  it("keeps ordinary specs field-scoped and escapes control characters", () => {
    expect(displayRoleSpecPart("my-registry:custom-role", "custom-role")).toBe("custom-role");
    // registry:role@version is the ordinary composite spec shape, not userinfo.
    expect(displayRoleSpecPart("my-registry:custom-role@2.0.0", "custom-role")).toBe("custom-role");
    expect(displayRoleSpecPart("custom-registry:code-reviewer@1.2.3", "code-reviewer")).toBe(
      "code-reviewer",
    );
    expect(displayRoleSpecPart("software-architect@1.0.0", "software-architect")).toBe(
      "software-architect",
    );
    expect(displayRoleSpecPart("role@1.0.0", "role")).toBe("role");
    expect(displayRoleSpecPart("bad\u001brole", "bad\u001brole")).toBe("bad\\x1Brole");
    // A normal email-shaped role/version spec is not URL userinfo.
    expect(displayRoleSpecPart("user@example.com", "user")).toBe("user");
  });

  it("shows the whole redacted spec when parseRoleSpec would split URL credentials", () => {
    const spec = "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/a\u001b\u2028";
    const parsed = parseRoleSpec(spec);
    // The raw fragment handed to the message is credential-bearing on its own.
    expect(parsed.registry).toBe("https");
    expect(parsed.roleId).toContain("EXAMPLE_SECRET");
    expect(parsed.roleId).toContain("EXAMPLE_USER");

    const output = displayRoleSpecPart(spec, parsed.roleId);
    expect(RAW_CONTROL_RE.test(output)).toBe(false);
    expect(output).not.toContain("EXAMPLE_USER");
    expect(output).not.toContain("EXAMPLE_SECRET");
    expect(output).toContain("https://***@example.com/a");
    expect(output).toContain("\\x1B");
    expect(output).toContain("\\x2028");
  });

  it("shows the whole redacted spec for a malformed unparseable URL spec", () => {
    const spec = "https://EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/a";
    const parsed = parseRoleSpec(spec);
    const output = displayRoleSpecPart(spec, parsed.roleId);
    expect(output).not.toContain("EXAMPLE_USER");
    expect(output).not.toContain("EXAMPLE_SECRET");
    expect(output).toContain("https://***@exa mple.com/a");
  });

  it("keeps full semver pre-release and build metadata specs field-scoped", () => {
    for (const spec of [
      "my-registry:my-role@1.2.3-alpha+build.5",
      "custom:role@2.0.0-rc.1+exp.sha.5114f85",
      "v1:role@0.0.0-20240101.abc+meta",
    ]) {
      const parsed = parseRoleSpec(spec);
      expect(displayRoleSpecPart(spec, parsed.roleId), spec).toBe(parsed.roleId);
      expect(displayRoleSpecPart(spec, parsed.registry ?? ""), spec).toBe(parsed.registry);
    }
  });

  it("redacts username-only userinfo that contains whitespace", () => {
    for (const spec of [
      "https://EXAMPLE_USER NAME@example.com/a",
      "https://EXAMPLE_USER NAME@exa mple.com/a",
      "https:// EXAMPLE_USER@example.com/a",
      "https:// EXAMPLE_USER NAME@exa mple.com/a",
      "// EXAMPLE_USER@example.com/a",
    ]) {
      const parsed = parseRoleSpec(spec);
      const output = displayRoleSpecPart(spec, parsed.roleId);
      expect(output, spec).not.toContain("EXAMPLE_USER");
      expect(output, spec).toContain("***@");
    }
  });

  it("redacts malformed URL specs and split fragments for every displayed part", () => {
    for (const spec of [
      "https://[bad/EXAMPLE_USER:EXAMPLE_SECRET@host/a",
      "https:\\\\EXAMPLE_USER:EXAMPLE_SECRET@host/a",
      "https:/EXAMPLE_USER:EXAMPLE_SECRET@host/a\u001b\u2028",
      "https:// EXAMPLE_USER NAME:EXAMPLE_SECRET@exa mple.com/a",
    ]) {
      const parsed = parseRoleSpec(spec);
      for (const part of [parsed.roleId, parsed.registry ?? ""]) {
        if (part === "") continue;
        const output = displayRoleSpecPart(spec, part);
        expect(RAW_CONTROL_RE.test(output), `${spec} ${part}`).toBe(false);
        expect(output, `${spec} ${part}`).not.toContain("EXAMPLE_USER");
        expect(output, `${spec} ${part}`).not.toContain("EXAMPLE_SECRET");
        if (part !== parsed.registry || !/^https?$/i.test(part)) {
          expect(output, `${spec} ${part}`).toContain("***@");
        }
      }
    }
    expect(displayRoleSpecPart(
      "https://EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/a",
      "https",
    )).toBe("https");
  });

  it("redacts scheme-less credential specs instead of printing a split fragment", () => {
    const spec = "EXAMPLE_USER:EXAMPLE_SECRET@host/a";
    const parsed = parseRoleSpec(spec);
    expect(parsed.registry).toBe("EXAMPLE_USER");
    for (const part of [parsed.registry, parsed.roleId, parsed.version].filter(
      (value): value is string => value !== undefined,
    )) {
      const output = displayRoleSpecPart(spec, part);
      expect(output, part).not.toContain("EXAMPLE_USER");
      expect(output, part).not.toContain("EXAMPLE_SECRET");
      expect(output, part).toContain("***@host/a");
    }
  });
});
