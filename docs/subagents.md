# Subagents

> Part of the rolebox documentation. See [README](../README.md) for overview.

Subagents are child agents that a parent role can delegate to via `dispatch`. They let you build roles that coordinate specialist sub-agents, each with its own prompt, skills, and configuration.

## When to use

Use subagents when a role needs to break work across multiple specialists. A team lead might delegate research to one sub-agent and implementation to another, each tuned for its domain.

## Inline declaration

Define subagents directly in the parent's `role.yaml`:

```yaml
# team-lead/role.yaml
name: Team Lead
description: Delegates work to specialist sub-agents
model: gpt-4
prompt: |
  You are a team lead. Delegate tasks to the appropriate specialist.
subagents:
  - name: Implementer
    description: Writes production code
    prompt: |
      You are a senior software engineer. Write clean, testable code.
    temperature: 0.1
```

Each entry in `subagents:` takes the same fields as a regular `role.yaml` (name, description, prompt, model, etc.). Sampling fields are validated for inline, nested and file-based subagents: `temperature` must be a finite number in `[0, 2]` and `top_p` a finite number in `[0, 1]`; `NaN`, `Infinity`, booleans, strings and out-of-range values are warned about and omitted.

## File-based declaration

For subagents with their own skills or functions, use a directory structure:

```
team-lead/
├── role.yaml
└── subagents/
    └── researcher/
        ├── role.yaml
        └── skills/
            └── research-checklist/
                └── SKILL.md
```

File-based subagents are discovered automatically from the `subagents/` directory. You can mix both approaches: some subagents inline, others file-based.

`rolebox init -t subagents --subagents "Researcher,Reviewer"` generates these
directories from validated names: the directory is the normalized role-ID slug
(`subagents/researcher`), while the child `role.yaml` `name` keeps the display name.
In the interactive wizard, selecting the `subagents` template prompts for the
subagent names and scaffolds that template; passing `-t subagents` on the command
line skips the template prompt and uses the supplied template instead of
re-asking. Duplicate names after normalization and names containing path separators,
control characters, `--` or Windows-reserved path forms are refused before any file
is written. With `--yes`, the subagents template requires `--subagents`; scaffolding
is transactional (a failed write rolls back and leaves no partial role tree).

A role created with `init` (including its file-based subagents) is registered as a
local lock entry pointing at the authored directory, so the whole subtree moves
with that source: `sync` links the parent role directory without copying it,
`list`/`status`/`info` show the local source, and `uninstall` removes the
registration, deployed links and host artifacts while preserving the authored
source and its `subagents/` tree. A role directory placed directly in a
runtime-active `rolebox/` tree without a lock entry is discovered (read-only) as
an unmanaged local role; the CLI does not auto-register or move it, and removing
that unmanaged tree is left to its owner. Explicit `rolebox config` may still
rewrite only the selected `role.yaml` in place without registering or moving the
directory, both for a workspace-active unmanaged role and for a target-located
unmanaged role edited through its target path. See
[CLI Reference](cli.md#local-roles-and-unmanaged-entries).

## Config inheritance

Subagents inherit certain fields from the parent when not explicitly set.

| Inherited | Not inherited |
|---|---|
| model | name |
| color | description |
| variant | prompt |
| temperature | prompt_file |
| top_p | skills |
| permission | functions |
| tools | |

The `mode` field is always forced to `"subagent"` for child agents.

## Naming convention

Subagent IDs follow the pattern `{parentId}--{childId}`. The child ID is derived from the name field (lowercased, spaces replaced with dashes). For example, a "Team Lead" role with an "Implementer" subagent produces the ID `team-lead--implementer`.

The `--` separator is reserved. Don't use it in regular role IDs.

## Dispatch

The parent dispatches work to a subagent using the `dispatch` tool:

```
dispatch(subagent="team-lead--implementer", prompt="Implement the auth module", run_in_background=true)
```

Rolebox exposes three dispatch tools to the parent agent:

| Tool | Purpose |
|---|---|
| `dispatch` | Launch a task (sync or background) |
| `dispatch_output` | Retrieve results from a completed background task |
| `dispatch_cancel` | Cancel a running background task |

A fourth tool, `dispatch_metrics`, provides runtime counters, gauges, and histograms for the dispatch subsystem when `ROLEBOX_METRICS` is set. Its optional `export_path` (or the `ROLEBOX_METRICS_EXPORT` fallback) is confined to the workspace root; paths outside it or traversal segments are refused.

A fifth tool, `dispatch_budget`, reports token/cost budget status for the current dispatch request. It shows configured limits, current usage, remaining budget, and percentage used. The orchestrator agent calls this before dispatching more tasks to avoid exceeding budget limits.

**Background tasks** run asynchronously. The parent gets a task ID back immediately and receives a `<system-reminder>` notification when the task finishes. Call `dispatch_output` after the notification to collect results.

**Sync tasks** block until the subagent finishes (10 min timeout). Use these for short work where the parent needs the result right away.

**HITL pauses and reopen notifications.** When a dispatched session carries a HITL signal (`need_approval`, `blocked` or `need_clarification`), the task enters `awaiting_approval`, a non-terminal pause: the parent gets one `[HITL APPROVAL REQUIRED]` reminder and termination listeners stay registered (they do not fire at pause). Approving resolves the task to `completed`; rejecting resolves it to `error` with the reason; the single terminal listener notification fires only after that transition, and approve/reject clear the session's HITL signals so a later continuation does not re-pause on an old one. Retrying/reopening a terminal task clears the final-notification dedup and drops a stale outbox entry, so a second completion sends a new `<system-reminder>`. Monitoring/CLI dispatch summaries count `timeout` as `error` and `awaiting_approval` as `running`. Limitation: the reminder mentions `approve_task`/`reject_task`, but this build registers neither tool; approval/rejection currently happens through the host/programmatic path.

### Session continuation

Pass `session_id` (the task ID from a previous dispatch) to re-prompt a subagent in the same subagent session. This preserves the conversation history, so the subagent picks up where it left off.

```
dispatch(subagent="team-lead--implementer", session_id="<previous-task-id>", prompt="Now add tests", run_in_background=true)
```

### Per-task timeout

Background tasks accept an optional `timeout_ms` to override the default 15 min stale timeout. Without it, long-running tasks get reaped.

### Concurrency

Background tasks are gated by a per-model semaphore (default: 5 concurrent tasks per model). When all slots are full, new tasks queue up in a bounded FIFO (default depth: 10). If the queue is also full, the dispatch fails immediately with an error. One slot per model is reserved for sync dispatch so that synchronous calls don't starve behind a full background queue.

## Subagent skills and functions

Subagents can have their own `skills/` and `functions/` directories (file-based declaration only). On opencode, skills from subagents are symlinked into the global skills dir as `rolebox--{parentId}--{childId}--{skillName}`.

## Limitations

File-based subagents support recursive nesting up to `maxDepth=3` (configurable) via nested `subagents/` directories. There's no runtime creation of subagents, and subagents can't communicate directly with each other. All coordination goes through the parent. The `--` separator chains at each level (e.g. `grandparent--parent--child`).
