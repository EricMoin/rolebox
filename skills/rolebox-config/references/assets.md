# Assets and functions

## Skills

```text
<role-dir>/
  role.yaml
  skills/review-checklist/
    SKILL.md
    references/review-standard.md
```

`SKILL.md`:

```markdown
---
name: review-checklist
description: Review changes for correctness and regression risks.
---

Read the requested diff and its callers. Report defects with concrete evidence.
Read [the review standard](references/review-standard.md) when judging findings.
```

List `review-checklist` under `skills` in the owning role. A single
`skills/review-checklist.md` file also works. Lookup tries the role's directory
skill, role's single-file skill, harness-global directory skill, then global
single-file skill. The historical key `opencode_skills` declares global skills
for the active harness, including Pi, DSH and Codex.

Skill entries must be non-empty strings that are a single safe path component:
letters/digits, `.`, `_` and `-`, starting with a letter or digit, at most 200
characters. Invalid or non-string entries are warned about and ignored; they
never participate in path lookup or generated symlinks.

Skills supply instructions on demand. For role skills, use
`load_role_skill({ name: "review-checklist" })` when available; it returns content
and reference metadata. Resource visibility includes the owning role and its own
nested children, with deeper children taking precedence on name collisions.
Other roles' private workflow bodies are not available. An active role (or one
of its descendants) sees only its own tree; an explicit stale or unknown agent
id sees no role assets. Only an unattributed call keeps the public top-level
inventory (without private children). Native host catalogs can have broader
workspace scope, so do not infer private access from a catalog name.

`rolebox-config` is a packaged global skill independent of any role. Its name
does not use the `rolebox--` prefix reserved for generated role skill entries.
Skill synchronization exposes it through a same-named directory symlink in the
global skills directory (`<global-skills-dir>/rolebox-config` -> the package's
`skills/rolebox-config`); host startup and `rolebox sync <target>` create or
refresh that link while preserving an existing regular file or directory at the
destination. It can be discovered by the host's ordinary skill mechanism; a
role can also declare `opencode_skills: [rolebox-config]` and, after the link
has been synced, resolve its `SKILL.md` and `references/`.

That managed built-in skill link is the only symlink-containment exception for
skill resolution. The resolver accepts it only when the requested name is a
packaged built-in skill, the link is a direct directory symlink whose immediate
target is that packaged source directory (a chained link through another symlink
is rejected), the link's real path equals the source directory, and `SKILL.md`
is a regular file directly inside it. Any other link pointing outside the role
or global skills directory — including an external link with the same
`rolebox-config` name — is warned about and skipped.

Skill synchronization materializes generated role skills in the global skills
directory under the `rolebox--` prefix. Cleanup removes stale prefixed links
and wrapper directories whose only entry is a `SKILL.md` link. Ordinary files,
empty directories, and hand-written `SKILL.md` files are preserved during
cleanup. When a generated skill name collides with an existing file or
hand-written skill, that content takes precedence.

## References

Markdown files anywhere beneath `<role-dir>/references/` or a skill's
`references/` directory are discovered recursively. Use these for specifications
and background knowledge rather than executable workflow instructions.

For a custom name, external location or description, declare:

```yaml
references:
  api-spec: references/api-spec.md
  review-standard:
    path: docs/review-standard.md
    description: Acceptance criteria for this role's reviews.
```

The same `references` map can appear in skill frontmatter. Paths resolve from
the declaring role/skill directory and must stay inside it: absolute paths,
`..` escapes and symlink escapes are warned about and skipped. Auto-discovered
files under `references/` must also resolve inside the declaring directory;
symlink escapes are warned about and skipped. Malformed declarations are
ignored. Frontmatter is validated consistently for shape and parse failures:
skill, function and reference frontmatter use the same strict parser, whose
opening and closing delimiters must be standalone `---` lines (trailing spaces
or tabs and CRLF are accepted; `----`, `--- text` and indented `---` inside a
block scalar are not delimiters). On YAML syntax errors or non-mapping
frontmatter the error result's `body` is the Markdown after the closing
delimiter; a skill with malformed known fields (for example a non-string
`description` or a non-mapping `references`), invalid YAML syntax, or
frontmatter that parses to a non-mapping value is skipped with a warning rather
than loaded with an empty description and the raw frontmatter as its body,
while malformed reference frontmatter falls back to the filename-derived
description. References frontmatter is re-read when roles are resolved again, so
hot reload picks up edits; skill-only fast hot reload also re-resolves the
role's own and skill-contributed references, updating `role.references` and the
prompt without a full reload.
`load_reference({ name: "api-spec" })` loads the whole document;
`reference_search` searches passages. Use names returned by discovery instead
of guessing nested IDs. Read files directly when the loader is unavailable.
Reference-relative links resolve beside the reference.

## Functions

Functions are persistent session behavior modules. Defaults are `plan`,
`execute` and `loop`. `functions` adds names to these defaults with deduplication;
`disable_functions` removes names from the merged result.

```yaml
functions: [review]
disable_functions: [execute]
auto_activate: [review]
locked: false
```

Search order is `<role-dir>/functions/<name>.md`,
`<harness-home>/functions/<name>.md`, then the package's built-in functions.
Do not edit package files to override a built-in; create a local function with
the same name. Function names in `functions`, `disable_functions`,
`auto_activate` and lookups must be single safe filename components: a
letter/digit start followed by letters, digits, `.`, `_` or `-`, at most 200
characters, with no path separators, `..`, leading `.`, whitespace, control or
NUL characters. Resolved function, skill and reference files must keep their
real path inside the corresponding root; uncontained symlink targets (including
a `functions/` or `skills/` directory symlinked outside) are warned about and
skipped. Role-local skills declared by a subagent are looked up under the
subagent's own directory (falling back to its parent role directory) but are
contained by the top-level role directory, so a subagent skill may symlink to a
sibling skill inside the same top-level role; links escaping the top-level role
directory are still rejected. Global skills remain contained by the global
skills directory. The sole skill-resolution exception is the rolebox-managed packaged
built-in skill directory link described under Skills above (exact built-in name,
direct target at the packaged source directory, and realpath verification);
ordinary and non-built-in skills receive no exception. Reference files must
still resolve inside their declaring directory (for the built-in skill, the
packaged skill directory), and escaping reference symlinks are skipped.

`functions/review.md`:

```markdown
---
name: review
description: Review a change with a configurable focus.
params:
  focus: correctness
  depth: normal
---

Review the requested change for {focus}, using {depth} depth.
Explain actionable findings and the evidence supporting each one.
```

In hosts that support function activation:

```text
|review| inspect this change
|review:security,deep| inspect the authentication change
|review focus=security depth=deep| inspect the authentication change
|plan|execute| implement the agreed change
```

Positional values follow parameter declaration order; omitted values use their
defaults. Scalar numeric/boolean parameter defaults are normalised to strings.
Replacement values are inserted literally (characters such as `$&` are not
interpreted). Active functions persist for the session. `auto_activate`
activates the listed functions without a user prefix; `locked: true` prevents
deactivation by the user or transitions. Do not set it unless that behavior is
wanted.

Function frontmatter is validated when resolved: known fields with the wrong
type (for example `observe` not being an array or a malformed `when` condition),
invalid YAML syntax, or frontmatter that parses to a non-mapping value cause
that function to be skipped with a warning instead of failing later at runtime.
`handlers` modules and hook/extension modules are re-imported after hot reload;
a failed import is not cached permanently and is retried on the next call.
Function namespaces are scoped per role: prompt construction, observer rules,
Tier-2 `handlers`, `state_schema_version` and runtime continuation resolve only
definitions owned by the session's role, so a same-named function in another
role does not contribute. When the active role is unknown and multiple role
namespaces exist, resolution fails closed to an empty set.

### Function state-machine metadata

| Frontmatter | Meaning |
| --- | --- |
| `phase`, `priority` | Workflow phase and prompt ordering priority |
| `requires` | Other function dependencies |
| `produces`, `consumes` | Named artifact produced/consumed by the function |
| `gate` | Condition checked for gate-based transitions |
| `continue_until`, `continue_max` | Completion condition and bounded continuation cap |
| `requires_evidence` | Evidence tags tracked by observations |
| `observe` | Reactions to `tool_after`, `message` or `activate` |
| `transitions` | Conditions plus `activate` / `deactivate` function lists |
| `state_schema_version`, `handlers` | State version and custom handler module |

For example, a function that tracks a successful verification tool:

```yaml
name: verify-change
description: Track verification before completing a change.
phase: execute
priority: 30
requires_evidence: [verification]
continue_until: evidence_met
continue_max: 3
observe:
  - on: tool_after
    tool: example_check
    when_output:
      contains: PASS
    set_evidence: verification
transitions:
  - when: evidence_met
    deactivate: [verify-change]
```

Replace `example_check` with an available tool whose output actually establishes
the intended result. Observation filters use case-sensitive `contains` and
`not_contains`; argument filters use `when_args.match` and `when_args.not_match`
maps. Argument checks compare values structurally (object key order is ignored,
arrays are ordered) and require the named key to be present on the tool
arguments, so a missing key does not match an expected absent value. Observers
can `inject` instructions, `capture_artifact` from a named fenced assistant block,
`capture_payload_as` from a tool's `payload`, or `sync_todos` from `todowrite`;
`sync_todos` mirrors the latest todo list, including clearing the mirrored todos
when `todowrite` receives an empty list. An observer entry may also declare a `when` condition guard:
when it evaluates false the whole entry is skipped (no injection, evidence
marking, artifact capture or todo sync) for `tool_after`, `message` and
`activate` observers. Observers and idle text/artifact capture receive the real
workspace directory and whether the current turn started with a genuine user
message (`userMessagedThisTurn`).

Pi maps its host `tool_result` event into the shared tool-after pipeline, so
`on: tool_after` observe and Tier-2 `onToolAfter` handlers run from the shared
text projection of the tool content (`[tool error]` prefix on errors). On DSH,
custom `tool.execute.after` hooks and `on: tool_after` observe/evidence run
from the host `tools/post-execute` waterfall with the same projection, but
Tier-2 `onToolAfter` handler modules are not loaded. Neither host lets the
observer mutate the tool result.

Memory awareness is not a static prompt asset on DSH or Pi: both prompt
transforms render the role's memory workflow and, per turn, read the shared
memory store to inject bounded `## Relevant memory` (current prompt search)
and `## Session focus` (agent-curated focus entry) blocks. Pi's blocks honor
the role `memory` block and tool authorization, include the current prompt from
`message_start`/`before_agent_start` state, and keep Pi compaction summaries out
of memory (timestamps only). Pi's optional query scout uses
`ctx.modelRegistry.streamSimple`/`stream`/`complete` with `ctx.model` when the
host exposes it and otherwise leaves deterministic recall; child/worker
sessions skip the scout and unauthorized memory tool surfaces get no blocks.

Conditions are strings or nested `{ all: [...] }`, `{ any: [...] }`, `{ not: ... }`
objects. Built-ins include `artifact_exists(name)`, `plan_todos_complete`,
`evidence_met`, `tool_observed(name)`, `signal_observed(type)`, `turn_count(n)`,
`state_eq(key=value)` and `plan_incomplete(name)`. Unknown or malformed condition
names evaluate to false instead of throwing. `state_eq` is false when the key is
absent rather than comparing against `"undefined"`. `plan_incomplete` resolves
under `<workspace>/.rolebox/plans`; a named plan must be a single safe filename
(no path separators or `..`) inside that directory including symlink checks,
and an invalid name evaluates to false. The historical `user_approval` condition
is true only when the current turn started with a genuine user message (not
synthetic injections, auto-continue or loop reminders) and is cleared after that
`session.idle`; it does not establish approval authority for an external action
or a graph outcome. Builtin automatic continuation evaluates `continue_until`
against that same genuine-user-turn context, so `continue_until: user_approval()`
completes on a real user turn and keeps continuing on auto-continue or synthetic
reminder turns. These function conditions are separate from graph-v3 acceptance
and operator policies.

A function's activation clock is not reset on every user message:
`turn_count(n)` counts turns since the turn that actually activated the
function. When an idle is suppressed from builtin auto-continuation because of a
sync session, in-flight dispatch or loop-owned phase, Tier-2 `onIdle` handlers
and text/artifact capture still run; only auto-continuation is skipped.

`plan` instructs investigation and planning; `execute` instructs implementation
and verification. `loop` dispatches a fixed number of rounds to isolated child
workers, for example `|loop:3,inherit| perform the assigned review`. Its origin
session orchestrates; an explicit stop command (`/stop-loop`) cancels a running
loop, while ordinary user messages do not. `fresh` omits prior round context
while `inherit` passes the previous summary. A cancel requested during the final
round finishes as cancelled rather than complete. After a loop reaches a
terminal phase, the same origin session may start a new loop; persisted state
is flushed synchronously on shutdown and malformed loop files are ignored
instead of being loaded. Duplicate detection fingerprints the base prompt,
objective, agent and mode together. The `loop_*` status, history, output and
cancel tools only resolve loops owned by the calling origin session.
`|loop|` prefix dispatch works on OpenCode and Pi; DSH starts loops with the
`loop_start` tool. Pi and DSH register the six shared `loop_*` tools, while
OpenCode's shared tool service withholds them.

### Functions on DSH

DSH runs functions through a per-session kernel. On the first turn-admitting
step it activates the role's `auto_activate` list (locked when `locked: true`),
initializes runtime state and runs `on: activate` observe injections. On a
genuine user message it also parses a line-start `|name|` or `|name:args|` block,
keeps only names owned by the acting role, activates them and removes the block
from the admitted step. If the host rejects message replacement, activation
still happens and the prefix remains visible; a debug record notes it.

Active functions render a `## Active functions` block plus an
`## Active artifact: <name>` block for each `consumes` tag. `on: tool_after`
observe reacts to tools (including `signal`), can set evidence, capture
assistant text or tool payloads into artifacts, sync todo state and `inject`
corrections. At each `turn/end` the kernel captures trailing assistant text,
increments the turn, evaluates `gate` and `transitions`, activates/deactivates
functions, and records `phase`/`turn`/evidence/tool names as observations.

Limits on DSH: function handler modules (`onIdle`/`onToolAfter` from `handlers`),
auto-continuation (`continue_until`, cooldown, `[auto-continue]` reminders), HITL
gate timeouts, `|loop|` prefix dispatch, cross-role function/hook execution, and
function-state persistence across host restarts are unsupported. Start loops
with the `loop_start` tool. Function state is in-memory for the process/session,
so DSH never writes `.rolebox/function-state*` behind the host's back. A role
with no hooks or functions still boots normally; every runtime listener returns
immediately.

Codex MCP does not install rolebox's prompt-transform hooks in Codex. Use an
explicit task or loaded skill on hosts where persistent function activation is
unavailable.

## Diagnose missing resources

Use `asset_search`, `asset_inspect` and `asset_validate` where registered. Check
the active role tree, exact declared names, file existence and YAML frontmatter.
`asset_validate`'s `role_id` scopes dependency, reference and transition checks
to that role ID or subagent subtree. Validation uses one production
implementation (there is no second validator module). Adding a file alone does
not add an undeclared skill to the role's skill list.
References beneath `references/` do auto-discover. A missing resource should be
fixed in its owning role, rather than copying another role's private assets into
the global directory.
