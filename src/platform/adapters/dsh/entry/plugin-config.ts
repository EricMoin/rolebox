/**
 * Plugin metadata and config schema for the dsh cordis entry.
 *
 * Extracted from `src/entries/dsh.ts` so the entry module keeps the `apply`
 * wiring while the StandardSchemaV1 config contract and metadata live beside
 * the other adapter-entry contracts. All names are re-exported from the entry
 * for existing callers.
 *
 * @module
 */

import { z } from "zod";
import { resolveRoleboxDirectories } from "../../../factory.ts";
import type { RoleboxDirectories } from "../../../factory.ts";
import type { DshSpawnDelegate } from "../roles/agent-registrar.ts";

/** Plugin name — the cordis fiber/logger label (contract §2.2). */
export const name = "rolebox";

/**
 * dsh services this plugin waits for (contract §2.2 `inject`).
 * `tools` / `sessions` / `subagents` are the services rolebox's dsh adapters
 * consume; see the entry module docstring for why the live-agent `agents`
 * service is probed optionally (graph-notify) rather than injected.
 */
export const inject: string[] = ["tools", "sessions", "subagents"];

/**
 * Plugin config schema — a zod v4 schema implementing the StandardSchemaV1
 * interface cordis 4.0.1 requires for `Config` (see entry module docstring).
 *
 * All options are optional:
 *   - `roleboxDir`        — override the rolebox directory (default:
 *                           `{cwd}/rolebox` if present, else `{dsh home}/rolebox`)
 *   - `skillsDir`         — override the global skills directory (default:
 *                           `{dsh home}/skills`)
 *   - `defaultRole`       — role id (directory name) promoted to primary
 *   - `computerUse`       — optional opt-out for rolebox's computer_* tools;
 *                           absent enables the family, false disables it.
 *   - `browseUse`         — optional opt-in/opt-out for rolebox's browse_* tools;
 *                           absent AUTO-detects the optional Playwright driver,
 *                           false always disables the family and true always
 *                           enables it (browse_status then reports a missing
 *                           driver instead of the tools being absent).
 *   - `enabledNamespaces` — allow-list of tool names / namespace prefixes,
 *                           composable with `!` exclusions (e.g.
 *                           `["*", "!web"]`); `"*"` or absent registers every
 *                           assembled tool
 *   - `onSpawn`           — programmatic spawn delegate (a host seam, NOT
 *                           representable in YAML); when supplied, registered
 *                           providers delegate to it. When omitted, they fall
 *                           back to the host provider named by
 *                           `spawnProviderName` (default `"spawn"`); only when
 *                           that provider is unregistered do they reject with
 *                           `DshSpawnNotWiredError`
 *   - `spawnProviderName` — YAML-representable name of the `ctx.subagents`
 *                           provider rolebox delegates real spawning to when
 *                           `onSpawn` is absent (default `"spawn"`)
 *
 * There is deliberately no web-server config: the role-switch UI now mounts
 * on dsh's own host webserver via the optional `webServer` service seam (see
 * `probeWebServer`) and the `dsh.client` slot plugin — no bind host or
 * port belongs on this plugin.
 */
export const Config = z.object({
  roleboxDir: z
    .string()
    .optional()
    .describe("Absolute path to the directory containing role.yaml files"),
  skillsDir: z
    .string()
    .optional()
    .describe("Absolute path to the global skills directory"),
  defaultRole: z
    .string()
    .optional()
    .describe("Role id (directory name) to promote to primary"),
  activeRole: z
    .string()
    .optional()
    .describe(
      "Default top-level role to activate for new sessions that have no persisted selection. Useful for headless hosts with no role picker; an explicit switch or a persisted selection still wins, and team member sessions keep their assigned role.",
    ),
  computerUse: z
    .boolean()
    .optional()
    .describe(
      "Expose rolebox computer_* tools by default. Set false to disable this family; an explicit false in the global or project config also disables it. Roles may restrict individual tools. OS permissions are requested through computer_permissions when needed.",
    ),
  browseUse: z
    .boolean()
    .optional()
    .describe(
      "Expose rolebox browse_* tools (headless browser navigation, page snapshots, interaction and observation). Omitted means AUTO: the family is registered only when the optional playwright dependency resolves from rolebox, so a machine without it gets no dead tool surface. Set true to register it anyway when the driver is missing (browse_status then reports the gap), or false to disable the family. An explicit false in the global or project config also disables it. Roles may restrict individual browse_* tools.",
    ),
  enabledNamespaces: z
    .array(z.string())
    .optional()
    .describe(
      "Tool name / namespace-prefix allow-list with '!' exclusions; '*' registers all",
    ),
  onSpawn: z
    .custom<DshSpawnDelegate>(
      (value) => typeof value === "function",
      "onSpawn must be a function (DshSpawnDelegate)",
    )
    .optional()
    .describe(
      "Programmatic host seam (not representable in YAML): spawn delegate invoked by a registered provider's external start(). On dsh 0.2.x a rolebox provider declares prepareContinuable, so the host takes the LOCAL activation path, composes the child itself and never calls that start() — this delegate is therefore not consulted for rolebox's own providers. Omitted → start() delegates to the host provider named by spawnProviderName (default 'spawn'); only when that provider is unregistered does it reject DshSpawnNotWiredError.",
    ),
  spawnProviderName: z
    .string()
    .optional()
    .describe(
      "Name of the ctx.subagents provider an external start() delegates real spawning to when no onSpawn delegate is wired (default 'spawn', as registered by @deepseek-ai/dsh-subagent-spawn-in-process). On dsh 0.2.x a rolebox provider takes the LOCAL activation path and never reaches this delegation. A value colliding with a rolebox agent id is refused.",
    ),
});

/** Inferred config type — the object passed to `apply(ctx, config)`. */
export type DshPluginConfig = z.infer<typeof Config>;

/** Resolve plugin directories from dsh platform defaults plus config overrides. */
export function resolveDshPluginDirectories(config: DshPluginConfig): RoleboxDirectories {
  const dirs = resolveRoleboxDirectories({
    platformId: "dsh",
    workingDir: process.cwd(),
  });
  return {
    ...dirs,
    roleboxDir: config.roleboxDir ?? dirs.roleboxDir,
    globalSkillsDir: config.skillsDir ?? dirs.globalSkillsDir,
  };
}
