# Benchmarks on dsh

> Part of the rolebox documentation. See [CLI reference](cli.md#bench-subcommand) for the command surface and the [infrastructure design](benchmark-infrastructure-design.md) for the implemented-v2 status.

`rolebox bench` measures the full rolebox feature chain in a real dsh host: role
activation, prompt/context, skills, references, functions, hooks, memory, team,
graph, loop and subagents. Each trial runs in a separate trusted local process
with a frozen multi-role snapshot, a fresh workspace and private runtime state.
Suites can also grade captured files, run trusted local checks, evaluate
allowlisted observations and ask a separate LLM judge. `bench test-graders`
verifies the grading contract offline without any model call.

The suite/case schema is **v2**. A `schemaVersion: 1` suite is upgraded in memory
at load (`teammates: []`, no judge or grader self-tests); saved run records are
v2 only.

## First run

Use Node.js 26.4 or newer on a system with POSIX process groups. Windows
execution is unsupported. You also need a compatible, complete dsh installation
and a trusted provider plugin. The benchmark does not load your normal dsh
profile or credentials.

```bash
rolebox bench init output-quality
rolebox bench init code-quality --template code-fix
rolebox bench init full-chain --template full-chain
```

`init` refuses to overwrite an existing directory. The default `response`
template has three text cases; `code-fix` ships a broken module plus separate
checks; `full-chain` is a multi-role suite that exercises every capability
family (below). Configure `target.provider`, `target.model`, `host.plugins` and
`host.env` before running.

```bash
rolebox bench validate output-quality
rolebox bench test-graders output-quality   # when graders.jsonl is configured
rolebox bench doctor output-quality
rolebox bench run output-quality --output benchmark-results
rolebox bench report benchmark-results/RUN_ID
```

`run` prints a result directory and per-trial progress. Without `--output`
results go under the rolebox data directory's `benchmarks/` subdirectory. HTML
reports are standalone and work offline.

From a source checkout the equivalent entry point is
`node --import tsx src/cli/main.ts bench <subcommand>`.

### The `full-chain` template

`init --template full-chain` writes:

```text
full-chain/
  suite.yaml
  cases.jsonl
  graders.jsonl
  README.md
  provider.example.mjs
  roles/
    coordinator/          # primary role: skill, reference, function, hook, subagent
    reviewer/             # teammate that publishes exactly one PEER_OK message
  fixtures/
    sum/src/sum.mjs
    hook/note.txt
  checks/
    sum/check.mjs
  grader-fixtures/
    command-ok/check.mjs
    command-fail/check.mjs
    file/note.txt
```

The capability cases cover `equals`, `regex`, `json_schema`, workspace
file/command assertions, skill loading, reference loading, function activation,
a custom hook, memory, a two-node graph, a two-round loop, an `llm_judge`
assertion, and a deterministic multi-turn team delivery. `full-chain-integration`
is one multi-turn episode that triggers the skill, reference, memory, function,
hook, graph, loop and team families in a single session and finishes with
`FULL_CHAIN_DONE`; its assertions check every family's observation. The team
cases send exactly one event and require `team.errors` to stay at zero, so a
paused or errored member fails the case instead of passing silently. The grader
self-tests contain one positive and one negative sample for every assertion kind
used, plus `llm_judge` infrastructure and timeout samples. All placeholders are
neutral (`example-provider`, `model-name`, `EXAMPLE_API_KEY`,
`EXAMPLE_BASE_URL`); never commit credentials.

## Suite configuration v2

```yaml
schemaVersion: 2
id: output-quality

target:
  host: dsh
  role: ./roles/coordinator
  teammates: [./roles/reviewer]
  provider: example-provider
  model: model-name

host:
  moduleRoot: ../dsh-runtime
  plugins:
    - module: example-provider-plugin
      config:
        apiKey: { $env: EXAMPLE_API_KEY }
        baseURL: { $env: EXAMPLE_BASE_URL }
  env: [EXAMPLE_API_KEY, EXAMPLE_BASE_URL]

judge:
  provider: example-provider
  model: model-name
  # plugins/env omitted -> inherit the resolved host plugins and host.env
  timeoutMs: 120000

graders: graders.jsonl
dataset: cases.jsonl
run:
  repetitions: 3
  concurrency: 2
  timeoutMs: 120000
```

Paths resolve relative to `suite.yaml`. `target.role` and every
`target.teammates` entry must be an existing directory with a readable
`role.yaml`, inside the suite tree, without symlink escapes and without a
`.rolebox` path segment. Role ids (directory basenames) must be unique and must
not contain `--`. The primary role may omit `model`; every teammate must declare
`model` equal to `provider/model` or `model`, because the headless benchmark host
has no default model picker.

`host.moduleRoot` is the directory containing the package manifest of the dsh
installation to resolve. Use one compatible set of dsh packages. If omitted,
resolution starts from the rolebox installation.

`judge` is required when any case uses `llm_judge`. When `judge.plugins` is empty
the already-resolved `host.plugins` are inherited; when `judge.env` is empty
`host.env` is inherited. Explicit non-empty lists override and are resolved and
digested independently. An effective judge with no plugin list is a spec error.

`graders` names a suite-local JSONL file of grader self-tests (see below). It is
audit metadata: `gradersDigest` is stored in the plan and run record but is not
part of the suite digest or comparison compatibility, so editing only grader
self-tests never invalidates a baseline.

### Defaults and limits

Unknown fields are rejected at every level.

| Field | Default | Accepted range |
| --- | --- | --- |
| `schemaVersion` | required | `1` (upgraded at load) or `2` |
| `target.teammates` | `[]` | 0–16 directories |
| `host.plugins` | `[]` | 0–64 |
| `host.env` | `[]` | 0–64 unique names |
| `judge.plugins` | inherited from `host.plugins` | 0–32 |
| `judge.env` | inherited from `host.env` | 0–32 unique names |
| `judge.timeoutMs` | `120000` | 1,000–600,000 ms |
| `graders` | none | file ≤ 8 MiB, ≤ 256 tests |
| `dataset` | `cases.jsonl` | file ≤ 16 MiB, 1–1,000 cases |
| Case line | — | ≤ 4 MiB |
| Turns per case | `[]` | 0–19 follow-ups (20 prompts total) |
| Prompt budget per case | — | ≤ 256 KiB of prompt + turns |
| Assertions per case | required | 1–64 |
| `llm_judge` per case | — | 0–4 |
| `run.repetitions` | `1` | 1–20 |
| `run.concurrency` | `1` | 1–8 |
| `run.timeoutMs` | `120000` | 100–3,600,000 ms (whole episode) |

### Credentials and trusted plugins

Add required variable names to the relevant `env` list and supply values through
your environment or secret manager. `{ $env: NAME }` resolves inside the worker
and may appear in nested config objects and arrays; it must name an allowed
variable and carry no other fields. Literal credential-style fields and
credential-bearing URLs are rejected. References stay unresolved in the saved
plan and allowed values are scanned out of records, reports, observations, judge
payloads and judge evidence.

Suite inputs — case prompts, rubrics, role files, fixtures and checks — are
trusted author input and are **not** scanned for allowed environment values.
Never paste a credential value into a suite; reference it with `{ $env: NAME }`
instead. Only runtime-derived evidence is scanned and redacted.

Environment names cannot shadow isolation or runtime-loading variables
(`HOME`, `PATH`, `XDG_*`, `DSH_*`, `ROLEBOX_*`, `NODE_*`, `BUN_*`, …).

Provider and judge plugins are executable code. `trusted-process` isolation
isolates session state and working directories; **it is not an OS security
sandbox**. Use trusted roles, plugins, fixtures and checks without secrets.

## Cases and episodes

Each nonblank `cases.jsonl` line is one strict JSON object:

```jsonl
{"id":"literal","prompt":"Reply with exactly READY and no other text.","assertions":[{"kind":"equals","value":"READY"}]}
{"id":"review","prompt":"Write a short review.","turns":["Now list one risk.","End with REVIEW_DONE."],"stopWhen":{"contains":"REVIEW_DONE"},"assertions":[{"kind":"contains","value":"REVIEW_DONE"}]}
```

`prompt` is turn 1; each `turns[i]` is the next user turn. A case has at most 20
turns. `stopWhen` is evaluated after each completed driven turn and stops before
the next turn when that turn's final assistant text contains the literal or
matches the regex. `turns` absent means no follow-ups. The episode stops early
when the stop condition is met; a failed or timed-out turn sends no later turns.

The worker drives one turn at a time and records only the turns the runner
started. Team deliveries can wake the primary session after the driven episode;
those turns are counted in observations but never replace the graded output.

The workspace object keeps its v1 shape (`fixture` required, `checks` optional).
Fixture/check snapshots, per-trial copies, isolated check copies, artifact
capture, command placeholders, defaults and termination confirmation are
unchanged. See [workspace cases](#workspace-fixtures-and-checks).

## Assertions

All assertions in a case must pass. Deterministic assertions are evaluated in
declared order; `llm_judge` assertions run only when every deterministic
assertion passed, and a deterministic failure marks them skipped.

| Kind | Fields (defaults) | Passing condition |
| --- | --- | --- |
| `equals` | `value` ≤ 16,384; optional `turn` | Selected output equals `value` exactly |
| `contains` | nonempty `value` ≤ 16,384; optional `turn` | Selected output contains `value` |
| `regex` | `pattern` 1–4,096, flags ⊆ `{i,m,s,u}`, unique, optional `turn` | Compiled at load; `new RegExp(pattern, flags).test(output)` |
| `json_schema` | `schema` object; optional `turn` | Output parses (raw JSON or one ```` ```json ```` fence) and validates against the supported subset |
| `observed` | `selector`, exactly one of `equals`/`gte`/`lte`/`contains` | Selector resolves in observations and the comparator holds |
| `llm_judge` | `rubric` 1–16,384, `minScore` 0–1 (0.5), `includeWorkspace` (false), optional `turn` | Judge verdict is `pass` **and** score ≥ `minScore`; infra failures are unscored |
| `file_exists` | `path` | Regular file exists in the captured workspace |
| `file_equals` / `file_contains` | `path`, `value` ≤ 16,384 | Captured file text equals/contains `value` |
| `command` | `argv` 1–64 × ≤4,096, `timeoutMs` (10,000), `expectedExitCode` (0) | Exit code matches before the deadline, cleanup confirmed |

`turn` is 1-based into the driven turns and defaults to the final driven turn.
Selecting a turn the episode never produced is an assertion failure, not an
infrastructure error. `equals`/`contains` without `turn` keep v1 behavior.

`file_*` and `command` require `workspace`; `command` containing `{checks}`
requires `workspace.checks`. `observed` may be used with or without a workspace.
Regex patterns and `stopWhen.regex` are compiled at load; JSON schemas and
observed selectors are structurally validated at load, so an unsupported schema
fails validation instead of never passing at runtime.

### Observed selectors

Selectors are dot-separated segments with optional `[n]` array indices, at most
200 characters and 12 segments. The first segment must be one of the allowlisted
roots: `turns`, `tools`, `team`, `graphs`, `loops`, `memory`, `functions`,
`hooks`, `subagents`, `skills`, `references`. Only own properties are read;
`__proto__`, `constructor` and `prototype` are rejected, as is an index beyond an
array.

```jsonl
{"id":"tool-use","prompt":"Read note.txt.","workspace":{"fixture":"./fixtures/hook"},"assertions":[
  {"kind":"observed","selector":"tools.byName.read","gte":1},
  {"kind":"observed","selector":"hooks.record-tool.invocations","gte":1}
]}
```

Evidence stores the selector and the resolved JSON value, capped at 4 KiB with a
truncation flag. Observations contain only ids, names, enums, counts and
booleans — never model text, prompts, goals, memory contents, function artifacts
or tool argument values. `subagents.sessions` counts the unique non-primary
sessions observed during the trial, including durable team peers and graph
worker sessions; `subagents.graphNodes` and `subagents.teamMembers` count the
graph nodes and team members in the same snapshot. Graphs are ordered by graph
id and loops by start time, and both lists are capped at 32 entries.

### JSON Schema subset

`json_schema` implements a bounded subset without a new dependency. Supported
keywords: `type`, `enum`, `const`, `properties`, `required`,
`additionalProperties` (boolean), `items`, `minItems`, `maxItems`,
`uniqueItems`, `minLength`, `maxLength`, `pattern`, `minimum`, `maximum`,
`exclusiveMinimum`, `exclusiveMaximum`, `anyOf`, `oneOf`, `allOf`, plus the
non-validating `title`, `description` and `default`.

`$ref`, `$defs`, `$schema`, `patternProperties`, `propertyNames`, `dependencies`,
`dependentSchemas`, `if`/`then`/`else`, `contains`, `prefixItems`, `format`,
`unevaluatedProperties` and any unknown keyword are rejected at load. Limits:
depth ≤ 32, ≤ 2,048 nodes, serialized schema ≤ 64 KiB, property names ≤ 128,
`enum` ≤ 64 values, ≤ 16 combinator branches. Instance validation is bounded to
1 MiB and reports the first JSON path and a message without echoing values.

### LLM judge

The judge is a separate DSH child process. It boots the same core host, mounts
the effective judge plugins, activates **no role**, sends one bounded user
message and returns exactly one structured verdict:

```json
{"verdict":"pass","score":0.9,"reason":"...","evidence":["..."]}
```

The raw judge text is parsed as raw JSON or one fenced ```` ```json ```` block.
Exactly one such block, exactly the four keys, a `pass`/`fail` verdict, a finite
score in 0–1, a reason ≤ 4,000 characters and ≤ 8 evidence items ≤ 500
characters each are required. Anything else is `invalid` and the assertion is
unscored. Request failure, timeout, a non-completed judge turn or unconfirmed
judge teardown is `infra_error`; neither is ever recorded as a zero score. A
judge child is never retried. At most four judge assertions per case; the first
judge failure or infra error stops later judge calls.

The payload contains the rubric, the prompts actually driven, the selected
output truncated to 32 KiB, an optional bounded workspace diff summary (≤16 KiB)
and the bounded observations (≤8 KiB). Before spawning, the parent scans the
serialized payload for allowed environment values; a hit is unscored and no
judge call is made. Judge usage is reported separately from execution usage and
is excluded from comparison deltas.

## Workspace fixtures and checks

```jsonl
{"id":"sum-empty","prompt":"Fix src/sum.mjs so sum([]) returns 0. Edit the file itself.","workspace":{"fixture":"./fixtures/sum","checks":"./checks/sum"},"assertions":[{"kind":"file_exists","path":"src/sum.mjs"},{"kind":"command","argv":["node","{checks}/check.mjs","{workspace}"],"timeoutMs":10000,"expectedExitCode":0}]}
```

A workspace fixture snapshot supports at most 1,000 files, 1 MiB per file and
16 MiB total; a suite allows 64 MiB and 50,000 files across all referenced
workspaces (cases and grader self-tests share the budget). Symlinks, special
files, paths outside the suite, `.rolebox` runtime state and excessive nesting
are rejected. Contents and executable bits are frozen at load and participate in
the suite digest.

Each trial gets a fresh writable copy of its fixture; checks are held separately
and never copied into the model's initial workspace. After model termination is
confirmed the runner captures the resulting workspace before any grading
command runs. Every command receives its own fresh copy of the result and
checks, so a check that writes files cannot affect later assertions or the saved
artifact.

Commands use an argument array without a shell. `{workspace}` and `{checks}`
are replaced inside arguments; `{checks}` requires a checks directory. The
working directory is the result copy. The command receives fresh home,
XDG config/data/cache/state and temp directories and a small runtime environment
with `PATH` and locale/timezone settings; provider credentials from `host.env`
are not forwarded. A nonmatching exit code or a timeout with confirmed cleanup
is a failed assertion; failure to start, cancellation or uncertain cleanup is
unscored.

**Checks are trusted local execution.** They can execute model-produced code
with your operating-system permissions. An argument array prevents implicit
shell parsing but is not a security boundary. Separate checks prevent accidental
edits, not a deliberate role reading the oracle.

## Grader self-tests (`graders.jsonl`)

An optional suite-local file of offline self-tests. Each nonblank line is one
strict object:

```jsonl
{"id":"equals-pass","assertion":{"kind":"equals","value":"READY"},"input":{"output":"READY"},"expect":{"passed":true,"verdict":"pass"}}
{"id":"judge-infra","assertion":{"kind":"llm_judge","rubric":"...","minScore":0.5,"includeWorkspace":false},"input":{"output":"..."},"expect":{"passed":false,"verdict":"unscored","errorContains":"infrastructure","judge":{"kind":"infra"}}}
```

`input` builds a synthetic worker result (`status` defaults to `completed`,
`output` to `""`, `stopReason` to `turns_complete`), optionally with turns,
observations and a workspace fixture/checks snapshot. `expect.passed` must equal
`expect.verdict === "pass"`. `expect.judge` is required for `llm_judge` and
forbidden otherwise; `verdict: "unscored"` requires `errorContains` or an
`infra`/`timeout` judge sample.

`test-graders` runs every test through the real grading pipeline in file order.
`llm_judge` tests use a canned transport (verdict, infra failure or timeout), so
no DSH host boots and no model request is made. Command tests execute real local
fixtures. The command also checks coverage: every assertion kind used by a case
needs a positive and a negative sample, `llm_judge` needs an infra or timeout
sample, and `command` samples need executable workspace fixtures.

`test-graders` exit codes: `0` all tests matched and coverage complete, `1` at
least one observed grading outcome differed, `2` an invalid suite/grader file or
incomplete coverage. `validate` performs the same schema and coverage checks
without executing commands.

## Preparing roles

Keep prompts, skills, functions, references and child definitions inside each
role directory. Global skills, legacy `open_roles`, symlinks and dependencies
that escape a role directory are not supported by the self-contained snapshot.
Every participating role — primary and teammates — is snapshotted and
materialized under `snapshot/roles/<roleId>/`. The composite `roleDigest` is a
hash over the sorted per-role digests, so changing any teammate changes it.

Custom hook modules declared under `hooks.custom[]` are part of the contract:
`module` must be a relative path inside the declaring role, exist as a regular
file, and `events` must be a non-empty list of known hook events
(`chat.message`, `tool.execute.before`, `tool.execute.after`, `system.transform`,
`event`). On DSH, custom hooks run for the acting role only; `system.transform`
is accepted but not invoked.

Role metadata and files selected by `prompt_file` cannot contain `{env:...}`
substitutions. Built-in functions are copied into the snapshot when there is no
local override and participate in the role digest. Script execution bits are
preserved; ordinary snapshot files are read-only. The suite digest covers cases,
fixture/check contents, provider/model and the effective judge configuration,
but deliberately not role file contents (that is the role digest), so two role
revisions can share one suite.

## Reading results

Execution status and grade stay separate:

| Execution status | Grade | Meaning |
| --- | --- | --- |
| `completed` | `pass`, `fail`, `unscored` | Confirmed completion; assertions pass/fail, or grader infra prevents scoring |
| `task_failure` | `fail` | Host reports an unsuccessful task (including a stopped graph or failed team member) |
| `task_timeout` | `fail` | Episode deadline exceeded |
| `infra_error` | `unscored` | Startup, graph ledger, loop, observation or shutdown could not establish a valid trial |
| `invalid` | `unscored` | Target role or provider route could not be activated as specified |
| `cancelled` | `unscored` | Cancelled |

For completed trials, `turns` lists each driven turn, `output` is the final
driven turn, and `stopReason` is `turns_complete` or `stop_when`. Failed episodes
record `turn_failed` when a driven turn started and `not_started` otherwise.
Observations are bounded evidence produced after settlement and before teardown.

The run record (`schemaVersion: 2`) stores the primary role, sorted roles and
per-role digests, composite `roleDigest`, the effective judge route, optional
`gradersDigest`, trials with v2 results and grades. `grade.assertions[]` adds
`skipped`, `judge`, `observed` and a bounded `detail`; `judge` evidence exists
only on `llm_judge`, `observed` only on `observed`, `command` only on `command`
and `path` only on file assertions. A run is `completed` only when every planned
trial has a scored verdict and confirmed termination; an unscored trial makes it
`incomplete`.

The overall `successRate` is the mean of per-case pass rates and stays `null`
until the plan is complete. `judgeUsage` aggregates judge input/output/cost
separately from execution usage. Reports show planned/recorded/scored/unscored/
missing trials, per-case results, driven turns, observations, judge evidence,
workspace changes and command output. HTML remains standalone under a strict
CSP with no external resources.

`compare` adds judge-route and role-list compatibility checks. Judge usage is
reported but excluded from comparison deltas; execution/runtime/route checks and
"historical, descriptive only" language are unchanged.

### Saved files

```text
RUN_ID/
  benchmark.sqlite
  plan.json
  snapshot/
    roles/
      <roleId>/
  fixtures/
    CASE_INDEX/
      workspace/
      checks/
  artifacts/
    TRIAL_ID/
      workspace/
  run.json
  report.html
  report.json
```

SQLite is the authoritative run/trial store; `run.json` is the final snapshot.
`plan.json` stores role ids/digests, local plugin entries as
`local:<sourceDigest>`, the effective judge config with `$env` references
unresolved, `gradersDigest`, cases and workspace digests. It never stores
absolute teammate or plugin paths. A process interruption leaves committed
trials readable and reports the run incomplete; restarting `run` creates a new
run.

### v1 compatibility

- v1 suites load and are upgraded in memory; `validate` reports
  `upgradedFromV1: true`.
- v1 run records, baseline catalog records and run directories are **not
  readable**. Re-run under v2 and recreate baselines. This is deliberate: v2
  records carry observations, turns and judge facts that a v1 record never
  captured, and inventing them would corrupt comparisons.
- fixture/check semantics, command defaults, termination confirmation, secret
  redaction, watch behavior and exit-code policy are unchanged.

## DSH capability notes

- **Teams** are durable only with the host session-persistence module, which the
  benchmark host mounts under the trial workspace. The creator is unmanaged and
  is not woken by peer messages, so a team case polls `team_status` from a later
  turn. Settlement waits for agents idle, graphs settled, loops terminal and no
  pending managed-member delivery/wake over five 200 ms quiet polls.
- **Loops** resolve the acting role (not the live session id) before dispatch;
  a two-round loop completes normally.
- **Graphs** run through the native outcome engine; blocked/refused ledgers are
  infrastructure errors, a stopped graph is a task failure.
- **Hooks** run for the acting role on `chat.message`,
  `tool.execute.before/after` and `event`; `inject` corrections reach a later
  prompt. Graph-worker sessions are excluded.
- **Functions** auto-activate (`auto_activate`, locked with `locked`) or through
  a `|name|` prefix, observe tools/signals, evaluate gates/transitions at turn
  end and render an active-functions/artifact block. The `|fn|` prefix is
  stripped from the admitted step; if the host rejects replacement, activation
  still happens and a debug record notes the degradation. Function handler
  modules, auto-continuation, HITL gate timeouts, `hooks.builtin`/`hooks.recovery`
  and cross-role execution are unsupported on DSH. Function state is in-memory:
  the kernel binds no persistence store and writes no `.rolebox/function-state*`
  file.
- **`|loop|` prefix dispatch** is unsupported; start loops with `loop_start`.

## Scope

Exit code `0` means every planned trial passed; `1` means the complete run
contains task failures; `2` means incomplete results (including unscored
infrastructure, invalid or cancelled trials); `130` means cancellation. Invalid
arguments or configuration fail before a run exists.

`validate` checks the suite, roles, judge, grader file and coverage without
importing provider plugins or calling a model. `doctor` adds static dsh module
resolution plus `judgeConfigured`, `judgeInheritsHostPlugins`, primary/teammate
routes and grader-test count; it always reports
`liveExecutionVerified: false`. Only a real run proves authentication and route
availability.

This version does not provide paired experiments, confidence intervals, CI
regression gates, container isolation, replay, benchmark pack import/export,
other hosts, or a complete host/plugin dependency lock. Keep the dsh
installation, provider plugins and local plugin source files unchanged for the
duration of a run; local plugin entries are checked against their digests before
and after import.
