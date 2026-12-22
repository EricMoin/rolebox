# Roles

## A working role

Create `<role-root>/reviewer/role.yaml`:

```yaml
name: Reviewer
description: Reviews changes for correctness and missing verification.
model: example-provider/model-name
mode: primary
temperature: 0.2
prompt: |
  Review the requested change. Explain actionable defects with evidence.
skills:
  - review-checklist
memory:
  inject: true
  max_inject: 10
  min_relevance: medium
  scope: both
```

Create the declared skill before loading this role; see [Assets](assets.md).
The directory `reviewer` is the ID. A role ID must be a single safe path
component: non-empty, at most 200 characters, trimmed, starting with a letter or
digit and containing only letters, digits, `.`, `_` and `-`; it cannot be `.` or
`..` and cannot contain path separators, whitespace, control characters or the
reserved `--` separator. A role directory whose `role.yaml` resolves (including
through symlinks) outside the rolebox discovery root is warned about and
skipped. Give each role a non-empty `name`, a useful `description` and either
`prompt` or `prompt_file`. `prompt_file` is relative to the role directory and
must resolve inside it, including symlink targets; escapes are warned about and
the role is skipped. Use one prompt source to avoid ambiguity. Cyclic YAML
aliases or excessive nesting (depth limit 64) warn about and skip the affected
role instead of overflowing the stack.

Rolebox adds a temporary-file instruction to every role and subagent prompt:
put agent-created temporary files under the current project's `.rolebox/`
directory, organized into subdirectories by purpose, for example
`.rolebox/scripts/`, `.rolebox/drafts/` and `.rolebox/outputs/`. Create the
required subdirectory before writing; do not use `/tmp` or other system temporary
directories. This is prompt guidance, not filesystem
enforcement or a change to tools' internal temporary directories. It requires no
role field. After updating rolebox, reload/restart the host; for Codex, sync and
refresh the plugin as described in [Configuration and hosts](configuration.md)
before restarting to refresh generated native-agent instructions. Host
conversations without a rolebox role do not receive this instruction.

## Role fields

| Field | Meaning |
| --- | --- |
| `name`, `description` | Display name and discovery description |
| `prompt` / `prompt_file` | Inline instructions / path to instruction file |
| `version` | Optional role version string |
| `model` | Canonical provider/model string, alias, or inherited host default when absent |
| `mode` | `primary` (default), `subagent` or `all` |
| `color`, `variant` | Host-dependent display/model metadata |
| `temperature`, `top_p` | Model sampling settings: finite `temperature` in inclusive `[0, 2]` and finite `top_p` in inclusive `[0, 1]`; invalid or out-of-range values warn and are omitted |
| `skills`, `opencode_skills` | Role-local and harness-global skill names; each entry must be a single safe path component (see [Assets](assets.md)) |
| `functions`, `disable_functions` | Add to default functions / remove named functions |
| `auto_activate`, `locked` | Automatically activate listed functions / prevent their deactivation |
| `references` | Map of reference names to paths or `{ path, description }` |
| `permission`, `tools` | Role tool policy, subject to host enforcement |
| `tool_preload` | Tools to show on the first DSH Standard or Workbench request |
| `memory` | Summary injection plus DSH/Pi recall and session-focus settings |
| `subagents` | Inline child definitions; directories also work |
| `dispatch` | Dispatch timeouts, request/session token-cost limits and budget sampling interval |
| `hooks`, `copilot` | Lifecycle hooks and composer draft suggestions (`copilot.draft`; the removed turn-end `enabled`/`rules`/`llm` keys are ignored with a warning) |
| `notifications` | Per-role notification config; same schema and defaults as the global notification file |
| `extensions` | Extension module lists for conditions, recovery strategies/patterns, notification channels/events and observe events |
| `graph` | Legacy selector only; see [Orchestration](orchestration.md) for effective graph configuration |

Sampling validation is strict for roles and for inline, nested and file-based
subagents: `temperature` must be a finite number in `[0, 2]` and `top_p` a finite
number in `[0, 1]`. `NaN`, `Infinity`, booleans, strings and out-of-range values
are warned about and omitted rather than coerced, so the host/provider default
applies. Dispatch numeric fields follow a separate finite-positive rule in
[Orchestration](orchestration.md#direct-dispatch-settings).

`open`, `exports` and `open_roles` are accepted legacy fields with no discovery
effect. All resolved top-level roles are discoverable; children stay private to
their owning role tree. Do not use those fields to publish a child.

The YAML loader retains and validates `notifications` and `extensions`.
`notifications` is parsed with the same schema and defaults as the global
notification file; invalid values warn and fall back to defaults, and a
non-object block is ignored with a warning. `extensions` accepts scope lists
(`conditions`, `recovery_strategies`, `recovery_patterns`,
`notification_channels`, `notification_events`, `observe_events`); each entry
needs a non-empty `name` (`kind` for `notification_channels`) and `module`, and
invalid entries or unknown scopes are warned about and skipped without dropping
the role. See [Runtime features](runtime.md) for which hosts apply role
notifications and extensions.

Other YAML fields are validated at load time for top-level roles and for
inline, nested and file-based subagents; malformed values warn and are skipped
(array fields filter invalid entries):

- `description` must be a string (a non-string becomes an empty description with
  a warning).
- `functions`, `disable_functions` and `auto_activate` must be arrays of safe
  function-name components: a letter/digit start followed by letters, digits,
  `.`, `_` or `-`, at most 200 characters, with no path separators, `..`,
  whitespace, control characters or NUL.
- `permission` must be an object; `allow` and `deny`, when present, must be
  non-empty string arrays.
- `references` must be a mapping of name to a non-empty path string or
  `{ path, description }`, with paths staying inside the role directory
  (lexically and through symlink resolution); malformed entries are skipped.
- `hooks` must be an object; `hooks.builtin` is a boolean map, `hooks.custom`
  entries need non-empty `name`, `module` and a string `events` array, and
  `hooks.recovery` must be an object. Invalid custom entries or optional fields
  are skipped with a warning.
- `copilot` must be an object, and `copilot.draft` when present must be an
  object.
- Legacy `exports` and `open_roles` entries are validated as safe role IDs.

Invalid skill names, malformed references and these invalid entries are warned
about and ignored rather than used for lookup or sync; valid configurations
produce no warnings. Validate a role directory or installed roles with
`rolebox doctor --path <role-dir>` (or `rolebox doctor [role]`), which reports
schema, permission/tool, reference, function/subagent and model-resolution
findings, and inspect effective resolved configuration with `rolebox info <role>`.
See [Assets](assets.md).

`{env:VARIABLE_NAME}` is substituted in string values at load time, including
prompt files. Missing variables stay as placeholders. Keep credentials in the
environment or host credential store; do not print resolved secrets.

Model strings split at the first `/`: `example-provider/family/model-name`
keeps `family/model-name` as the model ID. Rolebox aliases map IDs; actual provider
registration and authentication belong to the harness.

`rolebox config <role>` is the supported CLI way to change a role/model file: it
validates the identifier (trimmed, non-empty, no newlines/control characters,
maximum 500 characters) and writes the top-level `model` field safely — a simple
`model:` line is replaced in place preserving other lines/comments, special YAML
structures fall back to a semantic YAML rewrite, and invalid YAML or non-mapping
documents are refused without modifying the file. `--model` is the non-interactive
form; root-only updates use `--primary-only`. Apply-one-model-to-all subagents offers
"Keep current" only when every child already shares the same non-empty model and
that choice writes nothing.

## Tools and permissions

```yaml
permission:
  allow: [read, glob, grep]
  deny: [bash]
tools:
  bash: false
```

Replace these names with exact tools registered by the host. Host permissions,
approval handling, plugin feature gates and adapter support still apply. A YAML
entry does not create a tool or grant OS access. On OpenCode v2 the model-facing
shell tool and permission action is `shell`: rolebox maps `bash`
(case-insensitively, including `Bash`) to `shell` in both `permission` allow/deny
and `tools` maps, leaves `shell` as `shell`, and keeps other names literal.
Rolebox's v2 rules are appended after the host's original permission ruleset, so
the host catch-all allow and host asks still govern unmentioned tools while an
explicit role rule overrides the same action (last-match-wins); a role with no
`permission` or `tools` rules leaves the host ruleset untouched. Codex maps
supported feature denials to native-agent settings and enforces attributed-role
restrictions on rolebox MCP calls; arbitrary native per-tool policies remain
unsupported. See the mapping below.

In a DSH session with a resolved role, including a role-bound child outside a graph,
an explicit denial in `tools` blocks that role's own calls, even if the host still lists the tool. A graph
node uses the role selected by its `agent`. Host registration, scope, approvals
and sandbox limits still apply. See [Worker tool presentation](orchestration.md#worker-tool-presentation).

In a Pi session with an active top-level role, an explicit denial in `tools`
blocks that role's tool calls at execution, even if the host still lists the
tool. This covers Pi's built-in tools (`bash`, `read`, `write`, `edit`,
`grep`, `find`, `ls`, ...) through the host `tool_call` hook and
rolebox-registered tools through the tool interceptor; both share the same
evaluator. Pi recognizes registered names and common host aliases (`Bash`, `Read`,
`Write`, `Edit`, `Glob`, `Grep`, `ApplyPatch`, `ReadImage`, `WebFetch`,
`WebSearch`) with exact-over-longest-trailing-wildcard precedence, and fails
closed if the role policy cannot be resolved. A denied call returns a clear
reason and is injected as a correction for the next prompt. The base agent
without an active role is unrestricted; child subagent roles are skipped
(their spawned tool allowlist/worker grant governs them), and
computer-use/browse-use family seams keep their own per-role decisions.
Rolebox-registered tools invoked by a graph worker through the host worker
channel are checked against the known worker agent's `tools:` map in addition
to the worker grant; `graph_submit_outcome`, granted delegation graph tools and
the worker process's native Pi tools follow the worker grant/allowlist instead,
not the role `tools:` map (matching DSH's worker exemption). Pi graph workers
support native, discover and code presentation; code hides granted native/proxy
declarations via `prepareLoadout` while keeping them callable through the
per-call `ctx.executeTool` broker (requiring a Pi host with that extension API,
verified against Pi 1.9). A worker whose resolved role defines direct private
`subagents` and does not disable `graph_declare` receives downward delegation
tools (`graph_declare`, `graph_wait`, `graph_status`, `graph_control`) and a
direct-child prompt; the shared host boundary enforces direct-child targets,
own-graph scope, attempt credentials and `graph_audit` refusal, and leaf
workers cannot delegate. Pi role selection is per session (`/role`);
project `defaultRole` applies only to `new`/`startup` sessions with no saved
selection or seeded child role, and child/graph-worker processes keep their
assigned role. Clearing restores the session's pre-role base model, and model
switch failures warn without silently leaving the old model unexplained.

Durable Pi team tools follow the same role rules: `team_list_roles` works
without an active role, while `team_create`, `team_send_event` and the other
team tools require an active top-level role (or the seeded role of a team
member child process) and honor its `tools:` map through the shared evaluator.
A role invited with `team_add` must resolve a usable Pi model from its `model`
field or the host's active model. Managed peer sessions run as Pi child
processes with the role prompt, the Pi subagent tool allowlist plus member-safe team tools
(`team_list_roles`, `team_send_event`, `team_status`), and their assigned role
bound to the session; switching a member session's active role makes it
unauthorized and pauses the team until restored. Only the creator's top-level
Pi session exposes lifecycle tools (`team_create`, `team_add`, `team_remove`,
`team_delete`, `team_resume`). Events addressed to the interactive creator wake
it through the Pi host message API with the team delivery marker; the tracked
session must match the current top-level session, its active role is re-checked
before each wake (a changed role refuses the prompt and pauses the team with the
cursor retained), and acceptance is confirmed through host events/session
entries within a bounded window so an unconfirmed or failed injection pauses the
team with the cursor retained. External prompts require the same session id and
a matching active role (per-message model overrides are unsupported on Pi). See
[Role teams](orchestration.md#role-teams-dsh-and-pi).

Use DSH's registered names when writing new rules. For common tools DSH also
recognizes role configuration names such as `Bash`, `Read`, `Write` and `Edit`.
An exact registered name takes precedence over its alternate spelling, followed
by the longest matching trailing-star pattern.
Every `tools` value must be a boolean. A non-boolean entry is treated as a
denial and a malformed (non-map) `tools` field disables the role's tools; the
loader logs a warning. Browse, computer, memory and other families share this
exact-first, longest-wildcard evaluation and the same fail-closed treatment of
malformed values.
To give a DSH worker a fixed list of task tools, put `"*": false` and the
allowed names in its `tools` map. The graph grant reads this map.

### Tool discovery in Standard and Workbench

Standard and Workbench read the same `tool_preload` from each role. Choose
tools the role needs for its first action. For example, a Design worker that
produces files can start with these tools.

```yaml
tool_preload: [load_role_skill, load_reference, read, write]
```

Each role and subagent has its own list. When `tool_preload` is omitted,
Workbench preloads `hashline_read` and `hashline_edit`. Standard preloads
`read`. A selected role or subagent also starts with `load_role_skill` and
`load_reference`. A session without a role gets just the preset's file tools
and discovery. An explicit list replaces all these defaults. For example,
`tool_preload: [read]` selects native `read` even in Workbench. Set
`tool_preload: []` for discovery alone (graph workers also receive
`graph_submit_outcome`). List up to 32 exact names.
A malformed list produces a warning and uses the default. Both presets skip
unavailable or denied tools and resolve a Rolebox name to its registered
alias after a collision. Other presets and hosts keep their own presentation.
Reload the role definitions after editing.

For workspace inventories, include `hashline_read` in the list or describe it
with the session's discovery tool. Native DSH `read` reads files only. See
[Directory discovery](runtime.md#directory-discovery). On a DSH host without
a discovery preset, `tool_preload` does not reduce the native catalog.

Both presets use the role's memory settings and tool permissions to inject saved
summaries and recall entries even when the corresponding tools are deferred.
Selecting a memory tool expands the instructions for working with those entries.
Standard's built-in in-process spawn and fork providers use the no-role
startup list for children without a Rolebox role. They discover tools from
the child's own DSH scope. Other subagent providers without a matching
Rolebox role keep their own tool surface.

## Subagents

Inline children can share a role's directory:

```yaml
subagents:
  - name: Researcher
    description: Finds primary evidence for the assigned question.
    prompt: |
      Research the assigned question and return sources and uncertainties.
    model: example-provider/research-model
```

For private assets, create
`<role-root>/reviewer/subagents/researcher/role.yaml` with its own `skills/`,
`functions/` and `references/`. Directory children are discovered automatically.
Inline and directory children can coexist; use distinct names.

Child IDs use the parent ID plus a slug of the child's name, separated by `--`,
for example `reviewer--researcher`. Discover the actual resolved ID before
dispatching. Children are always `subagent` mode. Recursive nesting is bounded
to three levels: a top-level child is level 1, and deeper definitions beyond
level 3 are warned about and skipped consistently for inline, nested and
file-based children.

Child display names must be a single safe path component: start with a letter or
digit and contain only letters, digits, spaces, `.`, `_` and `-`, with no
leading/trailing whitespace, `.`/`..`, `--`, path separators or control
characters; the derived lowercase slug must also be safe. Unsafe child names are
warned about and skipped. A child's own directory is used only when it is a real
directory inside the parent role directory (symlink escapes are rejected), and
`prompt_file` must resolve inside its declaring directory including symlink
targets. Inline, nested and file-based children use the same field validation as
top-level roles (for the fields they accept).

Child names are compared by that canonical slug: case and whitespace/hyphen
variants share one identity. Later inline definitions replace earlier ones;
inline definitions take precedence over directory definitions with the same ID.

`rolebox init -t subagents` registers the parent directory as a local lock entry
(pointing at the authored source) and generates file-based children from
`--subagents "Name,Other"`: each directory is the normalized role-ID slug
(lowercase, whitespace to hyphen, ASCII letters/digits/hyphen/underscore; no
`--`, path separators or control characters), while `role.yaml`'s `name` and the
prompt title keep the display name. In the interactive wizard, selecting the
`subagents` template prompts for the child names and scaffolds that template;
passing `--template subagents` skips the template prompt and uses the supplied
template. Duplicate names after normalization and
Windows-reserved path names are rejected before anything is written, as is a
missing name list in `--yes` mode. The generated templates are the packaged
single source of content: standard roles include the default functions
(`plan`, `execute`, `loop`) and `skills/`, `functions/`, `references/` READMEs;
the YAML is serialized, so `:`/`#`/quotes/newlines in names/descriptions round-trip
safely.

Direct children of a top-level role inherit omitted `model`, `color`, `variant`,
`temperature`, `top_p`, `permission`, `tools` and `memory` fields.
An explicit child value replaces the whole field, including a partial `memory`
block or `tools` map. Set `tools` explicitly on more deeply nested roles that
need restrictions. DSH allows unmatched task tools. For example,
`tools: { "*": false, read: true }` limits a worker's task tools to `read`.
Prompts, skill/function lists, `tool_preload`, `auto_activate` and `locked` do not inherit.
Default built-in functions are resolved separately for each child.

## Codex role mapping

`rolebox sync codex` exports public top-level roles as native agents. For a role ID
`reviewer`, the ordinary native name is `rolebox--reviewer`; unusual IDs use a stable
sanitized name with a digest suffix. Native files carry `name`, `description` and
`developer_instructions`, plus supported model and feature settings. Sync preserves
user edits and unmanaged collisions. Restart Codex to refresh its agent catalog.

Private children keep canonical IDs such as `reviewer--researcher` and in-memory
prompt/model/resource descriptors. They are excluded from native global discovery.
A role may target its direct children in `graph_declare`; another role or an
unattributed root conversation cannot target those children. Native `spawn_agent`
discovery alone does not publish private rolebox children. The resolver retains
deeper nested descriptors, but graph workers cannot recursively dispatch and those
deeper private descendants have no general launch path in this integration.

Bare native model IDs map directly. A `provider/model` maps only when its provider
matches the effective inherited Codex provider. Sync cannot infer that provider and
omits a qualified override with a warning, while managed graph execution reads the
parent's provider. Use a Codex alias resolving to a bare native ID when generating
native files. The adapter never overrides the provider or installs credentials.

`variant` maps to `model_reasoning_effort` for `none`, `minimal`, `low`, `medium`,
`high`, `xhigh`, `max` and `ultra`, subject to the selected model's support. Managed
workers inherit the parent's effort when no role variant is set. Other variants,
`temperature` and `top_p` are omitted with warnings.

Native files only reduce supported feature groups. A false `tools` entry or
matching `permission.deny` can disable shell (`shell_tool`, `bash`, `shell`,
`exec_command` or `write_stdin`), apps, plugins, memories (`memories` or
`memory_tool`), or permission requests (`request_permissions_tool`). These settings
cannot enable a capability disabled by the parent, widen sandbox/approval policy,
or provide arbitrary native per-tool enforcement.
Native feature denials also match trailing-star permission patterns; a matching
`permission.deny` takes precedence over an explicit `tools` grant for that alias.

For rolebox MCP calls, the host's thread identity resolves the native `agentRole`
back to its canonical role. A stale generated role is refused until sync/restart.
`permission.deny` wins; the `tools` map uses an exact name before the longest
matching trailing-star rule, and otherwise allows the tool. These restrictions
apply to rolebox's own tools, including browser/desktop tools, independently of
global registration gates. A graph worker's dedicated `graph_submit_outcome`
channel remains available; it does not grant graph control or recursive dispatch.

## Antigravity role mapping

`rolebox sync antigravity` exports public top-level roles as native Antigravity custom agents
at `<antigravity-config>/plugins/rolebox/agents/rolebox--<role-id>.md` (workspace `rolebox/`
trees export to `<workspace>/.agents/agents/`). A workspace `rolebox/<role>` tree may hold a
local role registered by `rolebox init` or an unmanaged local role discovered by the CLI;
uninstalling a managed local role preserves the authored source directory and
cleans its managed global/workspace native agent files for the current and source
workspace. Each file carries YAML frontmatter with `name`,
`description`, `subagent: true`, `mainAgent` (`false` only for `mode: subagent`), optional
`model` tier (`inherit`, `flash_lite`, `flash`, `pro`; an `antigravity/` prefix is stripped),
and an explicit `tools` list mapped to Antigravity's native tools (`read_file`, `edit_file`,
`write_file`, `run_command`, `manage_task`, `search_web`). Unrecognized model values and
sampling fields (`temperature`, `top_p`) are omitted with warnings.

In-session role switching uses `role_list`, `role_current`, and `role_switch`. The `PreToolUse`
hook and MCP server enforce the active role's `permission.deny` and `tools` rules across native
and MCP tools. Private nested children stay scoped `graph_declare` targets for their owning role.

## Memory

```yaml
memory:
  inject: true
  max_inject: 10
  min_relevance: medium
  scope: both
  session_focus: true
  recall: true
  recall_mode: auto
```

| Setting | Default and allowed values |
| --- | --- |
| `inject` | `true`; include memory summaries in the prompt |
| `max_inject` | `10`; integer 0–100 |
| `min_relevance` | `medium`; `low`, `medium`, `high` |
| `scope` | `both` includes all visible scopes. Select `role`, `workspace_role`, or `workspace` to filter summaries. |
| `session_focus` | `true`; agent-curated session focus across DSH/Pi compaction |
| `recall` | `true`; per-turn relevant-memory search for each human prompt (DSH and Pi) |
| `recall_mode` | `auto`; query-scout tier on DSH and Pi: `auto`, `always`, `deterministic` |

`auto` adds a one-shot query scout only when the role can see at least 20
entries and deterministic search finds fewer than two. `always` scouts each new
human prompt; `deterministic` never scouts. DSH and Pi implement session focus
and turn recall; OpenCode, Codex and Antigravity do not render these prompt
blocks.

On DSH, the blocks come from the system-prompt registry providers and the scout
uses `agent/pre-step` with `llm.stream` on the step's route. On Pi, the
`before_agent_start` prompt transform appends the bounded blocks: the current
prompt is captured from `message_start`/`before_agent_start` session state
(never a stale transcript fallback), renders are cached per session/prompt/role,
focus-owned entries are de-duplicated, and existing block headings are not
repeated. Pi session focus reads the one agent-curated focus entry and detects a
newer compaction from Pi `compaction` session entries or a `session_compact`
marker using timestamps only — compaction summary text is never copied, stored
or rendered. Pi recall also honors `max_inject` (0 hides the block) and
`min_relevance` for its recalled entries, the role `tools` map and registered
tool availability. Both blocks are fail-soft and never break the turn.

Pi's optional query scout uses the Pi extension context model seam
(`ctx.modelRegistry.streamSimple`, falling back to `stream` or `complete`, with
the active `ctx.model`) when the host exposes it, with the same `auto`/`always`/
`deterministic` gates, 3-second hard deadline, 600-token cap, sanitized query cap
and content-free miss logs. A host/mock without that seam, and Pi child/worker
sessions, skip the scout and keep deterministic recall. Pi child/subagent
processes receive only the memory-aware prompt transform on top of
`--append-system-prompt` and use the child's own or inherited `memory` options;
worker or child sessions without authorized memory tools receive no blocks.

`inject: false` or `max_inject: 0` disables automatic summaries, not the memory
tools; on Pi, `max_inject: 0` also hides turn recall, while `inject: false` only
disables the summary table (session focus and recall still read the store).
When summaries are enabled one store connection is reused for the host
hook pipeline (OpenCode HookService or the Pi hook pipeline) instead of reopening
SQLite on every system-prompt transform; disabling summaries also skips that
open. Pi session-focus/recall reads reuse the same lazy pipeline connection when
available. `memory_write`, `memory_recall`, `memory_list`,
`memory_read` and `memory_update` operate within the caller's allowed
workspace/role scope.
If a writable memory database opens with a missing synchronization trigger,
schema repair rebuilds the full-text index from the saved memories.
Add `functions: [memory]` for optional consolidation instructions where function
activation is supported. In DSH, request consolidation directly instead of
assuming `|memory|` activates instructions. A memory setting never grants tools
that the parent or host has denied.

Use `scope: role` in `memory_write` for preferences or lessons that apply to the
same role ID across projects. These entries live in `~/.rolebox/memory.db`.
Set `ROLEBOX_ROLE_MEMORY_DIR` in the host environment to choose a different
directory for this database. Restart the host after changing the environment.

Project memories live in `<workspace>/.rolebox/memory.db`. Use
`scope: workspace_role` for private project notes (the write default for a role)
and `scope: workspace` for shared project knowledge. With no active role, choose
`workspace` explicitly. DSH and Pi session-focus entries use `workspace_role`
when a role is active.

Opening an existing memory database whose schema is current performs no WAL
switch or schema write, so read-only workspaces can still use reads such as
`memory_read`, `memory_recall` and `memory_list`; access-count
updates are skipped for a read-only database. Writes against a read-only
database (`memory_write`, `memory_update`, delete) fail with an explicit
read-only error. Close, attach and query failures surface as structured memory
store errors instead of being reported as not-found or empty results. Schema
migration runs only when creating a database or encountering an older schema in
a write transaction.

The administrative CLI (`rolebox memory`) operates on the same store without a
session role and supports `--json` on every subcommand. `memory add` creates an
entry (default `workspace` scope with `role_id: "shared"`, `note`/`medium`;
non-workspace scopes require `--role-id`; titles are non-empty and at most 200
characters). `memory update` changes only supplied fields; scope and role are
immutable, tags/session IDs can be cleared with empty values, and source sessions
merge. `memory export` defaults to the current project's `workspace` and
`workspace_role` entries in Markdown, capped at 1,000 most-recently-updated rows
in one deterministic order (`updated_at` descending, then ID); `--limit`/`--offset`
paginate that same ordering, `--all` removes the cap (mutually
exclusive with limit/offset), and `--scope role`/`both`/`--json`/`--format json`
select other scopes or JSON. JSON export (`--format json` or `--json`) always
emits a JSON array even for an empty store; `--output <file>` writes the array
(with `--json`, a `{ exported, output }` summary is printed instead of the human
`Exported to ...` line). Unknown `--scope` values on `list`, `search` and
`export` fail with exit status `1`. `memory import <file|->` round-trips
exported JSON, validates entries including ISO-8601 timestamp strings with a
timezone, preserves IDs/timestamps/access metadata/provenance (non-UTC offsets
are normalized to canonical UTC), skips an
existing ID with identical content (ignoring access metadata), reports same-ID
different content as a failed conflict, and exits `1` when any entry fails.
`memory clean` previews without `--yes` (or with `--dry-run`); `memory
delete` requires interactive confirmation or `--yes` (including with `--json`).
