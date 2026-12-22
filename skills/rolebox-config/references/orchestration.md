# Orchestration

## Choose the available execution mechanism

Private subagents belong to a role and execute assigned work using their own
prompt/model/assets. Direct dispatch is useful for one task; declared graphs
express fixed dependencies, outcomes, joins and bounded revision cycles. DSH
role teams coordinate complementary top-level roles in persistent sessions.

Use the tools actually registered by the current host. Codex supplies the graph
surface through its managed app-server workers; its native public-agent discovery
and private rolebox graph targets have different scopes. See
[Codex execution](#codex-execution) before configuring that host.

## Direct dispatch settings

The effective role-level YAML `dispatch:` settings must be finite positive YAML
numbers (`typeof number`, `Number.isFinite`, `> 0`). Time values are
milliseconds; cost values are USD and may be fractional. Booleans (`true`),
quoted or numeric strings (`"300000"`), `.nan`, `.inf`/`Infinity`, `0` and
negative values are warned about and omitted instead of being coerced. Exact
`{env:VAR}` placeholders that resolve to a numeric string remain accepted for
the documented environment interpolation; arbitrary numeric strings in role YAML
do not.

```yaml
dispatch:
  backgroundStaleTimeoutMs: 900000
  syncPromptTimeoutMs: 600000
  maxInputTokensPerRequest: 200000
  maxOutputTokensPerRequest: 100000
  maxCostPerRequest: 2.5
  maxInputTokensPerSession: 100000
  maxCostPerSession: 1
  budgetSampleIntervalMs: 30000
```

A `dispatch:` block may be declared on any top-level role, including roles with
`mode: subagent`. It applies to tasks dispatched by that role and by its
descendant subagents (a descendant resolves to its owning top-level role's
config); the effective primary role's block also supplies manager-wide defaults
and timers. Values merge in precedence order: defaults, role `dispatch:`,
`ROLEBOX_DISPATCH_*` environment overrides, then explicit programmatic
overrides. The role YAML `dispatch:` block accepts the eight fields shown in the
example above; other resolved fields (create retries, result-materialization
timeout, task/result/sidecar lifetimes, cleanup TTLs and `minRuntimeMs`) come
from defaults, environment overrides or programmatic overrides and are also
resolved per role. Budget limits, budget sampling interval, stale and sync
timeouts, create retries, result-materialization timeout, task/result/sidecar
lifetimes and cleanup TTLs all resolve from the dispatching role's effective
config. Budget sampling runs when any role enables budget limits, driven by the
smallest
configured sampling interval; hot reload replaces the role config map so updated
values apply to subsequent checks and running tasks. Supported global environment
overrides are:

| Variable | Meaning and default |
| --- | --- |
| `ROLEBOX_DISPATCH_BG_STALE_MS` | Background stale timeout; 900000 |
| `ROLEBOX_DISPATCH_MATERIALIZE_TIMEOUT_MS` | Result fetch timeout; 10000 |
| `ROLEBOX_DISPATCH_RESULT_RETENTION_MS` | Result retention; 3600000 |
| `ROLEBOX_DISPATCH_MAX_INPUT_TOKENS_PER_REQUEST` | Request input token limit; unlimited |
| `ROLEBOX_DISPATCH_MAX_OUTPUT_TOKENS_PER_REQUEST` | Request output token limit; unlimited |
| `ROLEBOX_DISPATCH_MAX_COST_PER_REQUEST` | Request cost limit (USD); unlimited |
| `ROLEBOX_DISPATCH_MAX_INPUT_TOKENS_PER_SESSION` | Per-session input token limit; unlimited |
| `ROLEBOX_DISPATCH_MAX_COST_PER_SESSION` | Per-session cost limit (USD); unlimited |
| `ROLEBOX_DISPATCH_BUDGET_SAMPLE_INTERVAL_MS` | Budget sampling interval; 30000 |

Invalid, empty, non-finite (`Infinity`/`NaN`) and non-positive environment
values are ignored. Environment
values take precedence over role settings, which take precedence over defaults.
Budget sampling reads each running session's cumulative token/cost usage and
records only the delta since the previous sample (at most once per configured
interval; overlapping passes are skipped). Request limits are cumulative across
all dispatched sessions for one parent session and are checked when launching
or reopening a task and during sampling; exceeding one cancels the parent's
running tasks. Per-session limits cancel the offending session. These limits
apply to direct dispatch only; use graph node budgets for declared graph
execution. Budget usage is persisted per workspace under that workspace's state
directory, so restarting in the same workspace restores accumulated usage while
different workspaces keep separate budget state. Failed state writes are logged
and retried with backoff instead of surfacing as uncaught timer errors, and
disposal flushes pending budget usage.

Where available, `dispatch` accepts the resolved subagent ID and prompt;
background dispatch returns a task ID, `dispatch_output` retrieves its result
and `dispatch_cancel` cancels it. Reusing `session_id` continues a prior worker
session. Wait for completion notifications before collecting results. Read the
registered schema for background flags and per-task `timeout_ms` support.
During result retention, `dispatch_output` can still return a completed task's
retained sidecar result after the task record is cleaned up; unavailable display
metadata (duration, description, session ID) is omitted.
`dispatch_metrics` exports only inside the invoking tool's workspace root:
`export_path` (and the `ROLEBOX_METRICS_EXPORT` fallback) is resolved against
`worktree`/`directory`; relative paths are welcome, absolute paths outside that
root and `..` traversal are refused before anything is written, and parent
directories are created atomically with a unique temp file.
`dispatch_status`, `dispatch_output`, `dispatch_cancel` and the legacy
`task_search`/`task_graph`/`task_chronology`/`task_export`/`task_retry` tools
only expose tasks dispatched by the calling session;
foreign IDs report the same not-found result as unknown IDs. `task_budget`
reports the current tool-context session's request-level usage plus the
configured per-session token and cost limits; passing another session ID returns
the same no-budget/not-found result as an unknown session, and non-positive,
`NaN` or infinite limits render as unlimited with no percentage or remaining
value.

`dispatch_output` reports `Task Result Error` with the underlying reason when
result fetching fails, instead of showing an empty success result, and its
windows report the complete source text length as `totalChars`. `task_export`
validates its path inside the invoking workspace root (including symlink
confinement) before fetching the result and writes atomically through a unique
temp file; in-root names beginning with `..` (such as `..notes.md`) are valid.
It refuses to write while a task result is still unavailable (for example a
running task), and when the task record was cleaned up but its sidecar result
survives it exports missing metadata as `null` in JSON and `unknown`/`N/A` in
Markdown instead of fabricating a completed status, placeholder agent value or
epoch timestamps. `context_assemble`
reports failed sources instead of "No matches found" when sources fail; its
session search applies a per-call timeout, keeps matches from sessions that
succeeded (appending the skipped count when some session reads fail), and counts
the truncation marker toward each source's character budget. `task_retry` retries
only `completed`, `error` and `timeout` tasks; a `cancelled` task is refused
explicitly. A failed retry with `reset_budget` adds the retried session's previous
usage back to the current budget totals, preserving usage recorded by sibling
tasks in the meantime.
`task_graph` expands exactly `depth` levels of child tasks (`depth: 1` includes
direct children). `task_search` and `task_chronology` return explicit errors for
invalid `from_date`/`to_date` values instead of ignoring the filter;
`task_chronology` groups and displays UTC hour (`YYYY-MM-DDTHH:00Z`) and day
buckets, matching `task_search`'s UTC timestamps, and both tables escape
Markdown cells (`task_search` also escapes result previews). `dispatch_status`
reports `Calls` (distinct assistant tool invocations in the current run) and
`Last Message Count` (total session messages observed) from the latest transcript
check, refreshed during completion evaluation, idle/status checks, budget
sampling and result materialization rather than on each streaming event;
reopening a task resets the tool-call count at the new run boundary. Its
per-task detail tells `awaiting_approval` tasks to use
`approve_task`/`reject_task`/`dispatch_cancel`, and a failed task without a result
reports that no result exists rather than claiming it is still materializing.

All terminal paths — completion, error, timeout, cancellation, launch or reopen
failure, HITL approval/rejection and recovery failure — share one finalization
pipeline: `completedAt` is set only for terminal statuses, watchdog/debounce
timers are cleared, termination listeners fire once after the transition,
failure notifications use the true remaining inflight count and include the
failure status (when other tasks remain they say the task ended rather than
promising an all-complete notification), and final notifications enter the
durable outbox for retry. Result materialization and parent notification recheck
task status and reopen epoch after awaits, so stale results or completion
reminders from a reopened task are discarded.

**HITL pause, approval, rejection and reopen semantics.** When a dispatched
subagent session carries a human-in-the-loop signal (`need_approval`, `blocked`
or `need_clarification`), the task transitions to `awaiting_approval`. That state
is a non-terminal pause, not a failure: the parent gets one
`[HITL APPROVAL REQUIRED]` reminder, and termination listeners remain registered
without firing at the pause. On hosts that expose the dispatch tools,
`approve_task(task_id)` resolves the pause to `completed`,
`reject_task(task_id, reason?)` resolves it to `error` (storing the reason), and
`dispatch_cancel(task_id)` also cancels an `awaiting_approval` task; every tool
is limited to tasks owned by the calling session. The single terminal listener
notification fires only after that transition, and approve/reject/cancel clear
the session's HITL signals so a later continuation does not re-pause on an old
signal. The `[HITL APPROVAL REQUIRED]` reminder is classified as a synthetic
dispatch notification when it reaches the chat hook, not a genuine user turn.
Reopening/retrying a terminal task starts a fresh notification run: its final
notification dedup entry is cleared, a stale outbox entry from the prior
completion is dropped, and a subsequent completion sends a new
`<system-reminder>`. Loop workers paused in `awaiting_approval` remain
`awaiting_worker` across restarts and resume on the terminal transition.
Monitoring/CLI dispatch summaries count `timeout` as `error` and
`awaiting_approval` as `running`, matching snapshot health (`timeout` is ERROR,
`awaiting_approval` is ACTIVE). `dispatch_cancel` reports an already-terminal
task as `already <status> and cannot be cancelled` rather than as missing.

## Graph engine v3

The effective interface declares a complete version-3 document through
`graph_declare`, starts/controls it through `graph_control`, and reads
`graph_status`/`graph_audit`. Workers submit a declared outcome through their
dedicated `graph_submit_outcome` entry point. Read actual tool schemas for the
transport wrapper around the declaration and control commands. Node-scoped
`failure`/`timeout` stops end only that attempt and leave sibling attempts and
their pending approval requests intact; run-wide `cancel`/`budget-stop` claims
the run control fact, moves every dispatched node to `cancelled` and records the
state's `control-stopped` stop in the same transaction, and expires the run's
pending approval requests. A confirmed cancellation (or a host terminal
observation of the execution) closes the abandoned attempt's dispatch effect
`failed` and releases its budget reservation without writing an accepted
outcome; an unconfirmed (`requested`/`unsupported`) cancellation keeps the
effects unsettled and visible, and a run-scoped retry stays refused while those
effects are unsettled. A run-scoped `retry` that closes the replaced run expires
that run's still-pending approvals in the same transaction (reporting them in
`expiredApprovals`) while leaving already-decided approvals unchanged.
`graph_submit_outcome` evaluates missing local host capability gates before
reading the persisted plan, and `graph_control` runs its read-only
principal/graph/declaration/authorization/run preflight before call-shape or
capability refusals, so unauthorized callers cannot probe host capabilities
through error ordering. A malformed empty refusal set from the runtime is
reported as an `internal-empty-refusal` diagnostic and writes nothing.

`graph_status` omits node prompt bodies by default, including in run history.
Use `include_prompt: true` when you need the full node instructions. Text search
still matches stored prompts when they are omitted from the result; this option
does not change the declaration, worker delivery or audit records.
`graph_status`'s `export_path` is confined to the invoking tool's workspace
root: relative paths resolve there, absolute paths must already be inside it,
and traversal or outside paths are refused without writing. Parent directories
are created and the file is replaced atomically from an owner-only temp file.

There are no incremental `graph_create` / `graph_add_node` / `graph_add_edge`
construction tools in this protocol. Signals do not settle graph-v3 nodes.
`graph: { orchestration: graph_v2 }` in `role.yaml` is recognized legacy metadata
with no runtime effect, and is not how to configure a runnable v3 workflow.

A minimal declaration (replace the agent ID with a resolved, visible role):

```json
{
  "version": 3,
  "name": "review-flow",
  "budget": { "max_executions": 4 },
  "nodes": [
    {
      "id": "review",
      "agent": "reviewer--researcher",
      "prompt": "Review the assigned change and submit the done outcome with findings.",
      "completion": { "mode": "explicit" },
      "budget": { "timeout_ms": 600000 },
      "outcomes": [{ "id": "done" }]
    }
  ],
  "edges": []
}
```

The graph's name is its ID. Nodes declare unique IDs, an `agent`, a `prompt` and
one or more outcomes. Edges use `{ "from": "work", "to": "review",
"outcome": "done" }`: the outcome must be declared by the source node.
An outcome may declare `data: { schema, version? }` and ordered
`acceptance: [{ validator, version? }]` requirements. Requested validators must
be installed by the host at that exact identity. Graph, node, outcome, edge,
input, loop-group, progress-policy, schema/validator/contract and command-binding
identifiers must not contain NUL (`U+0000`); parse/compile, completion-policy and
trusted-command boundaries reject or skip NUL-bearing identifiers and composite
keys are encoded without separator collisions. Artifact evidence reads are capped
at 16 MiB per file; larger artifacts, non-regular files, and paths escaping the
artifact root (including via symlinks or a concurrent path swap) are refused as
evidence.

Consumers can declare `inputs: [{ from: "work", outcome: "done" }]` to receive
accepted upstream results. Fan-in uses `join: { strategy: "all" }`, `any`, or
`quorum` plus a positive `quorum` number. A loop group declares `id`, member
`nodes`, positive `max_traversals`, `continuation_outcome` and `exit_outcome`.
Continuation edges stay inside that group; the exit must reach a valid terminal
path. Use explicit outcomes and bounded groups for revision cycles. The subgraph
induced by a group's members with its `continuation_outcome` edges removed must
be acyclic, otherwise compilation refuses the declaration with
`loop-cycle-without-continuation`. Every cyclic SCC must also fall completely
inside a single declared loop group (not merely the union of overlapping groups),
otherwise compilation refuses with `cycle-not-in-loop-group`; overlapping groups
that share the same continuation outcome and satisfy both rules still compile.

Root `budget.max_executions` caps all authorized dispatches in a run, including
loop iterations and new manual retries. Omission declares no ceiling; zero
prevents the first dispatch. Node budgets accept `max_input_tokens`,
`max_output_tokens`, `max_cost_usd` and `timeout_ms` (zero disables that node's
staleness watchdog). `max_retries` is rejected, including zero. Recorded token
usage limits future dispatch and does not cancel work already running. Persisted
compiled plans are revalidated on load: node budgets must match this same
grammar (finite non-negative numbers, allowed keys only, no `max_retries`),
duplicate loop-group IDs and missing or wrongly typed completion-index fields
reject the plan instead of being silently accepted.

### Worker tool presentation

Task-tool authorization depends on the host. The
graph node's `tools` list is legacy metadata. Parent graph control and team
orchestration remain unavailable to workers. Leaf workers (and workers on hosts
without nested delegation) cannot dispatch further work; workers on hosts with
nested delegation may only dispatch downward to their own direct private
subagents as described below.

On DSH and Pi, a dispatched graph worker whose resolved role defines direct
private `subagents` (and does not set `tools.graph_declare: false`) receives
scoped sub-graph delegation tools (`graph_declare`, `graph_wait`, `graph_status`,
`graph_control`) alongside `graph_submit_outcome`, plus an
`## Available sub-agents` list naming only its own direct private children.
On DSH, if another host tool collides with a `graph_*` tool name, Rolebox
authorizes and prompts the registered `rb_graph_*` alias instead of the
colliding host tool (and withholds delegation if `graph_declare` or
`graph_wait` cannot be registered). On Pi, the spawned worker config carries
the role's delegation list through `ROLEBOX_GRAPH_WORKER_TOOLS` and the
loopback worker channel serves each delegation name only when the host's
worker grant authorizes it for the calling session; the host grant and the
shared OutcomeHost boundary remain the single policy. Once any role —
including a top-level role — runs as a dispatched graph node, it may only
target its own direct private subagents in `graph_declare` (never top-level
roles or foreign subagents), guaranteeing an acyclic finite delegation tree.
`graph_status`, `graph_control` (including `approve`/`reject`) and `graph_wait`
are scoped strictly to graphs declared by that worker's own session; parent
and sibling graphs remain inaccessible, and `graph_audit` stays forbidden.
After calling `graph_declare`, a delegating DSH or Pi worker must call
`graph_wait` in the same turn so it stays active until the sub-graph reaches
`complete`, `stopped` or `attention` (ending the turn would dispose the worker
run). Cancelling, timing out, failing or retrying a parent attempt cascades
cancellation to still-active child graphs declared by that worker session
(preserving already-completed child graphs), replays unconfirmed cancellations
across retries and restarts, and revokes further child-graph delegation for
that attempt. Each cascaded child, recursively, runs the same abandoned-effect
finalize after its cancel intents are delivered: a confirmed cancel or terminal
execution observation closes its dispatch/cancel effects and releases its
reservation, while a child without terminal evidence stays unsettled and
visible.

On DSH the worker inherits the parent's agent preset, including its persona.
On Pi the worker runs as a child process with its resolved role prompt and
grant block (including direct child sub-agents when it may delegate) and
reaches graph tools through its loopback worker channel. Its attempt handoff
identifies the assigned node, permitted outcomes and credential. Use that
credential only with `graph_submit_outcome` for the assigned attempt. Stop once
the host accepts the submission. If it rejects
the outcome or evidence, use the reported reason to correct the submission.
A rejection is not permanently final while no accepted event exists: after
repairing an external condition (`artifact-reference`, `command-exit`, or
`schema`), resubmitting the same content is re-validated and a later accepted
decision supersedes the earlier rejection; once an accepted decision exists,
identical resubmissions replay that receipt idempotently. A replayed rejection
keeps the persisted rejected decision but renders `verdict: "replayed"` and
includes a stable `replayed-decision` refusal diagnostic at `$.decision`; its
fresh `requirements` are re-check evidence only, not a new commit.

On DSH Standard and Workbench, the declaring session's preset supplies the
scoped tool catalog (including when a delegating worker starts a child worker,
so a child's `tools` policy is evaluated against the full preset catalog rather
than the intermediate worker's narrower task-tool grant). Each node's `agent`
selects the resolved role whose `tools` rules apply to that worker. The
declaring role's rules govern its own calls, including a denied native tool
that the host still lists in its schema. Host registration, scope, approvals
and sandbox limits also apply to workers. DSH reserves native `subagent`,
`subagent_fork` and `workflow` for the parent. If your preset renames a native
delegation tool, set its published name to `false` in the worker role's `tools`
map to prevent native recursive dispatch.

The following `coordinator/role.yaml` assigns command execution and source
review to two private children.

```yaml
name: Coordinator
description: Assigns implementation and review to specialists.
prompt: Declare a graph with an executor and a reviewer.
tools:
  bash: false
subagents:
  - name: Executor
    description: Runs project checks.
    prompt: Run the assigned checks and report their results.
    tools: { "*": false, bash: true }
  - name: Reviewer
    description: Inspects source files.
    prompt: Inspect the assigned changes and report findings.
    tools: { "*": false, read: true, glob: true, grep: true }
```

A node targeting `coordinator--executor` can run the host's Bash tool. A node
targeting `coordinator--reviewer` gets only the three listed task tools. Both
can submit their assigned outcome. A direct child that omits `tools` inherits
the top-level role's map. An explicit child map replaces the
whole map. Unmatched task tools are allowed by default, so use `"*": false`
to limit a worker to named tools. A `bash: false` rule controls Bash alone.

Rolebox suppresses DSH's built-in Bash, write and edit guidance when the
worker's grant excludes the corresponding tool. For `unknown tool "bash"`,
check the node's resolved role, its preset catalog and the tools shown in
that step's model request. Record any check the worker could not run.

DSH task tools include `lsp_*` tools. Formatting, `lsp_execute_code_action` and
`lsp_rename` can write files and have no separate default LSP write gate. Use the
node role's `tools` policy to deny `lsp_format_document`, `lsp_format_range`,
`lsp_execute_code_action` and/or `lsp_rename` before dispatch; canonical denials
also cover `rb_` aliases. `lsp_rename` applies workspace text edits to files
inside the workspace, reports modified files, and refuses file resource
operations or malformed edits without writing. See
[LSP runtime setup](runtime.md#lsp) for an example and workspace lifetime
behavior.

On DSH Standard and Workbench, omit `toolPresentation` from the graph. Name
each node's `agent`, task, outcomes and dependencies. Both presets apply `discover` using
the role bound to that node, including for declarations that carry an older
explicit presentation. Set `tool_preload` in the worker's `role.yaml` for tools
it needs immediately.

Graph workers in these presets require a native tool executor or registry. If the child
uses a custom backend, Rolebox reports the incompatibility at startup.

For example, a Design node with the following role setting starts with four
task tools, `graph_worker_tools` and `graph_submit_outcome`. It can write the
requested artifact immediately and search for a renderer when it needs one.

```yaml
tool_preload: [load_role_skill, load_reference, read, write]
```

In Standard and Workbench, call a visible tool directly. For example, a Design
worker can call its preloaded `write` immediately. For a tool missing from the
current step, use `graph_worker_tools` with `action: "describe"` and its exact
name. Use `search` or `list` first if you need to find the name. Call the tool
directly on the next step and on subsequent uses. The trace records each
execution under the tool's own name.

For other DSH presets and hosts that support presentation settings,
optional `toolPresentation` selects `native` (default), `discover`, or `code`,
with up to 32 exact tool names under `preload`. This changes schema visibility,
not authorization. DSH and Pi support native, discovery and code invocation.
On Pi, discovery activates a described tool and brokers
`graph_worker_tools(action: "call")` through the per-call Pi `ctx.executeTool`
pipeline; code exposes `graph_worker_tools` and `graph_worker_code` and keeps
granted native/proxy tools active and callable through `ctx.executeTool` while
`prepareLoadout` hides their model declarations. Broker calls go through Pi's
validation, `tool_call`/`tool_result` hooks, permissions and nested-call
semantics. Code presentation and the broker require a Pi host exposing
`ExtensionToolContext.executeTool` and `exposure`/`prepareLoadout` (verified
against Pi 1.9); older hosts report broker unavailability. OpenCode v2 supports
native and discovery but rejects code invocation. A v2 discover worker keeps the
`shell` tool and the Code Mode `execute` envelope callable (the envelope carries
`graph_worker_tools` and `graph_submit_outcome`); other native tools stay hidden
until `graph_worker_tools` describes them, which activates them for the next
turn. Codex supports native presentation only and refuses
`discover` and `code`.
Worker instructions should use available native tools and the dedicated outcome
submission instead of inventing shell or file wrapper APIs.

For those explicit node-level settings, preload names must exist in the
profile and be granted to the worker. A missing or denied name prevents startup.

### Antigravity execution

Antigravity registers `graph_declare`, `graph_submit_outcome`, `graph_wait`, `graph_status`,
`graph_audit`, and `graph_control` over the shared graph application. Public roles and direct
private children of the active role are valid node targets; deeper private descendants have no
recursive dispatch path.

Graph execution supports two automatic delivery modes:

- **Host-driven subagent mode** (default when `ANTIGRAVITY_LS_ADDRESS` and
  `ANTIGRAVITY_CSRF_TOKEN` are absent in the MCP server environment): `graph_declare`,
  `graph_status`, `graph_control`, and `graph_wait` return `pending_subagent_dispatches` (only to
  the declaring conversation, authenticated strictly via `_meta.conversationId`, env, or an
  unambiguous `PreToolUse` bridge — never via latest-conversation fallback) containing exact
  `define_subagent` (for private child roles) and `invoke_subagent` arguments with a single-use
  launch marker (30-minute default TTL). Antigravity's lifecycle hooks (`SessionStart`,
  `PreInvocation`, `PreToolUse`) consume the marker to bind the worker's host-trusted
  `conversationId` (and fail closed if expired/invalid), `PostToolUse` marks `invoke_subagent`
  launches as dispatched (monotonically preventing duplicate re-surface), and `Stop` records
  worker completion or failure only on final stops (skipping intermediate `continuationActive` /
  `fullyIdle: false` stops). Workers settle explicit outcomes with `graph_submit_outcome`; when
  downstream waves become ready, `graph_wait` returns `status: "dispatch_required"` with the next
  wave's `pending_subagent_dispatches`. If a launch token expires before confirmation, the attempt
  is timed out in the ledger and evicted rather than re-surfaced; host sync also
  evicts expired pending entries (clearing their tokens, confirmations and terminal
  markers) and records a `timeout` control decision, while closing the graph host
  clears its unconsumed launch tokens.
- **ConversationService mode** (when `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are
  present): worker conversations launch directly via `ConversationService/CreateConversation`,
  poll `GetConversation` until `RUN_STATE_IDLE`, and settle outcomes with `graph_submit_outcome`.
  These direct launches use the same single-use launch marker with a 30-minute
  default TTL: the token stays valid until the child `SessionStart` consumes it
  or the TTL expires (not cleared on successful creation), and is cleared only on
  creation failure or adapter close while creation is in flight. The adapter
  records the confirmed conversation id and graph binding immediately after
  creation for restart reconciliation; expired or replayed markers still fail
  closed.

Only native tool presentation is supported; node token/cost ceilings are refused
(execution-count budgets and `timeout_ms` are supported). Host-driven mode relies on
`graph_submit_outcome` or the worker's `Stop` hook for terminal observation, so setting node
`budget.timeout_ms` is recommended to avoid indefinitely in-flight attempts if a `Stop` hook is
dropped; note that `timeout_ms` and `graph_control` cancellation record ledger decisions without
cancelling the running native subagent (use Antigravity's native `manage_subagents` to cancel
host-driven subagents, and `ConversationService` has no abort RPC). Across an MCP server restart
in host-driven mode, already-confirmed workers can still settle via `graph_submit_outcome` or
durable `Stop` terminal records, whereas unconfirmed pending dispatches whose in-memory payloads
were lost cannot be reconstructed and surface as `status: "attention"` /
`unrecoverable_dispatches` (recover with `graph_control` retry or a new graph declaration).

### Codex execution

Codex registers `graph_declare`, `graph_submit_outcome`, `graph_wait`, `graph_status`,
`graph_audit` and `graph_control` over the same graph application and acceptance
ledger. Public native agents have names such as `rolebox--reviewer`, while graph
nodes use canonical IDs such as `reviewer` or the acting role's direct private
child `reviewer--researcher`. A base conversation may target public roles only.
Deeper child IDs can be resolved, but graph workers cannot recursively dispatch;
normal Codex workflows therefore do not provide a general launch path for deeper
private descendants.

Graph execution requires Codex to supply trusted per-call `_meta.threadId`, opaque
`codex/sandbox-state` and `codex/sandbox-launcher` metadata. Model arguments cannot
supply that authority. The app-server owns the model connection, while a separate
`codex exec-server` owns native command and filesystem operations. Rolebox launches
that executor through the verified sandbox launcher, forwarding the original
opaque policy unchanged. Thus a network-restricted workspace still permits the
model connection while worker commands retain their network and filesystem limits.
Missing metadata refuses execution.
Worker turns declare `externalSandbox` with restricted network access to avoid
nesting another OS sandbox inside that protected executor. The original policy is
still enforced by the outer launcher and is never replaced by this declaration.

Every worker turn is pinned to this execution environment. An authenticated
loopback relay connects app-server to the executor's stdio; it cannot launch a
command outside that executor. Environment registration or binding failure refuses
execution, and executor loss closes its owning app-server without local fallback
or automatic restart. Codex must support `exec-server`, `environment/add` and
thread/turn environment selection. Forks defer inherited goal continuation; any
later worker turn receives the same mandatory environment binding. A
`thread/fork` response is validated like `thread/start`: its thread must report
exactly one environment matching the controlled executor, otherwise the
connection is closed and fork is refused with no local fallback.
An updated policy gets a separate connection, while existing workers retain their
original policy. [Configuration](configuration.md#codex-native-agents-and-session-execution)
describes installation and executable lookup.

Each attempt runs in a confirmed native thread with its role's prompt, supported
model/effort and feature restrictions. Worker dynamic callbacks are bound to their
connection, thread, turn and graph attempt. The exposed dynamic tools are
`graph_submit_outcome` and allowed role-scoped asset/reference/skill readers.
Native Codex tools perform file and shell work inside the inherited sandbox;
outer-process mutating tools are not exposed through this bridge. Plugins, apps, memories,
MCP servers, recursive native agents, hooks, notifications, hosted web/image tools,
goals and shell snapshots are disabled for these workers. MCP inventory entries
must be explicitly disabled with empty tool/resource catalogs before the worker
model starts; absent or uncertain status is refused. Interactive
approval/input requests are rejected rather than approved automatically.

Only accepted submissions settle explicit outcomes. Normal, failed and interrupted
turns remain distinct; an interrupt acknowledgment is `requested` until the
interrupted terminal event arrives. Cancellation requested while `turn/start` is
pending is queued until its turn ID is known, without claiming interruption.
If a stopping decision arrives during thread creation, the late-created worker
is recorded without starting a model turn. Initialization failure closes the
owning app-server rather than leaving a usable partial connection.
`budget.max_executions` and node `timeout_ms` remain supported. A positive timeout
starts at attempt delivery and includes startup time; the watchdog records a durable
timeout control for that exact attempt and requests interruption. Zero disables the
timeout. Expiry does not retry work automatically or confirm that a turn stopped.
Codex node `max_input_tokens`, `max_output_tokens` and
`max_cost_usd` are refused because this adapter has no measured token/cost feed.

After declaring a graph, inspect `parent_notification.available`. When `true`, the
adapter verified that the existing shared app-server owns this loaded parent
thread. Report that work is running in the background and end the current turn;
do not poll `graph_status` or hold `graph_wait`. Graph completion, stop or attention
events enter a durable notification outbox and are delivered as standalone tool
output through that same host. An idle parent starts a new turn; an active parent
receives the output in its current turn. Notifications carry stable IDs; uncertain
RPC acknowledgments may cause repeat delivery, so do not repeat completed external
actions solely because a notification was repeated.

When `parent_notification.available` is `false`, use Codex's `graph_wait` as the
fallback with the returned `graph_id`; do not loop on `graph_status`. The wait
returns `graph_id`, `run_id`, `status`, `reason`,
`notices`, and a committed `graph` snapshot. Continue dependent work only after
`status: "complete"`. `attention` returns approval pauses, unavailable inputs,
stopped attempts or completed executions without settled outcomes; `stopped`
returns a stopped run. Handle the reported condition before continuing. Ordinary
intermediate node completion keeps waiting.

`run_id` defaults to the current run when waiting starts and stays pinned through
retries; supply it to wait for a specific archived run. `timeout_ms` accepts integers
from `1` to `540000`, default `540000`. On `status: "timeout"`, call `graph_wait`
again with the returned graph/run IDs. `include_output` defaults to `true`; set it
to `false` to omit accepted data. Node prompts are omitted. Only the session that declared the graph may wait (including a delegating DSH or Pi worker waiting on its own child graph); leaf workers and workers on hosts without nested delegation are refused.
This wait tool is registered on DSH, Pi, Codex and Antigravity; OpenCode retains its notification workflow.

Cancellation stops waiting and returns `status: "cancelled"`; it does not cancel
workers. Use `graph_control` for explicit lifecycle changes and `graph_status` for
targeted inspection. The generated plugin sets a 600-second MCP tool timeout, so
keep custom host timeouts longer than the requested wait. While waiting, later MCP
queries/control requests and cancellation remain usable. Server-side commit
observers and a one-second fallback check release waits without model polling.
Restart Codex after refreshing the installed plugin to load the new tool and entry
instructions. Parent delivery auto-discovers the existing default control socket;
`ROLEBOX_CODEX_PARENT_SOCKET` selects an absolute custom path or `off`. Read
[Codex connection setup](configuration.md#codex-native-agents-and-session-execution)
for precedence and activation. Only a shared server that already owns the loaded
parent is eligible: this feature does not resume it in another process. An external
desktop stdio conversation without that channel stays in `graph_wait`. The
[experimental desktop setup](configuration.md#desktop-shared-host-experimental)
describes a checked macOS connection and its bundled app-tool limitation. Boot
does not redispatch persisted graphs. Fatal transport failure terminates its app-server process tree.
Local close writes no terminal decision; external connection loss still leaves
the session's native execution state `unknown` (it does not invent a completed,
interrupted or failed turn event), but the Codex graph host records a failure
control decision for an in-flight graph worker attempt so it does not hang, and
a `graph_wait` whose deadline already expired does not report an extra failure.
Uncertain create
claims are retained; credentials are not retained durably. Diagnose the recorded state before
an explicit retry instead of declaring a duplicate graph to recover it. A
run-wide retry re-executes the same persisted plan revision; a changed plan
revision is refused with `plan-revision-mismatch`, and changing the plan requires
declaring a new graph name.

On DSH, a model response rejected as `MALFORMED_RESPONSE` specifically because
`graph_submit_outcome` contains invalid JSON gets up to two submission repairs
per worker turn. The host keeps the same session, step and graph attempt, adds
the failed argument draft with its credential redacted to that worker's context,
and asks it to correct the submission without repeating completed work. The
worker must reuse the original handoff credential; acceptance gates still run
normally. These repairs do not create graph executions or consume additional
`max_executions`, but model requests still consume tokens. This is automatic,
with no graph/role setting; restart the DSH plugin to load an updated build.

Recovery requires the host's request-error hook and writable session message
surface, and a diagnostic carrying the failed arguments (at most 131,072 UTF-16
code units). Cancellation, other tool failures, transport errors and output truncation
are not covered. After the repair limit the host's normal error handling applies;
do not assume a failed attempt was accepted. For large reports, keep submissions
concise and reference existing artifacts where the declared contract permits.

### Operator-installed graph policy

These are startup environment variables, not fields that a graph or worker may
install for itself:

| Variable | Trusted configuration |
| --- | --- |
| `ROLEBOX_GRAPH_APPROVAL_POLICY` | JSON `{ id, revision, rules }`; each rule binds `graphId`, `nodeId`, allowed `approverSessions` and optional `mode` |
| `ROLEBOX_GRAPH_COMPLETION_POLICIES` | JSON `{ declare, authorize }`; declaration bodies plus exact authorized `id@revision` identities |
| `ROLEBOX_GRAPH_COMMAND_CHECKS` | JSON array binding `graph`, `node`, `outcome`, `argv`, absolute `cwd`, `timeout_ms`, `expect_exit_code` and non-empty `artifact_refs` |

Approval mode defaults to `independent-review`, which forbids self-approval.
`operator-confirmation` explicitly permits it but supplies no independent review.
Requests pin policy identity/content, target session and an expiry. No installed
policy means no approval authority. Natural completion requests an installed
policy with root `completion_policy: { id, revision }`; an offered body without
authorization is insufficient. For `ROLEBOX_GRAPH_COMPLETION_POLICIES`,
`declare` and `authorize` must each be arrays: a wrongly-shaped field installs or
authorizes nothing for that field (the other valid field may still apply), and
the host's authorized list reports only policies that actually installed with
matching id, revision and digest. `ROLEBOX_GRAPH_COMMAND_CHECKS` and completion
policy tokens reject NUL-bearing identifiers as malformed instead of installing
them; a command binding also requires an absolute `cwd` and is refused (reporting
a configuration issue without installing a command) for a relative path.
Malformed entries are reported with their configured index while valid entries
still install. Command-exit acceptance needs a trusted binding for that exact
graph/node/outcome. Do not synthesize any of these authorities to make a failing
declaration pass.

Read the audit and results before claiming success. A `stopped` run cannot be
fixed with node-scoped retry; inspect existing effects before an authorized
run-wide retry creates a successor run. A run-wide retry keeps the same persisted
plan revision in the successor run; a re-execution request against a changed plan
revision is refused with `plan-revision-mismatch` (`$.planRevision`) and writes
nothing. Changing the plan requires declaring a new graph name. Do not delete
graph state to bypass a storage error or reset a budget. A store backup must
include its matching `graph-store.identity`, and restoration requires stopping
every holder first.

## Role teams (DSH and Pi)

Teams use exact top-level role IDs, not another role's children. The host needs
resumable agents, durable sessions, execution guards and prompt contributions on
DSH; Pi runs the shared runtime in its top-level process with managed peers as
Pi child processes. Team tools register only when these capabilities/runtime are
present. No `open_roles` allowlist is required.

On Pi, the complete `team_*` surface (including `team_create`, `team_add`,
`team_remove`, `team_delete` and `team_resume`) is available only in the
creator's top-level Pi process. Team member child processes expose only
`team_list_roles`, `team_send_event` and `team_status` against the shared
workspace team store and never start their own reconciliation/delivery loop.
Graph workers and ordinary spawned Pi children receive no team tools. Events
addressed to the interactive creator wake that top-level session through the Pi
host message API with the exact team delivery marker; its busy/idle state gates
duplicate wakes, keeping auto-retry/post-run-compaction `agent_end` busy until
`agent_settled`/shutdown or the host reports idle. The creator's tracked active
role is re-checked before each wake, so a role change refuses the prompt and
pauses the team with the cursor retained. Host session entries or the native Pi
session file are read to acknowledge a final assistant turn after the marker.
Pi's messaging APIs return void and swallow async failures, so acceptance is
confirmed from matching host lifecycle/message events or session entries within
a bounded window; an unconfirmed or failed host injection pauses the team with
the cursor retained without marking the session busy. The tracked interactive
session must match the current top-level session id; child, team-member and
graph-worker processes are not tracked. External prompts targeting the
interactive session must match that session id and the active role, and
per-message model overrides are refused on Pi.

Use `team_list_roles`, `team_create`, `team_add`, `team_send_event`, `team_status`,
`team_remove`, `team_delete` and `team_resume` according to their schemas. Adding
a member does not start its turn; an addressed event wakes it. A member must
successfully claim a task before editing shared work, then publish the result
through a team event. Final replies alone remain private. Events are shared
with all members, even when only one recipient is woken. `recipient` names one
active peer by member ID or role ID and an event addressed to its own sender is
rejected, because it would wake nobody; omit `recipient` to wake every other member.

`team_create` returns a compact receipt with the team ID, creator/member
identities, status and turn budget; it does not echo the submitted goal or return
the event history. `team_send_event` returns the event ID, sequence, type, sender,
resolved recipient, task ID (when applicable), timestamp and effective wake flag,
without echoing the submitted content. Full goals and event/task bodies remain
stored and delivered to peers; retrieve them with
`team_status(team_id, after_seq?, limit?, include_deleted?)` when needed. Event
reads are paginated: default page size is 50 events after `after_seq`, and
`limit` accepts 1–500. The single-team response includes `eventsTotal`,
`remainingEvents`, `hasMore` and `nextAfterSeq`; pass `nextAfterSeq` as
`after_seq` to read the next page. Reading does not acknowledge or discard
pending events. These receipts do not mean a peer has already finished or even
started its turn. Restart DSH with the updated build to use the new responses.

`team_create` accepts `max_turns` (1–100, default 40); a team has at most eight
members and two in-flight deliveries. Failure pauses the team; resume preserves
the consumed turn budget. The turn cap does not measure tokens or money. Team
execution on OpenCode, Codex and Antigravity is not implemented by this integration.

Team turns have no elapsed-time execution limit: a role may work for longer
than 15 minutes. The scheduler checks live host activity and session ownership;
it does not require model-generated heartbeat messages or cancel a quiet,
long-running task. A live agent or another live host's session lease keeps an
execution protected. An unfinished persisted turn without a live owner is
interrupted, not evidence that the role is still working. Unknown activity is
not treated as idle or successful completion.

After inspecting errors and existing work, any active member can use `team_resume`
to restore disconnected members in their original sessions, including members
whose failed delivery was already cleared. Restoration retains history, role,
task state and user input. The caller's confirmed current delivery and other
confirmed running deliveries continue; only stopped or ambiguous deliveries
need reconciliation or confirmed cancellation before
pending events are replayed. A failed or discarded delivery releases its turn
reservation, but completed turns remain charged and resume does not reset the
budget. Exhausting the budget prevents new deliveries while already authorized
turns can finish and publish results. Explicit role changes, unavailable models
and another live host's ownership still prevent taking over a member. Session setup, event delivery and
cancellation acknowledgements retain their bounded waits; these are not limits
on how long a role may execute. On Pi, lifecycle operations such as
`team_resume` must be called from the creator's top-level process; member child
processes do not expose them. No timeout setting or heartbeat configuration is
required.
Adding/removing members and deleting a team remain creator-only operations.
Task claim leases remain 30 minutes and can be renewed; an in-flight delivery
protects its member's claims from expiry. This is separate from session liveness.

Membership and lifecycle operations (`team_remove`, `team_delete`,
`team_resume`) serialize through the durable team control record. While one is
awaiting host abort/resume/creation calls, the reconciliation pump and
incoming session failure events do not mutate members, deliveries or turns; the
operation works from its paused snapshot and pending work is reconciled after
control ends.

Removing a member or deleting a team releases its team session descriptor and
lease. Peers created or resumed by rolebox are disposed. When DSH has restored a
peer itself, the host keeps that session and pending user input; rolebox clears
queued team deliveries before releasing the team identity. Cleanup waits while
another running host holds the peer lease, and failed cleanup is retried.

On Pi, removing or deleting releases the descriptor and lease under
`.rolebox/pi-team-sessions` and stops/drops the owned child-process handle while
retaining its transcript files under `.rolebox/pi-sessions`, so the same role
can join again as a fresh peer. Each Pi workspace has one runtime per realpath
workspace, restores existing team state at boot after tool and prompt
registration, ingests canonical Pi session events and disposes runtimes and
subscriptions on shutdown. Team member child processes are seeded with
`ROLEBOX_ACTIVE_AGENT`, `ROLEBOX_TEAM_MEMBER=1` and `ROLEBOX_TEAM_WORKSPACE`
and keep the same session id as their native Pi session file and team member
record. Activity/resume are derived from the live child process and durable
native/sidecar transcript; an unfinished turn is interrupted and pauses the team
until explicit resume, and resume requires the descriptor, matching assigned
role and native Pi session history. Peer events addressed to the interactive
creator wake the tracked top-level session through the Pi host message API
(`sendMessage` honoring `noReply`, or `sendUserMessage` only when a turn may be
triggered) with the exact `[rolebox-team <delivery>]` marker; events accumulate
while the creator is busy, with busy retained through auto-retry and post-run
compaction `agent_end` until `agent_settled`/shutdown or the host reports idle.
The tracked active role is re-checked before each wake, so a role change refuses
the prompt and pauses the team with the cursor retained. Because Pi's messaging
APIs return void and swallow async failures, acceptance is confirmed from
matching host lifecycle/message events or session entries within a bounded
window; the runtime only reports success once accepted, and an unconfirmed or
failed host injection pauses the team with the cursor retained without marking
the session busy. The runtime acknowledges only a final assistant turn after the
marker in host session entries or the native session file. The tracked
interactive session must match the current top-level session id, and child,
team-member and graph-worker processes are not tracked as interactive creators.
Pi has no agent-preset registry, so no `agentPreset` is saved or mounted; peer
models resolve from each role's `model` or the host's active model when a peer
starts.

On DSH a peer session is created through the host agent factory, so rolebox
attaches it to the Workspace that owns its directory; this is best effort, and a
host without a Workspace registry leaves peers ungrouped. Peers created by older
builds are repaired when the team's workspace runtime is restored at boot.

On DSH hosts with an agent-preset registry, `team_create` saves the creator's
active preset ID on the team. Read `agentPreset` in `team_status(team_id)` to
check the saved selection. Each peer mounts that preset before its first
turn, including peers first woken after a host restart. The peer uses its own
role, model and conversation history. If the inherited preset is unavailable
when a new peer starts, restore the preset and use `team_resume` to retry.

Teams without a saved preset ID, including teams created by older builds, use
the host default when starting a new peer. Existing peers resume with the preset
recorded for their session and fall back to the host default if that preset no
longer resolves. On hosts without an agent-preset registry, teams without a
saved preset use the host's process-wide composition.

## Benchmarking durable orchestration

`rolebox bench` can measure graph, loop and durable team behavior on DSH with a
multi-role suite. `target.teammates` lists additional role directories; every
role is snapshotted and materialized together so `team_add` can resolve it.
Because the headless benchmark host has no default model picker, **each teammate
role must declare `model` equal to the suite's `provider/model` or `model`**.
The primary role may omit it because the benchmark supplies activation options.

Every role position (`target.role`, `target.teammates[]`, `candidates[].role`,
`candidates[].teammates[]`, `judge.role`, `judge.roles[]`,
`interaction.simulator.role`) also accepts a git role reference object
`{ source, roleId, ref?, commit? }`; the legacy string path/id form is unchanged.
The engine reads `roles/<roleId>/` from a temporary bare repository using
`git ls-tree`/`cat-file` without checkout, validates entry modes/paths/symlinks/
submodules/size limits, and caches raw and rewritten trees under
`ROLEBOX_BENCH_GIT_CACHE` (default `<dataDir>/cache/git-roles`). An exact
`commit` (or full 40/64-hex `ref`) is self-pinning; a branch/tag/omitted ref
requires a suite-level `roles.lock.json`, which only
`rolebox bench roles lock <suite> [--role <roleId>] [--offline]` writes.
Ordinary commands never resolve a movable ref and run offline from the cache;
`ROLEBOX_OFFLINE=1` turns a cache miss or corrupt cache into a clear
infrastructure error, and `rolebox bench roles check <suite>` verifies the suite,
lock, cached source tree and rewritten role snapshots offline without writing the
cache. Materialized git roles have top-level `model:` lines in root and nested
`role.yaml` files rewritten byte-preservingly to the slot route (target/
candidate, judge or simulator), with `modelRewrites` counts recorded; local path
roles are never rewritten. Plan/record role entries carry an optional `origin`
(`source`, `roleId`, `ref`, `commit`, `sourceDigest`, `modelRewrites`) and the
suite digest adds a `roleSources` array only when git roles are configured, so
git-free suites keep their exact digests and plans. See `docs/benchmarks.md`
("Git role sources") for the full contract and error classification.

### Concurrency and failure isolation

`run.concurrency` (default `1`, range 1–8) is the number of trials
(`case × repetition`, or `candidate × case × repetition` for a matrix) processed
at once. It is not a role-level or provider limit: one trial measures one target
(or one matrix candidate) role, teammates are dispatched inside a trial, and
each trial's graph, team and subagent activity keeps its own concurrency. There
is no global cap, provider rate limit, judge limit or retry;
raise concurrency only when the provider quota and the cost budget can absorb
it. Provider throttling and upstream request timeouts belong to provider capacity
and caller tolerance, not to a benchmark concurrency limit.

Each executing trial runs in its own process with a private temporary workspace,
copied role and preset snapshots and state roots; concurrent trials share only
the read-only run snapshot directories, the run store and the in-memory record.
A temporary-directory or trial workspace/role/preset materialization failure is
recorded as that trial's `infra_error`/`unscored` and does not stop the run. An
artifact-capture or temporary-directory cleanup failure in an already completed
episode keeps that trial `completed` with an `unscored` grade (fixed
`grade.error`) and does not stop the run either, so the completed episode is
never discarded. A cleanup failure after an already scored `task_failure` or
`task_timeout` keeps the real task status and `fail` grade, appends only the
cleanup diagnostic and leaves the run `completed`; such a failure is never
rewritten to `infra_error` or `unscored` and does not stop a watcher. A worker
whose termination cannot be confirmed aborts the run,
and a thrown grader exception cannot confirm its own teardown, so it aborts the
same way: the triggering trial is `infra_error` for a worker, or keeps its
completed episode and records `unscored` with
`grade.terminationConfirmed: false` for a grader, and retains its
temporary directory; started siblings observe the abort and become `cancelled`,
unstarted jobs are recorded as `cancelled` without running, every planned trial
is recorded and the run settles as `incomplete`; `SIGINT` behaves the same way.
A run-level setup failure after the record exists records the planned trials as
cancelled and rejects unless the run was already externally cancelled, and a
store that cannot write the final snapshot also rejects.

`run.concurrency` is part of the suite digest (with repetitions and timeout), so
a different concurrency makes historical comparisons incompatible; re-run the
baseline at the same concurrency after changing it. Under concurrency the
per-trial progress lines from `bench run` appear in completion order.

Temporary and control-directory cleanup restores owner permissions before
removing read-only files and directories (`0500`/`0400`/`0000`) without
following symbolic links, so recoverable read-only trial artifacts no longer
discard a completed result; unrecoverable cleanup failures keep the existing
classifications above.

### Final reply, topology and judge workspace evidence

A driven trial's default graded output is the final assistant text of the last
completed asynchronous wake turn after the driven episode: a graph/loop
completion notice (`rolebox`), a team delivery, or a native `subagent-settled`
or `agent-message` wake. `result.finalReply` records that reply (`output`,
`source`, `turn`, truncation flags) while `result.turns` and `result.output`
keep every driven turn and the last driven output unchanged. Assertions without
`turn` grade the final reply when present and otherwise fall back to the last
driven turn; explicit `turn` assertions still address driven turns, and
`stopWhen` applies only to driven turns. A waiting or graph-declared first reply
never overwrites the final reply. Non-waking context injection, `[RECOVERY]`
notices, turns from other sessions, and empty, tool-only, aborted or
unattributable wake turns never become the final reply; a `rolebox` notice is
accepted only when the trial observed async orchestration state.

Judge payloads include the target role (or, in a matrix, the trial candidate's
primary role) identity (`roleId`, `displayName` when declared, `roleDigest`, and
that candidate's selected target preset id/source/digest when configured — no
prompt text, credentials or paths), bounded graph topology
observations (`graphs[0].nodes[0].agent`, `graphs[0].edges[0]`, `loopGroups`,
`terminalOutcomes`, `stopReason`), and a bounded
workspace summary. By default the summary is path-sorted changed files capped at 16,384
characters; a case can select priority files and a budget with `judgeEvidence`
(requires a `workspace` fixture):

```jsonl
{"id":"core-evidence","prompt":"Fix src/core.mjs.","workspace":{"fixture":"./fixtures/core"},"judgeEvidence":{"includePaths":["src/core.mjs"],"summaryMaxChars":2048},"assertions":[{"kind":"llm_judge","rubric":"Does the summary show the final core implementation?","includeWorkspace":true}]}
```

`includePaths` accepts up to 64 unique workspace-relative paths in priority
order (no absolute paths, `..`, `.rolebox`, backslashes or control characters);
`summaryMaxChars` accepts 1,024–65,536 (default 16,384). Selected files come
first from the final workspace snapshot (unchanged files included), followed by
remaining changed files; a missing selected file becomes `MISSING <path>` and a
binary/non-UTF-8 file becomes `OMITTED <path>` with metadata instead of a trial
failure. Truncation is deterministic and bounded; allowed environment values are
redacted before measuring the budget. The judge still runs in an empty private
workspace (no mounted read-only copy). Absent `judgeEvidence` keeps the legacy
summary byte-for-byte. `judgeEvidence`, `semanticsVersion` (currently `2`) and
the changed final-reply/judge semantics are part of the suite digest, so earlier
baselines are incompatible and must be re-run.

### Trace observations, query assertions and judge trace summary

Observation version 3 adds `sessions`, `fileEvents`, optional `assetEvents`
and `trace` alongside the existing sections, plus an optional
`graphs[i].origin`. `sessions` records bounded
lineage and attribution (parent/relation/roleId/agent and sources, optional
graph dispatch binding `{ graph, node, attempt }`, per-session tool and file
counts including `finalReads`, and optional `assets` load counts);
`fileEvents` records host `fs/observed` file
activity (native file tools and rolebox `hashline_read`/`hashline_edit`) with
workspace-relative paths
(or `~long/...` / `~external/...` hashed tokens), hashed version tokens,
operation/tool/result, `readClass` (`first`/`repeat`/`changed`),
`fresh`/`independent`/`final` flags and `lastMutation` attribution; `trace`
records source availability (including `assetEvents`) and `{ total, stored }`
counters for sessions, file events and asset events. `fresh` means the read matched the version token of the latest
*preceding* write on the same path at read time; `final` means the read observed
the final written version of that path in the trial: it is `fresh` and no later
write/delete on the same path was observed anywhere in the trial, including fs
observations beyond the 256-event storage cap. A read of a pre-existing/unwritten
file, before any write, after a delete, or later superseded by a write/delete
(including delete-then-recreate) has `final: false`; `fresh: true, final: false`
is a stale read and must not be used as evidence of reviewing the final
version. `finalReads` counts stored `final: true` reads alongside
`freshReads`/`independentReads` and appears per displayed session and in
`totals.files` of the judge `traceSummary` (counts cover stored events only;
`trace.fileEvents.total > stored` signals truncation). Caps: 64 sessions,
256 file events, 256 asset events, 32 tool-name keys per session;
`trace.*.total` shows overflow.
`assetEvents` records real skill/reference load attempts (never inferred from
role config): actor session/role/agent/relation, optional graph binding,
`tool`, `loader` (`native-skill`, `role-skill`, `role-reference`,
`native-skill-invocation`, `unknown`), `kind` (`skill`/`reference`), cleaned
`name`, `success` and closed-enum `error` (`not-found`, `unreadable`,
`no-roles`, `no-active-role`, `denied`, `invalid-name`, `invalid-arguments`,
`cancelled`, `unavailable`, `invalid-output`, `tool-error`, `unknown`),
optional `turn`/`step`/`callSeq`/`sessionSeq`, and optional
`beforeFirstWrite`/`beforeFirstWriteInTurn`/`beforeFirstGraphDeclare` flags.
Rolebox loaders report structured outcomes through the optional
`observeAssetLoad` canonical port (projected into DSH `meta.assetLoad`);
rolebox loader failures at the DSH layer map `error.info.code`
(`tool-error` when absent), native `skill` failures carry no structured code
and classify as `tool-error`; user `/<skill-name>` skill invocations appear as
`native-skill-invocation`/`skill-invocation` events without a tool call.
`assetEvents[].seq` is a trial-global capture order, while `callSeq`/`sessionSeq`
are per-session event-log sequences and are not comparable across sessions.
Flags compare a load completion's trial-monotonic
order against the session's first observed `fs/observed` write/delete, the
first write in that turn, and the session's first `graph_declare` request;
failed attempts with a reference are `false`, absent references omit the flag
(never guessed `true`), parallel calls follow real callback arrival order, and
thresholds are per session (parent/child isolated). Shell/indirect mutations
produce no `fs/observed` events and never set a threshold. Failed attempts are
`success: false` events while never-attempted loads have no event; legacy
`skills.loaded`/`references.loaded` name sets are unchanged.
No file contents, asset bodies, prompts, message text, raw tool arguments,
error/reason text, raw metadata, raw version tokens or
machine-absolute paths are stored (path-shaped asset names become
`~name/<hash>`). Unknown attribution is `null` with an
`unknown` source; nothing is guessed. Graph origins are projected from the
graph store and omitted when no origin row exists; a nested graph's origin
session differs from the primary session.

The `observed` assertion accepts an optional `where` predicate (1–8 ANDed
conditions, each with a relative own-property `field` path ≤120 chars and ≤8
segments, plus exactly one of `equals`, `notEquals`, `prefix`, `in`, `gte`,
`lte`, `exists`, `equalsField`, `notEqualsField`, `equalsTarget`,
`notEqualsTarget`). With `where`, the selector must resolve to an array and
exactly one numeric count comparator (`equals`, `gte`, `lte`; `contains` is
rejected at load) applies to the count of matching elements; evidence `actual`
is that count. `equalsTarget`/`notEqualsTarget` compare against the primary
session record (`role`, `session` or `agent`) so one shared assertion works for
any candidate without hardcoding a role name. Without `where`, every existing
selector and comparator behaves unchanged. Protect prototype keys and treat
unresolved/non-array selectors as clean failures.

```jsonl
{"kind":"observed","selector":"fileEvents","where":[{"field":"op","equals":"write"},{"field":"workspace","equals":true},{"field":"path","prefix":"src/"},{"field":"actor.relation","equals":"primary"}],"gte":1}
{"kind":"observed","selector":"fileEvents","where":[{"field":"op","equals":"read"},{"field":"fresh","equals":true},{"field":"independent","equals":true},{"field":"actor.roleId","notEqualsField":"lastMutation.roleId"}],"gte":1}
{"kind":"observed","selector":"fileEvents","where":[{"field":"op","equals":"read"},{"field":"fresh","equals":true},{"field":"final","equals":true},{"field":"independent","equals":true},{"field":"workspace","equals":true},{"field":"path","prefix":"src/"}],"gte":1}
{"kind":"observed","selector":"fileEvents","where":[{"field":"op","equals":"read"},{"field":"final","equals":true},{"field":"workspace","equals":true},{"field":"path","equals":"src/app.ts"},{"field":"actor.session","notEqualsTarget":"session"}],"gte":1}
{"kind":"observed","selector":"fileEvents","where":[{"field":"op","equals":"read"},{"field":"fresh","equals":true},{"field":"final","equals":false}],"gte":1}
{"kind":"observed","selector":"fileEvents","where":[{"field":"op","equals":"read"},{"field":"readClass","equals":"repeat"},{"field":"workspace","equals":true}],"gte":1}
{"kind":"observed","selector":"sessions","where":[{"field":"relation","equals":"descendant"},{"field":"roleId","equalsTarget":"role"},{"field":"tools.total","gte":1}],"gte":1}
{"kind":"observed","selector":"graphs","where":[{"field":"origin.relation","equals":"descendant"}],"gte":1}
{"kind":"observed","selector":"trace.sources.fsObserved","equals":true}
{"kind":"observed","selector":"assetEvents","where":[{"field":"kind","equals":"skill"},{"field":"name","equals":"fixture-note"},{"field":"success","equals":true},{"field":"actor.relation","equals":"primary"},{"field":"beforeFirstWrite","equals":true}],"gte":1}
{"kind":"observed","selector":"assetEvents","where":[{"field":"kind","equals":"skill"},{"field":"success","equals":true},{"field":"actor.relation","equals":"descendant"}],"equals":0}
{"kind":"observed","selector":"assetEvents","where":[{"field":"kind","equals":"skill"},{"field":"name","equals":"missing-skill"},{"field":"success","equals":false}],"gte":1}
{"kind":"observed","selector":"assetEvents","where":[{"field":"turn","gte":2},{"field":"success","equals":true},{"field":"beforeFirstWriteInTurn","equals":true}],"gte":1}
{"kind":"observed","selector":"assetEvents","where":[{"field":"kind","equals":"reference"},{"field":"success","equals":true},{"field":"beforeFirstGraphDeclare","equals":true}],"gte":1}
{"kind":"observed","selector":"sessions","where":[{"field":"relation","equals":"primary"},{"field":"assets.skills.ok","gte":1}],"equals":1}
{"kind":"observed","selector":"trace.sources.assetEvents","equals":true}
```

`assetEvents` is an additional `observed` root (alongside `sessions` and
`fileEvents`), and `sessions[].assets.*` counts are selectable; existing
comparators cover actor/session/role/agent, turn, kind/name/success/error,
graph binding and the before-* booleans. A `where` query over `fileEvents` or
`assetEvents` sets `truncated: true` (and states the count is a lower bound)
when `trace.<root>.total > stored`; other queries keep `truncated: false`.

The canonical final-version independent review query combines `op=read`,
`fresh=true`, `final=true`, `independent=true`, an exact or prefix path and an
optional independent-session field comparison; `fresh=true` alone is not a
final-version review. Use `trace.sources.fsObserved` (plus per-session `tools` counts) as a guard:
`fileEvents` comes from host `fs/observed` activity: native host file tools
(`read`, `read_image`, `write`, `edit`, `apply_patch`) and the rolebox
`hashline_read`/`hashline_edit` tools (which report real reads/writes through an
optional observation port, a missing read as `absent` + `result: "error"`, and
nothing for a failed edit); shell/bash and other indirect mutations are not
attributed to paths or versions. Trials without workspace tools emit no file
events, failed file tools without an observation have only tool error counts,
actor-less events are skipped, and external/overlong paths are tokenized so
exact/prefix path assertions match normalized workspace paths only.

When observations exist the judge request always includes a derived
`traceSummary` (≤4,096 serialized characters) after the raw observations line:
source availability (including `sources.assetEvents` when present), primary
attribution, up to six
sessions (primary first) with relation/role/agent, graph binding, declared
graph count, top tool names and file counts (including repeated/changed/fresh/
independent/final reads, with `finalReads` per session and in `totals.files`),
up to four graphs with origin/nested/stop metadata, totals
and truncation flags. With asset telemetry every displayed session adds an
`assets` summary (attempts/ok/failed, up to four success and failed names,
error categories and successful turns, before-* counts, its own `truncated`
flag; zero attempts included) and the summary adds a top-level `assets`
aggregate (`attempts` from `trace.assetEvents.total`, sessions with
attempts/success, `truncated`). Legacy observations without asset telemetry
keep the exact previous summary shape. Raw observations keep the ≤8 KiB rule
and may be omitted
when oversized; the summary remains, and any truncation (including
`truncated.assets`) sets
`judge.inputTruncated: true`. Deterministic trimming clears tool-name maps,
then asset name/turn/error lists, then session graph bindings and graph origin
role/agent detail, then per-session asset objects, then keeps
three sessions and two graphs (marking asset truncation when a dropped session
had attempts), then shortens labels to 12 characters, and finally drops the
top-level asset aggregate. The
summary carries no paths, file contents, asset bodies, prompts or raw
arguments.

When observations exist the judge request also always includes a derived
`traceEvidence` (≤16,384 serialized characters, `version: 1`) after
`Trace summary:`: `complete`, `primary`, optional `assets`
(`total`/`stored`/`shown`/`complete` plus up to 64 events with `seq`, `at?`,
`session`, `roleId`, `agent`, `relation`, `kind`, `name`, `success`, `error?`,
`loader?`, `turn?` and the three before-* flags; primary-session events kept
first under the cap), `graphs` (`total`/`shown`/`complete` plus up to 8 entries
with `id`, `phase`, `attempts?`, `nodesTotal`, up to 12 `nodes[]` of `{id,
agent, status, outcome?}`, `nodesTruncated`, `origin?`, `stopReason?`),
`writes` (`complete`/`totalEvents`/`storedEvents` plus up to 16 per-session
rows with `deliveryWrites`, `controlWrites`, `externalWrites`, `unknownWrites`
and `firstDeliveryWriteAt?`; delivery = workspace write/delete outside
`.rolebox/` and `.git/`, control = those runtime/probe prefixes, external =
non-workspace, unknown = hashed `~long/` workspace path) and
`truncated: {assets, graphs, writes, timing, detail}`. Section `complete` flags
are the proof of absence (including the conservative observation-schema cap
assumptions; `assets.complete` also requires present `trace.assetEvents`
`{total, stored}` counters matching the stored events, with telemetry but no
counters conservatively incomplete); over budget the projection trims deterministically in order
(detail → timing → four graph nodes → primary asset events → primary write row
plus four others → two graphs → empty sections) and sets the matching
truncation flags. Any truncation sets `judge.inputTruncated: true`; raw
observations keep the ≤8 KiB rule. The projection contains no paths, contents,
prompts, model text or raw tool arguments and is never saved in records. The
engine rubric schema limit is 20,480 characters.

### Judge roles

The LLM judge can run a real rolebox role. Set `judge.role` to a suite-relative
role directory such as `./roles/judge`, or to an already declared role id such
as `reviewer`; list additional selectable roles under `judge.roles`. Override
the default for one assertion with
`{"kind":"llm_judge","rubric":"...","role":"strict-judge"}`. A reference
containing `/` is a directory resolved like `target.role` (inside the suite, no
symlink escape, no `.rolebox` segment); any other reference must already be
declared by `target.role`, `target.teammates`, one of a matrix candidate's
`role`/`teammates`, or the same `judge` block. A role id shared by several
candidates is allowed only when every reference resolves to the same real
directory. Two different directories claiming one id is an error, an unknown id
fails at load with the valid ids, and an id never creates a role.

Every selected judge role is snapshotted and digested at load and re-verified at
run start. The judge child applies rolebox against the materialized judge-role
directory, activates the role on its own session, and verifies the active role,
the actual `provider/model` route and that the resolved role prompt reached the
model as system context. Role skills, functions and hooks run with normal DSH
semantics. The judge workspace is an empty private directory, so a judge role
grades from the rubric, driven prompts, output, optional workspace summary and
observations; it must not expect the evaluated workspace on disk. A judge role's
declared `model` must be absent, `judge.model` or
`judge.provider/judge.model`.

An unresolvable or ambiguous judge role and a model conflict fail at suite
load, before any judge call; `bench test-graders` reports such a load error with
exit 2. An activation that cannot be verified is `invalid` and the trial is
unscored: the judge never falls back to a roleless judge or a different role,
and never turns a failed activation into a `fail` verdict. Grader self-test
samples do not enlarge the judge role set: a sample assertion's `role` must
already be selected by the suite (the `judge.role` default, a `judge.roles`
entry, or a role named by a case `llm_judge` assertion). Roleless judge blocks
(`provider`/`model`/`plugins`/`env`/`timeoutMs` only) keep their previous
behavior and suite digest, so existing suites need no migration; the
`full-chain` template ships `roles/judge` plus a per-assertion override sample.

DSH agent presets are supported for both the target and the judge. Declare
sources under `presets` in the suite: `presets.local[].file` points at a
self-contained declaration file inside the suite (no symlink escape, no
`.rolebox` segment), and `presets.installed[].declaration` plus optional
`patches` names an explicit installation/profile declaration path with ordered
overrides; nothing is read implicitly from a `$DSH_HOME` or profile directory and
no credential source is touched. A declaration is a Loader YAML list: the
`@deepseek-ai/dsh-agent-preset` row may be named directly or wrapped in
`insert`, and every `insert` or by-id patch — inline or from `patches` — must
match a declared entry, otherwise the load fails instead of leaving the preset
unpatched. Select with `target.preset` (or `candidates[].preset` per matrix candidate),
`judge.preset` (suite default) and `judge.presets` (extra selectable ids);
override the judge default for one assertion with
`{"kind":"llm_judge","rubric":"...","preset":"focused"}`. Unknown, duplicate or
conflicting ids fail at load, and so does a patch that matches no declared
entry; there is no fallback to the default preset, to no preset or to an
unpatched definition.

The judge preset and the judge role stack. The child mounts the `agentPresets`
registry and the selected declaration, writes `meta.agentPreset`, calls `mount`
in the session setup and verifies that the live composition is the selected
revision with every required row module active; when `presets.expectPromptContains`
declares a literal, that literal must reach the real system prompt. The rolebox
role is verified independently (active role, wire route and role prompt in the
system context), so a `complete: true` persona that swallows the role prompt is
`invalid`, never a silent bypass. Resolution, mount or verification failures are
`invalid` and unscored; a runtime that cannot mount presets is `infra_error`.
Selected preset ids, digests and prompt markers are part of the suite digest, so
editing a preset makes historical comparisons incompatible.

Preset rows must name packages resolvable from the configured dsh runtime (or
`cordis:group`/`cordis:include`); suite-local module rows are rejected. The
`standard` and `rolebox-workbench` ids are discovery presets that change role
prompt rendering and tool discovery, and the minimal benchmark host does not
derive `rolebox-workbench` — declare it explicitly. Judge capability rows can
still be configured with `judge.plugins`.

For DSH benchmarks without a preset, the minimal host uses native tools.
Workspace trials mount native file tools but do not automatically mount
`bash`, `glob` or `grep`. Each observed session can include `tools.activity`
with request, schema, system, cache-read, repeated read, failure, terminal
action and successful browser open/reuse counters. Character counts measure
serialized data, not billed tokens. Up to 16 tool samples per session link a
tool to the latest main request and show initial, later, absent or unknown
schema visibility. Later visibility alone cannot identify the source.
Repeated reads require matching normalized arguments and returned content
within a session. No results are suppressed. Compare only equally metered
trials with matching role, suite and model conditions.

### Candidate matrices and continuous judge scores

A suite can measure one `target` or a `candidates` matrix instead: 1–8
candidates share the cases, fixtures, judge, presets, interaction condition and
`run` settings, so one run compares several role configurations under the same
frozen evaluation conditions:

```yaml
schemaVersion: 2
id: review-quality
presets:
  local:
    - file: ./presets/focused.patch.yml
candidates:
  - id: concise
    role: ./roles/concise
    teammates: [./roles/reviewer]
    provider: example-provider
    model: model-name
    preset: focused
  - id: thorough
    role: ./roles/thorough
    teammates: []
    provider: example-provider
    model: model-name
schedule:
  mode: interleaved        # interleaved (default) | sequential | random
  # seed: 12345            # required iff mode is random; forbidden otherwise
host:
  plugins:
    - module: example-provider-plugin
      config:
        apiKey: { $env: EXAMPLE_API_KEY }
  env: [EXAMPLE_API_KEY]
judge:
  provider: example-provider
  model: model-name
dataset: cases.jsonl
run:
  repetitions: 2
  concurrency: 2
```

`target` and `candidates` are mutually exclusive; `schedule` is valid only with
`candidates`; `candidates` on a v1 suite fails. Candidate ids are unique and all
canonical outputs sort candidates by id. Each candidate's `role`/`teammates`
follow the same suite-tree rules as `target`; role ids must be unique within one
candidate, and the same role id may be shared across candidates only when every
reference resolves to the same real directory (two different directories fail
with `Role id "<id>" is declared by two candidates with different directories`).
Candidate presets must be declared under `presets`; the judge role set unions
every candidate's roles, and the interaction simulator may never resolve to any
candidate's role or teammate. The planned trial count is `cases × repetitions ×
candidates` and is capped at 20,000 at load; SQLite tables and primary keys are
unchanged, with candidate identity stored in plan/record/trial JSON.

`schedule.mode` is `interleaved` (default), `sequential`, or `random`; `random`
requires an explicit integer `seed` and the other modes forbid one. `interleaved`
rotates candidates across every `(case, repetition)` slot so each block of `C`
scheduled jobs covers all candidates; `random` is a seeded Fisher–Yates shuffle
of the sequential order. The effective schedule (`mode` plus optional `seed`)
enters the matrix suite digest, `record.schedule` and `plan.json.schedule`, and
`plan.json.schedule.order` records the full ordered plan. Trial identity is
`(candidateId, caseId, repetition)` with the existing zero-padded global trial
id; each candidate records its own roles, role digests, optional `targetPreset`,
trials, summary (`candidates[]` in `summarizeBenchmarkRun`) and artifacts. A
single-target suite keeps its exact pre-P1 suite digest, plan and job order, and
old v2 records remain readable; matrix definitions/schedule changes require a
fresh baseline because they are in the suite digest, while role file revisions
are identified by per-candidate role digests.

`bench validate` reports matrix `candidates` (sorted, with primary role, roles,
role digest, route and optional `targetPreset`) and `schedule` in place of the
single primary/teammate fields, with `trials = cases × repetitions ×
candidates` and `presets.candidates`; `bench doctor` reports per-candidate
`{ id, primaryRoleId, provider, model, preset?, teammates }` and `schedule`.
`bench run`/`watch` progress lines prefix the candidate id when present.

Continuous judge scores are additive summary fields (`judgeScore` on the
run/candidate/case summary; `bench report --format json` also emits
`judgeScores.trials`). `llm_judge` still passes only when `verdict === "pass"`
and `score >= minScore`; deterministic grading and judge stopping order are
unchanged. A trial's observed score is the unweighted mean of its valid
`llm_judge` assertion scores (`judge` evidence with a finite score) when the
trial has a scored pass/fail verdict; skipped, unavailable, missing, unscored,
task-failure/timeout, infra/invalid/cancelled values are unknown and never
counted as zero. Reasons are `task_failed`, `trial_unscored`, `judge_not_run`
and `partial_judge_evidence`. Per case, `declaredAssertions = N(c) ×
plannedTrials(c)`, `assertionCoverage = scoredAssertions /
declaredAssertions`, `observedScore` averages recorded observed trial scores,
and the complete `score` is the mean over all planned trials only when every
planned trial is recorded and judge-complete; otherwise it is `null`. Globally
and per candidate, weighting is equal per case (mirroring `successRate` vs
`observedCaseSuccessRate`), complete `score` requires every judge-eligible case
and the scope itself to be complete, and incomplete observations never become an
authoritative overall score. New records store `caseJudgeAssertions`; old v2
records derive `N(c)` from the maximum judge evidence count per case, report
`provenance: "derived"` (new records `"recorded"`), and use `null` when no
positive evidence exists. Summary fields include `weighting`, `provenance`,
`eligible`, trial/assertion counts, `unknownReasons`, `observedScore`, `score`
and `complete`; `caseJudgeAssertions`/matrix fields are additive, so single-target
records keep their previous pass/fail summaries. Comparison judge deltas use the
complete score only and are `null` with a fixed `judgeScoreReason` (`conditions
not comparable`, `at least one side is incomplete`, `one or both sides have no
judge assertions`, `legacy record has no authoritative judge score`, or `judge
score coverage incomplete`) unless both sides are comparable, complete and have
complete judge scores. HTML reports render both scores, coverage, unknown
reasons and per-trial/per-assertion judge detail; new score detail fields hold
only indices, fixed enums, numbers and booleans, never prompt/rubric/output text.

For matrix runs, `compareBenchmarkCandidates(run, baselineCandidateId,
candidateCandidateId)` gives a descriptive within-run candidate-to-candidate
comparison (overall and per-case pass rate and judge score with unknown/coverage
reasons, cross-role/cross-candidate warnings); report JSON includes all
unordered pairs as `candidateComparisons` and the HTML report renders candidate
tables and per-pair case details. Declaring the matrix is the explicit opt-in
for this within-run view; it is always labeled descriptive and has no
significance tests, confidence intervals or CI gate. `compareBenchmarkMatrixRuns`
aligns historical matrices by exact candidate id, reports unaligned ids, and
never pairs by position or role id.

### Cross-role comparisons

Historical comparisons reject different primary roles by default (`Primary roles
differ.`). Cross-role comparison is explicit opt-in only:
`compareBenchmarkRuns(baseline, candidate, { allowCrossRole: true,
baselineCandidate?, candidateCandidate? })` or the CLI flag
`--allow-cross-role` on `bench compare`, `bench run --baseline` and `bench watch
--baseline` (default `false` on every path; `run`/`watch` never enable it
implicitly). Only the primary-role identity check is relaxed: suite
identity/digest, cases/repetitions/effective plan, preset declarations, judge
condition, interaction condition, isolation, runtime versions, observed
provider/model routes, candidate definitions and `run.concurrency` remain gates.
The comparison carries `crossRole`, condition metadata (`samePrimaryRole`,
`crossRole`, `allowCrossRole`, both primary role ids, optional candidate ids and
`candidateAlignment: "single-target" | "same-candidate" | "cross-candidate" |
"mixed"`) and a warning that the sides are different experimental conditions;
without opt-in it warns that cross-role comparison is disabled by default. JSON
and HTML show the condition, warnings, side judge summaries and per-case judge
deltas.

For a matrix side `bench compare` selects one comparison pair per invocation:
a one-candidate side auto-selects, a multi-candidate side requires
`--baseline-candidate <id>` / `--candidate <id>`, and an unknown or omitted
selection throws a clear error instead of choosing silently. Different selected
candidate ids are allowed as an explicitly requested cross-candidate comparison
and labeled (`candidateAlignment: "cross-candidate"` plus warning); differing
primary roles still require `--allow-cross-role`. `run --baseline` and `watch
--baseline` emit `mode: "historical-matrix"` when either record is a matrix;
watch pins the baseline at startup, includes candidate ids/primary roles/role
digests and the effective schedule in its fingerprint/current check, and never
pairs mismatched candidate sets. No significance statistics, confidence
intervals or automatic CI gate are implemented.

### Interaction responder

A suite can answer the target agent's `ask_user_question` calls with a
case-authored script or an independent simulated user. Add an `interaction`
block to `suite.yaml`; without it the tool is not mounted, the suite digest,
run record, plan, snapshots and HTML report are unchanged, and no answer is ever
fabricated (summary JSON still gains an empty `interactionUsage` block):

```yaml
interaction:
  responder: script            # script | simulator
  script:
    onUnmatched: error         # error | abort | timeout (default error)
    rules:
      - id: confirm
        match: { questionId: confirm }          # every criterion ANDed
        answer: { selected: [yes] }             # exact offered labels
      - id: network
        match: { questionContains: network }
        abort: true                             # reject the batch, still graded
```

A case may replace the suite default script with
`"interaction":{"script":{...}}` (a full replacement, never a merge). Rules are
evaluated in authored order and the first match per question wins; `any: true`
is the only catch-all and must be alone, and `batchSize` targets the whole
batch. A batch is all-or-nothing: one unmatched question (or an answer the
question cannot accept) fails the whole call, and no partial answer is returned.
`onUnmatched: error` makes the trial `invalid`/unscored, while `abort` and
`timeout` are intentional scenario outcomes: the tool returns an error and the
episode is graded normally. Answers use exact offered labels; a single-select
question takes exactly one label or one `custom` string, multi-select may
combine them, and skipping a question is not expressible.

`responder: simulator` runs one isolated child process per ask with the
configured `provider`/`model`/`plugins`/`env` (omitted lists inherit
`host.plugins`/`host.env`), an optional rolebox role (`role`: a suite-relative
directory or a role id already declared by `judge.role`/`judge.roles`) and/or
DSH agent preset (`preset`, which must be declared under `presets`). The target
role and its teammates — or, in a matrix suite, any candidate's role or
teammate — may never act as the simulated user, so a `role` reference that
resolves to any of them is a load error; the simulator must stay independent of
every role under test. The child verifies its route, the
active role prompt and the live preset composition before answering, and its
role is snapshotted, digested and re-verified like a judge role. Configure both
role and preset for real evidence: a roleless simulator is allowed but is weak
evidence of an independent user. `timeoutMs` (default 60000) must not exceed
half of `run.timeoutMs`, and each ask is clamped to half of the remaining trial
budget; below 1,000 ms of usable budget the ask is recorded as `infra_error`
without spawning, so a simulator fault is never scored as a task failure. The
simulator answers exactly one strict JSON block and cannot ask questions itself;
a simulator preset must not require the ask tool, because that host does not
mount it.

Every ask is recorded (sequence, responder, bounded question batch, matched rule
ids, answers, outcome, duration, diagnostic, simulator identity/usage/activation)
and the trial result carries `interactions` evidence; counts and simulator
verification flags also appear in observations under the `interactions` root,
and simulator token usage is reported separately from target and judge usage. A
recorded `fatal` must match the final trial status: an unmatched/invalid script
and every simulator fault are `invalid`/`infra_error` (unscored), while an
unconfirmed responder or host teardown is an unscored `infra_error` with
`terminationConfirmed: false`. The responder, the script
digest (default plus every case override) and the simulator route/timeout are
part of comparison compatibility; simulator role and preset revisions are
identified by digest and only add a warning. `bench validate` prints the
interaction summary and `bench doctor` reports `interactionRuntime`, exiting `2`
when `@deepseek-ai/dsh-user-questions`/`@deepseek-ai/dsh-tool-ask-user` are
missing at the runtime version. `bench test-graders` never exercises the
responder.

Limits: only the blocking `ask_user_question` mode is mounted (timed questions
are out of scope), subagents cannot ask because the host rejects a delegated
caller, and human-live answers, approvals and plan review are not supported. A
selected agent preset that mounts `@deepseek-ai/dsh-tool-ask-user` while
`interaction` is absent still loads: the row's `userQuestions` injection is
unsatisfied, so the tool row stays inactive (a host that mounts the service
without an answerer fails an ask with `NO_PROVIDER`). This is intentional and
never an error; `bench validate`/`bench doctor` only add the non-fatal
`presetMountsAskToolWithoutResponder: true` and the sorted
`presetsMountingAskToolWithoutResponder` ids, without changing exit codes.

Durable teams also require a session-persistence service. The benchmark host
mounts the packaged `dsh-session-persistence-jsonl` module under the trial
workspace, which makes `stats.teamWired` true. A team case should split the work
across turns: create/add/send in one turn, then poll `team_status` in a later
turn, because the creator is unmanaged and is not woken by peer messages.

Settlement waits for agents idle, graphs complete/stopped with no unsettled
effects, loops terminal, and no pending managed-member delivery or wake-eligible
event over five 200 ms quiet polls. A stopped graph or a paused team whose member
failed maps to a task failure; a blocked/refused graph ledger or a non-complete
loop terminal state maps to an infrastructure error. Loop dispatch resolves the
acting role id (not the live session id), so a two-round loop completes normally.
Observations record ids, phases, round counts, member/turn/event counts and node
statuses only — never prompts, goals, summaries or memory contents.

### Run budgets, partial evidence, heartbeat and resume

Suites may add a run-level resource ceiling and an observational stall threshold under `run`; both are optional and are not injected into the suite digest or plan unless authored:

```yaml
run:
  repetitions: 2
  concurrency: 2
  timeoutMs: 120000
  stallTimeoutMs: 60000
  budget:
    wallMs: 900000
    inputTokens: 500000
    outputTokens: 100000
    costUsd: 5
```

`run.budget` requires at least one of `wallMs` (100–2,147,483,647), `inputTokens`/`outputTokens` (1–1,000,000,000,000) or `costUsd` (positive, ≤ 1,000,000,000). Reaching `>=` a limit stops scheduling, cancels in-flight trials with confirmed termination, and records unstarted trials as `cancelled` with `interruptionReason` `budget_exceeded`/`budget_unknown` and a fixed diagnostic. Target, judge and simulator usage all count; unknown or partial metering fails closed to `unknown` (including dsh's `costUsd: null` when a cost limit is authored, because costs are never estimated from tokens). The trigger is sticky while recorded evidence or elapsed time supports it; the saved budget block is computed from recorded trials and elapsed time only (in-flight snapshots just drive stopping: a snapshot-triggered token/cost stop is persisted at the triggering settlement/finalize when recorded usage proves it, wall triggers immediately, so a crash before that commit keeps the last valid state, and unconfirmed termination leaves `unknown` rather than an unprovable `exceeded`). The run record and summary carry a `budget` block, and a budget-stopped run ends `incomplete` (exit `2`), including a limit reached only at final settlement or finalization (report validation rejects a `completed` record with a non-`within` budget); user cancellation stays `130`. The budget is a run-level cap only: `run.concurrency` stays the scheduling parallelism with no global cap or role-internal concurrency gate, and no automatic retry is added. `run.stallTimeoutMs` (1,000–3,600,000; effective default `min(run.timeoutMs, 60_000)`) only observes heartbeat/activity silence — it never cancels or retries. Saved `result.progress.stallTimeoutMs` is clamped to 1,000–3,600,000 ms, while live observation and the CLI stall marker use the effective threshold.

Usage results from new workers, judges and simulators carry additive `coverage` (`started`, `accounted`, status `none`/`complete`/`partial`/`unknown`); `none` is a confirmed zero, `partial` is a lower bound, and unknown is never reported as zero. Usage summaries add a `coverage` block only when coverage is present. After confirmed termination, timeout/failure/infra/invalid/cancelled trials and completed trials whose capture failed or leaked an allowed env value keep a bounded partial workspace artifact at `artifacts/<trialId>/workspace` with `workspace.capture` (`completeness`, `trialStatus`, counts, `reason`, bounded `omittedPaths`); secret files matching an allowed env value in raw or JSON-escaped form are dropped rather than redacted (the same forms guard saved fixture inputs and completed full captures), partial evidence never feeds grading, and a completed trial with partial capture is `unscored`.

Workers atomically rewrite a bounded `progress.json` (phases `boot`/`activate`/`drive`/`settle`/`teardown`, elapsed/heartbeat/activity timestamps, started/completed turn counters with bounded output previews, usage with coverage, orchestration counts only — no prompts, tool args, paths or ids). The parent keeps the last valid snapshot across corrupt writes and termination and stores only a summary in `result.progress`; live `bench run` progress lines are throttled (first snapshot, phase change, stall transition, then at most every 5 seconds) and never replace the completion line.

`rolebox bench run <suite> --resume <run-directory|run-id>` continues a saved run (id resolved under `--output`, default `<dataDir>/benchmarks`). Before any mutation it validates suite digest, derived plan vs `plan.json`, role/preset/fixture snapshots, recorded runtime versions, budget equality, trial keys and termination confirmation; execution-relevant drift or unconfirmed termination is rejected. Confirmed scored `completed` and recorded `task_failure`/`task_timeout` trials are reused without a worker or store write; `completed`+`unscored`, `infra_error`, `invalid`, `cancelled` and missing trials rerun in place (same trial id/key, row replaced, old `artifacts/<trialId>` and `.staging-*` removed) and reused usage counts once toward the budget. Budget-cancelled trials rerun only when the recomputed budget is within; resuming with the same exhausted budget starts nothing and finalizes `incomplete`, so continuing with more budget needs a fresh run. An already completed fully reusable run is a validated no-op only when `run.json` is present and consistent with SQLite; a missing, corrupt or stale `run.json` is rewritten from the authoritative SQLite record without running trials or changing rows; `watch` never resumes.

### Baseline and run-output management

Named baseline commands are `set`, `show`, `list`, `history`, `rename` and
`delete`. `baseline set <name> <run-directory>` appends a revision; `show`,
`list` and `history` print JSON metadata/summaries. `baseline rename <old> <new>`
moves every saved revision to an unused name (rejecting an existing target or an
unchanged name) while preserving revision order; `baseline delete <name>` removes
all revisions and unreferenced records, prompts on a TTY, and requires `--yes`
(`-y`) in non-TTY runs or with `--json`. Baseline commands accept `--json`
(their data output is JSON by default); deleting saved run directories never
deletes named baselines, which live in their own catalog.

Saved run outputs under an output root (default `<dataDir>/benchmarks`, or the
`--output` passed to `run`/`watch`) are managed with `rolebox bench runs list`
and `rolebox bench runs clean`; both accept `--output <directory>` and `--json`.
`list` reports run id/directory, status (`unreadable` for corrupt/unsupported
records), trial counts, start time and summary; `clean` previews with `--dry-run`,
prompts on a TTY, requires `--yes` otherwise or with `--json`, returns
`{ dryRun, directory, matched, removed, failed, candidates }`, and exits `1` when
any removal fails. Only immediate real child directories containing a regular
`benchmark.sqlite` are recognized (the output root itself may be a symlink to a
directory): `baselines/`, hidden entries, files, child symlinks, unrelated
directories and the baseline database are never listed or removed, and removal
uses the bounded readonly-safe helper without following symlinks.

Other bench commands accept `--json` consistently where they produce data:
`validate`, `doctor`, `baseline ...`, and `roles lock|check` already emit JSON and
accept the flag as a no-op; `init --json` prints `{ directory, template }`;
`run --json` suppresses progress lines so stdout is one final JSON summary;
`watch --json` emits one JSON line per completed run with diagnostics on stderr;
`report --json`/`compare --json` select `--format json` (and cannot combine with
`--format html`); `test-graders --json` selects JSON (and cannot combine with
`--format text`). Defaults and exit codes are unchanged when the flag is absent.
