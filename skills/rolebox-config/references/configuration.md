# Configuration and hosts

## Locations

Each harness home has the same rolebox layout:

```text
<harness-home>/
  rolebox/<role-id>/role.yaml
  role_config.yaml
  functions/<function-name>.md
  skills/<skill-name>/SKILL.md
```

| Harness | Home directory, in precedence order |
| --- | --- |
| OpenCode | `$XDG_CONFIG_HOME/opencode`, otherwise `~/.config/opencode` |
| Pi | Non-blank `$PI_CODING_AGENT_DIR`, otherwise `~/.pi/agent` |
| DSH | Non-blank `$DSH_HOME`, otherwise `~/.dsh` |
| Codex | Non-blank `$CODEX_HOME`, otherwise `~/.codex` |
| Antigravity | Non-blank `$ANTIGRAVITY_CONFIG_DIR`, otherwise `~/.gemini/config` |

Leading/trailing whitespace in these home-directory environment variables is
trimmed before use. Pi session reads resolve the active host session directory
dynamically from the captured handler context (`ctx.sessionManager.getSessionDir()`,
including a custom `--session-dir` or a directory whose JSONL files sit directly
inside it), with legacy `ctx.sessionDir`/`pi.sessionDir` fallbacks and
`<harness-home>/sessions` when the host exposes none.

Pi also enforces these host-side limits:

- `resources_discover` is scoped to the session's active role/agent: it returns
  only the skill directories registered for that role id (or the seeded
  role/subagent id in a `ROLEBOX_ACTIVE_AGENT` child process). When no active
  role resolves (no session selection or an explicit base-agent clear), it
  falls back to the deduplicated union of every registered role/subagent skill
  directory. Each skill `name` is assigned to its first occurrence in
  role/subagent traversal order, so another directory exposing the same skill
  name does not emit a second path (Pi treats duplicate names as collisions and
  skips them); a later role whose skill name collides with an earlier role's
  skill may not receive that directory while active. A role with two distinct
  skill names exposes both directories; each unique skill directory is returned
  once. Pi emits `resources_discover` only on startup and reload; after a
  successful user-initiated `/role` switch or clear (argument, selector, or
  shortcut when the host context exposes `reload()`), rolebox invokes the host
  command-context `reload()` last so role-scoped skills and prompts refresh
  automatically. When `reload()` is unavailable or rejects, the switch still
  succeeds and a concise `ui.notify`/log reminder says to run `/rolebox-reload`
  or `/reload`; session-start restore and `defaultRole` activation never
  auto-reload. `/rolebox-reload` remains the manual top-level command and
  reports a missing or failed `reload()` through `ui.notify` without throwing.
  Reload emits `session_shutdown`/`session_start`/`resources_discover`; rolebox
  disposes its old runtime, reinitializes and restores the session's persisted
  role (including a persisted `defaultRole` activation) before rediscovery.
- In interactive TUI mode (`ctx.mode === "tui"`), a top-level Pi extension that
  initializes with at least one resolved role replaces Pi's whole startup header
  (logo, version line, key hints and onboarding) with a rolebox-branded header
  on every `session_start` (`startup`/`reload`/`new`/`resume`/`fork`), because
  Pi resets extension UI and restores its built-in header each time. The header
  embeds a brand-colored half-block cube logo (sky `#38BDF8`/`#0EA5E9`/`#0284C7`
  on a `#0D1117` tile with a white R) plus a `rolebox` wordmark and, when the
  terminal is wide enough, the tagline `Composable AI agent teams, defined in
  YAML.` Text uses Pi theme tokens (`text`, `muted`) so it follows light and
  dark themes; every line is measured for ANSI/wide-character display width and
  fits the terminal width. Narrow terminals and Apple Terminal (whose
  half-block rows misalign) get a compact colored `R` badge + `rolebox` text
  header instead. The header is skipped when initialization fails or resolves
  zero roles, in child processes, outside `ctx.mode === "tui"` (`rpc`/`json`/
  `print`), when the handler context or host lacks `mode`/`ui.setHeader`, or
  when Pi's `quietStartup` setting is `true` (`quietStartup: "header"` still
  shows the header). There is no rolebox configuration option or opt-out.
  Because this replaces the entire header, Pi's built-in version line, key
  hints and onboarding are hidden while rolebox is active. Pi's CLI `--verbose`
  override of `quietStartup` is not observable through the extension API, so a
  quiet startup with `--verbose` keeps Pi's built-in header.
- `session_*` tools validate the model-controlled `session_id`: non-empty,
  at most 200 characters, characters `[A-Za-z0-9._-]` only, not `.`/`..`, no
  `..` substring, no trailing `.`, no Windows reserved device name
  (`CON`/`PRN`/`AUX`/`NUL`/`COM1-9`/`LPT1-9`), and no path separator or absolute
  path. Invalid ids behave as session not found/empty in the session tools;
  sidecar and system-prompt path helpers reject them and keep every resolved
  path under `<workspace>/.rolebox/pi-sessions`. That sidecar root and its
  ancestor path from the workspace (including a symlinked `.rolebox` or
  `pi-sessions`) must be real directories with no symlink components, uses
  `0700` directories and `0600` files, and rejects symlinked or non-regular
  sidecar files. Native session listing/reads also skip symlinked workspace
  session directories.
- Pi registers the shared six `loop_*` tools backed by its live LoopCoordinator;
  `|loop|` starts a loop through the shared chat-message logic and `/stop-loop`
  cancels the active loop. Top-level Pi roots its loop state at the workspace
  (`<workspace>/.rolebox/state/loops-<hash>.json`); child and team-worker
  processes use an isolated per-pid store and skip loading workspace loop state,
  and loop listeners resubscribe only the current session on `session_start` and
  `agent_settled`. `graph_wait` is registered from the Pi outcome capability
  layer and observes the same outcome store as the other graph tools; an active
  `graph_wait` or one that already returned a terminal (`complete`/`stopped`)
  result suppresses the duplicate durable graph notification wake, while
  non-terminal attention results, timed-out waits and aborted waits do not.
  Declared-graph boot
  recovery runs only on the first top-level `session_start` (not during
  extension initialization), is skipped in child/team-worker/graph-worker
  processes, and filters the shared workspace graph store to Pi-owned session
  origins; graph notifications use the same ownership filter. `dispatch_*` and
  `task_retry` stay withheld. Pi child model configs resolve configured models
  against the captured host model registry (keeping resolvable `provider/id`
  values unchanged), qualify bare ids with the host/default provider, and
  otherwise fall back to the captured host model or `pi.getSettings()`
  `defaultProvider`/`defaultModel` as a qualified `provider/id`, refreshing
  configs on `session_start` and `model_select`. Pi graph workers support
  native, discover and code tool presentation: discovery activates described
  tools and brokers `graph_worker_tools(action: "call")`; code exposes
  `graph_worker_tools` and `graph_worker_code` and keeps granted native/proxy
  tools active but hidden from model declarations via `prepareLoadout`. Broker
  calls use the per-call Pi `ctx.executeTool` pipeline (validation,
  `tool_call`/`tool_result` hooks, permissions, nested-call semantics), so
  code presentation and broker calls require a Pi host exposing
  `ExtensionToolContext.executeTool` and `exposure`/`prepareLoadout` (verified
  against Pi 1.9 through 1.11); older hosts report broker unavailability. A worker role
  with direct private subagents and `graph_declare` enabled receives downward
  delegation tools (`graph_declare`, `graph_wait`, `graph_status`,
  `graph_control`) through its spawned worker config and loopback channel; the
  shared host grant and boundary enforce direct-child targets, own-graph scope,
  attempt credentials and refusal of `graph_audit`. Leaf workers cannot
  delegate. The Pi host `tool_call`
  hook and tool interceptor enforce the acting top-level role's `tools:` map
  for Pi's built-in tools and rolebox-registered tools (host names and aliases,
  exact-over-longest-wildcard, fail-closed policy lookup; base agent
  unrestricted, child subagent roles skipped, family seams keep their own
  decisions), and the host `tool_result` handler maps into the shared
  tool-after pipeline so custom `tool.execute.after` hooks and function
  `tool_after` observe/`onToolAfter` handlers run without mutating the Pi
  result.
  Chat activation restores by replaying the session's last user message on host
  `session_start` with reasons `startup`, `reload`, `resume` and `fork`, while
  `new` sessions and ordinary live assistant `message_start` events do not read
  the transcript. Legacy role-less/explicit resume events remain supported and
  live/fallback paths share a timestamp + content-hash dedup fingerprint.
  Pi's `before_agent_start` prompt transform also renders memory awareness from
  the shared memory store: bounded `## Session focus` (one agent-curated focus
  entry; newer Pi compaction detected from `compaction` session entries or
  `session_compact` markers by timestamp only, never summary text) and
  `## Relevant memory` (current prompt captured from `message_start`/
  `before_agent_start` state, deterministic query search, per-session/prompt/role
  cache, focus-entry/header de-duplication, role `memory`/`tools` gating). The
  optional query scout uses `ctx.modelRegistry.streamSimple`/`stream`/`complete`
  with `ctx.model` when exposed (same gates, 3-second hard deadline, 600-token
  cap, sanitized queries, closed content-free miss logs) and is skipped without
  that seam or on child/worker sessions, leaving recall deterministic. Pi child
  processes run only the memory-aware transform and honor the child subagent's
  own/inherited `memory` options; worker/child sessions without authorized
  memory tools get no blocks. All memory prompt paths fail-soft.
  Pi also supports durable role teams when the Pi team runtime is available:
  top-level sessions register the full `team_*` surface (prompt guidance is
  shown only when it is wired), every team tool except `team_list_roles`
  requires an active top-level role, and the active role's `tools:` map is
  enforced. Managed peers run as Pi child processes with durable native
  session identity, their role prompt and the Pi subagent tool allowlist plus
  `team_list_roles`, `team_send_event` and `team_status`; member children use
  the shared workspace store without a delivery loop, and lifecycle tools stay
  in the creator's top-level process. Pi has no agent presets, wakes the
  tracked interactive creator from peer events through the Pi host message API
  with the exact team delivery marker
  (busy/idle gated, with busy kept through Pi auto-retry/post-run-compaction
  `agent_end` until `agent_settled`/shutdown or the host reports idle; the
  creator's tracked active role is re-checked before each wake, so a role
  change refuses the prompt and pauses the team with the cursor retained; host
  session entries or the native session file acknowledge a final assistant turn
  after the marker; Pi's void messaging APIs mean acceptance is confirmed from
  matching host lifecycle/message events or session entries within a bounded
  window, and an unconfirmed or failed injection pauses the team with the
  cursor retained; child/team-member/graph-worker processes are not tracked),
  and binds member spawning to the Pi process workspace. External interactive
  prompts targeting a different session id (or an unknown current session) or a
  mismatched active role are refused, and per-message model overrides are
  unsupported on Pi. See
  [Role teams](orchestration.md#role-teams-dsh-and-pi).
- Pi active-role state is session-scoped (`sessionManager.getSessionId()`): `/role`, `Ctrl+Shift+R`, persisted `rolebox-active-role` restore, base-model snapshots, fork inheritance from `previousSessionFile`/previous entries and project `defaultRole` for `new`/`startup` sessions with no selection all operate per session. `/role <id>`, the `/role` selector and `Ctrl+Shift+R` share one switchable predicate over top-level roles with mode `primary` or `all` (undefined mode defaults to `primary`); `subagent`-mode roles are not offered, and roles demoted to `all` by project `defaultRole` remain selectable. Explicit clears persist as the base agent and are never replaced by `defaultRole`. A `defaultRole` activation or fork-inherited selection is persisted as that session's own `rolebox-active-role` entry without announcing the switch, so reload/resume and later forks keep the role; restoring a session's own persisted entry does not re-persist. Fork inheritance requires the host-exposed parent file (with a persisted entry, or a header naming a live parent session with an in-memory selection) or explicit previous entries; an in-memory parent with no file or entries cannot be inherited. Child/graph-worker Pi processes (`ROLEBOX_ACTIVE_AGENT`) do not register the role switcher or `/rolebox-reload` and keep their seeded role fixed; their `resources_discover` resolves that seeded role/subagent id. Top-level Pi sessions register `/rolebox-reload` to run Pi's reload flow (dispose/reinitialize rolebox, restore the persisted role before `resources_discover`, refresh role-scoped skill paths) and also invoke the host command-context `reload()` after a successful user-initiated role switch/clear when available (otherwise reminding the user to run `/rolebox-reload` or `/reload`; session-start restore and `defaultRole` activation never auto-reload). `/rolebox-reload` notifies an error when the host lacks command-context `reload()` or the reload fails. Model-switch and base-model restore failures warn through `ui.notify` when UI exists and `log.warn` always, keep the current model, and remain non-throwing in non-UI/print/JSON modes. An explicit event/context `agent` field still overrides the session-scoped role in agent extraction, tool policies, memory/context identity and worker-channel calls.

The workspace's `rolebox/`, when present, replaces `<harness-home>/rolebox/` as
the role discovery root. It does not relocate global skills, functions or
`role_config.yaml`. DSH plugin options `roleboxDir` and `skillsDir` can override
those two directories explicitly.

Separate CLI state from runtime role settings:

| File or directory | Purpose |
| --- | --- |
| `<rolebox-config-home>/config.yaml` | Role registry sources, global feature gates and the global `copilot.draft` fallback |
| `<rolebox-config-home>/rolebox.lock` | CLI-managed role registrations: registry entries with version/integrity and local entries (`source: local`, absolute `sourcePath`) |
| `<rolebox-data-home>/roles/<registry>/<role-id>@<version>` | Shared installed registry role source |
| `<rolebox-data-home>/cache/<safe-name>-<digest>/` | Cached registry manifests (`registry.yaml`, `.timestamp`, `.meta.json`) |
| `<harness-home>/rolebox/<role-id>` | `rolebox sync` link to a registry copy or local `sourcePath` |
| `<harness-home>/role_config.yaml` | Harness-specific model aliases |
| `<workspace>/.rolebox/config.json` | Project default role, feature gates and the project `copilot.draft` fallback |

Reading `config.yaml` is side-effect free: `status`, `search`, `registry list`,
`registry show`, `registry cache list`, `doctor`, `info`, interactive pickers and
other read-only commands use the built-in default registries in memory when the
file is absent, without creating the config directory or file (so they work with a
read-only home). Only mutating operations write `config.yaml`.

`rolebox registry add|update|ref|remove|default` rewrites only the `registries`
key of `config.yaml` and preserves every other top-level key, including the global
feature gates and the `copilot` block. Each mutation is a locked
read-modify-write (the same advisory `<file>.lock` pattern as lock-file
mutations), so concurrent registry changes do not overwrite each other.
`registry add`/`update`/`ref` validate the manifest over the network outside the
lock, then apply the change under the lock against the current file.
`registry update` changes an existing source's URL/ref/name (`--url`, `--ref`
with `--clear-ref`, `--name`), `registry ref` sets or clears only the pinned ref
(`--clear`), `registry refresh` force-refreshes the cached manifest, and
`registry show` reports source details, cache state and installed roles.
`registry cache list` inspects cached manifests; `registry cache clear <name>` or
`registry cache clear --all` removes cache entries (`--dry-run` previews, `--yes`
confirms; `--json` requires `--yes` unless `--dry-run`).

Persistence guarantees for `config.yaml` and `rolebox.lock`: saves write a
sibling unique temp file, `fsync`, atomically rename, preserve the existing file
mode, and keep the previous document as `<file>.bak`. `addToLock`,
`removeFromLock` and the config mutations above serialize their whole
read-modify-write across processes via an advisory `<file>.lock` (bounded wait
and dead-PID/stale-lock breaking). Direct callers that separately load, modify
and save (such as manual file edits) are not transactionally merged across
processes. `loadLock` stays strict and does not silently auto-fallback to `.bak`.

Rolebox config home: `$ROLEBOX_CONFIG_DIR`, then `$XDG_CONFIG_HOME/rolebox`, then
`%APPDATA%/rolebox` on Windows or `~/.config/rolebox` on Unix/macOS.
Data home: `$ROLEBOX_DATA_DIR`, then `$XDG_DATA_HOME/rolebox`, then
`%LOCALAPPDATA%/rolebox` on Windows or `~/.local/share/rolebox` on Unix/macOS.
Do not confuse either home with the active harness home.

Project-root resolution for `memory`, `checkpoint`, `monitor` and the TUI is one
shared rule: walk up from the (canonicalized) working directory to the nearest
ancestor containing a `.rolebox` marker (a directory or file — state, memory or
config only projects all count), at most 64 levels. The result is realpath
normalized, so the same physical directory has the same state hash. A `.rolebox`
found directly under the user's home directory, or the shared role-memory
directory (`ROLEBOX_ROLE_MEMORY_DIR` or `~/.rolebox`), is not treated as a
project root; the normalized start directory is returned instead. Dispatch
checkpoints under `.rolebox/state/checkpoints/` have no automatic dispatch
lifecycle writer today; `rolebox checkpoint list|clean` and monitor snapshots
operate on programmatically or externally written checkpoint files. `checkpoint
list` accepts `--task <id>` (`-t`) to filter to one task ID. `checkpoint clean`
supports `--dry-run` previews (`--all`/`-a` removes every checkpoint file);
expired-only and `--all` deletion prompt on a TTY and require `--yes` (`-y`) in
non-TTY runs (see [Runtime features](runtime.md#dispatch-checkpoints)).

Cross-project role memories use `~/.rolebox/memory.db` by default.
`ROLEBOX_ROLE_MEMORY_DIR` overrides the containing directory. Project memories
use `.rolebox/memory.db` inside each workspace. See [Memory scopes](roles.md#memory).

Administrative memory commands use `MemoryStore` directly and support `--json`
on every subcommand: `memory list`, `show`, `search`, `add`, `update`, `import`,
`delete`, `export`, `clean` and `stats`. `memory add <title> --content <text>`
defaults to `--scope workspace` (stored with `role_id: "shared"`), category
`note`, relevance `medium`; non-workspace scopes require `--role-id`, and
`--role-id` is rejected with `workspace`. Title/content must be non-empty and
titles are capped at 200 characters. `memory update <id>` changes only supplied
fields (`--title`, `--content`, `--category`, `--relevance`, `--tags`,
`--session-id`, `--source-sessions`; empty `--tags ""`/`--session-id ""` clear
them, source sessions merge, scope/role are immutable) and fails on a missing ID.
`memory export` defaults to Markdown for project scopes and caps at 1,000 most
recently updated entries in one deterministic order (`updated_at` descending,
then ID); `--limit`/`--offset` paginate that same ordering and `--all`
removes the cap without combining with them; `--scope role`/`both` select other
scopes, `--format json`/`--json` select JSON, and both emit a JSON array even for
an empty store (Markdown keeps `No memory entries to export.`); `--output <file>`
writes the array (with `--json`, a `{ exported, output }` summary is printed
instead of the human `Exported to ...` line); unknown `--scope` values on
`list`/`search`/`export` exit `1`. `memory import
<file|-> [--json]` accepts the exported full-entry JSON array, restores IDs,
scopes, timestamps (ISO-8601 date-time strings with a timezone; non-UTC offsets
are normalized to canonical UTC), access metadata
and provenance through the store, skips an
existing ID with identical content (ignoring access metadata), treats same-ID
different content as a failed conflict, reports imported/skipped/failed counts
(JSON plus `errors`), and exits `1` when any entry fails. `memory delete` prompts on a TTY
or requires `--yes` (also with `--json`); missing `show`/`update`/`delete` IDs
exit `1`. `memory clean` previews without `--yes` and reports `{ dryRun, deleted,
candidates, cutoff, minRelevance }` in JSON.

Synced role paths share their source across harnesses. Editing through one link
changes that shared role. For a project-specific variant, use the workspace role
tree. Avoid editing generated agent files or the lock file by hand.

Two role sources are registered in `rolebox.lock`: registry entries (historical
`role`/`registry`/`version`/`installedAt`/`integrity` shape) and local entries
created by `rolebox init` (`source: local`, absolute `sourcePath`, optional
`installedAt`; no registry/version/integrity). The authored source directory is
authoritative: `sync` creates symlinks to it and never copies/moves it, `config`
edits it, and `uninstall` removes only the lock entry, deployed symlinks and host
artifacts — never the source directory. Unmanaged directories containing
`role.yaml` already present in a runtime-active `rolebox/` tree (a harness target's
or the current workspace's) are discovered read-only by `list`/`status`/`info` as
`source: local`, `managed: false` with their `sourcePath`. Discovery, `init`,
`sync` and `uninstall` never auto-register, move, overwrite or delete them;
explicit `rolebox config` may rewrite only the selected `role.yaml` in place for a
workspace-active unmanaged role (from `<workspace>/rolebox/<role>`) or a
target-located unmanaged role (through its target path) without registering,
copying or moving anything. Rolebox-generated `sync --relink` backups
(`<role>.backup-<timestamp>`, optional collision suffix `-<n>`) are excluded from
unmanaged discovery. There is no CLI command to register an existing directory
after the fact and no option deletes a local authored source directory.
`local:<role>` selects a registered local entry first and falls back to a
registry literally named `local` only when no local registration of that role
exists; when both copies are registered, the registry copy cannot be singled out
by `local:<role>`.

## CLI operations

Rolebox requires Node.js 26.4 or later. Common commands:

```sh
rolebox list
rolebox search reviewer
rolebox search reviewer --json
rolebox install example-registry:reviewer@1.0.0
rolebox install reviewer --registry example-registry --no-cache
rolebox sync opencode
rolebox sync pi
rolebox sync dsh
rolebox sync codex
rolebox sync antigravity
rolebox sync opencode --json
rolebox config reviewer
rolebox status --json
rolebox status --check-updates --no-cache
rolebox info reviewer --check
rolebox info reviewer --json --target pi
rolebox doctor
rolebox doctor --path ./rolebox/reviewer --json
rolebox registry show example-registry
rolebox registry refresh example-registry
rolebox registry cache list
rolebox mcp --harness antigravity
```

Use only the sync target the user intends. `rolebox mcp` runs the stdio MCP
server for `codex` (default) or `antigravity` (`--harness` or positional);
unknown harnesses fail naming the supported list. Installation of a registry role stores
it in the shared source; sync deploys the role to a harness. `config <role>` is an
interactive model configuration command, not an arbitrary configuration setter.
Use `rolebox <command> --help` for flags supported by the installed executable.

`install` refuses to silently pick between sources: a bare role ID published by
several sources fails with the candidate `source:role@version` specs. Select one
explicitly with `source:role` or `--registry`/`--source`; `--no-cache` bypasses the
cached registry manifest (`search`, `update` and `status --check-updates` also
support `--no-cache`). `@version` is honored by `install`, `info` and `uninstall`
for registry copies (narrowing to that installed copy and failing on mismatch) and
rejected by `update`, which always updates to latest. A registered local role uses
the `local:<role>` selector, has no version, and is reported by `info`/`status`/
`list` JSON with `source: "local"` (and `managed`); unmanaged discovered copies use
`managed: false`, `sourcePath` and `location`. `update` skips local entries with a
clear non-failing report (JSON `status: "skipped"`, `reason: "local"`, optional
top-level `skippedLocal`). `sync` treats a local source already equal to the target
role path as an active no-op (`active` in human/JSON output) and links other local
sources without copying; it refuses mixed-source role-ID conflicts across registry
and local entries.

`info` resolves the role through the runtime loader/resolvers and reports effective
skills/functions/subagents/model, configured role fields and resolution issues;
`--target` chooses the harness catalog (default `opencode`). `--check` exits `1`
when integrity differs (registry roles), the role directory is missing, or
effective resolution has errors (invalid YAML/schema, missing skills/functions/
references/subagents, asset errors); local roles omit `integrityCheck`, and
unresolved models are warnings because the runtime passes unknown models through.
A bare role with no lock entry can resolve to a discovered unmanaged local copy
in an active rolebox location for inspection without writing the lock. `doctor [role]`
diagnoses all registered roles (registry and local, or one, including
`local:<role>`, or `--path <role-dir>`) with the same rules plus permissions/tools
schema and model resolution; it prints actionable human output or `--json` and
exits non-zero on errors.

`rolebox init` scaffolds role files from the packaged templates (the template
definition is the only content source, and YAML is serialized safely):

```sh
rolebox init my-role -y
rolebox init my-role -y -t subagents --subagents "Researcher,Reviewer"
```

The interactive wizard prompts for the template and uses the selected template
(`minimal`, `standard` or `subagents`, including the chosen subagent names) when
scaffolding. Its default-model prompt lists the models discovered from the
default (`opencode`) platform model catalog (global and project documents) and
always offers `Custom...`; custom identifiers are validated with the same rules
as `rolebox config` (non-empty, at most 500 characters, no control characters),
rather than a hardcoded stale model list. Passing `--template`/`-t` skips that
template prompt and uses the given template; `--subagents` pre-fills the
wizard's subagent names. After scaffolding, `init` registers the authored
directory as a local lock entry (`source: local`, absolute `sourcePath`). When
that directory is already inside a runtime-active rolebox directory (a matching
harness target's `rolebox/` or the workspace `rolebox/`), the role is active and
`init` prints active guidance instead of the inactive `rolebox sync` hint; sync
detects source path == target path as an active no-op. A local role created
outside active trees gets the sync hint.
`--subagents`/`--subagent` accepts comma-separated names; the flag may be repeated
and every occurrence is collected in command-line order. It is required for
`-t subagents` in `--yes` mode and is rejected with other templates in that mode. Names follow role-ID rules (lowercase, whitespace to
hyphen, ASCII letters/digits/hyphen/underscore, no `--`, path separators, control
characters or reserved path names) and must be unique after normalization.
Subagent directories use the normalized ID (`Researcher` -> `subagents/researcher`)
while the YAML `name` keeps the display form. `init` validates every rendered path
and publishes the whole role transactionally: a new target appears with one
rename, an existing target is updated with backups and rollback, and a failure
leaves no half-written role or staging directory.

`rolebox init <name>` and `rolebox config <role>` validate their operand with
the shared safe-path-segment rule before computing any target path: path
separators, `..`, a leading dot, control characters, and Windows-invalid or
reserved names are refused without creating or rewriting files. Valid simple
relative names keep their previous semantics (`./<name>` for init,
`<sync-root>/<role>` for config). Traversal to scaffold outside the current
directory is not supported; there is no `--dir` escape hatch in this version.

Destructive commands share one confirmation contract: interactive mutations
(`memory delete`, `bench baseline delete`, `bench runs clean`, `checkpoint
clean`, `logs prune`, `uninstall`, `registry remove`, `registry cache clear`)
prompt on a TTY unless `--yes` (`-y`) is passed, and a non-TTY mutation requires
`--yes` or a preview mode. `memory clean` mutates only with `--yes`; without it
(including on a TTY) it previews candidates without confirmation. Preview mode
never mutates and needs no confirmation: `--dry-run` exists on `checkpoint clean`,
`logs prune`, `registry cache clear`, `bench runs clean` and `memory clean`, and
`memory clean` defaults to preview without `--yes`. `--json` is non-interactive:
destructive commands supporting `--json` (`memory delete`, `bench baseline
delete`, `bench runs clean`, `checkpoint clean`, `logs prune`, `uninstall`,
`registry remove`, `registry cache clear`) require `--yes` unless a preview mode
was requested; `uninstall --json` also requires an explicit role. Both
expired-only and `--all` `checkpoint clean` paths use the same TTY guard.
`memory delete` prompts through Node `node:readline/promises` on a TTY; no
browser-global `prompt` is used.

All CLI interactive selectors, wizards and confirmations share one TTY gate:
on non-TTY stdin they fail before drawing prompt UI with one sanitized
`Error: ...` line and exit status `1` (a missing `--yes`, `--model`, explicit
role operand or `--dry-run` is named in the message where applicable). No
interactive prompt output belongs in piped or CI stdin. A missing `memory
delete`/`memory show`/`memory update` entry exits `1`; `memory import` exits `1`
when any entry fails validation or conflicts with an existing ID.

`rolebox config` resolves a synced target role through its link, a registered
local role through its authored `sourcePath` when no target copy exists, a
workspace-active unmanaged role from `<workspace>/rolebox/<role>`, and a
target-located unmanaged role through its target path; the interactive picker
includes target roles plus registered and workspace-local roles.
`--model`/`-m` selects the non-interactive update path and `--primary-only`/`-p`
limits that update to the top-level `role.yaml`. These edits
rewrite only the selected `role.yaml` in place without registering, copying or
moving the role directory. It writes only the top-level `model` scalar of each
scanned `role.yaml` (root and file-based children). Simple block-style model lines are
edited in place preserving the rest of the file and comments; unusual structures
(flow mappings, quoted keys, multi-line/block scalars) fall back to a YAML dump,
which may reorder or drop comments. Invalid YAML, non-mapping documents,
newlines/control characters or other invalid model values are refused before any
file is written. Batch updates stage all temp files first and roll back already
replaced files on a commit failure. In apply-all mode "Keep current" is offered
only when every subagent already has the same non-empty model, and selecting it
changes nothing. Paths in messages are shown relative to the project directory.

`install` and `update` share one verified-placement transaction: the archive is
downloaded and integrity-checked in a temp tree, staged beside the destination,
then swapped with rollback; integrity failures and placement failures are reported
as verifying/installing phase failures. Before the version swap, `update`
best-effort reads the previous installed role's top-level `role.yaml` `model:`;
after placing the new tree and before committing the lock, a differing valid model
is re-applied and reported as `Carried over configured model <model> to
<role>@<version>`. A failure while carrying the model over or writing the lock
rolls back the new tree and restores the previous copy/model; a malformed previous
`role.yaml` is skipped best-effort. `update` compares versions with semantic
precedence including prerelease suffixes, an optional `v` prefix, and ignored
build metadata. `update` also removes the previous installed version directory
after the new copy and lock entry are in place (the cleanup is best-effort and
reports a path it could not remove).

When one role ID is installed from several sources (registry or local), `sync`
fails before changing any target and lists the colliding `registry:role` /
`local:role` specs to uninstall; one harness target can hold only one directory per
role ID. `sync` also validates every lock entry's source and target path before it
creates the target directory or syncs the built-in skill, so a damaged lock leaves
no partial target changes. A local source already equal to the target role path is
an active no-op (`active` is included in JSON only when non-empty). `sync` never
auto-registers, overwrites or deletes unmanaged local directories in active
rolebox trees. Dangling role symlinks in a target are cleaned only when their
stored destination resolves inside rolebox's installed-role store; unrelated dangling
symlinks and unmanaged local directories are left intact, and valid manual links
are preserved. With `--relink`, the backup path is recorded before the original
directory is removed and is reported in a warning and the error if replacing it
with the symlink fails. `sync --json` prints `{ target, synced, skipped, cleaned,
relinked, unlinked, placeholderModels, messages }` (plus `active` when local
sources are already active in the target) and still exits `1` when roles were
skipped. `status` reports each lock entry separately with its source (plus
`sourcePath`/`location` for local entries and discovered unmanaged roles with
`managed: false`), sync state is attributed to the copy its link actually points
at (local source == target path counts as active/synced), `--check-updates` fetches
each configured source once concurrently while keeping warning order deterministic
(`--no-cache` bypasses cached manifests; local entries are not fetched), and
`targets[].roles[]` includes `source`, `managed` and for registry entries
`registry`/`version`. Interactive info/uninstall pickers return composite
`registry:role` or `local:role` specs, so selecting one copy never falls back to an
ambiguous bare role; `@version` selects an installed registry version and fails
clearly on mismatch (local roles have no versions). `install` refuses to guess
when a bare role is published by several sources and lists the candidate
`source:role@version` specs (use a `source:role` spec or `--registry`/`--source`).
`search` fetches all selected sources concurrently and prints results/warnings in
deterministic source order; `search --json` includes each result's candidate
`sources` and an `ambiguous` flag. `update` fetches each source's manifest once
per run (including `--no-cache`) and reuses it for every role installed from that
source; `update --json` reports per-role status and `update` rejects `@version`.
Installed roles and local role directories can be checked with `rolebox doctor`
and `rolebox info --check`.

`rolebox uninstall` removes the installed role directory (registry roles only),
lock entry, sync links across every target, and host-derived artifacts created
during sync. For a local (`source: local`) role it removes the lock registration,
deployed symlinks and host artifacts but never the authored source directory;
unmanaged directories cannot be uninstalled and are never deleted. Per-role
cleanup removes the managed Codex/Antigravity native agent and manifest entry
(including workspace-scope agents for the current workspace and a local role's
source `<workspace>/rolebox/<role>` workspace), role skill links pointing into the
removed role directory, and (when no role remains) Pi `settings.json` extension
registration; shared host integration — Codex plugin marketplace/`config.toml`
block, Antigravity plugin bundle and Pi extension entry — is removed only once no
installed roles remain. Agents generated in other workspaces are not discoverable
by the CLI and remain until that workspace's runtime prunes them. Other roles'
files/links, built-in `rolebox-config` skill links, Pi `packages` registrations,
locally edited generated agent files (preserved with a warning; the Antigravity
bundle stays in place) and unrelated user content are untouched. Cleanup is
best-effort and idempotent; failures warn without aborting the uninstall. Local
`uninstall --json` adds `source: "local"`, `sourcePath` and
`sourcePreserved: true` (registry JSON is unchanged).

CLI terminal output escapes control characters from manifests, lock entries,
config values, errors, memory entries, monitor task/agent/graph state, checkpoint
tables, benchmark output and log views (`\xNN`), and every URL display — human output, warnings,
errors, progress lines and JSON/NDJSON output (`status` registries,
`registry list`, memory export/import and memory JSON, monitor JSON, bench JSON
and logs JSON) — redacts URL userinfo to `***@`, including malformed/unparseable
URL values and URL-shaped role specs in error messages. JSON uses the redacting serializer and otherwise
keeps field values (embedded URL userinfo is still redacted), so output remains
valid parseable JSON; pre-serialized JSON/NDJSON records such as logs queries or
benchmark comparison output bypass the human control sanitizer so line-separator
and C1 control characters stay valid JSON values. CLI readers parse `role.yaml`
and config YAML through the safe parser, whose errors keep the reason and position
but drop the offending source-line snippet. Expected command errors print one
sanitized `Error: ...` line without stack frames or raw `[cause]` dumps;
unknown-option and parse errors use the same clean presentation (parse errors also
print usage to stderr). Numeric and enum flags (`monitor`, `logs`, `memory`
`list`/`search`/`export`/`clean`/`add`/`update`, etc.) are validated and fail
cleanly with status `1` instead of silently coercing invalid values.

Human styling follows one shared color/TTY policy: ANSI SGR is emitted only when
the relevant output stream is a TTY and `NO_COLOR`, `CI` and `TERM=dumb` are
absent (any non-empty `NO_COLOR`, including `0`, disables styling). Only
CLI-owned palette styling is emitted; data-derived control characters and SGR
sequences are escaped (`\x1B...`) even on an eligible TTY. Piped, non-TTY,
JSON/NDJSON, log JSON, `monitor --export summary` and Prometheus output never
receive ANSI styling. `rolebox --help` uses the same policy and, together with
`--version` and unknown-command diagnostics, reads static command metadata
without loading unrelated command modules (command modules stay lazy and only the
selected command is loaded). The update-check module and platform-independent
selected commands (`list`, `logs --help`, `checkpoint --help`) do not load the
platform adapter/runtime graph either.

Exit codes: `info --check` (including `--json --check`) exits `1` when integrity
differs, the installed directory is missing, or effective resolution fails;
`doctor` exits `1` when errors are found (`--json` still prints the report);
`search`, `update` and `sync` exit `1` on partial or total failures while still
printing available results; `status --check-updates` prints its report/JSON and
exits `1` when any update check fails; missing `memory show`/`update`/`delete`
entries, `memory import` entry failures/conflicts and missing or conflicting
`bench baseline` names exit `1`, and `bench runs clean` exits `1` when any
removal fails; a non-interactive destructive mutation without `--yes` exits `1`
with one sanitized `Error: ...` line unless the command is in a preview mode
(`memory clean` without `--yes`, or `--dry-run` where available). The same TTY
failure contract applies to interactive role selection and wizards (`install`,
`uninstall`, `info`, `config`, `init`). `--json` is available on `list`, `status`,
`info`, `doctor`, `search`, `install`, `uninstall`, `update`, `sync`,
`checkpoint list|clean`, `logs` (query/follow NDJSON plus `files|prune` JSON
documents), every `memory` subcommand,
data-producing `bench` subcommands (`init`, `validate`, `doctor`, `test-graders`,
`run`, `watch`, `report`, `compare`, `baseline`, `roles`, `runs`) and all
registry commands; destructive `--json` runs require `--yes` unless previewing
(and `uninstall --json` requires an explicit role).

The CLI update notice is written only to stderr, only in an interactive terminal
session (`CI` and `TERM=dumb` suppress it; `NO_COLOR` removes ANSI styling), and
never blocks a command on the network: it uses the cached 24h result and schedules
a detached best-effort refresh. Set `ROLEBOX_NO_UPDATE_CHECK` (any non-empty
value) to disable it and remove `<rolebox-data-home>/cache/version-check.json`
to clear the cache.

Host connection adapters use `rolebox host <harness> <connection> <action>`.
Use `rolebox host --help` to discover supported harnesses, then each group's
`--help` to discover its connections and actions. Currently only
`rolebox host codex desktop prepare` and `rolebox host codex desktop probe` are
implemented; both are experimental Unix commands. Select every level explicitly;
there is no default harness or action, and unknown names fail without falling back
to another adapter. Socket paths, native IPC bindings, permissions and activation
are adapter-specific. This command group does not install roles, synchronize them
or automatically activate a connection. The Codex instructions below describe
the supported configuration and acceptance checks.

A normal sync preserves divergent real role directories. `--relink` explicitly
copies each such directory to a timestamped backup and replaces it with a link.
Use that option only when reconciliation is intended.

Registry entries in `config.yaml`:

```yaml
registries:
  - name: example-registry
    url: https://github.com/example/roles
    ref: main
    default: true
```

The built-in `oh-my-role` registry is available without listing it. Reading the
configuration never creates `config.yaml`; registry add/update/ref/remove/default
use a locked read-modify-write preserving unrelated top-level keys, and
`registry add`/`update`/`ref` validate the manifest outside the lock. Source kind
is inferred from the URL alone (no network probing): GitHub repository, a
GitLab-like project host or `/-/` route, or an HTTP `.yaml`/`.yml` manifest. Do
not add the retired `kind` field. Prefer `rolebox
registry --help` and the CLI to manipulate registry state; use `registry show`,
`registry refresh` and `registry cache list|clear` to inspect or refresh cached
manifests instead of editing cache files by hand.

The same global `config.yaml` holds the lowest-precedence `copilot.draft`
fallback (role > project > global), read once at plugin boot:

```yaml
copilot:
  draft:
    enabled: true
    provider: example-provider
    model: example-model
```

Only `enabled`, `provider`, `model`, `timeout_ms`, `max_chars`, `window_size`
and `transcript_max_chars` are read. `enabled` is three-state — a present
`true`/`false` wins, an absent value inherits from another source, and the final
default is `false`. Fields merge individually. An invalid value warns once and is
treated as absent so a lower source can supply it. Merge the `copilot` key with
existing values; the registries and other keys are independent. Edit this file
and restart the host or reload the plugin; there is no watching.

## Harness registration

Syncing roles and registering the plugin are separate operations, except for
Codex where `rolebox sync codex` also writes and registers a local marketplace.

| Harness | Integration |
| --- | --- |
| OpenCode | OpenCode 2.x is the only supported OpenCode host. Register `rolebox` in the host's `plugin` array; the server entry is `rolebox/server` (also the package root); the TUI sidebar plugin exported from the package's `./tui` is a v2 `{ id, setup }` module |
| Pi | Load the package's Pi extension, `rolebox/pi`, through `pi install npm:rolebox` or `rolebox sync pi`; `rolebox sync pi` writes the extension entry into `<pi-home>/settings.json` |
| DSH | Install the `rolebox` bundle with the host plugin manager; the package ships `dsh/cordis.patch.yml` |
| Codex | Run `rolebox sync codex`, then `codex plugin add rolebox@rolebox` to install or refresh the local cache; restart Codex |
| Antigravity | Run `rolebox sync antigravity` to write `<antigravity-config>/plugins/rolebox`; Antigravity discovers and enables it automatically without editing `config.json` |

Use the host's own documentation for its installation command and provider
configuration. The built-in skill is exposed as a directory symlink at
`<global-skills-dir>/rolebox-config` pointing at the package's
`skills/rolebox-config`; sync creates or refreshes that link while preserving an
existing regular file or directory at the destination, and skill resolution
accepts only that managed direct link as the containment exception (see
[Assets and functions](assets.md)). The built-in skill's synchronization itself
does not register a plugin, enable an MCP server, or install a model provider.

For Pi, `rolebox sync pi` deploys roles and the built-in skill and registers the
extension entry in `<pi-home>/settings.json` idempotently: it preserves other
settings keys, existing `extensions` entries and the file mode, creates the
file when absent, treats a zero-byte file as empty settings (`{}`), and refuses
whitespace-only or malformed JSON without modifying it. If top-level
`extensions` filter entries would still disable the appended entry — plain
include globs that do not match it, matching `!` exclusions, or matching `-`
force-excludes — `sync pi` refuses without modifying the file and reports the
concrete conflicting patterns instead of appending duplicate entries.
`rolebox status` reports Pi registration only when Pi would load rolebox's
extension: a rolebox `packages` entry (`npm:rolebox`, a git repo named
rolebox, or a local package/repo path whose `package.json` names rolebox) whose
plain manifest loads at least one enabled rolebox extension (an explicit
`pi.extensions: []`, a manifest declaring only other resources, or manifest
`!`/`-` overrides that exclude the entry count as unregistered; a configured
but not-yet-built entry still counts lexically) or whose object-form filter
(`extensions`, `autoload`) keeps an extension enabled under Pi 1.9's
`collectManifestFiles`/`collectDefaultResources` rules (an empty `extensions`
array, `autoload: false` without a positive extension include, or matching
`!`/`+`/`-` filters count as unregistered; convention `<root>/extensions`
entries such as `extensions/pi.js` are eligible when the manifest has
`pi.extensions: []` or is skills-only and the filter supplies extension
patterns such as `+extensions/pi.js`, or when the manifest lacks an
`extensions` field and the filter uses default collection, while default
collection with an explicit `pi.extensions: []` still loads none), or an
`extensions` entry pointing at rolebox's Pi entry or a directory where Pi
discovers it (`package.json` `pi.extensions`, `index.ts`/`index.js`, or
`.ts`/`.js` files including symlinks). Top-level `extensions` entries collect
files only from plain (non-pattern) entries, then relative, basename and
absolute include globs, `!` glob exclusions and `+`/`-` overrides apply to that
candidate set; a standalone `+entry` without a plain entry loads nothing.
Relative paths resolve against the Pi config home and `~` is expanded; missing
or malformed settings report unregistered. Only the user-level
`<pi-home>/settings.json` is inspected or edited, not project
`.pi/settings.json` or auto-discovered `<pi-home>/extensions`. If a filtered
package object disables the rolebox extension and appending the extension entry
enables it, `rolebox sync pi` appends the rolebox extension entry instead of
treating it as registered.

DSH graph and loop workers support the published `0.3.0-rc.4` host line, the
older `0.2.x` host line (including flattened activation task options), and source
hosts; the declared minimum remains `0.2.1-alpha.3`. No plugin option selects the
activation layout. On 0.3.x rolebox uses the native tool registry
(`@deepseek-ai/dsh-tool-registry-native`, selected through `ctx.tools.setRoot`),
`ctx.sessionData`-backed creation for the session tools, and the
`session`/`session.id` prompt context; 0.2.x keeps the scoped executor fallback.
After updating a locally linked rolebox checkout, rebuild rolebox and restart DSH
so the host loads the updated `dist/` entry. Graph recovery also supports both
host catalog APIs (`listChildren` and `listDescendants`); it correlates only
direct children of the declaring session. Missing or ambiguous catalog evidence
keeps an execution unresolved rather than automatically launching another
worker.

### Antigravity plugin, hooks, and session execution

`rolebox sync antigravity` writes a self-contained plugin bundle under
`<antigravity-config>/plugins/rolebox` (`plugin.json`, `mcp_config.json`, `hooks.json`,
`rules/AGENTS.md`, a `skills` symlink to `<antigravity-config>/skills`, and native public
agent Markdown files under `agents/rolebox--<role-id>.md` tracked by `rolebox-agents.json`).
If a real directory or file already occupies the bundle's `skills` link path, sync
preserves it unchanged and reports a warning that Antigravity may not see rolebox
skills until that entry is removed or relocated and `rolebox sync antigravity` is
run again. Rolebox never edits `<antigravity-config>/config.json`; toggle enablement in
Antigravity's Customizations UI if needed.

When the Antigravity MCP server (`rolebox mcp --harness antigravity` / `dist/entries/antigravity.js`)
boots with a workspace `rolebox/` directory, it exports workspace public roles to
`<workspace>/.agents/agents/` instead of the global plugin directory. Private nested children
stay runtime descriptors for `graph_declare` only.

Lifecycle hooks in `hooks.json` (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`,
`Stop`) run `dist/platform/adapters/antigravity/hooks/hook-runner.js` and share per-conversation
state under `<rolebox-data-home>/antigravity/sessions/`. `SessionStart` activates
`<workspace>/.rolebox/config.json`'s `defaultRole`, `PreInvocation` injects prompts after
`role_switch`, and `PreToolUse` denies tools blocked by the active role while returning
`{"decision": "allow"}` for permitted calls (delegating to the next hook or Antigravity's
default permission policy without auto-approving prompts). Internal `PreToolUse` hook errors
and malformed `PreToolUse` input fail closed with an explicit `deny`; other hook events keep
the permissive `{}` fallback. If the cross-process state lock cannot be acquired within its
wait timeout or created, the hook fails with `antigravity-state-lock-unavailable` instead of
writing unlocked.

Declared graphs (`graph_declare`) work without LS credentials via host-driven native subagent
dispatches (`pending_subagent_dispatches` launched with `define_subagent` + `invoke_subagent`),
and automatically use `ConversationService` when `ANTIGRAVITY_LS_ADDRESS` and
`ANTIGRAVITY_CSRF_TOKEN` are present. Session inspection (`session_list`, `session_info`,
`session_status`) uses `ConversationService` when configured plus local `transcript.jsonl`
files. Transcript discovery uses the sibling `antigravity`, `antigravity-cli` and
`antigravity-ide` product directories under the Gemini root derived from
`$ANTIGRAVITY_CONFIG_DIR` when set (its parent when the config home is named `config`,
otherwise the config home itself), or `~/.gemini` by default. Conversation listing follows
`nextPageToken` pages with a repeated-cursor guard. `ConversationService` creation has no
native parent field, so `parentID` on rolebox-created conversations is retained in the local
adapter index and surfaced by `children()` while the host cannot group them itself.
`session_fork`, `session_diff`, and worker abort are not exposed by `ConversationService`.
ConversationService worker launches through `CreateConversation` use the same
single-use launch marker with a 30-minute default TTL: the token remains valid
until the child `SessionStart` consumes it or the TTL expires (it is not cleared
when creation succeeds) and is cleared only on creation failure or adapter close
while creation is in flight. Immediately after creation the adapter records the
confirmed conversation id and any graph binding for restart reconciliation;
expired or replayed markers still fail closed.
Across hosts, `session_read` reads the complete transcript, filters by
`role_filter` when supplied, and then applies `offset` then `limit` in
chronological order (oldest first), so without a role filter `limit: 10,
offset: 5` starts at the sixth message and returns up to ten messages; displayed
message numbers retain the original transcript positions. The lower-level
`ISessionClient.messages(limit)` contract used by other subsystems is a tail
window (the most recent N messages); `session_read` intentionally does not push
its page limit through that tail window. `session_search` scans sessions in
fixed-size batches with each session's match collection capped at the requested
limit; `session_list` rejects invalid `from_date`/`to_date` values with an
explicit parameter error instead of ignoring the filter and also fetches message
counts with bounded concurrency. An unknown session passed to `session_diff`
reports `Session not found: <id>`.

### Codex native agents and session execution

Codex sync creates `<codex-home>/rolebox-marketplace`, a plugin manifest, a skills
link and an MCP configuration launching `dist/entries/codex.js` with Node. If a
real directory or file already occupies the plugin `skills` link path, sync
preserves it unchanged and reports a warning that Codex may not see rolebox
skills until that entry is removed or relocated and `rolebox sync codex` is run
again. It updates
one managed block in `config.toml`, preserving other text, and exports public roles
to `<codex-home>/agents/rolebox--<role-id>.toml`. Managed-block updates replace the
file atomically through a same-directory temp file with `fsync` and rename,
preserve the existing file mode (`0600` for a new file on POSIX), clean up the temp
file on failure, and retry up to 4 times when a concurrent edit is detected before
failing without overwriting the other change. A fingerprint manifest at
`<codex-home>/rolebox-agents.json` tracks generated files. Unmanaged files, symlinks
and local edits are preserved with warnings; only unchanged tracked files are
updated or removed.

Sync registers and enables the marketplace entry; Codex's plugin installation
populates its cache. Run `codex plugin add rolebox@rolebox` after first sync or to
refresh the bundle. The generated MCP configuration forwards the launching
process's `CODEX_HOME`, `ROLEBOX_CONFIG_DIR`, `ROLEBOX_DATA_DIR`,
`ROLEBOX_CODEX_COMMAND`, `ROLEBOX_SESSION_ID` and `ROLEBOX_CODEX_PARENT_SOCKET`
by name. Unset values stay unset;
their contents are never embedded in the bundle. Restart Codex after changes.
The same whitelist forwards uppercase and lowercase `HTTP_PROXY`, `HTTPS_PROXY`,
`ALL_PROXY` and `NO_PROXY`, plus `SSL_CERT_FILE`, `SSL_CERT_DIR` and
`NODE_EXTRA_CA_CERTS`. This preserves the model connection's transport settings
for app-server workers; it does not alter the inherited sandbox policy.

CLI sync exports the installed global role tree. When the MCP server boots with a
workspace `rolebox/` tree, it instead generates that tree's public native agents
under `<workspace>/.codex/agents/` and its manifest under `<workspace>/.codex/`.
Codex must trust the project before loading its native agent configuration;
rolebox does not grant project trust.
It does not export project roles globally. Restart Codex after generation to refresh
the native catalog. For an ordinary ID `reviewer`, ask Codex to delegate using
`rolebox--reviewer`. Unusual IDs have a stable sanitized name and suffix;
use the generated TOML `name`.

Private children remain canonical runtime targets such as `reviewer--researcher`.
They are not exported into Codex's global native-agent discovery. Use them through
the owning role's graph; see [Roles](roles.md#codex-role-mapping) and
[Orchestration](orchestration.md#codex-execution).

Session browsing uses a lazy `codex app-server` process. `ROLEBOX_CODEX_COMMAND`
optionally names its executable when `codex` is not on `PATH`; it is a single
executable path, not a shell command. Graph execution and session forks require
host-supplied `_meta.threadId`, `_meta["codex/sandbox-state"]` and
`_meta["codex/sandbox-launcher"]`. The MCP handshake opts into that Codex extension.
The host's launcher and original opaque policy determine delegated execution.
Model requests remain in app-server; native command/filesystem tools use a separate
sandboxed `exec-server` selected for every worker turn. The authenticated loopback
transport is host-owned, bound to that authority and removed on runtime close;
it grants no network access to worker commands. Codex must support `environment/add`
and acknowledge the selected thread environment; no local execution fallback is
used. The executable override does not replace execution authority. Missing capability
refuses the operation, so update Codex and restart its MCP connection. The protocol
was checked against `0.166.0-alpha.5.1`; rolebox enforces capabilities rather than a
numeric Codex version.

Graph parent notifications use an existing shared app-server Unix socket. With
`ROLEBOX_CODEX_PARENT_SOCKET` unset or blank, startup discovers
`<codex-home>/app-server-control/app-server-control.sock` if it exists. Set an
absolute path to select another socket, or `off` to disable parent notifications.
An explicit path takes precedence over discovery. This does not start a daemon,
resume an external thread, or expose a new listener. The selected server must
already own the loaded parent thread; `graph_declare.parent_notification.available`
reports the actual per-session probe. A missing socket, refused connection or
unowned thread selects the `graph_wait` fallback.

For a CLI parent, start `codex app-server --listen unix://` and connect the main
client with `codex --remote unix://`. Custom sockets require the same path on the
server, main client and `ROLEBOX_CODEX_PARENT_SOCKET`. Starting another server does
not attach an already-running desktop stdio conversation. That conversation stays
in fallback mode until its host provides a shared connection. Refresh the plugin
with `rolebox sync codex` and `codex plugin add rolebox@rolebox`, then restart Codex
to load the environment whitelist and new entry instructions.

The runtime registers 30 base tools, including six `session_*` and six `graph_*`
tools; the gated desktop (14) and browser (24) families add 38 for 68 total when
both are enabled. Per-call thread identity binds native role policy and graph
submissions. Project `defaultRole` does not select a native agent or replace the
current conversation's prompt. Codex native UI hooks, hot reload and an in-session
role switcher are not installed by this integration.

`session_fork` with a completed turn or final-message fork point sends
`thread/fork` with `excludeTurns: false` and `lastTurnId` (copying turns up to the
fork point); without a `message_id` it sends `excludeTurns: true` and omits
`lastTurnId` (turn-less fork). This request shape was inferred from the external
Codex protocol description and has not been verified against a live Codex
app-server/schema in this environment.

#### Desktop launch adapter (experimental)

`rolebox host codex desktop prepare` prepares a separate Unix startup executable for
the desktop's internal `CODEX_CLI_PATH` override. It requires a Node runtime with
`process.execve`, and the original desktop CLI with Unix WebSocket support.
It hands its PID to that CLI so the desktop remains the direct parent. A relay
retains the desktop's stdio, forwarding its unchanged protocol messages to the
CLI's Unix listener. The original host inherits desktop MCP bindings and starts
the original bundled tools. Native desktop IPC authorization remains enforced.

The launcher and relay are internal adapter processes, built under
`dist/platform/adapters/codex/desktop/`. Generate their paths with `prepare`
rather than writing them into a wrapper manually. Earlier experimental builds
placed those processes under `dist/entries/codex-desktop-*`; existing generated
executables and JSON retain those absolute paths after a rebuild. Prepare a new
output path and select it with `CODEX_CLI_PATH` before the next desktop launch
when upgrading from that layout.

Create an input JSON using the current desktop's original executable paths:

```json
{
  "codexPath": "/path/to/desktop-runtime/codex",
  "nodePath": "/path/to/desktop-runtime/node",
  "desktopExecutable": "/path/to/desktop/main-executable",
  "socketPath": "/path/to/private/desktop-control.sock",
  "logPath": "/path/to/private/desktop-launcher.jsonl",
  "startupTimeoutMs": 15000,
  "maxMessageBytes": 104857600
}
```

All paths are absolute; the three executables must exist and be executable.
Use a short socket path in an owner-only directory. `startupTimeoutMs` accepts
`100`–`60000` milliseconds, default `15000`; it bounds startup, not graph duration.
The relay readiness handshake is capped at the smaller of this value and five
seconds; the Unix listener uses the configured startup deadline.
`maxMessageBytes` accepts `1024`–`104857600`, default 100 MiB, and bounds each
JSONL message and incoming WebSocket message. Partial lines are buffered without
repeated copies. Outgoing text frames are at most 1 MiB; each waits for the
previous write callback, with stdin paused while queued messages drain. The
default supports large desktop requests; select a lower limit for smaller
workloads. Logs contain event codes and process IDs, excluding protocol contents
and launch arguments.

```sh
rolebox sync codex
codex plugin add rolebox@rolebox
rolebox host codex desktop prepare --config /path/to/launcher-input.json \
  --output /path/to/private/codex-desktop
launchctl setenv CODEX_CLI_PATH /path/to/private/codex-desktop
launchctl unsetenv CODEX_APP_SERVER_WS_URL
```

The preparation command writes a new executable and its owner-only adjacent JSON,
refusing existing outputs; it does not activate them. The output directory must
be owned by the invoking user with owner-only permissions, including when it
already exists. Keep both files there. Save previous launch environment values before activation. Finish all
active turns and background graphs, fully quit the desktop, then reopen the same
chat. Disable any per-login job that restores an external daemon URL; stop that
daemon only after its clients and workers are idle. `CODEX_APP_SERVER_WS_URL`
selects the external transport before the startup executable is used on the
checked desktop build `26.1103.60933`.

Refresh both the marketplace source and the installed plugin cache as shown
above. Keep unrelated plugin sections outside rolebox's managed `config.toml`
markers before syncing; that entire block is regenerated. The installed rolebox `.mcp.json` must include
`ROLEBOX_CODEX_PARENT_SOCKET` in `env_vars`. With an older cache, desktop tools
can work while graph declarations still report `parent_notification.available:
false`. Reload MCP configuration or restart the desktop after refreshing the
cache, then verify that per-chat capability again.
The checked app-server supports `config/mcpServer/reload` with omitted parameters
on an initialized connection to that same app-server. The reload affects its
loaded threads, so finish active turns and graphs first. It refreshes MCP's
environment without restarting the desktop. Use a full restart on hosts without
that method; this is an app-server request, not a rolebox MCP request.

An existing terminal or restart helper can retain the previous URL in its own
environment. When reopening on macOS, explicitly supply the app's new environment:

```sh
open --env CODEX_CLI_PATH=/path/to/private/codex-desktop \
  --env CODEX_APP_SERVER_WS_URL= --env CODEX_APP_SERVER_USE_LOCAL_DAEMON= \
  -a /path/to/desktop.app
```

Verify the desktop selected its stdio frontend and the launcher recorded
`desktop_shared_start`, `native_cli_exec` and `relay_connected`. A
`native_passthrough` event with `startupInspection: true` covers only the desktop's
configuration probe, not its actual host launch.
For an existing local chat, open
`codex://threads/THREAD_ID?hostId=local` after host initialization. Omitting
`hostId` relies on the desktop's host catalog resolving that chat at launch.

Only the configured desktop's direct stdio `app-server` launch with the desktop
originator is converted. Workers, inspection commands, subcommands and explicit
non-stdio transports pass through to the original CLI. The host receives
`ROLEBOX_CODEX_PARENT_SOCKET`; the rolebox MCP's environment whitelist forwards it.
It verifies the declaring chat's loaded ownership before notification delivery.
Do not set that variable to another host or `off` when testing wake delivery.
The desktop must supply `CODEX_INTERNAL_ORIGINATOR_OVERRIDE=Codex Desktop`, and
the parent's resolved executable must match `desktopExecutable`. Do not set the
originator yourself to force another process through this gate. For
`native_passthrough`, `desktopParent: false` means the parent check failed;
`parentCheck` is `matched`, `different_executable` or `unresolved` (including a
bare command name from `ps`). `desktopParent: true` with
`desktopOriginator: false` identifies a different desktop invocation.
`startupInspection: true` means only configuration inspection ran; inspection,
subcommands and non-stdio transports can pass through even when both gates match.

Existing sockets are refused without deletion or attachment. Verify that a socket
is stale before removing it after a crash, or select a new private socket path.
Desktop EOF or relay loss stops only its own original host; disconnecting a
notification client leaves that host running. SIGTERM is followed by SIGKILL
after 500 ms only while the relay is still that host's child; the relay waits for
parent exit. Fatal errors after readiness log `relay_runtime_failed` and follow
the same cleanup. Forced termination can leave a stale socket, which is still
refused at startup. The relay inherits only `PATH`, `TMPDIR`, `TMP` and `TEMP`;
the original CLI retains the desktop's MCP bindings and other environment.
These internal desktop options
require revalidation after updates. Verify an actual native `codex_app` tool in
the same chat and graph completion starting a new main turn after the previous
turn ends. Startup or MCP initialization alone does not establish tool recovery.
Use `graph_wait` when `parent_notification.available` is false.

The checked macOS desktop `26.1103.60933` with CLI `0.167.0-alpha.3.2` discovered
50 native `codex_app` tools in the same chat. Native `read_thread` and
`list_threads` calls succeeded with the original CLI directly parented by the
desktop; its log recorded no peer rejection. Other native tool operations still
require their normal host permissions and were not individually exercised.
After the installed cache refresh and MCP reload, a new real teacher worker
remained in its 65-second delay when the main turn ended. Its accepted `done`
outcome started a new turn in the same desktop chat. The live probe used neither
`graph_wait` nor status polling; one `graph_status` read followed the notification.
A native `read_thread` call in the woken turn still succeeded. `graph_wait`
remains the fallback when the declaring chat's notification probe is unavailable.

For rollback, restore the previous `CODEX_CLI_PATH` and
`CODEX_APP_SERVER_WS_URL` values, unsetting values that were previously absent.
Remove any per-login adapter setup and fully restart the desktop. Restore the
external daemon setup if it was the previous mode. Environment changes apply
to the next launch; deleting generated files does not update a running host.

#### Desktop shared host (experimental)

The macOS desktop build checked with bundled CLI `0.167.0-alpha.3.2` accepts
`CODEX_APP_SERVER_WS_URL`. This internal host option has no cross-version
guarantee. This external-daemon mode differs from the desktop-owned launch adapter
above. Use the same CLI build as the desktop runtime:

```sh
codex -c features.code_mode_host=true app-server daemon start
rolebox_codex_home="${CODEX_HOME:-$HOME/.codex}"
launchctl setenv CODEX_APP_SERVER_WS_URL \
  "ws+unix://localhost${rolebox_codex_home}/app-server-control/app-server-control.sock:/rpc"
```

Finish active turns, fully quit the desktop, and reopen the same chat. Its
WebSocket client connects directly to the Unix control socket, without a TCP
listener. Rolebox discovers that existing socket at MCP startup. Continue using
`graph_declare.parent_notification.available` as the per-chat capability check;
the URL alone does not establish loaded ownership. An actual desktop chat and
real graph worker were verified: after the main turn ended, accepted graph
completion started a new turn in that same chat without `graph_wait` or status
polling. The retained `CODEX_APP_SERVER_USE_LOCAL_DAEMON=1` branch requires empty
startup overrides, so the automatic desktop MCP override prevents it in this
build.

This configuration has a desktop-tool limitation. In the checked build, the
shared daemon did not receive `CODEX_APP_TOOLS_PIPE_PATH`, and the bundled
`codex_app` MCP server failed to start. Its chat-management and automation tools
were unavailable; rolebox graphs and native command tools remained usable. Full
desktop-tool support also requires native IPC authorization. On the checked
build, passing the current pipe and desktop Node through the adapter allowed MCP
initialization, but `tools/list` failed with `-32603`; the desktop logged
`untrusted-process-ancestry`. An isolated app-server launching the original MCP
produced the same native rejection without loading a real chat. The runtime's
signing team matched the desktop, so providing the address and signed runtime
alone did not establish an accepted process ancestry.
The desktop rejects the native socket before dispatching a tool request.

The launch environment lasts for the current login session. For persistence,
a user LaunchAgent must start the daemon and set the URL before the desktop
launches. To restore the normal desktop connection, remove that per-login setup
if installed, run `launchctl unsetenv CODEX_APP_SERVER_WS_URL`, then fully restart
the desktop. This does not stop the shared daemon or its other clients. Recheck
actual wake delivery after host updates.

##### Desktop IPC bridge probe

The experimental `rolebox host codex desktop probe` command tests an explicit desktop
binding. Create a JSON file with these three fields:

```json
{
  "pluginRoot": "/path/to/codex-app-tools",
  "nodePath": "/path/to/desktop-runtime/node",
  "pipePath": "/path/to/current-desktop.sock"
}
```

Use the current desktop's original plugin bundle and `CODEX_MCP_NODE_PATH`.
Its main-process log records the pipe in `dynamic_app_tools_listening`; select
the log for the current desktop process. The pipe must be a private Unix socket
owned by the invoking user. Refresh the binding after a desktop restart. The
adapter starts the original launcher, forwards its declared environment whitelist,
and sets only the explicit pipe and Node bindings.

```sh
rolebox host codex desktop probe --binding /path/to/binding.json \
  --thread THREAD_ID --socket /path/to/app-server-control.sock \
  --peer-log /path/to/current-desktop-main.log --report /path/to/report.json
```

The thread defaults to `CODEX_THREAD_ID`; the socket uses parent notification
discovery when omitted. `--timeout-ms` is one MCP probe deadline in milliseconds,
`1`–`60000`, default `10000`. The probe checks shared-host ownership, initializes
MCP, discovers tool pages and calls only `read_thread` for that chat. Exit `0`
requires a verified read of the same chat; exit `2` reports a blocked stage.
Exit `1` covers command errors, including invalid input JSON or report write
failure, and need not produce JSON. `--max-response-bytes` accepts
`1024`–`104857600`, default `16777216` (16 MiB), independently of the launcher's
message limit. The bridge frames coalesced responses separately and keeps partial
UTF-8 intact. An oversized line reports `response_too_large`; malformed JSON or
framing reports `invalid_protocol`.
`peer_rejected` requires a newly appended complete desktop log line. The reader
opens the log before probing and identifies that descriptor, ignoring replacement
files and incomplete lines. After a refused handshake it allows up to another
500 ms for log flush. Without that evidence, an IPC closure is not classified as
a native authorization failure.

The optional report contains reason codes and counts, excluding binding paths,
environment values and chat contents. stdout uses the same schema as the
owner-only `--report` file:

```json
{
  "bridge": {
    "status": "ready",
    "stage": "tools/call",
    "code": "verified",
    "toolCount": 1,
    "readOnlyToolVerified": true
  },
  "parentNotificationAvailableAfter": true,
  "hostConfigurationChanged": false
}
```

`status` is `ready` or `blocked`. `stage` is `parent`, `binding`, `initialize`,
`tools/list` or `tools/call`. Stable codes are `verified`, `parent_unavailable`,
`invalid_binding`, `invalid_timeout`, `invalid_response_limit`, `cancelled`,
`timeout`, `process_unavailable`, `transport_closed`, `invalid_protocol`,
`response_too_large`, `ipc_closed`, `host_context_missing`, `mcp_refused`,
`read_tool_unavailable`, `read_result_unverified`, `peer_rejected`,
`invalid_request` and `probe_failed`. MCP refusals can add numeric
`bridge.mcpErrorCode`; fresh native rejection evidence adds
`bridge.peerRejection: { reason, timestamp }`. `toolCount` is an integer; the
other flags are booleans. `parentNotificationAvailableAfter` checks current
loaded ownership after probing, independently of bridge success.
`hostConfigurationChanged` is always false. The command closes its own MCP child and
leaves host configuration untouched. A successful probe does not register the
desktop's native tool catalog. In the checked build, ancestry rejection prevents
that integration; the existing graph notification connection remains usable.

### DSH settings

DSH plugin settings include `roleboxDir`, `skillsDir`, `defaultRole`, `activeRole`,
`computerUse`, `browseUse`, `enabledNamespaces` and `spawnProviderName`.
`activeRole` selects the role for new sessions without a persisted selection;
`defaultRole` promotes a role to primary. `enabledNamespaces` accepts tool names
or prefixes and `!` exclusions, for example `["*", "!web"]`. It selects registered
tools and does not grant host permissions. `onSpawn` is a programmatic function,
not a YAML value. No plugin-owned web host or port option exists.

The 32 `lsp_*` tools are included by default. Include `lsp` in an explicit
namespace allow-list to keep them, or use `["*", "!lsp"]` to exclude the family.
See [LSP runtime setup](runtime.md#lsp) for server installation, session workspace
scope and verification calls.

DSH runs role-scoped `hooks.custom` modules on `chat.message`,
`tool.execute.before/after` and `event` through its own turn runtime; a hook
only fires for the acting role, graph workers are excluded, and `inject`
corrections reach a later prompt. `system.transform`, `hooks.builtin` and
`hooks.recovery` remain unsupported (see [Runtime features](runtime.md#hooks-and-recovery)).
Role prompts/context reach DSH sessions through the host `systemPrompt`
registry, tool policy through the DSH role-tool guard/discovery adapters, and
memory workflow/session focus/turn recall through the DSH entry's own providers.
On Pi, memory workflow/session focus/turn recall reach sessions through the
`before_agent_start` prompt transform, with the optional query scout using the
Pi model registry seam when the host exposes it.

### Rolebox Workbench in DSH Web

Install or update the rolebox bundle in the Web profile, then restart DSH.
Choose **Rolebox Workbench** (`rolebox-workbench`) in a new conversation before
the first turn. The Web profile offers the preset automatically. Standard is
the default unless you have selected another preset in DSH settings.
Rolebox registers graph, team and hashline tools for both presets. Workbench
derives its composition from the profile's enabled Standard declaration.
Disabling or removing Standard withdraws the derived Workbench entry. An enabled
profile declaration named `rolebox-workbench` takes precedence even if it fails
to mount. Disabling that override restores the derived entry when Standard is
enabled. Profiles without a preset registry continue to use their host-wide tools.

Workbench omits Standard's native `subagent`, `subagent_fork` and `workflow`
tool entries from its top-level `delegation` group, together with their prompt instructions
and the controls for native subagents. Those controls include `send_message`
and `list_agents`. Depending on the DSH version and profile, the same entries
can also supply `wait_agent`, `interrupt_agent` and `list_subagent_models`.
Choose Standard for these tools. Workbench keeps the other Standard entries,
including file tools, planning, compaction, skills, jobs and the isolated
`workflow-ptc` service. It also preserves separately named subagent and
workflow tools. Rolebox appends guidance to a top-level DSH persona with an
absent or literal text suffix. A missing persona, a complete persona or a
Cordis expression for the suffix leaves the profile's instructions in control.

In Standard and Workbench, the coordinator's role prompt lists its own private specialists. Look up
public teammates with `team_list_roles` when needed. Its function list omits the bundled
`plan`, `execute` and `loop` instructions added implicitly to a role. A resolved
function keeps its full instructions if the role lists it under `functions`
or `auto_activate`, or a role-local or global file overrides the bundled copy.
Other resolved functions also keep their instructions.
Listing a function in DSH does not activate `|name|`. Graph workers
receive their assigned role's resolved `auto_activate` function instructions.

Standard and Workbench use on-demand discovery in the main session and in graph workers.
The main session starts with its role's `tool_preload` and `role_tools`. Use
`role_tools` to list or search available tools. Describe one exact name (`name`)
or a batch of exact names (`names`) to expose their native schemas on the next
step; a batch returns all available schemas and lists any unavailable names.
On hosts with the pre-0.3 scoped tool executor, calling an authorized but
not-yet-disclosed tool directly in the main session automatically enables it
for the next step and returns a disclosure notice without running the tool. On
DSH 0.3.x the host captures the step's tool declarations first, so an
undisclosed call is refused by the host step admission (`UNKNOWN_TOOL`) and
never reaches rolebox; call `role_tools` (action `describe`) to expose the tool
on the next step. Use the discovery tool shown by the host if a profile already
uses that name. Switching roles starts a fresh selection. A graph worker uses its
own role's startup list and discovers tools with `graph_worker_tools`. Its
catalog comes from the declaring session's full preset, even when the
coordinator cannot use a tool itself.
Standard's native delegation tools, including `subagent` and `workflow`, can
be discovered here when the role and profile permit them. Its built-in
in-process spawn and fork children also start with discovery and the available
`read` tool when they have no assigned Rolebox role.
See [Tool discovery in Standard and Workbench](roles.md#tool-discovery-in-standard-and-workbench).

Main-session discovery needs a scoped DSH tool executor or registry. Current DSH
removed the tools-service `mode` option, so the profile must mount a native tool
registry plugin such as `@deepseek-ai/dsh-tool-registry-native` (0.3.x); the
older `@deepseek-ai/dsh-tool-executor-native` plugin is the 0.2.x equivalent.
The shipped Standard profile includes the matching native plugin. Older hosts
without either API keep their existing main-session tool list. A profile with a
custom tool executor or registry, such as a PTC-only root, keeps its own
main-session interface. Graph workers in both presets require the native
backend to enforce the worker's permissions and expose its outcome tool. Start a
new conversation after changing the profile to another backend.

Browser and desktop tools each start with a short guide when available.
Using a tool from one family expands that family's guide on the next model
request in the same session. Preloading or describing an
authorized tool from that family also expands its guide.

In the coordinating session, use `graph_declare` for work with dependencies
or explicit outcomes. A dispatched graph worker inherits the preset and
receives an attempt handoff for its own node. Follow that handoff to submit a
declared outcome with `graph_submit_outcome`. Standard and Workbench both use
the declaring session's scoped catalog and the node role's `tools` rules for
worker task tools. See [Worker tool presentation](orchestration.md#worker-tool-presentation).

For ongoing collaboration, discover peers with `team_list_roles`. Select a
top-level role in the composer to create a team with `team_create`, then invite
peers with `team_add`. Members publish results to their existing team with
`team_send_event`. Team tools require a host with durable sessions. Check
`enabledNamespaces` and the role's tool policy if an expected tool is missing.
See [Role teams](orchestration.md#role-teams-dsh-and-pi).

New teams use the creator's active preset for their peers. For example, select
Workbench in the creating conversation and call `team_create`. Each peer starts
with Workbench even if Standard is the host default. The team saves the preset
ID at creation, so a peer added or woken later uses the same selection. Reload
DSH with the updated build and create a team to use this behavior.

The derived Workbench persona recommends `hashline_read` for local text and
replaces DSH's stock read instructions when rolebox registers that tool. If
`hashline_edit` is also registered, Workbench suppresses the stock edit
instructions and the recommendation to use native `edit` in the write guide.
Pass the version and `LINE#HASH` anchors from the read to `hashline_edit`.
Read again after a version conflict. These prompt changes follow the published
tool names, including collision prefixes. Standard and custom personas without
the Workbench file guidance retain their instructions. Native file tools remain
available through the role's normal discovery and permission rules. Workbench
preloads the available, permitted `hashline_read` and `hashline_edit` by default
in main sessions and graph workers. An explicit role `tool_preload` replaces
the defaults, including when the list is empty.
Hashline accesses files directly on the host. Use DSH's native file tools for
images, remote filesystems and workspaces that require its sandbox or file
observation policy. Use native `read` before a native mutation that requires a
recorded read. Writes through `hashline_edit` (and the shared LSP edit
atomic writer) preserve the target file's existing permission bits (for example
`0600` privacy and `0755` execute bits) by applying the target mode to the sibling
temp file before the atomic rename; newly created files receive the process's
default umask mode.

## Model aliases

Place aliases in `<harness-home>/role_config.yaml`:

```yaml
model_aliases:
  IMPLEMENTATION_MODEL: example-provider/model-name
  REVIEW_MODEL: example-provider/review-model
```

Use `model: IMPLEMENTATION_MODEL` in role definitions. Resolution is known host
catalog ID first, then a single alias lookup, then unchanged passthrough with a
log hint. Alias chains are not followed. An unrecognized value need not fail
loading, so confirm the host can actually resolve and use the final model.
Aliases apply to root and child models. They refresh on role bootstrap/reload.

For Codex native agent files, use aliases that resolve to bare native model IDs.
A qualified `provider/model` can be projected only when the inherited Codex provider
is known and matches. CLI/native-file sync inherits the parent model with a warning
when it cannot establish that match. Managed graph workers can read their parent's
effective provider. This mapping never registers a provider or changes its credentials.

## Project defaults, automatic activation and reload

Setting a role's mode to `primary` and activating it for a new session are
different operations. First identify the harness; there is no universal
project-scoped automatic-activation setting across the supported hosts.

For project-level role promotion on OpenCode, Pi, the Codex MCP server and
Antigravity, write `<workspace>/.rolebox/config.json`:

```json
{
  "defaultRole": "reviewer",
  "copilot": {
    "draft": {
      "enabled": true,
      "provider": "example-provider",
      "model": "example-model"
    }
  }
}
```

`reviewer` must be an already-discovered top-level role's directory ID, not its
display name. The role can come from `<workspace>/rolebox/reviewer/role.yaml`
or the synced harness role tree. If the workspace has a `rolebox/` directory,
only that tree is searched. Merge the setting with existing project values;
desktop/browser gates and the `copilot` key in the same file are independent
settings.

The project `copilot.draft` block is the middle precedence layer for DSH
composer draft suggestions: the acting role's `copilot.draft` wins per field,
then this project block, then the global `config.yaml` block. Only DSH reads it;
the same JSON file's `defaultRole` is read by OpenCode, Pi, the Codex MCP server and
Antigravity. The copilot files are read once at plugin boot (no watching), and an
invalid value is treated as absent so a lower source can supply it. See [Runtime](runtime.md#copilot-suggestions-and-automatic-continuation).

| Harness | Effective behavior |
| --- | --- |
| OpenCode v2 | Reads project `defaultRole`, promotes that role to `primary`, and demotes other primaries to `all`. This does not set the host's default-agent selection or force a switch in an existing conversation. |
| DSH | Does not read project `defaultRole` for role selection. The rolebox plugin's `defaultRole` promotes role mode; its `activeRole` activates a valid primary role for a new root session without a saved selection. |
| Pi | Reads project `defaultRole` at boot, promotes that role to `primary` and demotes other primaries to `all` before agent registration; invalid or missing values warn and are ignored. On `session_start`, a `new`/`startup` session with no persisted/in-memory selection and no `ROLEBOX_ACTIVE_AGENT` child seed activates that default (model, prompt and status) and persists its `rolebox-active-role` selection without announcing the switch, so reload/resume and forks of that session keep the role. Switchable top-level roles are `primary` or `all` (undefined mode defaults to `primary`; `subagent`-mode roles are not offered), so other primaries demoted to `all` by project `defaultRole` remain selectable via `/role <role-id>`, the `/role` selector and `Ctrl+Shift+R`. Select per session with `/role <role-id>`; each session persists and restores its own `rolebox-active-role` entry, and an explicit clear persists as the base agent and never falls back to `defaultRole`. A fork with no own entry inherits the parent selection from `session_start.previousSessionFile` when the host exposes it (including a `defaultRole`-activated or previously inherited parent selection) and persists the inherited selection into the fork. Child and graph-worker processes do not register `/role` or its shortcut and keep their seeded role. Clearing restores that session's pre-role base model; unresolved role models or failed `setModel()` surface a warning notification/warn log and keep the current model. |
| Codex | The MCP server reads project `defaultRole` at boot, promotes that role to `primary` and demotes other primaries to `all` before generating native agents and building the runtime. It does not switch an existing native agent, model or conversation prompt; public roles remain generated native agents selected through Codex, and private children launch through the owning role's graph. |
| Antigravity | Reads project `defaultRole` at `SessionStart` for new interactive conversations and injects that role's prompt (graph workers launched via `graph_declare` retain their assigned worker role). Use `role_switch` to change or clear the active role in-session. |

For DSH automatic activation, set the existing rolebox loader row's `config`
in the intended DSH profile to include:

```yaml
activeRole: reviewer
```

This is plugin configuration for that profile, not a key in
`.rolebox/config.json`. The role must exist and be switchable as a primary role.
Saved session choices, including an explicit clear to the base agent, take
precedence; dispatched child and team sessions retain their assigned roles.
This option does not provide a per-project role mapping when a profile serves
multiple projects. Explain that limitation instead of inventing a project
`activeRole` field or claiming `auto_activate` selects a role: `auto_activate`
activates functions inside an already-selected role.

Project settings are read at initialization. Restart after editing them. Verify
the active role in a new session; restoring an existing session can preserve its
previous selection. Some
hosts reload roles and aliases automatically; restart when their reload behavior
is unavailable or unclear. Native skill catalogs may also require a host reload.

On hosts with PluginCore (OpenCode), the asset hot reload watcher remains active
after a successful reload. It ignores workspace `.rolebox/state/` files and
generated `rolebox--` skill entries under the global skills directory. A reload
re-runs role/skill/reference resolution
and restarts dependent services. Fast skill-only reloads also re-resolve the
role's own and skill-contributed references, updating `role.references` and the
prompt. File changes arriving while a reload is running are retained and trigger
one follow-up reload after the current reload and its settle window instead of
being dropped. If resolution, disk sync or service restart fails, resolved roles,
function maps, the open-role registry, model aliases and synced agent files are
rolled back to the previous state; if a fast reload already wrote preview skill
symlinks or agent files, the previous disk snapshot is restored before full
fallback, rollback restores agent files and skill symlinks independently, and the
original failure is preserved as the error cause. Extension, custom hook
and function-handler modules are re-imported after reload. If a directory watcher
fails to start, the hot reload service reports health status `degraded` with the
number of failed watcher directories until a fresh initialization succeeds.
Disable the watcher with `ROLEBOX_HOT_RELOAD=false` or `0`; `asset_hot_reload`
can then be used only as a manual trigger (disabled mode reports that nothing
ran).

## DSH Web UI

Rolebox and Logs appear as session Conversation view tabs after Chat and
Trajectory. The monitor keeps the original monitoring layout: attention status,
selected graph topology and node ledger, workspace session roster, loops and
metrics. The graph picker switches among the current session's graphs and
preserves the selected graph during refresh. Session changes load that session's
graphs and loops without showing the previous session's snapshot.

The composer tool row carries the role chip in the trailing controls, left of
the draft-suggestion button and the model selector: it names the session's
active role (or `Base agent`) with an `Active` marker only while a role is set,
and its list opens upward above the composer. `Filter roles` narrows the loaded
list by name and description; choosing a row switches that session, and
`Return to base agent` clears the selection.

The monitor keeps the existing ledger layout and fills the available Conversation
width. The Conversation owns vertical scrolling: mouse-wheel and keyboard page
scrolling work over the ledger, topology and expanded records. Session and task
identifiers, graph names, status text, role labels, errors and metric readings
wrap to the available column width. Progress and distribution strips fit narrow
columns even with many nodes or buckets. Wide topology figures and expanded
native records keep their own horizontal scrollbar without blocking vertical
wheel scrolling.
Its topology is a read-only diagram. Workspace sessions and dispatch metrics
retain their original scope. Settings → Rolebox still manages loaded roles and role reloads; it points
to the Rolebox Conversation tab for monitoring. No additional role fields are
required. Restart DSH and refresh the web page after updating the built bundle.
On narrow headers, DSH may place additional views in More.

Loading/busy controls that remain actionable use `aria-disabled` plus handler
guards rather than removing native focusability (the suggestion pill, busy role
rows, roles refresh/reload and monitor refresh); Logs refresh stays natively
enabled while polling. This keeps keyboard focus and Escape handling working
while a request is in flight; genuinely unavailable states still use native
`disabled` with the accessible reason description. Verified by component
DOM-prop/keyboard unit tests; live browser focus behavior requires the gated
Playwright layout lane.

Localization: `rolebox.suggest` and `rolebox.tools` ship en+zh dictionaries, and
`rolebox.dock` covers the composer role chip, the Rolebox settings/roles page and
the Logs conversation view (en+zh; other languages fall back per key to English).
Known limitation in this release: the Rolebox monitor conversation view remains
English-only (its dynamic verdict/vocabulary helpers are not yet localized), and
shell navigation labels registered by DSH (`Rolebox`, `Logs`) are literal
English. Dictionaries are bundled in the browser client; refresh after updating
the bundle, with no host restart needed for locale changes.

## Logs and diagnosis

`rolebox logs` reads rolebox's structured logs; `rolebox monitor` renders
persisted dispatch state with the CLI's text dashboard (boxed panes, not the
OpenTUI sidebar; ANSI styling only when the shared color/TTY policy allows it).
`--log-dir <path>` selects a directory and `--log-file <path>` selects one file
plus its rotated copies for the query, `files` and `prune`; they are mutually
exclusive (combining them is a usage error) and both override `ROLEBOX_LOG_FILE`.
`logs prune --log-file` only considers that file's rotated siblings, never the
named file. Options work before or after the `logs` subcommand (`logs files`,
`logs prune`), and an option the selected command does not accept is rejected
with its usage line instead of being ignored. `logs prune` prompts on a TTY and
requires `--yes` (`-y`) on non-TTY stdin for a real deletion, failing with one
sanitized `Error: ...` line and status `1` otherwise; `--dry-run` previews.
`logs --json` writes pure NDJSON on stdout with notes on stderr;
`logs files --json` and `logs prune --json` emit one JSON document (their
`source` is `{ kind: "file", path }` when reading a single file).
Monitor `--export json|prometheus|summary` is one-shot and honors `--output`;
`--export summary` is ANSI-free plain text, `--task-id` honors `--json`,
`--export json|summary` and `--output` (`--task-id --export prometheus` is
rejected), and `--all`/`--agent`/`--status`/`--sort` apply consistently to human,
JSON/NDJSON and JSON/summary exports (Prometheus is metric-only). `--watch` uses
the alternate screen and clear redraws only on a TTY without `CI`/`TERM=dumb`;
non-TTY/`CI`/`TERM=dumb` watch output emits no full-screen controls, `--watch
--json` is pure NDJSON with no refresh/stop text on stdout, and
SIGINT/SIGTERM/SIGHUP restore the terminal and remove listeners. Monitor human
output escapes task/agent/graph/function/metric fields; monitor `--json` and
`--export json` use the redacting JSON serializer while staying parseable, and
`--export prometheus` escapes label values and sanitizes metric/label names into
the exposition grammar, with deterministic unique suffixes when raw names
collide. Useful startup variables:

| Variable | Meaning |
| --- | --- |
| `ROLEBOX_LOG_LEVEL` | File threshold; default `info` |
| `ROLEBOX_LOG_CONSOLE_LEVEL` | Console threshold; default `warn` |
| `ROLEBOX_LOG_LEVEL_<CHANNEL>` | Per-channel threshold; uppercase and replace punctuation with `_`, e.g. `ROLEBOX_LOG_LEVEL_GRAPH_HOST` |
| `ROLEBOX_LOG_DIR` | Explicit log directory override |
| `ROLEBOX_LOG_MAX_BYTES` | Rotation threshold; default 10485760 |
| `ROLEBOX_LOG_RETAIN` | Rotated copies retained; default 3 |
| `ROLEBOX_NO_WELCOME` | Suppress installation welcome output; skill synchronization still runs |
| `ROLEBOX_NO_UPDATE_CHECK` | Disable the interactive update notice and detached cache refresh (any non-empty value) |

Legacy `ROLEBOX_LOG_FILE` selects a single output file and takes precedence over
directory selection on the writer. Explicit CLI read options (`--log-dir` or
`--log-file`, never both) select another log source and override the legacy
variable. The log directory is private (`0700`, files `0600`); a failing
channel disables only its own file. Read `rolebox logs --help` before choosing
filters or pruning logs.

Log privacy and bounds:

- Redaction is both key-aware and URL-aware. URL userinfo is removed and values
  of credential-like query/fragment parameters (such as `token`,
  `access_token`, `api_key`, `signature`, `key`, `private-token`, `x-amz-*`,
  `x-goog-*`, `password`, `secret`) are replaced with `[redacted]` in field
  values and messages; free-text `Bearer`/`Basic` credentials are also redacted.
  Older on-disk records are sanitized on read, so CLI/TUI/`GET /rolebox/logs`
  readers do not echo URL credentials. Call sites log safe origin/path instead of
  raw URLs.
- Log reads (CLI/read API, pollable view and DSH `GET /rolebox/logs`) default to
  1000 records and clamp `limit` to a hard maximum of 4096, reporting
  `truncated: true` when capped.
- Before the shared `<tmpdir>/rolebox-logs` fallback, the sink prefers a
  per-user state directory (`$XDG_STATE_HOME/rolebox/logs`,
  `~/.local/state/rolebox/logs`, or `%LOCALAPPDATA%/rolebox/logs`). Directory
  components are checked with `lstat`; user-controlled symlink components,
  non-directories and foreign-owned directories are refused (only allowed
  root-owned system symlinks are permitted). Channel files open with
  `O_NOFOLLOW`, reject symlinks/hardlinks/non-regular/foreign-owned files, and
  are kept `0600` inside `0700` directories. Legacy `ROLEBOX_LOG_FILE` allows an
  existing shared parent but still validates the target file.

### Runtime and operations environment variables

These variables change runtime behavior or enable opt-in test paths. Invalid
values fall back to the stated default unless noted.

| Variable | Default | Scope and effect |
| --- | --- | --- |
| `ROLEBOX_HEALTH_CHECK` | enabled | PluginCore health monitor (the OpenCode plugin). Literal `false` or `0` disables periodic service health checks and supervised restarts; the health result reports detail `disabled`. Any other value leaves monitoring enabled. Read at service init. |
| `ROLEBOX_HEALTH_CHECK_INTERVAL_MS` | `30000` | Same health monitor; interval in milliseconds between health polls. Positive numbers override; missing/NaN/non-positive falls back to 30000. Read at service init. |
| `ROLEBOX_STATE_RETENTION_DAYS` | `7` | PluginCore DispatchService startup (the OpenCode plugin); deletes stale `.rolebox/state/dispatch-*.json` and `.json.lock` files older than this many days by mtime. Sweep is fire-and-forget and logs failures; non-positive, NaN or non-finite values (including `Infinity`/`-Infinity`) fall back to 7. Read at DispatchService init. |
| `ROLEBOX_TERMINAL_BACKEND` | `auto` | Default backend preference for `interactive_terminal` sessions when an open request does not set `backend`: `auto` prefers node-pty and falls back to pipes if unavailable/spawn fails; `pty` requires node-pty and errors if unavailable/failing; `pipe` forces the pipe backend. Unrecognized values behave like `auto`. Read when a session opens. |
| `ROLEBOX_HASHLINE_WIDTH` | auto (`2` for ≤1000 lines, `3` for ≤10000, `4` above) | `hashline_read`/`hashline_edit` anchor hash width; integer `2`–`8`. Invalid or out-of-range values are ignored in favor of auto width. Read process-wide at each width computation; re-read files after changing so anchors match. |
| `ROLEBOX_CLIENT_TIMEOUT_MS` | `30000` | Shared default timeout (positive integer ms) for external client/session calls that use the timeout guard, including notification prompt delivery, copilot transcript reads, notification content and hook context. Invalid/non-positive falls back to 30000. Read once at module load; restart the host to change. |
| `ROLEBOX_ENGINE_RECOVERY` | enabled | Pi declared-graph boot sweep, deferred to the first top-level `session_start` and filtered to Pi-owned session origins (skipped in child/team-worker/graph-worker processes). Trimmed lowercase `off`, `0`, or `false` skips `recoverDeclaredGraphs`; any other value or unset keeps boot recovery enabled. Other hosts do not read this variable (DSH boot recovery is unconditional). |
| `ROLEBOX_DEBUG` | unset/off | A truthy value lowers the dispatch subsystem compatibility logger's own gate to debug (the platform level gate still applies, so set `ROLEBOX_LOG_LEVEL=debug` or `ROLEBOX_LOG_LEVEL_DISPATCH=debug` to actually write those debug records), and enables one-line stderr diagnostics from postinstall catch paths (also enabled by npm lifecycle `verbose`/`silly` log level). Read at process/module initialization. |
| `ROLEBOX_REGISTRY_LIVE` | unset (skip) | Test-only opt-in, not runtime configuration: `ROLEBOX_REGISTRY_LIVE=1 npm test -- tests/cli/registry-client.test.ts` runs the live-network registry manifest test; any other value keeps it skipped. |

Do not use internal plumbing variables outside this table; they are implementation
details and not supported configuration.
