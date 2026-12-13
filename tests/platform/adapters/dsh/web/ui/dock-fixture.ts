/**
 * Shared harness and state fixture for the split RoleSwitchDock test files.
 *
 * `installReactHarness` runs before the dynamic component imports. Each Vitest
 * test file receives an isolated module instance, so the mutable `fx` state
 * never leaks across files.
 *
 * @module
 */

import {
  byClass,
  click,
  installReactHarness,
  mount,
  textOf,
  walk,
  type VNode,
} from "../../../../../helpers/dsh-web-ui-harness.ts";

export interface FetchConfig {
  roles: Array<{
    id: string;
    name: string;
    description: string;
    model: string | null;
    mode: string | null;
  }>;
  active: string | null;
  /** Optional per-session backing store for multi-session workspace tests. */
  activeBySession?: Record<string, string | null>;
  switchOk: boolean;
  clearOk: boolean;
  /** When false, `GET /rolebox/roles` answers 500 so the load-failure path is reachable. */
  rolesOk: boolean;
  /** When true, the next POST /roles/switch hangs until `fx.releaseSwitch` resolves it. */
  gateSwitch: boolean;
  /** Active-role probe failure mode for best-effort probe tests. */
  activeProbe?: "ok" | "invalid-json" | "http-error" | "network-error";
}

export const ROLES: FetchConfig["roles"] = [
  {
    id: "engineer",
    name: "Engineer",
    description: "Writes and ships production code",
    model: "gpt-4o",
    mode: "code",
  },
  {
    id: "architect",
    name: "Software Architect",
    description: "Designs systems and reviews architecture decisions",
    model: "claude-sonnet",
    mode: null,
  },
  {
    id: "qa",
    name: "QA Lead",
    description: "Owns test strategy and release quality",
    model: null,
    mode: null,
  },
  {
    id: "long",
    name: "A Very Long Role Name That Must Never Be Clipped",
    description: "Long description",
    model: "gpt-4",
    mode: "chat",
  },
];

function defaultConfig(): FetchConfig {
  return {
    roles: ROLES,
    active: null,
    switchOk: true,
    clearOk: true,
    rolesOk: true,
    gateSwitch: false,
    activeProbe: "ok",
  };
}

interface RoleSwitchDockState {
  /** Nodes the component asked to focus, in order (the R5 focus-restoration spy). */
  focusCalls: unknown[];
  cfg: FetchConfig;
  calls: Array<{ url: string; method: string; body: string | null }>;
  releaseSwitch: ((res: Response) => void) | null;
}

export const fx: RoleSwitchDockState = {
  focusCalls: [],
  cfg: defaultConfig(),
  calls: [],
  releaseSwitch: null,
};

// ── Module mocks (must precede the dock import) ────────────────────────────

installReactHarness({ onRef: (type) => fx.focusCalls.push(type) });

// ── Module under test (dynamic import: mocks must precede the graph) ───────

export const dock = await import("../../../../../../src/platform/adapters/dsh/web/ui/role-switch-dock.tsx");
export const dockLocales = await import("../../../../../../src/platform/adapters/dsh/web/ui/dock-locales.ts");
export const css = await import("../../../../../../src/platform/adapters/dsh/web/ui/role-switch-dock.css.ts");
export const loadingCss = await import("../../../../../../src/platform/adapters/dsh/web/ui/loading-indicator.css.ts");

// ── fetch double ───────────────────────────────────────────────────────────

export function fakeResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

globalThis.fetch = ((input: unknown, init?: RequestInit) => {
  const url = String(input);
  const method = (init?.method ?? "GET").toUpperCase();
  fx.calls.push({ url, method, body: typeof init?.body === "string" ? init.body : null });
  const cfg = fx.cfg;
  if (url === dock.ROLES_ENDPOINT) {
    if (!cfg.rolesOk) {
      return Promise.resolve(fakeResponse(500, { ok: false, error: "server exploded" }));
    }
    return Promise.resolve(fakeResponse(200, cfg.roles));
  }
  if (url.startsWith(dock.ACTIVE_ENDPOINT + "?")) {
    if (cfg.activeProbe === "network-error") return Promise.reject(new Error("network down"));
    if (cfg.activeProbe === "http-error") return Promise.resolve(fakeResponse(500, { ok: false, error: "probe failed" }));
    if (cfg.activeProbe === "invalid-json") {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => { throw new SyntaxError("bad json"); },
      } as unknown as Response);
    }
    const session = new URL(url, "http://localhost").searchParams.get("session") ?? "sess-1";
    if (method === "DELETE") {
      if (!cfg.clearOk) {
        return Promise.resolve(fakeResponse(500, { ok: false, error: "server exploded" }));
      }
      if (cfg.activeBySession) cfg.activeBySession[session] = null;
      return Promise.resolve(fakeResponse(200, { ok: true, session, role: null }));
    }
    const role = cfg.activeBySession
      ? (Object.hasOwn(cfg.activeBySession, session) ? cfg.activeBySession[session]! : null)
      : cfg.active;
    return Promise.resolve(fakeResponse(200, { session, role }));
  }
  if (url === dock.SWITCH_ENDPOINT && method === "POST") {
    if (cfg.gateSwitch) {
      return new Promise<Response>((resolve) => {
        fx.releaseSwitch = resolve;
      });
    }
    if (!cfg.switchOk) {
      return Promise.resolve(fakeResponse(500, { ok: false, error: "server exploded" }));
    }
    const parsed = JSON.parse(init!.body as string) as { role: string; session?: string };
    const session = parsed.session ?? "sess-1";
    if (cfg.activeBySession) cfg.activeBySession[session] = parsed.role;
    return Promise.resolve(fakeResponse(200, { ok: true, session, role: parsed.role }));
  }
  return Promise.resolve(fakeResponse(404, { ok: false, error: "not found" }));
}) as typeof fetch;

// ── Fixtures and helpers ───────────────────────────────────────────────────

export function mountDock(sessionId = "sess-1"): void {
  dock.resetStagedBlankRoleForTests();
  fx.calls.length = 0;
  fx.focusCalls.length = 0;
  fx.releaseSwitch = null;
  mount(dock.RoleSwitchDock as unknown as (props: unknown) => unknown, { sessionId });
}

/** Reset the shared fetch config before each test (mirrors the original suite hook). */
export function resetRoleSwitchDockFixture(): void {
  fx.cfg = defaultConfig();
}

/** Flush the microtask chain (fetch → json → setState) before asserting. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 60; i++) await Promise.resolve();
}

export function headerButton(): VNode {
  return byClass("rolebox-dock-header")[0]!;
}

/** The composer chip's root wrapper (its own popover is anchored to it). */
export function root(): VNode {
  return byClass("rolebox-dock")[0]!;
}

/** True when `node` is `ancestor` itself or one of its descendants. */
export function within(ancestor: VNode, node: VNode): boolean {
  let found = false;
  walk(ancestor, (candidate) => {
    if (candidate === node) found = true;
  });
  return found;
}

export function expand(): void {
  click(headerButton());
}

export function filterInput(): VNode {
  return byClass("rolebox-dock-filter-input")[0]!;
}

export function rows(): VNode[] {
  return byClass("rolebox-dock-row");
}

/** The role rows proper — excludes the Retry and clear-to-base control rows. */
export function roleRows(): VNode[] {
  return rows().filter((row) => ROLES.some((role) => textOf(row).includes(role.name)));
}

export function statusSeat(): VNode {
  return byClass("rolebox-dock-status")[0]!;
}

/** The header's value seat — the active role's display name (never its id). */
export function valueSeat(): VNode {
  return byClass("rolebox-dock-value")[0]!;
}

/** The header's Active/Base chip (absent while the dock is still hydrating). */
export function chipSeat(): VNode | undefined {
  return byClass("rolebox-dock-chip")[0];
}

/**
 * Disclosure openness. The region is ALWAYS MOUNTED (so closing can animate
 * and closed content leaves the a11y tree via `visibility`), so openness is
 * read from `data-open` rather than inferred from list presence.
 */
export function disclosureOpen(): boolean {
  return byClass("rolebox-dock-disclosure")[0]!.props["data-open"] === "true";
}
