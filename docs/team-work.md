# Role teams

A team connects complementary top-level roles in separate, persistent sessions. For example, an Android lead can invite a designer to produce a layout specification, implement that specification, and ask the designer to review the result. Each member keeps its own role prompt, model, skills, and tools.

Team execution is supported on DSH and Pi. OpenCode, Codex and Antigravity execution support is deferred; role discovery and private-child boundaries apply across hosts.

When a DSH conversation creates a team, its active agent preset is saved with
the team. A teammate invited from a Workbench conversation starts with
Workbench on its first wake, even when the host default is Standard.

DSH registers team tools only when its resumable agent registry and agent loop, durable session persistence and flush, execution guard, and role system-prompt contributions are available. A saved session record alone does not count as an executable member. Recovery starts after tool and prompt registration completes, so a resumed peer receives the full collaboration interface on its first turn.

Pi registers the shared team runtime in its top-level Pi process and runs managed peers as Pi child processes with durable native session files. The parent process owns reconciliation and delivery, forwards canonical Pi `session.idle`/`session.status`/`session.error`/`session.deleted` events, and restores existing workspace team state after tool and prompt registration. Team tools are hidden in graph workers and ordinary spawned children; team member child processes expose only the member-safe `team_list_roles`, `team_send_event` and `team_status` tools against the shared store and never start a second delivery loop. On Pi, team lifecycle operations remain in the creator's top-level session, there is no agent-preset registry, and peer events addressed to the interactive creator wake it through the Pi host message API with the exact team delivery marker; its transcript is read from host session entries or the native session file to acknowledge a final assistant turn after the marker, and events accumulate without another wake while the creator is busy.

## Discovery and boundaries

All successfully resolved top-level roles are discoverable through the system prompt and, on DSH and Pi, `team_list_roles`. The legacy `open`, `exports`, and `open_roles` configuration fields remain parseable but no longer control discovery or expose children.

A team accepts only exact top-level role IDs. Another role's private children are absent from the team catalog and cannot join. Role-aware asset discovery and graph target validation also preserve this boundary. A role can still use its own private children through the existing graph workflow.

Role assets are scoped to the caller's owning role tree, including root workflow skills whose bodies may name private children. DSH's global native skill catalog excludes roles with children because that provider API has no caller identity. Their root and child skills remain available through `load_role_skill`; graph workers use the same role-scoped loader and original resource paths. Top-level role IDs and descriptions remain available through team discovery.

Host calls to `graph_status` and `graph_audit` expose only graphs owned by the calling session, including after that same session is restored. Filtering applies before graph decoding, rendering, and export, so another member's private nodes and unreadable-record diagnostics stay out of the results. Unattributed administrative queries retain the store-wide view.

DSH's `session_*` tools list, search, read, inspect, diff, and fork only the calling session. Creator, peer, and graph-child relationships do not grant transcript access. A role reads its internal graph results through its own `graph_status`; administrative session APIs retain their unrestricted view.

The creator's host session owns membership changes and team deletion, while any active member can resume a paused team. Each peer is bound to a dedicated host session and a role ID; event senders are derived from that binding. Knowing a team or member ID does not authorize publishing. Managed peers contribute within their existing team and cannot create another team to reset the execution budget.

Graph workers cannot invoke team tools, including through a declared tool grant, a tool alias, or the discovery/code tool interface. A team member can use its role's authorized graph workflow for internal work, but graph workers do not acquire the peer's team identity.

## Tools

| Tool | Purpose |
| --- | --- |
| `team_list_roles` | Read top-level role IDs and descriptions. |
| `team_create(name, goal, max_turns?)` | Create a team with the current role/session as creator. Returns a compact receipt with the team and member identities, status and turn budget; the goal is stored and readable through `team_status`. |
| `team_add(team_id, role_id)` | Creator records a peer as a member. Adding does not start a turn: the peer starts when the first event addressed to it wakes it, and that delivery already carries the goal, roster and tasks. A role with no usable provider/model is refused (set `model` in its `role.yaml` or configure a host default model). |
| `team_send_event(team_id, kind, content, task_id?, recipient?, wake?)` | Publish a message, offer/claim/complete/release a task. A `task_offer` wakes every member by default; `wake: false` records the offer without waking anyone, and `recipient` narrows the wake to one member. A claim never wakes. Returns a compact receipt with the event id, sequence, type, sender, resolved recipient, task id, timestamp and effective wake flag without echoing the content; the event body is stored and readable through `team_status`. |
| `team_status(team_id?, after_seq?, limit?, include_deleted?)` | Read your teams or one team's roster, tasks, errors, and ordered events. Event reads are paginated: default page size 50 after `after_seq`, `limit` accepts 1–500, and the single-team answer includes `eventsTotal`, `remainingEvents`, `hasMore` and `nextAfterSeq` (pass `nextAfterSeq` as `after_seq` for the next page). Closed teams are hidden from the list unless `include_deleted` is set; reading one by `team_id` always works and reports `budgetExhausted` once the team has spent its turn budget. |
| `team_remove(team_id, member_id)` | Creator cancels a peer, broadcasts departure, and releases its claims. Cancelling the peer's turn is part of the removal and is not recorded as a member failure. The remaining team stays paused until resumed. |
| `team_delete(team_id)` | Creator cancels managed work and closes the team; history remains inspectable. |
| `team_resume(team_id)` | Any active member resumes a paused team after inspecting the error and existing work; disconnected members are restored in their original sessions, confirmed running deliveries (including the caller's own turn) are preserved, and failed or discarded reservations are released. The tool reports any member errors it cleared, so an unresolved failure stays visible. This does not replenish the turn budget. |

Event pagination applies to the durable stream without discarding anything:
reading `team_status` does not acknowledge or consume pending events, and large
streams are read page by page with `nextAfterSeq`.

`recipient` may identify a member or its role. It chooses which peer wakes; it is not a private channel. The creator is itself a member and appears first in the roster, so an event addressed to its own sender is refused before any task or event is recorded — omit `recipient` to wake every other member, or name the peer that should receive the event. All team events are readable by every member. `wake: false` leaves an event in the stream for the next delivery without starting a turn, so work can be queued now and picked up later. A successful receipt records the event; it does not mean a peer has started or finished a turn.

Example protocol, with IDs replaced by actual tool results:

```text
Android lead:
  team_create(name="Screen refresh", goal="Improve the screen's design and implementation")
  team_add(team_id="<team-id>", role_id="best-designer")
  team_send_event(team_id="<team-id>", kind="task_offer",
                  task_id="design", content="Specify layout, typography, spacing and interaction states")

Designer:
  team_send_event(team_id="<team-id>", kind="task_claim", task_id="design",
                  content="I will prepare the visual specification")
  ...read the current screen and write the specification...
  team_send_event(team_id="<team-id>", kind="task_complete", task_id="design",
                  content="Specification is available in the agreed project artifact")

Android lead:
  ...offer and claim an implementation task; implement and verify...
  team_send_event(team_id="<team-id>", kind="message", recipient="best-designer",
                  content="Implementation is ready for visual review")
```

A successful `task_claim` is required before acting on shared work. Claims are serialized by a database transaction, so concurrent claimers receive one winner. A claim lasts 30 minutes and can be renewed by its owner. Expired claims are offered again once their owner has no in-flight team delivery; removing a member also releases its unfinished claims. Only the current owner can complete or release a claim.

## Event delivery and continued work

The runtime is a durable local coordinator. It provides an ordered shared stream with a cursor per member, rather than relying on ephemeral callbacks or network-wide consensus. This fits small teams sharing one workspace.

Every membership change and completed team turn enters the stream. A managed member's turn, or an unmanaged member's turn that follows a delivery, is a team turn; the creator's ordinary turns in its own session are neither and leave no `turn_completed` trace. A completed turn is identified by the host's terminal record and recorded once. Its notice contains completion status, not the member's private final transcript; publishing through `team_send_event` is the only path by which an answer reaches the team. When a managed member finishes a delivered turn without publishing a message, the runtime appends a `member_silent` notice addressed to the creator: the answer stays private, and the creator can ask the member to publish it with `team_send_event`. Membership notices and `turn_completed` are passive: they are included in the next delivery and remain available in `team_status`, but do not generate another turn by themselves. The `member_silent` notice does wake the creator, since it exists to surface an answer that was never published. Messages and task offers/completions/releases are actionable and wake the relevant peers. An agent does not wake itself for its own event.

Busy members accumulate events. Once idle, a member receives one batch through a fixed sequence number. The reservation is committed before any host prompt. The cursor advances only after a confirmed successful final turn following that delivery's unique marker in the transcript. An unrelated user turn cannot acknowledge a pending delivery.

Membership and lifecycle operations (`team_remove`, `team_delete`,
`team_resume`) serialize through a durable control record. While one awaits host
calls, the reconciler and session failure events leave members, deliveries and
turn counters untouched; pending work is reconciled after the control operation
finishes.

Each team allows at most eight members and two in-flight deliveries. Each host session also has a durable lease across teams, preventing two coordinators from prompting the same session concurrently. The default autonomous turn budget is 40, configurable to 1–100 when creating the team. A member turn has no wall-clock execution limit: the scheduler checks live host activity and session ownership instead of treating a quiet, unfinished turn as stalled. A failed turn does not spend that budget: the team pauses with the host's actual error, the member's cursor is kept, and `team_resume` replays the pending events. User-published events and new invitations stop after 5,000 stream entries; lifecycle cleanup remains possible.

These limits bound automatic cooperation. They do not measure tokens or monetary cost, and claims coordinate work rather than provide a filesystem sandbox. Members should publish artifact references and review findings, and avoid overlapping edits until ownership is agreed.

## Persistence and recovery

```text
.rolebox/
  team/
    scheduler.sqlite             # cross-team session delivery leases
    <team-id>/team.sqlite         # versioned state, events, cursors, claims, reservations
  team-sessions/
    <session-id>.json             # DSH peer identity, role, workspace, and model options
    leases.sqlite                # exclusive ownership of live DSH peer sessions
  pi-team-sessions/
    <session-id>.json             # Pi peer identity, role, and workspace
    leases.sqlite                # exclusive ownership of live Pi peer sessions
  pi-sessions/
    native/<session-id>.jsonl     # durable Pi host transcript for a team peer
    <session-id>.jsonl            # retained rolebox sidecar transcript
```

Each physical workspace has its own team store. DSH resolves the caller's role and working directory from its host session, and restores stores for the current workspace and loaded sessions. Pi keys one runtime per realpath workspace from the tool session directory, restores existing workspace team state at boot, and uses the Pi process workspace for member child spawning; its peer descriptors and leases live under `.rolebox/pi-team-sessions` and peer transcripts under `.rolebox/pi-sessions`. Peer sessions retain their original role configuration across restarts; the role's model is re-resolved on every resume, so a repaired `role.yaml` reaches an existing member instead of being pinned to its creation-time options. An idle resident peer applies the updated model to its next turn while preserving its session and pending input. Removing or deleting a member releases its session record and lease, so the same role can join again as a fresh peer. On Pi, `forget` removes the descriptor and lease and drops the owned process handle while retaining the transcript files under `.rolebox/pi-sessions`. When another host owns the peer, its record remains until that host releases it; cleanup is retried automatically, including after the owning host exits. If a live peer's role is changed manually, the runtime stops reconciling that session: its turn end is not recorded as a team turn, the team pauses, and the member reports that its assigned role must be restored before the team resumes. Plugin shutdown stops new calls and event delivery immediately, then waits for owned peer handles to close.

On Pi the creator's top-level process exposes the complete team surface; team member child processes expose only `team_list_roles`, `team_send_event` and `team_status`, so lifecycle operations (`team_create`, `team_add`, `team_remove`, `team_delete`, `team_resume`) must be called from the creator session. Pi has no agent-preset registry, so `team_create` stores no `agentPreset` and peers use their own role model resolved through the Pi model registry/host default. Peer events addressed to the interactive creator wake the tracked top-level Pi session through the host message API (`sendMessage` with the `triggerTurn` option derived from `noReply`, or `sendUserMessage` when a turn may be triggered): the injected message contains the exact `[rolebox-team <delivery>]` marker, and the runtime reads the creator transcript from host session entries (falling back to the native session file) so only a final assistant turn after the marker acknowledges the delivery. Creator busy/idle is tracked from Pi session and agent events: `agent_start` and conversation/tool activity mark it busy, and Pi's extension `agent_end` (which has no `willRetry` and fires before auto-retry backoff or post-run compaction) does not clear busy unless the host context reports idle; `agent_settled` or `session_shutdown` settles it, so events accumulate through retries and compaction without a second wake or premature reconciliation. Before every interactive wake the tracked active role is checked against the member's role just like a managed peer: a role change refuses the prompt, pauses the team and retains the cursor. Pi's `sendMessage`/`sendUserMessage` return void and expose failures asynchronously, so injection acceptance is confirmed from matching host lifecycle/message events or session entries within a bounded window; an unconfirmed or failed injection never reports success or optimistically marks the session busy, and the team pauses with the cursor retained. The tracked interactive session must match the tool session id, and child, team-member and graph-worker Pi processes are not tracked as interactive creator sessions. A Pi team member's activity is derived from its live child process and persisted transcript; an unfinished turn is interrupted and pauses the team until an explicit `team_resume`. Resume requires the peer's descriptor, matched assigned role and native Pi session file; a changed role, unusable model or another live host's lease keeps the team paused.

Team state is committed synchronously in SQLite transactions. A new team is built in a reserved staging directory and atomically published after commit. Every update rereads committed state under a write transaction; another process cannot overwrite it with an old in-memory snapshot. Unreadable/corrupt/unknown-version or symlinked team records are skipped from team listings with a throttled warning (so one bad record does not disable the team feature), while addressing such a record explicitly by id still returns the precise error.

On restart the runtime reconstructs membership, task ownership, pending deliveries, and consumption positions. The DSH adapter reads durable session history before deciding whether to recreate a live agent for the same session; the Pi adapter reads its descriptor, retained sidecar and native Pi session transcript before restoring a member child process. Reading history does not start a turn. A confirmed completed delivery is acknowledged without another execution. An interrupted or ambiguous delivery pauses the team and keeps its cursor, so work is not silently discarded.

After inspecting the session and existing artifacts, an active member uses `team_resume`. Confirmed running deliveries continue, including the caller's own turn; where an old managed delivery might still be active, cancellation must be confirmed before it can be replayed. Removing, deleting, and resuming a team hold a persistent lifecycle lock; a concurrent operation cannot reopen work during cancellation.

Delivery is **at least once after explicit recovery**, not exactly once execution of external effects. A process can stop after an edit or tool call but before its final turn is persisted. Members must inspect task state and artifacts before repeating work. The team protocol does not treat free-form text as proof that a task completed: task completion is an explicit event from its current claimant.

## Verification

The focused test slices cover transaction rollback, two-process contention, atomic team publication, restart recovery, exclusive task claims, cross-team session leases, lifecycle races, marker-based acknowledgements, passive-notice loop prevention, silent-answer notices, quiet task offers, role visibility, and the DSH and Pi lifecycle integrations. Entry tests use host doubles to verify workspace routing, role configuration, startup ordering, worker rejection, and asynchronous shutdown. Adapter tests exercise the installed DSH Session, AgentRegistry, and AgentLoop implementations for creation, resumed sessions, input delivery, and terminal records; Pi tests use scripted fake child processes, session doubles and fake host contexts to pin spawn identity/role seeding, member tool isolation, shared-store messaging, member authorization, lifecycle recovery, interactive creator auto-wake with marker acknowledgement, busy gating, host-failure pause, and external-prompt session/role/model safeguards without calling a live model.

Run the separate live acceptance scenario with:

```sh
node --import tsx scripts/team-smoke/dsh.ts
```

The runner requires an installed DSH CLI, a configured default model using a supported API-key or pi-ai adapter, and installed `typescript-engineer` and `ai-designer` roles. It mounts the real DSH agent loop, model adapter, JSONL persistence, and workspace sandbox from the same host installation. It copies both role trees into a fresh local directory and changes only those copies' model routes to the configured host model. Installed role configuration is untouched.

The real models create a team, claim design and implementation tasks, produce a TypeScript status card, and review the result. After the designer's claim has committed and the session has flushed, the controller kills the host with `SIGKILL`, starts a new process, and requires the model to inspect and resume the same team. It verifies durable session identity, task ownership, event-triggered continuation, completed-delivery deduplication, role prompts, own-child graph execution, and peer isolation. The generated code must pass a fixed acceptance test whose original bytes are checked before and after execution. A final quiet interval checks for unwanted notification loops.

The runner prints the final `report.json` location. Session transcripts, role copies, and raw host diagnostics remain local in that directory and may contain private configuration or model output; do not publish them. Model requests and subprocess lifetimes are bounded. The scenario tests collaboration and recovery, rather than making a general claim about visual design quality or exactly-once external effects.

After a successful run has exited, optionally reopen its persisted sessions for an isolation audit without model calls:

```sh
node --import tsx scripts/team-smoke/audit.ts --root /path/to/completed-run
```

The audit restores both roles and invokes the registered graph and session tools. Positive controls require each member to read its own transcript and the creator to inspect its private graph; peer queries must conceal that graph and refuse foreign session reads, searches, inspection, diffs, and forks. It also checks that the shared team stream contains no private child role IDs and that probes leave team state and transcripts unchanged. Any attempted model request fails the audit. The shareable `isolation-report.json` contains only check names, counts, and pass/fail status; raw tool results stay in the local `audit-private.log`.
