# Custom Hooks

> Part of the rolebox documentation. See [README](../README.md) for overview.

Hooks are declared in `role.yaml` under the `hooks.custom` field and fire in two phases: `before` (before the built-in handler) and `after` (after the built-in handler). Each hook runs independently — a failure in one hook never crashes the agent.

Host support: rolebox host hooks are installed by OpenCode (1.x and v2) and the Pi extension. Antigravity installs its own native lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`) and does not run rolebox custom hook modules; Codex does not install rolebox hook handlers, so `hooks.custom`, `hooks.builtin` and `hooks.recovery` declarations have no effect there.

DSH runs `hooks.custom` through a role-scoped turn runtime: a hook declared by role R only runs when R is the acting role, and graph-worker sessions are excluded. `chat.message` maps to `agent/pre-step` (before) and `turn/end` (after); `tool.execute.before/after` map to the `tools/pre-execute`/`tools/post-execute` waterfalls; `event` maps `turn/start`, `turn/end`, `assistant/message`, `tool/result` and `session/disposed` to canonical event types. `inject(text)` adds a correction to a later prompt. `system.transform`, `hooks.builtin` and `hooks.recovery` remain unsupported on DSH, and tool hooks cannot rewrite arguments or short-circuit a tool. See [Runtime features](../skills/rolebox-config/references/runtime.md) for the exact table.

Pi runs `hooks.custom` through its hook pipeline: `chat.message` comes from user `message_start` events (and session restore), `tool.execute.before` runs in the tool-execution interceptor, `tool.execute.after` comes from the host `tool_result` event, `system.transform` runs from `before_agent_start`, and `event` comes from the Pi event bridge. Hook modules resolve relative to the declaring role directory. The `tool_result` handler maps the event into the shared tool-after pipeline with the shared text projection of the result content (`[tool error]` prefix on errors), so custom `tool.execute.after` hooks and function `tool_after` observe/`onToolAfter` handlers run once per result. The handler returns `undefined` and never blocks or modifies the Pi tool result; failures are contained and logged, and shutdown unsubscribes the handler. `hooks.builtin` and `hooks.recovery` are not composed on Pi.

## Schema

```yaml
hooks:
  custom:
    - name: my-quality-checker
      description: "Checks code quality after edits"
      events: [tool.execute.after, chat.message]
      module: hooks/quality-checker.js
      config:
        severity: warn
        checks: [no_console_log]
      filter:
        tools: [edit, write, hashline_edit]
      priority: 50
      phase: after
```

| Field | Type | Default | Description |
|---|---|---|---|
| `name` | string | — | Unique identifier for this hook |
| `description` | string | — | Human-readable description |
| `events` | string[] | — | Events to listen to: `chat.message`, `tool.execute.before`, `tool.execute.after`, `system.transform`, `event` |
| `module` | string | — | Path to the hook module (relative to the role directory or absolute) |
| `config` | object | — | Arbitrary configuration passed to the hook at runtime |
| `filter` | object | — | Conditions to limit when the hook fires |
| `filter.tools` | string[] | — | Only fire for these tool names (applies to `tool.execute.before` / `tool.execute.after`) |
| `filter.eventTypes` | string[] | — | Only fire for these event types (applies to `event`: `session.idle`, `session.error`, etc.) |
| `priority` | number | `50` | Lower values fire first within the same phase |
| `phase` | string | `"after"` | `"before"` (runs before built-in logic) or `"after"` (runs after built-in logic) |

## Hook Module Interface

Each hook module is a JavaScript/TypeScript file that exports an object with optional handler methods:

| Method | Trigger | Input |
|---|---|---|
| `onChatMessage(ctx, { text })` | After user sends a message | The full message text |
| `onToolBefore(ctx, { tool, args })` | Before a tool executes | Tool name and arguments |
| `onToolAfter(ctx, { tool, args, output })` | After a tool executes | Tool name, args, and result output |
| `onSystemTransform(ctx, { system })` | During system prompt construction | The system prompt array (modifiable) |
| `onEvent(ctx, { type, properties })` | On lifecycle events | Event type and properties |
| `onLoad(ctx)` | Once when the hook is registered | — |
| `onDispose(ctx)` | Once when the plugin shuts down | — |

## HookContext API

Every handler receives a `ctx` (HookContext) object:

| Property | Type | Description |
|---|---|---|
| `hookName` | string | The hook's configured name |
| `config` | object \| undefined | The hook's `config` from role.yaml |
| `sessionID` | string \| undefined | Current session ID (when available) |
| `agent` | string \| undefined | Current agent ID (when available) |
| `inject(text)` | function | Appends text to the next system prompt (uses `appendCorrection`) |
| `log` | Logger | Structured logger scoped to this hook |

## Filter and Phase

**Filter** limits which tool calls or events trigger the hook:

```yaml
filter:
  tools: [write, edit]          # Only fire on write/edit tool calls
  eventTypes: [session.error]   # Only fire on session.error events
```

**Phase** controls ordering relative to built-in handlers:

- `"before"` — fires before the built-in handler runs its logic
- `"after"` (default) — fires after the built-in handler completes

Multiple hooks with the same phase are ordered by `priority` (lower = earlier). Within the same priority, registration order is preserved.

## Complete Example

```yaml
# role.yaml
name: Quality-Conscious Coder
description: Warns about debug code and enforces conventions
hooks:
  custom:
    - name: no-console-log
      description: Detect stray console.log in file writes
      events: [tool.execute.after]
      module: hooks/no-console-log.js
      filter:
        tools: [write, edit]
      priority: 10
      phase: after
```

```javascript
// hooks/no-console-log.js
export default {
  onToolAfter: (ctx, { tool, args, output }) => {
    const content = typeof args?.content === "string" ? args.content : "";
    if (content.includes("console.log(")) {
      ctx.inject(`Warning: console.log() in ${tool} output.`);
    }
  },
};
```

## Safety

- Hooks never crash the agent. Every hook handler is wrapped in try/catch — failures log a warning and continue.
- The `inject()` mechanism appends to the next system prompt via the existing `appendCorrection` system, the same pathway used by built-in guardrails.
- Module loading failures (missing file, syntax error) are logged and the hook is skipped for that run; a failed import is not cached permanently and a later reload/event retries it.
- Hot reload clears the hook module cache; hooks with the same `name` from different roles are each registered and each receive `onDispose`.
- Custom hooks are trusted operator-authored in-process code; a hanging hook module has no timeout, though throws are isolated.

## Built-in hooks and recovery chains

Built-in hook flags live under `hooks.builtin` and recovery strategy chains under `hooks.recovery` (the schema is documented in the shipped `rolebox-config` skill). `fallback_model` and `summarize` require a real host `providerID` (or `provider_id`) and `model` in the step `config`: without both fields, `fallback_model` skips to the next strategy and `summarize` injects its summarize directive and retries instead of sending a literal `"fallback"` provider. A category block whose `chain` is missing, empty, or contains only unknown strategies warns and falls back to that category's default chain; an explicit `enabled: false` remains disabled. Recovery state files prune after 7 days and session signal ledger sessions after 24 hours (code constants, not yet role configuration). The recovery engine runs only on hosts that install the rolebox hook pipeline (OpenCode today; Pi's lightweight stack does not include the full recovery engine per [limitations.md](limitations.md)).
