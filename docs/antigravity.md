# Antigravity

> Part of the rolebox documentation. See [README](../README.md) for overview.

Rolebox integrates with Google Antigravity through a native plugin bundle
(`plugin.json`, `mcp_config.json`, `hooks.json`, `rules/AGENTS.md`, `skills`,
and `agents/*.md`), a stdio MCP server, lifecycle hooks, and Antigravity's
local `ConversationService` Connect API.

Public roles export as native Antigravity custom agents (`rolebox--<role-id>.md`),
while private nested children remain scoped rolebox execution targets for
`graph_declare`. Lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`,
`PostToolUse`, `Stop`) enable automatic `defaultRole` activation, in-session
role switching via `role_switch`, and native + MCP tool-policy enforcement
without overriding Antigravity's own permission gates.

## Antigravity config home resolution

The Antigravity configuration directory resolves as `$ANTIGRAVITY_CONFIG_DIR`
when set and non-blank, otherwise `~/.gemini/config`. It is read at call time
rather than captured at module load.

| Path | Purpose |
|---|---|
| `$ANTIGRAVITY_CONFIG_DIR` or `~/.gemini/config` | Antigravity config home (`configDir`) |
| `{configDir}/rolebox` | Sync target: one symlink per installed role |
| `{configDir}/skills` | Global skills directory (`rolebox-config` + `rolebox--*` links) |
| `{configDir}/plugins/rolebox` | Generated Antigravity plugin bundle |
| `{configDir}/plugins/rolebox/agents` | Generated public native custom-agent `.md` files |
| `{configDir}/plugins/rolebox/rolebox-agents.json` | Fingerprints of managed native agent files |

A local `{cwd}/rolebox/` directory takes precedence over `{configDir}/rolebox`
when the MCP server or hook runner boots. Workspace roles export native agent
files to `{cwd}/.agents/agents/rolebox--<role-id>.md` (with manifest
`{cwd}/.agents/rolebox-agents.json`) and are never written into the global
plugin directory.

## Install and use

1. Install rolebox (`npm install -g rolebox`), or build a source checkout with
   `npm run build`.
2. Deploy roles and write the Antigravity plugin bundle:

   ```bash
   rolebox sync antigravity
   ```

Antigravity automatically discovers plugins placed in
`~/.gemini/config/plugins/rolebox/` and enables them by default. Rolebox never
edits `~/.gemini/config/config.json`; to disable or re-enable the plugin, use
Antigravity's Customizations UI.

## What `rolebox sync antigravity` writes

| Path | Contents |
|---|---|
| `{configDir}/rolebox/<role>` | Symlink per installed role pointing at its shared source |
| `{configDir}/skills/rolebox-config` | Symlink to the built-in `rolebox-config` skill |
| `{configDir}/plugins/rolebox/plugin.json` | Antigravity plugin manifest (`name`, `displayName`, `version`, `description`, `author`, `homepage`, `repository`) |
| `{configDir}/plugins/rolebox/mcp_config.json` | Stdio MCP server launching `dist/entries/antigravity.js` with Node |
| `{configDir}/plugins/rolebox/hooks.json` | Lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`) launching `dist/platform/adapters/antigravity/hooks/hook-runner.js` |
| `{configDir}/plugins/rolebox/rules/AGENTS.md` | Always-on plain-Markdown plugin rule (< 24 KB) summarizing rolebox tools and workflows |
| `{configDir}/plugins/rolebox/skills` | Directory symlink exposing `{configDir}/skills` |
| `{configDir}/plugins/rolebox/agents/rolebox--<role-id>.md` | Native public role files with YAML frontmatter |
| `{configDir}/plugins/rolebox/rolebox-agents.json` | SHA-256 fingerprint manifest for managed agent files |

Sync is idempotent and preserves unmanaged files, symlinks, and locally edited
generated agent files with warnings.

## Native agents and private subagents

For an ordinary role ID `reviewer`, the public native name is
`rolebox--reviewer` (stored as `rolebox--reviewer.md`). Unusual or long IDs
receive a stable sanitized name with a digest suffix.

- **Mode mapping**: top-level roles with `mode: primary` or `mode: all` (or
  omitted) set `subagent: true` and `mainAgent: true`. Roles with
  `mode: subagent` set `subagent: true` and `mainAgent: false`.
- **Model tiers**: Antigravity `agents/*.md` and `ConversationService` accept
  tier aliases `inherit`, `flash_lite`, `flash`, and `pro` (an optional
  `antigravity/` prefix is stripped). Unrecognized model values emit a warning
  and inherit the parent tier.
- **Native tools**: frontmatter always writes an explicit `tools` list derived
  from `role.yaml`'s `tools` map and `permission.deny` rules (omitting `tools`
  in Antigravity defaults to read-only). Rolebox aliases (`read`, `edit`,
  `write`, `bash`/`shell`, `web_search`) map to Antigravity's native tool names
  (`read_file`, `edit_file`, `write_file`, `run_command`, `manage_task`,
  `search_web`).
- **Private children**: nested children (`<parent>--<child>`) stay runtime
  descriptors excluded from native discovery and are addressable only by their
  owning role through `graph_declare`.

## Lifecycle hooks and in-session role switching

Rolebox registers command hooks in `plugins/rolebox/hooks.json` backed by a
per-conversation state store under `<rolebox-data-dir>/antigravity/sessions/`:

- **`SessionStart`**: records `transcriptPath`, `artifactDirectoryPath`, and
  `cwd`, correlates newly launched graph worker conversations via a host-owned
  one-shot launch token (preventing duplicate prompt injection or wrong
  `defaultRole` activation), and activates `.rolebox/config.json`'s
  `defaultRole` (when configured) for interactive conversations by injecting
  its prompt via `injectSteps`.
- **`PreInvocation`**: whenever `role_switch` activates a new role, injects that
  role's prompt into the conversation trajectory once and marks it injected. A
  worker rejected by an invalid or expired launch marker terminates on its first
  `PreInvocation` with the rejection reason, even when `SessionStart` did not run.
- **`PreToolUse`**: bridges the host-trusted `conversationId` to the shared
  stdio MCP server for MCP tool calls (so `role_switch`, `role_current`, and
  worker `graph_submit_outcome` attribute to the exact conversation even when
  MCP `_meta.conversationId` is absent) and enforces the active role's `tools`
  and `permission.deny` rules across both native Antigravity tools (App, CLI,
  and IDE names) and rolebox MCP tools (both lazy `call_mcp_tool` calls and
  eager prefixed tools). Denied calls return
  `{"decision": "deny", "reason": "..."}`; permitted calls return
  `{"decision": "allow"}` so execution delegates to the next hook or
  Antigravity's default permission gates without auto-approving prompts.
  Internal hook errors and malformed `PreToolUse` payloads (a non-string
  `conversationId` or malformed `toolCall`) fail closed with an explicit
  `deny` instead of falling back to `allow`; other hook events keep the
  permissive `{}` fallback. Tool-policy lookups treat prototype names such as
  `toString`, `constructor` and `__proto__` as ordinary tool names, and unknown
  non-native, non-rolebox-prefixed tools are neither attributed as rolebox MCP
  calls nor queued for pending MCP attribution.
- **`PostToolUse`**: updates conversation metadata only when changed, marks
  host-driven `invoke_subagent` launch tokens as dispatched so `graph_wait` does
  not re-surface already-launched workers, and clears unconsumed pending MCP
  attribution entries.
- **`Stop`**: honors a one-shot pending continuation first when
  `continuationActive` is `false` and `terminationReason` is `NO_TOOL_CALL`;
  otherwise, on final stops (skipping intermediate `continuationActive: true`
  and `fullyIdle: false` stops), records an idempotent terminal state for bound
  graph workers.

State-file updates run under a cross-process lock file carrying an owner token,
with rename + inode-verified takeover of stale locks. If the lock cannot be
acquired within the wait timeout (1000 ms by default) or cannot be created, the
store fails with `antigravity-state-lock-unavailable` instead of performing an
unlocked write that could lose updates; when this reaches a hook, `PreToolUse`
fails closed with an explicit deny.

Use `role_list`, `role_current`, and `role_switch` in any conversation to
inspect installed roles, activate a role, or clear the active role.

## MCP server and tool surface

The server entry is `rolebox mcp --harness antigravity` (or
`node dist/entries/antigravity.js`, exported as `rolebox/antigravity`).

It registers 33 base tools — the 30 Codex-equivalent base tools plus `role_list`,
`role_current`, and `role_switch` — and up to 71 tools when both gated
`computer_*` (14) and `browse_*` (24) families are enabled.

## Sessions and graph execution

- **Host-driven graph subagents (default)**: when `ANTIGRAVITY_LS_ADDRESS` and
  `ANTIGRAVITY_CSRF_TOKEN` are absent in the MCP server environment (the normal
  Antigravity plugin setup), `graph_declare`, `graph_status`, `graph_control`,
  and `graph_wait` return `pending_subagent_dispatches` containing exact
  `define_subagent` (for private nested child roles) and `invoke_subagent`
  arguments. Lifecycle hooks consume each single-use launch marker to bind the
  worker's host-trusted `conversationId`, track `invoke_subagent` dispatch on
  `PostToolUse`, and record `Stop` terminal status so workers authenticate
  `graph_submit_outcome` and multi-wave DAGs advance without LS credentials.
  `pending_subagent_dispatches` is a read-only projection; expired pending
  dispatches are evicted during worker sync, which clears their launch token,
  confirmation and terminal markers and records a durable `timeout` control
  decision (preferring the parent conversation id and falling back to the
  graph's declaring session principal; a missing or refused principal is logged
  as a warning). Closing the graph host clears its unconsumed host-driven launch
  tokens and cancels pending deadlines.
- **ConversationService**: `session_list`, `session_info`, `session_status`,
  and (when `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are set)
  direct `graph_declare` worker creation call Antigravity's local Connect
  endpoint at `http://${ANTIGRAVITY_LS_ADDRESS}/product.v1.ConversationService/<Method>`
  using `ANTIGRAVITY_CSRF_TOKEN`. Managed worker polling marks the worker failed
  after 10 consecutive missing or unknown `runState` responses (the
  `maxConsecutivePollErrors` default; the failure reason includes
  `unknown run state`), after 10 consecutive poll errors, or immediately on a
  fatal HTTP error (401/403/404) or missing conversation, so a stuck worker does
  not hang `graph_wait`. Direct `CreateConversation` worker launches use
  the same single-use launch marker with a 30-minute default TTL: the token
  remains valid until the child `SessionStart` consumes it or the TTL expires
  (it is not cleared when creation succeeds) and is cleared only on creation
  failure or adapter close while creation is in flight. Immediately after
  creation the adapter records the confirmed conversation id and any graph
  binding for restart reconciliation; expired or replayed markers still fail
  closed.
- **Transcripts**: `session_read` and `session_search` read Antigravity's local
  `transcript.jsonl` files from the hook-recorded `transcriptPath` or standard
  `~/.gemini/antigravity*/brain/<id>/.system_generated/logs/transcript.jsonl`
  paths.
- **Declared graphs**: `graph_declare` defaults to host-driven subagent mode
  (returning `pending_subagent_dispatches` for `define_subagent` +
  `invoke_subagent` with a 30-minute single-use launch token that fails closed
  on expiry/replay), or launches worker conversations directly via
  `ConversationService/CreateConversation` when `ANTIGRAVITY_LS_ADDRESS` and
  `ANTIGRAVITY_CSRF_TOKEN` are set. Call `graph_wait` to await completion,
  attention, or downstream `dispatch_required` waves. Only native tool
  presentation is supported; node token/cost ceilings are refused because
  Antigravity does not report measured usage.
- **Known host limits**: Antigravity's `ConversationService` does not expose
  native conversation fork, per-conversation file diff, or abort RPCs, so
  `session_fork` returns null, `session_diff` reports no diffs, and
  `graph_control` cancellation reports `unsupported` for running workers (use
  native `manage_subagents` to cancel host-driven subagents; node `timeout_ms`
  marks ledger timeout without cancelling the subagent). In host-driven mode,
  already-confirmed workers recover across an MCP server restart via durable
  confirmation/`Stop` files, while unconfirmed pending dispatches lost across a
  restart surface `status: "attention"` / `unrecoverable_dispatches` for
  explicit `graph_control` retry.
