# Limitations

> Part of the rolebox documentation. See [README](../README.md) for overview.

- No role inheritance
- No in-session role switcher on OpenCode or Codex; on DSH the composer tool-row chip switches the session's active role, Pi selects a role per session with `/role <role-id>` (`/role none`, `/role off` or `/role clear` clears it and restores that session's pre-role base model), and Antigravity switches roles in-session via `role_switch` paired with lifecycle hooks.
- Functions persist for the entire session (no per-message deactivation yet)
- No conditional functions based on project context
- Recursive file-based subagent nesting is supported (max depth: 3). `--` is reserved as the parent/child separator.
- `--` is reserved in role IDs (used as the parent/child separator)
- **Multi-source role conflict:** one harness target can hold only one directory per
  role ID. If the same role ID is installed from several sources (registry or
  local), `sync` refuses instead of guessing which copy to deploy; uninstall the
  unwanted `registry:role` or `local:role` copy. There is no automatic
  default-source selection for sync.
- **Local and unmanaged role lifecycle:** `rolebox init` registers its authored
  directory as a local lock entry and `sync` links that source (never copies or
  moves it); local roles have no registry version or integrity digest, so `update`
  skips them and `info --check` omits `integrityCheck`. Directories with a
  `role.yaml` already present in a runtime-active rolebox location (a harness
  target's `rolebox/` or the current workspace's `rolebox/`) but absent from the
  lock are discovered read-only by `list`/`status`/`info` as unmanaged; discovery,
  `init`, `sync` and `uninstall` never auto-register, move, overwrite or delete
  them. Explicit `rolebox config` is the exception: it may rewrite only the
  selected `role.yaml` in place, whether the unmanaged role is workspace-active
  (edited from `<workspace>/rolebox/<role>`) or target-located (edited through its
  target path), without registering, copying or moving anything. There is no CLI
  command to register an existing directory after the fact, and `uninstall` never
  deletes a local authored source directory (there is no source-deletion option).
  Rolebox-generated `sync --relink` backups (`<role>.backup-<timestamp>`, with an
  optional collision suffix `-<n>`) are excluded from unmanaged discovery; a
  user-authored directory that happens to match that exact timestamp-shaped
  backup name is also ignored, while other divergent directories are discovered.
- **Local selector precedence:** `local:<role>` selects a registered local lock
  entry first and falls back to a registry literally named `local` only when no
  local registration of that role exists. When both copies are registered, a bare
  `<role>` reports the ambiguity, but both entries use the `local:<role>` selector
  spelling, so the registry copy cannot be singled out by that selector while the
  local registration exists.
- **Registry source-kind detection is heuristic:** the configured URL alone
  classifies a source as GitHub (an exact `github.com/owner/repo` project),
  GitLab-like (a `gitlab`-named host or a pasted `/-/` route) or a direct
  `.yaml`/`.yml` manifest URL; nothing is probed over the network. A self-hosted
  GitLab whose hostname does not look GitLab must use its `registry.yaml` URL or
  a `/-/` route, and manifest-selected archives are restricted to the manifest's
  own origin.
- **Turn-recall query extraction is heuristic:** deterministic recall infers the
  question from a labelled line, the final question paragraph of a long prompt or
  the last question-bearing clause of a short prompt, tokenizes at most 24 terms
  (Han bigrams prioritized) and renders at most three entries / 3,000 code points
  from lexical FTS5 matches. The optional `auto` query scout runs only for roles
  that can see at least 20 entries when deterministic search finds fewer than two
  hits; it is fail-open and does not guarantee semantic recall. See
  [memory.md](memory.md#turn-recall-dsh-and-pi) for the exact rules.
- **CLI display safety:** terminal output escapes control characters from untrusted
  fields, and URL credentials are redacted in human and JSON output; the underlying
  stored config/lock values are unchanged. Human ANSI styling is limited to
  interactive TTY sessions without `NO_COLOR`/`CI`/`TERM=dumb`; non-TTY, JSON/NDJSON
  and plain exports contain no styling. Interactive prompts require a TTY and fail
  with one sanitized `Error: ...` line and exit `1` on non-interactive stdin.
- **CLI monitor is a text dashboard:** `rolebox monitor` renders persisted state
  files with the built-in text renderer (boxed panes), not the interactive
  Solid.js/OpenTUI sidebar; it has no keyboard focus or pointer navigation. Colors
  follow the shared TTY/`NO_COLOR`/`CI`/`TERM=dumb` policy. On non-TTY, `CI` or
  `TERM=dumb` streams watch mode never emits alternate-screen or clear-screen
  escapes; `--watch --json` is pure NDJSON (no refresh/stop text on stdout).
  `--export summary` is plain text, task filters apply to task lists (Prometheus
  export is metric-only), and `--task-id --export prometheus` is rejected.
- **Uninstall cleanup scope:** `rolebox uninstall` cleans host-derived artifacts
  for the removed role (managed native agents/manifest entries, role skill links
  pointing into the role directory) and removes shared host integration — the
  Codex plugin bundle/`config.toml` registration, Antigravity plugin bundle and Pi
  extension entry — only when no installed roles remain. For a local role the
  authored source directory is preserved (only its lock entry, deployed links and
  host artifacts are removed); unmanaged directories are never deleted.
  Workspace-scope native agents (Antigravity `<workspace>/.agents/agents` and
  Codex `<workspace>/.codex/agents`) are cleaned only for the current workspace and
  the workspace containing a local source (`<workspace>/rolebox/<role>`); agents
  generated in other workspaces remain until that workspace's runtime prunes them
  or they are removed manually. A locally edited generated native-agent file is
  preserved with a warning (which keeps the Antigravity bundle in place), Pi
  `packages` registrations are user-managed and preserved, and cleanup failures
  warn without aborting the uninstall. Generated plugin bundles/agents are
  refreshed by the next `rolebox sync <target>`.
- **CLI config/lock persistence boundaries:** reading config is side-effect free:
  a missing `config.yaml` yields the default registries in memory and is not
  created by read-only commands. `config.yaml`/`rolebox.lock` saves use sibling
  temp + `fsync` + atomic rename, preserve existing mode, and retain the previous
  document as `<file>.bak`; `loadLock` stays strict and does not auto-fallback to
  `.bak`. `addToLock`/`removeFromLock` and `registry add`/`update`/`ref`/`remove`/`default`
  serialize their whole read-modify-write across processes via an advisory
  `<file>.lock`; manifest validation for `registry add`, `update` and `ref`
  happens outside the lock so network I/O does not block other config writers,
  and every locked mutation preserves unrelated top-level config keys. Direct
  callers that separately load, modify and save a document are still not
  transactionally merged across processes.
- **Host hook boundaries:** Codex installs no rolebox host hook handlers, so
  `hooks.custom`, `hooks.builtin` and `hooks.recovery` declarations have no effect
  there. DSH runs `hooks.custom` for the acting role on `chat.message`,
  `tool.execute.before/after` and `event`, but still does not compose
  `hooks.builtin`/`hooks.recovery` or `system.transform`. Pi runs `hooks.custom`
  on `chat.message`, `tool.execute.before/after`, `system.transform` and `event`
  (with `tool_result` feeding the after pipeline), but does not compose
  `hooks.builtin`/`hooks.recovery`. Antigravity installs its native lifecycle
  hooks rather than custom hook modules. See
  [hooks.md](hooks.md).

## Pi (plugin platform) parity

Tool-surface parity with the OpenCode plugin is enforced by `tests/platform/adapters/pi/parity.test.ts`: the shared OpenCode tool surface — hashline/memory/web/signal/asset/reference/session/task_* plus memory_update/lsp_*/function_graph/skill_compose/context_assemble — is registered by `PiLightweightServiceStack` on Pi. The graph tools are not part of that shared surface: they come from each host's own outcome capability layer instead — on Pi that layer supplies `graph_declare` / `graph_submit_outcome` / `graph_status` / `graph_audit` / `graph_control` / `graph_wait` to the stack, and the OpenCode v2 plugin registers the shared graph tools except `graph_wait`. Pi also registers the shared six-tool `loop_*` surface (`loop_start`, `loop_status`, `loop_cancel`, `loop_output`, `loop_history`, `loop_list`) backed by its live LoopCoordinator and, in top-level sessions, the shared `team_*` surface backed by the durable team runtime; DSH registers the same `loop_*` and `team_*` tools. See [compatibility.md](compatibility.md) for the parity matrix.

- `dispatch_*` and `task_retry` are intentionally withheld on OpenCode and Pi: bare dispatch calls bypass the graph engine's budget accounting and approval gates, and `task_retry` re-dispatches outside the graph engine. `loop_*` is registered on Pi and DSH; OpenCode's ToolService still withholds the loop surface.
- `asset_hot_reload` is opencode-only and is deliberately not forwarded to Pi.

### Pi-specific limits

- **TUI startup header replacement:** In interactive TUI sessions (`ctx.mode === "tui"`), a top-level Pi extension that initializes with at least one resolved role replaces Pi's whole built-in startup header (logo, version line, key hints and onboarding) with a rolebox-branded header on every `session_start` (`startup`/`reload`/`new`/`resume`/`fork`), because Pi resets extension UI and restores its built-in header each time. The header embeds brand-colored half-block cube art with the `#38BDF8`/`#0EA5E9`/`#0284C7` faces on a `#0D1117` tile with a white R, uses Pi theme tokens for the `rolebox` wordmark and tagline (so they adapt to light/dark themes), measures visible ANSI/wide-character width so every line fits, and falls back to a compact colored `R` badge + `rolebox` text header on narrow terminals and Apple Terminal. Limits: the built-in version line, key hints and onboarding are no longer shown while rolebox is active; another extension that calls `setHeader` later can replace the header because Pi exposes only one header slot; there is no rolebox configuration option or opt-out; the header is skipped on failed/zero-role initialization, in child processes, outside TUI (`rpc`/`json`/`print`), when the handler context/host lacks `mode`/`ui.setHeader`, and when Pi's `quietStartup` setting is `true` (`"header"` still shows the header). Pi's CLI `--verbose` override of `quietStartup` is not observable through the extension API, so a quiet startup with `--verbose` keeps Pi's built-in header.
- **Loops and graph waiting:** Pi starts loops from `|loop|` through the shared chat-message logic and via the six `loop_*` tools backed by the live LoopCoordinator; `/stop-loop` cancels the session's loop. Top-level Pi roots its loop store at the workspace (`<workspace>/.rolebox/state/loops-<hash>.json`); child and team-worker processes use an isolated per-pid store and skip loading workspace loop state, and loop listeners are re-subscribed only for the current session on `session_start` and `agent_settled` rather than for every stale session's loops. `graph_wait` observes graphs declared in the Pi outcome store and returns the selected run's status and committed snapshot; an active `graph_wait` or one that already returned a terminal (`complete`/`stopped`) result suppresses the duplicate durable notification wake, while non-terminal attention results, timed-out waits and aborted waits do not. Pi still withholds `dispatch_*` and `task_retry`.
- **Durable role teams:** Pi registers the shared `team_*` surface (`team_list_roles`, `team_create`, `team_add`, `team_send_event`, `team_status`, `team_remove`, `team_delete`, `team_resume`) in top-level Pi sessions and runs the shared team runtime with `platformId: "pi"`, one runtime per realpath workspace and durable state under `<workspace>/.rolebox/team`. Every team tool except discovery-only `team_list_roles` requires an active top-level role, respects the role's `tools:` map, and is absent in graph workers and ordinary spawned children. Managed peers run as Pi child processes seeded with `ROLEBOX_ACTIVE_AGENT=<role-id>`, `ROLEBOX_TEAM_MEMBER=1` and `ROLEBOX_TEAM_WORKSPACE=<workspace>`; their native Pi session file (`.rolebox/pi-sessions/native/<session-id>.jsonl`) has the same session id as team state, and they receive `PI_SUBAGENT_TOOLS` plus member-safe team tools (`team_list_roles`, `team_send_event`, `team_status`) and their role prompt. Member child processes use the shared workspace team store without starting a reconciliation/delivery loop; lifecycle tools (`team_create`, `team_add`, `team_remove`, `team_delete`, `team_resume`) exist only in the creator's top-level Pi process. The parent owns delivery and reconciliation, ingests canonical Pi `session.idle`/`session.status`/`session.error`/`session.deleted` events, restores existing workspace team state at boot after tool/prompt registration, and disposes runtimes/subscriptions on `session_shutdown` or signal/exit shutdown. Peer descriptors and cross-process leases live under `<workspace>/.rolebox/pi-team-sessions`; resume restores a member from its descriptor/native history, verifies it still carries its assigned role (a role change pauses the team) and resolves its role model fresh. Pi-specific limits: there is no agent-preset registry, so no `agentPreset` is saved or mounted; peer events addressed to the interactive creator wake the tracked interactive top-level Pi session through the host message API with the exact team delivery marker, gated by tracked busy/idle state (`agent_start`/activity mark busy, extension `agent_end` without `willRetry` does not clear busy while the host reports non-idle during retry/compaction, and `agent_settled`/`session_shutdown` settle it). The creator's tracked active role is re-checked before every wake, so a role change refuses the prompt and pauses the team with the cursor retained like a managed peer. The runtime reads host session entries or the native session file and acknowledges only a final assistant turn after the marker. Because Pi's messaging APIs return void and swallow async failures, injection acceptance is confirmed from matching host lifecycle/message events or session entries within a bounded window; an unconfirmed or failed injection pauses the team with the cursor retained and does not mark the session busy (a host that delays acceptance past the window is treated as failed, so the pending events replay after `team_resume`). The tracked session must match the current top-level session id, child/team-member/graph-worker processes are not tracked, and creator wake requires the host message API plus session context/entries or a session file; `team_resume` requires the peer's native Pi session file to exist; `forget` releases the descriptor/lease and drops the owned process handle while retaining transcript files under `.rolebox/pi-sessions`; member child spawning and transcript paths are bound to the Pi process workspace. Activity is derived from the live child process and persisted transcript, so an unfinished turn is treated as interrupted and pauses the team until explicit `team_resume`.
- **Pi external prompt targeting and options:** Pi's notification/session client tracks the top-level interactive session id from host context/events and refuses an external prompt when the tracker is present but the target is not the current interactive session (or no current session is known); it logs a warning, emits `session.error` when an event bridge is configured and returns null, while matching sessions deliver through the same `sendMessage`/`sendUserMessage` path as before. External per-message model overrides are unsupported on Pi and are rejected clearly rather than ignored; an explicit `agent` option must match the active role of the interactive session (a base-agent or unknown role refuses). Callers that omit agent/model continue to work, managed child sessions bypass interactive checks, and legacy delivery without a tracker (child/worker processes or direct construction) is unchanged. The tracked session identity, file and busy/idle state follow Pi `session_start` (`startup`/`reload`/`new`/`resume`/`fork`) and agent/message/tool lifecycle events.
- **Role tool policy enforcement:** Pi enforces the acting top-level role's `role.yaml` `tools:` map at tool execution (the counterpart of DSH's role-tool guard) for Pi's own built-in tools (`bash`, `read`, `write`, `edit`, `grep`, `find`, `ls`, ...) through the host `tool_call` hook and for rolebox-registered tools through the tool interceptor; both share one evaluator, so a host still listing a denied tool cannot execute it. Registered names and common host aliases (`Bash`, `Read`, `Write`, `Edit`, `Glob`, `Grep`, `ApplyPatch`, `ReadImage`, `WebFetch`, `WebSearch`) resolve with exact-over-longest-trailing-wildcard precedence; a denied call returns a clear reason and enters `pendingCorrections`, and a failing policy lookup fails closed. The base agent without an active role is unrestricted; child subagent roles are skipped (their spawned tool allowlist/worker grant governs them), and computer-use and browse-use family seams keep their own per-role denial decisions. Rolebox-registered tools invoked by a graph worker through the host worker channel are checked against the known worker agent's `tools:` map in addition to the worker grant; `graph_submit_outcome`, delegation graph tools and the worker process's native Pi tools follow the worker grant/allowlist instead, not the role `tools:` map (matching DSH's worker exemption).
- **Graph worker presentation and delegation:** Pi graph workers support native, discover and code presentation. Code mode exposes `graph_worker_tools` and `graph_worker_code`, keeps granted native/proxy tools active but hidden from model declarations via `prepareLoadout`, and brokers `graph_worker_tools(action: "call")`/`graph_worker_code` calls through the per-call Pi `ctx.executeTool` pipeline (validation, `tool_call`/`tool_result` hooks, permissions and nested-call semantics; Pi's never-reject `isError` outcomes map to failed worker results). A worker role with direct private subagents and `graph_declare` enabled receives downward delegation tools and direct-child prompt instructions; the shared OutcomeHost boundary enforces direct-child targets, own-graph scope, `graph_audit` refusal and attempt credential/identity binding. Worker failure diagnostics include the process exit code/signal and a bounded, newline-collapsed tail of the child's stderr in the graph-worker observation, process failure logs and `session.error` message, so model-not-found and similar child failures stay visible. Child model resolution keeps a configured model found in the Pi host registry unchanged, qualifies bare ids with the established host/default provider, and otherwise falls back to the host model (or `pi.getSettings()` `defaultProvider`/`defaultModel`) as a qualified `provider/id`; configs re-register on `session_start` and `model_select`. Genuine remaining host limits: code presentation and the broker require a Pi host whose `ExtensionToolContext` exposes `executeTool` and `exposure`/`prepareLoadout` (verified against Pi 1.9) — older hosts lack those controls and report broker unavailability; Pi graph workers have no rolebox-managed OS sandbox of their own, so the host session's permissions apply; and leaf workers (or roles with `graph_declare: false`) cannot delegate.
- **Pi graph recovery and notification ownership:** Declared-graph boot recovery runs only on the first top-level Pi `session_start` (not during extension initialization, so non-session CLI invocations such as `--help`/`--list-models` perform no recovery), is skipped entirely in child, team-worker and graph-worker processes, and filters the workspace graph inventory to graphs whose recorded invocation origin session belongs to the Pi-owned session set. Pi-owned session ids are collected from the active Pi session directory (`ctx.sessionManager.getSessionDir()`, including custom `--session-dir` layouts), workspace `.rolebox/pi-sessions` sidecars and native child transcripts, `.rolebox/pi-team-sessions` descriptors and the current session id, refreshing on `session_start`. Graph notification capture and delivery use the same ownership filter so foreign (for example DSH-owned) pending effects are neither read nor delivered nor marked done by Pi; omitting the filter keeps the unfiltered behavior for other hosts.
- **Tool-after hooks and function observation:** Pi maps the host `tool_result` event into the shared tool-after pipeline, so custom `tool.execute.after` hooks and function `tool_after` observe/evidence and `onToolAfter` handlers run once per tool result. The output passed to hooks/observers is the shared text projection of the tool result content (`[tool error]` prefix on errors); the handler returns `undefined` and never blocks or mutates the Pi tool result, and failures are contained/logged.
- **Session-scoped active role and restore:** Pi resolves the active role and the pre-role base-model snapshot by the session id from the command/event/extension context (`sessionManager.getSessionId()`), so live sessions, session switches and forks do not share role state. `/role`, `/role none|off|clear` and `Ctrl+Shift+R` read/write that session's selection; `/role <id>`, the `/role` selector and `Ctrl+Shift+R` share a switchable predicate over top-level roles with mode `primary` or `all` (undefined mode defaults to `primary`), so roles demoted to `all` by project `defaultRole` remain selectable while `subagent`-mode roles are excluded; `/role` persists `rolebox-active-role` into the session and `session_start` restores that session's own entry — including an explicit `null` clear, which persists as the base agent and is never replaced by `defaultRole` — without re-persisting or announcing the restore. A `defaultRole` activation or fork-inherited selection is persisted as that session's own `rolebox-active-role` entry (without announcing it), so reload/resume and later forks of that session keep the role. A fork with no own persisted entry inherits the parent session's selection from the host-exposed `session_start.previousSessionFile` (or explicit previous entries); an in-memory parent with no file or entries cannot be inherited. Role tool policy, memory/context identity, graph effective-agent attribution, loop tools, chat/system-transform agent extraction and worker-channel calls all read the session-scoped role while an explicit event/context `agent` field still takes precedence; without a session id the legacy session-less slot and the `ROLEBOX_ACTIVE_AGENT` process seed are the documented fallback.
- **Role-scoped skill discovery and automatic reload:** Pi's `resources_discover` returns only the skill directories registered for the session's active role/agent (resolved from the event/extension context session id and the session-scoped active-agent ref), falling back to the deduplicated union of all registered role/subagent directories when no active role resolves (an unrecorded session or an explicit base-agent clear). Pi child processes seeded through `ROLEBOX_ACTIVE_AGENT` resolve that seeded role/subagent id and receive only its own registered skill directories. Skill-name deduplication across roles/subagents is global (the first registration wins), so a role whose skill name collides with an earlier role's skill may not receive that directory while active. Pi emits `resources_discover` only on startup and reload; after a successful user-initiated role switch or clear (`/role` with an argument, the selector, or `Ctrl+Shift+R` when the host context exposes `reload()`), rolebox invokes the host command-context `reload()` as its last action so role-scoped skills and prompts refresh automatically. When `reload()` is unavailable (for example a shortcut context without it) or rejects, the switch still succeeds and a concise notification/log reminds the user to run `/rolebox-reload` or Pi's `/reload`; session-start restore and `defaultRole` activation never auto-reload. `/rolebox-reload` remains registered in top-level Pi sessions and reports a missing or failed `reload()` through `ui.notify` without throwing. Reload emits `session_shutdown`/`session_start`/`resources_discover`; rolebox disposes its old runtime, reinitializes from disk and restores the session's persisted role (including a persisted `defaultRole` activation) before resources are rediscovered. `/rolebox-reload` is not registered in child, team-member or graph-worker processes.
- **Project `defaultRole`:** Pi loads `<workspace>/.rolebox/config.json` at boot and promotes `defaultRole` to `primary` while demoting other `primary`/undefined-mode roles to `all` before agent registration; invalid or missing values warn and are ignored. Because Pi switchable top-level roles are `primary` or `all` (undefined mode defaults to `primary`), demoted roles remain selectable via `/role <id>`, the `/role` selector and `Ctrl+Shift+R`; only `subagent`-mode roles are excluded. On `session_start`, `new`/`startup` sessions with no persisted or in-memory selection and no env-seeded child role activate that default (model, prompt and status stay consistent) and persist its `rolebox-active-role` selection without announcing the switch, so reload/resume and forks of that session inherit the role. Persisted selections, explicit clears, forks with an inherited selection and `ROLEBOX_ACTIVE_AGENT` child seeds take precedence.
- **Child processes keep their seeded role:** child Pi worker processes (`ROLEBOX_ACTIVE_AGENT`), team member child processes (`ROLEBOX_TEAM_MEMBER=1`) and graph-worker processes do not register the `/role` switcher, its `Ctrl+Shift+R` shortcut or `/rolebox-reload`; they also skip declared-graph boot recovery and use an isolated loop store instead of loading or saving workspace loop state. Their seeded role stays fixed for tool policy, memory, graph attribution, team identity, dispatch and role-scoped skill discovery, and a project `defaultRole` never replaces it. Team member children additionally expose only the member-safe team tools against the shared team store; ordinary child processes expose no team tools.
- **Pi memory awareness:** Pi's `before_agent_start` prompt transform renders the bounded `## Session focus` and `## Relevant memory` blocks from the shared memory store; it is not limited to the static session-start summary table. The current prompt is captured from Pi `message_start`/`before_agent_start` session state (never by reading a stale previous-turn transcript), recall caches per session/prompt/role, deduplicates focus-owned entries and existing block headings, and honors role `memory` options (`session_focus`, `recall`, `recall_mode`, `max_inject`, `min_relevance`) plus the role `tools` map and registered-tool availability. Turn-recall prompt extraction honours a labelled question/task line first, then a long prompt's final question paragraph, and otherwise (for prompts up to 400 characters) narrows to the last question-bearing sentence/clause (newlines and `。`/`！`/`；`/`:`/`：`/`?`/`？` boundaries), falling back to the whole prompt when the clause yields fewer than two usable terms; short Chinese instruction-plus-question prompts therefore retrieve the question's entities instead of spending the 24-term budget on instruction bigrams. Session focus reads the one agent-curated focus entry and detects a newer Pi compaction from `compaction` session entries or a `session_compact` marker; only timestamps are read and compaction summary text is never copied, stored or rendered. Both blocks are fail-soft (store, host or renderer failures render nothing and never break the turn). When the Pi extension context exposes a bounded model-call seam (`ctx.modelRegistry.streamSimple`/`stream`/`complete` with the active `ctx.model`), the optional one-shot query scout uses the same `auto`/`always`/`deterministic` gates, 3-second hard deadline, 600-token cap, sanitized query cap and content-free miss logging as DSH; without that host seam, or for child/worker sessions, scout calls are skipped and recall stays deterministic. Pi child/subagent processes run only this memory-aware prompt transform on top of `--append-system-prompt` and resolve the child subagent's own/inherited `memory` configuration; worker or child sessions without authorized memory tools receive no memory blocks. Session-focus and recall consume the memory store even when summary injection is disabled, and their reads reuse the Pi hook pipeline's lazy store connection when available.
- **Model-switch failures are visible:** switching to a role whose declared model cannot be parsed/resolved, is missing from the Pi model registry, or whose `setModel()` call returns false or throws still switches the role with the current model, surfaces a `warning` through `ui.notify` when UI exists, and logs `warn` on every host; print/JSON/non-UI modes remain non-throwing. `/role none`, `/role off`, `/role clear` (or the selector's clear entry) restore that session's pre-role base model kept across role-to-role switches and persisted with the active-role entry, so clearing after `/resume` still restores the pre-role model; an unresolved or failed base-model restore likewise warns and still completes the clear.
- **Sidecar path confinement:** Pi session IDs are model-controlled and validated as filename-safe components (at most 200 characters, no `..` substring, no trailing dot, no separators and no Windows reserved names). Sidecars and system-prompt companions live under `<workspace>/.rolebox/pi-sessions`; that sidecar root and its ancestor path from the workspace (including `.rolebox` and `pi-sessions`) must be real directories with no symlink components, path helpers fail closed on symlinked roots/ancestors, directories are `0700` and files `0600`, and symlinked or non-regular sidecar files are rejected. Native session listing and reads skip symlinked workspace session directories.

### Platform-inherent gaps (explicit non-goals on Pi)

Pi runs `PiLightweightServiceStack` instead of the full PluginCore service stack, so the following opencode-only subsystems are out of scope on Pi:

- Hot reload (`asset_hot_reload` tool + `HotReloadService`)
- Extensions (the PluginCore `ExtensionService` extension loader)
- Recovery engine (`RecoveryService` / `RecoveryEngine` crash and error-recovery strategies; only declared-graph recovery runs on Pi, deferred to the first top-level `session_start` and scoped to Pi-owned sessions)
- TUI (the interactive terminal UI binary is opencode-only)

## Codex (MCP) parity

The Codex MCP runtime registers 30 base tools, including six native session tools and
six declared-graph tools, plus gated desktop/browser families. Public roles become
native agents; private children stay scoped graph execution targets. See
[compatibility.md](compatibility.md) and [codex.md](codex.md) for the supported surface.

- Graph execution and session forks require Codex's per-call thread, opaque sandbox
  state and launcher metadata. Missing authority refuses execution; there is no
  unsandboxed fallback or model-controlled substitute for that metadata.
  Native command/filesystem tools run in a separate sandboxed exec-server, while
  model requests stay in app-server. Codex must support executor registration and
  thread/turn environment binding; an unavailable executor never falls back to
  local command execution.
- Native files can reduce supported feature groups but cannot supply arbitrary native
  per-tool permissions, change the inherited provider, or widen sandbox/approval
  policy. Rolebox MCP calls apply their own attributed-role restrictions.
- Managed workers expose outcome submission and scoped resource reads through dynamic
  callbacks. File/shell operations use sandboxed native Codex tools. `discover` and
  `code` worker presentation are unsupported.
- Session forks stop at completed turn boundaries. Live state/todos from an external
  UI process may be unavailable; recorded file patches do not describe current files.
- A loaded parent thread in an existing shared app-server is woken on graph
  completion, stop or attention through the durable notification outbox; when that
  channel is unavailable, `graph_wait` is the bounded fallback and keeps the turn
  open. An external UI-owned chat cannot be woken without its own shared connection,
  and a new stdio app-server does not acquire the capability merely because another
  daemon runs. Boot does not redispatch persisted attempts; lost executions remain
  unknown and uncertain create claims are retained. Attempt credential values are
  not durable.
  Fatal transport failure or shutdown cleans up app-server and executor process trees but
  does not fabricate a failed, completed or interrupted native turn.
- Node token/cost ceilings are refused because the adapter has no measured usage feed.
  Execution-count budgets and timeouts remain available. A positive `timeout_ms`
  includes startup time and records a durable timeout decision for the exact attempt,
  followed by an interrupt request. Zero disables it; timeout does not imply confirmed
  interruption or an automatic retry.
- `dispatch_*`, `loop_*`, `task_*`, `lsp_*`, `function_graph`, `skill_compose`,
  `context_assemble` and `asset_hot_reload` are not on this MCP surface.
- MCP `context.ask()` has no permission-dialog callback. Existing standalone tools
  retain that behavior; managed worker approval/input requests are rejected rather
  than automatically approved.

### Remaining Codex integration gaps

The Codex MCP/app-server runtime does not install the PluginCore service stack, so
these opencode-only subsystems remain out of scope:

- Hot reload (`asset_hot_reload` tool + `HotReloadService`)
- Extensions (the PluginCore `ExtensionService` extension loader)
- Recovery engine (`RecoveryService` / `RecoveryEngine`)
- TUI (the interactive terminal UI binary is opencode-only)
- Role switching (no in-session active-role switcher)
- Hooks-driven activation (`chat.message` / `session.idle` / tool interception) in native UI conversations; managed app-server events do not supply those host hooks

## Antigravity (Plugin + MCP + Hooks) parity

The Antigravity plugin runtime registers 33 base tools (plus gated `computer_*` and
`browse_*` families), lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`,
`PostToolUse`, `Stop`), and native custom-agent `.md` files. See [antigravity.md](antigravity.md).

- `ConversationService` does not expose native fork, per-conversation diff, or abort RPCs:
  `session_fork` returns null, `session_diff` reports no diffs, and `graph_control` cancellation
  reports `unsupported` for running workers. In host-driven subagent mode, neither `graph_control`
  nor node `timeout_ms` cancels the native Antigravity subagent — use Antigravity's native
  `manage_subagents` to cancel stuck subagents.
- Session listing/status (`session_list`, `session_info`, `session_status`) uses
  `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` when present; `graph_declare` works
  without them via host-driven native `define_subagent` + `invoke_subagent` dispatches.
- Host-driven graph workers rely on `graph_submit_outcome` or the worker `Stop` hook for terminal
  observation (set node `budget.timeout_ms` to guard against lost `Stop` hooks). Across an MCP
  server restart, confirmed workers still settle via durable hook records, while unconfirmed
  in-memory pending dispatches cannot be reconstructed and surface `status: "attention"` /
  `unrecoverable_dispatches` for explicit `graph_control` retry.
- Node token/cost ceilings (`max_input_tokens`, `max_output_tokens`, `max_cost_usd`) and
  non-native `toolPresentation` modes (`discover`, `code`) are refused; execution-count
  budgets and `timeout_ms` remain supported.
- Antigravity custom-agent `.md` files support model tiers (`inherit`, `flash_lite`, `flash`,
  `pro`) and explicit native tool lists; non-tier model values and sampling parameters
  (`temperature`, `top_p`) are omitted with warnings.
- `dispatch_*`, `loop_*`, `task_*`, `lsp_*`, `function_graph`, `skill_compose`,
  `context_assemble`, `asset_hot_reload`, PluginCore extensions, recovery engine, and TUI
  remain out of scope on Antigravity.

## hashline_edit concurrency semantics

`hashline_edit` serializes edits to the same file **within a single process** (per-path async mutex covering the full read → validate → compute → recheck → write cycle) and rejects duplicate file paths in one batch, folding them by filesystem identity (dev+inode) so symlink aliases, hardlink aliases, case aliases on case-insensitive filesystems (darwin/win32), and trailing-slash spellings of the same file are all caught.

- **In-process safety**: concurrent `hashline_edit` calls to the same file cannot lost-update each other — they serialize, and the stale caller fails with a version-mismatch error. Overlapping multi-file batches acquire locks in a global sorted order, so they cannot deadlock.
- **External / cross-process changes** are only caught by a best-effort pre-write re-check: each file's content version is recomputed immediately before writing and compared to the version observed during the read phase (to-be-created files must still be absent). A file changed between that re-check and the rename (a small window) is not detected — this is **not** a strict cross-process CAS. On any detected conflict the whole batch fails with zero writes; re-run `hashline_read` and retry.
- **A batch is not a cross-file transaction**: temp files for all members are staged first and then committed. Hardlinked (in-place) members are written in the COMMIT phase after all temp files are staged, so a staging failure leaves zero writes; a commit-phase (rename) failure can still leave earlier files updated and later files untouched. In-place writes remain non-atomic. Writes are not fsync-durable; they protect against torn/partial writes within the process, not power loss. On a write failure, the error names the failed file and states which files were and were not written.
- **All `hashline_edit` failure results start with `Error:` and identify the affected file** — including pre-write re-check I/O errors such as `EISDIR` — so a caller never has to guess which file or phase a failure came from.
- **Ambiguous fuzzy anchor corrections are rejected, not silently resolved**: when multiple hash-equal candidate lines carry *differing* content (a width-2 hash collision), the edit fails with an explicit re-read error instead of picking the nearest line; same-position collisions remain accepted by the position+hash anchor contract.
- **Writes preserve permission bits.** The normal temp+rename path captures the existing target's permission bits (`0o7777`) and applies them to the sibling temp file before the atomic rename; the shared LSP edit atomic writer uses the same helper. Newly created files receive the process's default umask mode. Hardlinked in-place writes already preserve inode mode. POSIX mode tests skip on Windows because Windows chmod cannot represent POSIX `0600`/`0755`.

## Computer use

Rolebox's `computer_*` family drives the real desktop and is available by default
on DSH, Pi, Codex and Antigravity (see [compatibility.md](compatibility.md#computer-use)).
Operating-system permissions and these platform limits still apply.

- **No rollback of delivered input.** A click, a keystroke or a typed string
  that reached an application is already part of the desktop's state; there is
  no undo call (`deepseek-harness/docs/subsystems/computer-use.md`). Use
  `dry_run` to see the exact command before a gesture you cannot take back.
- **The desktop is shared.** Another person or process can move it between two
  calls, so a result must be verified from fresh state, never assumed.
- **Permissions belong to the application that launched the host.** On macOS,
  Screen Recording, Accessibility and Automation for System Events are granted
  to the terminal or agent process — not to rolebox — and installing the package
  grants none of them (`src/computer/drivers/darwin/index.ts`).
  `computer_permissions` reads this process's own TCC Accessibility trust
  (`AXIsProcessTrusted` through JXA), never the global `UI elements enabled`
  preference, which is a System Events UI-scripting setting and can answer `true`
  while the OS is already blocking input. `request: true` requests missing
  Accessibility and Screen Recording permissions, then probes again; the user
  must approve OS requests and may need to restart the host. A host that is already granted cannot exercise the denial path in a
  test — that needs the grant revoked in System Settings and the host restarted
  — so the fail-closed reading of an empty or unrecognized probe answer is
  covered by unit tests over the verdict, not by a real denial. The window list
  is the exception: it reads the window server's own list and needs no grant at
  all, though its title column stays empty without Screen Recording.
- **Screenshot coordinates need a current snapshot.** Pointer tools map image
  pixels automatically with `screenshot_id`; without it they take absolute
  screen coordinates. Captures report their origin and per-axis pixel scales.
  Window moves/resizes and display changes invalidate guarded input and require
  recapture. This detects geometry changes, not every UI content change, and
  cannot lock out another process after the check or during a drag. IDs expire
  after ten minutes and are scoped to the session, workspace and platform.
- **Screenshot paths are confined and owner-only.** A custom `path` must resolve
  inside the worktree; traversal, any symbolic-link path component, and existing
  symlink/non-regular/multi-hard-linked destinations are refused. The captured
  file is tightened to `0600` through a no-follow descriptor rather than a path
  chmod, and an existing custom parent directory's permissions are not changed.
  The same rules cover host screenshots and `computer_virtual` Xvfb/VNC
  screenshots, and `dry_run` validates paths too. On Windows there is no POSIX
  `O_NOFOLLOW`/`O_DIRECTORY`, so checks fall back to `lstat`+`realpath`; a native
  host screenshot helper still writes by path after validation, leaving a narrow
  TOCTOU window outside rolebox's control.
- **Capture support has platform limits.** macOS screenshots require Screen Recording
  permission for the application launching the host. Windows and X11 window
  captures include occluding content; focus first. X11 captures client areas
  without decorations, requires RandR 1.5 monitor support, and refuses regions
  outside the current X root screen. See [computer-use.md](computer-use.md#screenshots-and-coordinates).
- **Linux is X11 only.** A Wayland session is an explicit refusal — `scrot`,
  `import` and `xdotool` cannot inject through a Wayland compositor, and
  rolebox declares no Wayland driver (`src/computer/drivers/linux/index.ts`) —
  and a missing `import`/`scrot`/`xdotool` is an explicit refusal naming the
  install (`src/computer/drivers/linux/index.ts`,
  `src/computer/exec.ts:112-119`).
- **Codex MCP has no permission-dialog callback.** The global `computerUse` gate
  controls registration; attributed native roles additionally apply their tool
  restrictions. OS permissions remain separate. Managed graph workers do not receive
  outer-process `computer_*` dynamic tools.
- **A screenshot needs an image-capable model route.** Each host translates the
  image attachment its own way
  ([computer-use.md](computer-use.md#image-transport-per-host)); on dsh the bytes
  must be committed through the host attachment service, and with no attachment
  service wired the model gets the text line plus the saved path under
  `.rolebox/computer/` instead of an image.
- **Registration is host-side.** dsh, Pi, Codex and Antigravity register the 14 tools
  themselves (`src/entries/dsh.ts:2237-2246`, `src/entries/pi.ts:1244`,
  `src/entries/codex.ts:138`, `src/entries/antigravity.ts:182`); the OpenCode v2 plugin enforces the gate and the
  explicit role restrictions as agent-config tool rules
  (`src/prompt/agent-config.ts:119-144`). A host that registers no `computer_*`
  tool shows none to any role, whatever that role's `tools:` map says.
- **Windows needs PowerShell and an interactive session**, and an unlisted
  platform is refused outright
  (`src/computer/drivers/win32/index.ts`, `src/computer/drivers/unsupported.ts:13-17`).
- **The Linux and Windows drivers require live desktop validation.** Tests
  cover command plans, fake-helper execution, permission verdicts, cancellation,
  and host transport. They do not establish live behavior on every operating
  system. The separate macOS capture tests require a GUI session and OS grants.
  No test sends real mouse or keyboard input.

## Web tools

`web_fetch`, `web_read` and `web_search` enforce a local HTTP safety boundary, with
these residual limits:

- **Pre-connection DNS check only.** The hostname is resolved and checked before each
  request, but the runtime resolves again when connecting, so a malicious resolver can
  change the answer between the two (DNS-rebinding TOCTOU). A resolver failure is
  fail-open (the connection failure is then reported) and this is not connection-level
  IP pinning. Redirects are followed manually (max 5, every hop re-validated).
  Cross-origin hops strip standard credential headers (`Authorization`,
  `Proxy-Authorization`, `Cookie`, `Set-Cookie`) and headers whose normalized names
  match credential terms (authorization/auth/token/apikey/accesskey/privatekey/secret/
  credential/password/passwd/bearer/cookie/signature/private), including `x-api-key`,
  `api-key`, `x-auth-token`, `private-token`, `x-amz-*`, `x-goog-*` and custom bearer
  headers; same-origin hops and non-credential headers are preserved. The heuristic
  may over-strip benign custom headers whose names contain those terms.
- **Browser engines enforce the same URL/DNS boundary per request.** Playwright and
  Crawlee install a request route guard that validates every navigation, redirect and
  subresource through the same literal-URL plus DNS `validateResolvedUrl` policy,
  allowing only `http:`/`https:` navigation plus passive `about:`/`data:`/`blob:`
  schemes. A blocked request aborts and any violation terminates the fetch with a
  security error (no downgrade); a local security refusal never escalates. Only the
  pre-connection DNS-rebinding TOCTOU remains as a residual browser risk. Crawlee
  fails closed if its page route hook is unavailable.
- **Jina Reader is a downgrade, never for credential URLs.** `web_read` is
  local-first (default static fetch; `browser` uses the local browser) and falls
  back to Jina Reader only when local reading fails and the target URL carries no
  credentials. `web_read` and `web_fetch` (`engine: "jina"` and automatic fallback)
  never send URLs containing userinfo or credential-like query/fragment parameters
  to `r.jina.ai`, and their tool descriptions disclose the third-party forwarding.
  A URL with no detected credentials may still be forwarded on local failure, and
  Jina fetches it from Jina's servers, so local validation does not constrain
  Jina's remote request.
- **Bounds are byte-level.** Response bodies are capped (20 MiB shared reader; search
  providers fail when truncated); browser `page.content()`/`innerHTML` and
  HTML-to-Markdown input are capped at 2 MiB (UTF-8-safe truncation) before parsing.
  Page output is truncated by UTF-8 byte budget with the marker counted; very large
  legitimate pages are truncated, not fully returned. Browser engines still
  materialize the full DOM string before rolebox truncates it.
- **Diagnostic log boundary.** Write-side and read-side redaction strip URL userinfo
  and replace credential-like query/fragment values (plus free-text `Bearer`/`Basic`
  credentials); field-name redaction still applies on write, while read-side
  sanitization intentionally does not retroactively redact historical values by key.
  CLI/read/route limits default to 1000 records and clamp at 4096 (reporting
  `truncated`); same-millisecond bursts may exceed a cursor page slightly. Internal
  scripts reading with an oversized limit are capped at 4096.
- **Shared Jina quota and SERP skipping.** Jina Reader/Search share one 15 RPM anonymous
  token bucket (burst up to 15), so concurrent tools wait for the same quota.
  DuckDuckGo entries with invalid encoding or non-http(s) URLs are skipped instead of
  failing the whole search.

## Browser use

Rolebox's `browse_*` family drives a real Playwright browser and exists only
when its `browseUse` gate is on (see
[compatibility.md](compatibility.md#browser-use)). These limits remain:

- **Playwright is optional, so the family can be absent.** With no explicit
  setting the gate is on only when `playwright` resolves from the rolebox
  install. An explicit `browseUse: true` registers the 24 tools even without the
  driver so `browse_status` can report the gap, but every action fails until the
  driver (`npm install playwright`) and a browser build
  (`npx playwright install chromium`) are installed. The gate is read at boot;
  a change needs a restart.
- **The browser has this machine's network reach.** `browse_open` validates
  only that the target is an absolute URL with a scheme a browser can load
  (`http`, `https`, `file`, `about`, `data`); there is no SSRF filter and no
  block list for loopback, private or link-local addresses. That is what makes a
  `localhost` development server a normal target, and it also means a page can
  reach whatever the host can reach.
- **An attached browser belongs to someone else.** `cdp_url` (Chromium only)
  reuses the context of a browser that is already running, so its cookies,
  logins and open tabs are the user's existing state. The family closes only the
  pages it created and never sends `Browser.close` to a browser it did not
  launch, which also means the user can see and change that browser between two
  calls. `cdp_url` accepts `ws:`/`wss:`/`http:`/`https:` and must target a
  loopback host (`localhost`, `127.0.0.0/8`, `::1`, IPv4-mapped loopback) by
  default; a non-loopback endpoint requires explicit `allow_remote: true`, and
  other schemes or remote endpoints without opt-in fail with `invalid_arguments`
  before connecting.
- **CDP attachment uses the Node runtime.** The supported CLI/MCP path runs on
  Node.js 26.4+. A host that embeds the plugin in another runtime needs its own
  transport compatibility verification; the Node acceptance suite does not
  establish compatibility for those hosts.
- **Refs are not durable identifiers.** A ref exists only in the snapshot that
  printed it, is per page, is replaced by the next snapshot, and is dropped by
  navigation. An older ref is refused as `stale_ref` rather than resolved
  against whatever element now occupies its place. Iframes are reported as a
  line and not entered, and content inside a shadow root or a canvas has no ref,
  so a page built that way may have to be read with `browse_read` or driven with
  `browse_eval`.
- **A pending dialog blocks every other action on the page.** Only
  `browse_dialog` (and a non-blocking look through `browse_status`) is usable
  until the dialog is accepted or dismissed.
- **No action has rollback, and delivery is not effect.** A click or a
  keystroke that returned successfully changed the page already, and a
  successful call proves only that the browser delivered it. `browse_eval` runs
  arbitrary JavaScript in the page context, with a default 15-second limit.
  Cancelling or timing out an evaluation closes its page to release the session
  queue; reopen it with `browse_open`. Verify a change with a snapshot, a
  read, a console check or a screenshot before reporting it.
- **Artifacts stay in the worktree.** Screenshots and downloads are written
  under `.rolebox/browse/` in owner-only files and directories, a screenshot
  above 32 MiB is refused, and a download's filename is sanitized — but its
  contents are whatever the page served. A capture can show a page that holds
  sensitive data, so treat the directory like the page. Screenshot writes
  revalidate parent directories after the `lstat` walk by opening them with
  `O_NOFOLLOW|O_DIRECTORY`, checking descriptor identity and canonical realpath,
  then writing the target through a no-follow descriptor with `0600`
  permissions; an intermediate directory swapped to a symlink is refused. This
  leaves only a narrow final path-replacement race, and the download `saveAs`
  path is not covered by the same descriptor pipeline.
- **Browser builds are per engine, and only Chromium can be checked.**
  `browse_open` accepts `firefox` and `webkit`, and each fails at launch until
  its own Playwright build is installed. `browse_status` reports Chromium's
  presence only when `PLAYWRIGHT_BROWSERS_PATH` names the cache; otherwise the
  binary state is reported as unknown rather than guessed.
- **Codex MCP has no permission-dialog callback.** Its global `browseUse` gate
  controls registration, with additional restrictions for attributed native roles.
  Managed graph workers do not receive outer-process `browse_*` dynamic tools.
  OpenCode registers no `browse_*` tool, whatever a role's `tools:` map says.
- **The default test suite never launches a browser.** The family's tests run
  against an in-memory driver, and the live Playwright check is skipped unless
  `ROLEBOX_BROWSE_LIVE=1`. Unit tests establish the tool, session and result
  contracts; they do not establish how any particular site behaves.

## Interactive terminal

- **`until` regexes are restricted.** Patterns are limited to 512 characters and
  reject backreferences, lookaround, named groups, nested repetition, quantified
  alternation, and more than one repetition quantifier (`a*a*a*b`, `.*foo.*bar`);
  a single quantifier such as `(?:read)+` is accepted.
- **Matching is bounded to a tail window.** `until` matches only the last 8,000
  characters of retained output (or the screen snapshot), so older output is not
  searched. Unchanged text is not re-tested on every poll and the deadline is
  checked before each match attempt.
- **Dimensions are clamped.** `cols` are clamped to 2–1,000 and `rows` to 1–500
  with a 100,000-cell total budget; the tool schema rejects `cols > 1000` or
  `rows > 500`, while direct registry calls are clamped and resize reports the
  actual clamped size. `ROLEBOX_TERMINAL_BACKEND=auto|pty|pipe` sets the default
  backend preference (`auto` prefers node-pty and falls back to pipes).
