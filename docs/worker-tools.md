# Worker tools

DSH Standard and Workbench expose authorized tools on demand in both the coordinator
and graph workers. Set `tool_preload` in each role's YAML for its frequent
tools. Other presets and hosts expose native worker schemas by default.
Choose the available task tools that fit the operation.
DSH profiles with a custom tool executor or registry keep their own main
session interface. Standard and Workbench graph workers require the native backend.
Use the host's native command and file tools for shell commands, edits, builds
and tests. Their normal permissions, approval checks and session environment apply. Use `load_role_skill` for role
skills and `load_reference({ name })` for full reference documents.
`reference_search` finds relevant passages. Read resource files directly only
when the corresponding loader is unavailable.

Codex managed graph workers use native task tools and a restricted rolebox dynamic
face; their plugin/MCP catalog is disabled. See [Host support](#host-support) for
that adapter's boundary.

Main agents and workers can load references by exact name within the same role
visibility as `load_role_skill`. This includes role references, skill references
and visible nested sub-agent resources. The loader returns full content and its
resolved path; missing-name responses list only visible resources. Deeper
sub-agent resources take precedence over their ancestors when names collide.

There is no node-level task-tool restriction. Older declarations may still carry
`tools` lists, including `tools: []`; those lists are accepted as legacy metadata
and do not restrict, grant or register tools. Host permissions, role policy,
host availability and approval checks still apply.

Graph control, team orchestration, recursive dispatch, task retry and session-fork
tools remain unavailable, including rolebox collision aliases. The worker submits
its own outcome through its dedicated `graph_submit_outcome` entry point.

On DSH Standard and Workbench, the declaring session's preset supplies the
scoped catalog. The resolved role named by the graph node's `agent` supplies
its `tools` rules. The coordinating role's own calls honor its own rules, even
if its host schema lists a denied tool. For instance, it can deny itself
`bash` and dispatch an executor that permits `bash`. The executor still needs
the tool registered in scope and the host's approval and sandbox permissions.
A top-level role's direct child inherits its `tools` map when it omits the field.
An explicit map replaces the whole inherited map. Unmatched tools are allowed.
See the [coordinator, executor and read-only reviewer example](../skills/rolebox-config/references/orchestration.md#worker-tool-presentation).

On DSH, registered `lsp_*` tools are task tools, including
`lsp_format_document`, `lsp_format_range` and `lsp_execute_code_action`, which can
write files directly. There is no separate default LSP write gate. To exclude
these from workers, set each tool to `false` in the node role's `tools`
map before dispatch:

```yaml
tools:
  lsp_format_document: false
  lsp_format_range: false
  lsp_execute_code_action: false
```

The inheritance filter matches canonical names for `rb_` collision aliases as
well. A node's legacy `tools` list or a discovery/code presentation cannot grant
tools excluded by this policy. See the [LSP runtime guide](../skills/rolebox-config/references/runtime.md#lsp)
for server setup and workspace cleanup.

## Optional tool presentation

```json
{
  "version": 3,
  "name": "document-research",
  "nodes": [{
    "id": "research",
    "agent": "researcher",
    "prompt": "Find the project documentation and report the relevant evidence.",
    "outcomes": [{ "id": "done" }]
  }],
  "edges": []
}
```

Use the actual registered tool names from your host. Connect any MCP server or
custom tool through the host first. Inheritance does not install integrations,
supply credentials or override a denied permission. An installed parent-catalog
resolver that cannot read authorization yields no inherited task tools. An
unreadable worker binding likewise provides no inherited task tools.

`toolPresentation` accepts the following modes:

| Mode | Initial model view | Additional capabilities |
| --- | --- | --- |
| `native` | The worker baseline and granted native tools | Direct host tool calls |
| `discover` | The baseline, preloaded tools and `graph_worker_tools` | Search/list the authorized catalog; describe a tool to load its schema |
| `code` | The baseline, preloaded tools, `graph_worker_tools` and `graph_worker_code` | Inspect schemas and compose authorized calls in JavaScript |

`preload` contains at most 32 exact task-tool names. The host checks availability
and the worker's authorization before use. It only affects visibility in an
explicitly selected discovery or code presentation.

DSH Standard and Workbench use `discover` and the target role's `tool_preload` for every
graph node, even when its declaration contains an explicit mode. Omit
`toolPresentation` when authoring a graph for either preset. Elsewhere, omitting
presentation uses `native`, so a worker can immediately call any
available authorized tool without first discovering or describing it. Select
`discover` or `code` explicitly for workloads that benefit from a smaller initial
schema set. Code invocation is available only on hosts that support it.

Explicit presentation settings are part of the compiled plan revision and are
restored after a restart. The host checks authorization again. Pi retains `bash`
and `graph_submit_outcome` as worker entry points. OpenCode v2 retains `shell`
(the v2 model-facing shell tool), `graph_submit_outcome` and the host's Code Mode
`execute` envelope (which carries plugin tools including `graph_submit_outcome`
and `graph_worker_tools`) as worker entry points; in `discover` mode those
baseline entry points stay callable while other native tools (`read`, `write`,
`edit`, `glob`, `grep`, …) stay hidden until described through
`graph_worker_tools` and activated for the next turn. In Pi's
`code` mode the granted native and proxy tools stay active and callable through
`ctx.executeTool` while `prepareLoadout` hides their declarations from the
model; `graph_worker_tools`, `graph_worker_code`, `graph_submit_outcome` and
granted delegation graph tools stay declared. DSH keeps
`graph_submit_outcome` alongside native tools permitted for the node's role,
including `bash` when registered and allowed.

## Discovery and invocation

`graph_worker_tools` lists or searches names, descriptions and sources. Results
are paginated and omit full schemas until a tool is described. A describe call
in discovery mode activates that tool where the host supports native activation.
In DSH Standard and Workbench, the directory exposes `list`, `search` and
`describe`. Call preloaded tools directly. After describing another tool, call
its native entry on the next step. Each execution appears under the tool's own
name in the trace. Other DSH presets with explicit discovery also support a
directory `call` action through the host's execution pipeline. Pi supports the
`call` action in discovery and code modes: the broker invokes the target
through the per-call Pi `ctx.executeTool` pipeline, so validation, `tool_call`
and `tool_result` hooks, permissions and nested-call semantics apply. A
discovery `call` activates the granted direct target for the call.

Only registered task tools authorized for the worker appear in the catalog. Listing by source or paging through the catalog provides a fallback when a text search has
no matches. Calls recheck registration and authorization; discovery never changes
the grant. Ambiguous duplicate names are omitted rather than routed arbitrarily.
Source filtering is available when the adapter has source metadata. dsh does
not expose a reliable provider/source field, so its tools are searched by name
and description; use the registered namespace in the query instead of guessing
a provider identifier.

## Host support

| Host | Native | Discovery | Code invocation |
| --- | --- | --- | --- |
| dsh | Registered built-in, custom and MCP tools | Native schema activation in Standard and Workbench. Other presets with explicit discovery also support broker invocation. | Granted host tools through the host registry in presets that allow code mode |
| Pi | Tools actually loaded in the worker process | Native schema activation and broker `call` through `ctx.executeTool` | Granted host/native/proxy tools through `ctx.executeTool`; granted tools stay callable while hidden from model declarations via `prepareLoadout` |
| OpenCode v2 | Tools in the worker's actual session context; `shell` and the Code Mode `execute` envelope stay callable as discover baseline | Native schema activation (described tools activate for the next turn) | Explicitly unsupported |
| Codex | Native Codex task tools plus scoped rolebox resource reads and outcome submission in managed graph workers | Explicitly unsupported | Explicitly unsupported |

Pi exposes `ctx.executeTool` on its tool execution context (Pi 1.9), so both
`graph_worker_tools(action: "call")` and `graph_worker_code` broker granted
tools through Pi's normal validation, `tool_call`/`tool_result` hooks,
permissions and nested-call semantics, mapping Pi's never-reject `isError`
outcomes into failed worker results. A Pi host that does not expose
`ctx.executeTool` (or the `exposure`/`prepareLoadout` controls used for code
mode) reports broker unavailability or lacks the hidden-declaration view;
native calls still use the host's tool pipeline. OpenCode does not provide an
extension API for invoking tools through the complete native execution
pipeline, including other plugins' permission hooks; its adapters reject code
mode before starting the worker and reject broker call operations.
OpenCode v2 reads its catalog from the tools assembled for the worker's model
request, so custom and MCP tools are checked before the first model call and
the discovery catalog updates with subsequent turns. Plugin tools are exposed
through the Code Mode `execute` envelope rather than as direct keys of that
request tool map; the discover filter keeps `execute` and `shell` and hides the
other native tools until their describe call activates them.
Codex owns only the graph workers it creates through its app-server adapter. It
supports native presentation for those workers and rejects `discover` and `code`
before launch. Native Codex tools perform task/file/shell operations inside the
inherited sandbox. The outer-process dynamic face contains only
`graph_submit_outcome` and allowed role-scoped resource readers; it does not forward
mutating rolebox tools or the parent's MCP/plugin catalog. Plugins, MCP servers and
recursive native agents are disabled in these managed workers. These settings do
not reconfigure arbitrary native Codex subagents. See [Codex](codex.md) for launch
requirements and result collection.

Adapters invoke tools as the original worker through the host's available
execution boundary. Host permissions, approval handling and cancellation still
apply. A host that cannot execute a requested tool through that boundary reports
the limitation explicitly; a declared name is not evidence of host support.

## JavaScript composition

The `graph_worker_code` source is an async JavaScript function body:

```javascript
const matches = await tools.call("docs_search", { query: "project setup" });
emit(matches);
return { checked: true };
```

Inspect the tool's schema and return format before writing a workflow. The code
environment supports `tools.list`, `tools.describe`, `tools.call(name, args)` and
`tools.<registered_name>(args)`. Use `emit(value)` to return selected results,
including rich tool results. Intermediate values stay inside the execution
environment unless returned or emitted. Completion remains a separate
`graph_submit_outcome` call; scripts cannot call graph control or completion tools.

Each script runs in a disposable child process with a restricted VM environment
and limits on duration, calls and data volume. Cancellation or timeout terminates
the process and signals in-flight host calls, allowing up to one second for them
to settle. An error reports `pendingCalls` if a tool ignores cancellation and is
still running after that grace period. Returning before awaiting all host calls
also fails and cancels those calls. Execution does not roll back side effects.
This runtime is not an OS security boundary. Workspace commands continue to use
the host's native command tool and sandbox policy.

The broker preserves tool result structure, including errors and rich content.
Adapters translate rich results into their host's attachment/content format.
Transport-specific failures are surfaced instead of reported as successful calls.

## Validate a configuration

Keep task capability coverage separate from tool-presentation quality. A task
that needs an external integration cannot fairly compare against a baseline
that lacks that integration. Compare native, discovery and code modes with the
same authorized catalogs and fixtures, then measure task success, total tokens, elapsed time,
tool-selection errors and argument retries for each model and workload.

Regression coverage lives under `tests/graph/worker-tool-presentation.test.ts`,
`tests/platform/worker-tools/`, and the host adapters' scoped test files. Run
those slices with `npm test -- tests/graph/worker-tool-inheritance.test.ts tests/graph/worker-tool-presentation.test.ts tests/platform/worker-tools/`, followed by `npm run typecheck`.
