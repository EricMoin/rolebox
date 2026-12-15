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
the run control fact and expires the run's pending approval requests, and a
run-scoped `retry` that closes the replaced run expires that run's still-pending
approvals in the same transaction (reporting them in `expiredApprovals`) while
leaving already-decided approvals unchanged.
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
without nested delegation) cannot dispatch further work.

On DSH, a dispatched graph worker whose resolved role defines direct private
`subagents` (and does not set `tools.graph_declare: false`) receives scoped
sub-graph delegation tools (`graph_declare`, `graph_wait`, `graph_status`,
`graph_control`) alongside `graph_submit_outcome`, plus an
`## Available sub-agents` list naming only its own direct private children.
If another host tool collides with a `graph_*` tool name, Rolebox authorizes
and prompts the registered `rb_graph_*` alias instead of the colliding host
tool (and withholds delegation if `graph_declare` or `graph_wait` cannot be
registered). Once any role — including a top-level role — runs as a dispatched
graph node, it may only target its own direct private subagents in
`graph_declare` (never top-level roles or foreign subagents), guaranteeing an
acyclic finite delegation tree. `graph_status`, `graph_control` (including
`approve`/`reject`) and `graph_wait` are scoped strictly to graphs declared by
that worker's own session; parent and sibling graphs remain inaccessible, and
`graph_audit` stays forbidden. After calling `graph_declare`, a delegating DSH
worker must call `graph_wait` in the same turn so it stays active until the
sub-graph reaches `complete`, `stopped` or `attention` (ending the turn would
dispose the worker run). Cancelling, timing out, failing or retrying a parent
attempt cascades cancellation to still-active child graphs declared by that
worker session (preserving already-completed child graphs), replays unconfirmed
cancellations across retries and restarts, and revokes further child-graph
delegation for that attempt.

On DSH the worker inherits the parent's agent preset, including its persona.
Its attempt handoff identifies the assigned node, permitted outcomes and
credential. Use that credential only with `graph_submit_outcome` for the
assigned attempt. Stop once the host accepts the submission. If it rejects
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
not authorization. DSH supports discovery and code invocation. Pi and OpenCode 2
support native discovery but reject code invocation; OpenCode 1 rejects explicit
presentation configuration. Codex supports native presentation only and refuses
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
to `false` to omit accepted data. Node prompts are omitted. Only the session that declared the graph may wait; leaf workers and workers on hosts without nested delegation are refused.
This wait tool is registered on DSH, Codex and Antigravity; other hosts retain their notification workflow.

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

## Role teams (DSH)

Teams use exact top-level role IDs, not another role's children. The host needs
resumable agents, durable sessions, execution guards and prompt contributions;
team tools register only when these capabilities are present. No `open_roles`
allowlist is required.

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
execution on OpenCode, Pi, Codex and Antigravity is not implemented by this integration.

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
on how long a role may execute. Restart DSH with the updated build to load this
behavior; no timeout setting or heartbeat configuration is required.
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

### Concurrency and failure isolation

`run.concurrency` (default `1`, range 1–8) is the number of trials
(`case × repetition`) processed at once. It is not a role-level or provider
limit: one `bench run` measures one `target.role`, teammates are dispatched
inside a trial, and each trial's graph, team and subagent activity keeps its own
concurrency. There is no global cap, provider rate limit, judge limit or retry;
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

### Judge roles

The LLM judge can run a real rolebox role. Set `judge.role` to a suite-relative
role directory such as `./roles/judge`, or to an already declared role id such
as `reviewer`; list additional selectable roles under `judge.roles`. Override
the default for one assertion with
`{"kind":"llm_judge","rubric":"...","role":"strict-judge"}`. A reference
containing `/` is a directory resolved like `target.role` (inside the suite, no
symlink escape, no `.rolebox` segment); any other reference must already be
declared by `target.role`, `target.teammates` or the same `judge` block. Two
different directories claiming one id is an error, an unknown id fails at load
with the valid ids, and an id never creates a role.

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
unpatched. Select with `target.preset`, `judge.preset` (suite default) and
`judge.presets` (extra selectable ids); override the judge default for one
assertion with `{"kind":"llm_judge","rubric":"...","preset":"focused"}`.
Unknown, duplicate or conflicting ids fail at load, and so does a patch that
matches no declared entry; there is no fallback to the default preset, to no
preset or to an unpatched definition.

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
role and its teammates may never act as the simulated user, so a `role`
reference that resolves to either is a load error; the simulator must stay
independent of the role under test. The child verifies its route, the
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
