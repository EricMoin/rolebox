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

presets:
  # Optional suite-local, self-contained DSH agent-preset declarations.
  local:
    - file: ./presets/focused.patch.yml
  # Optional explicit local sources: an installed declaration plus overrides.
  installed:
    - declaration: ../dsh-presets/standard.patch.yml
      patches:
        - ../dsh-profile/preset-overrides.patch.yml
  # A literal the preset must contribute to the real system prompt.
  expectPromptContains:
    focused: FOCUSED_MODE

target:
  host: dsh
  role: ./roles/coordinator
  teammates: [./roles/reviewer]
  provider: example-provider
  model: model-name
  preset: focused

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
  # Optional default judge role: a suite-relative directory or a declared id.
  role: ./roles/judge
  # Optional additional selectable judge roles (paths or declared ids).
  roles:
    - reviewer
  # Optional default judge agent preset and extra selectable preset ids.
  preset: standard
  presets:
    - focused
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

### Judge roles

`judge.role` selects a default rolebox role for the judge; an `llm_judge`
assertion may override it for that assertion with `role: <id>`. A reference
containing `/` is a suite-relative role directory resolved with the same rules
as `target.role` (inside the suite tree, no symlink escape, no `.rolebox`
segment). Any other reference is a role id that must already be declared by
`target.role`, `target.teammates` or a path entry in the same `judge` block; an
id never creates a role. Two different directories claiming one id is a load
error, and an unknown id fails with the list of valid ids. A judge role's
declared `model` must be absent, `judge.model` or
`judge.provider/judge.model`; anything else fails at load.

Every selected judge role (the default, each `judge.roles` entry and each role
named by a case assertion) is snapshotted at load, digested, and re-verified at
run start; a judge role edited after loading aborts before a run record is
created. A declared target role can be reused as-is, so no duplicate directory
is needed. The plan and run record store judge role ids, references, sources and
per-role digests; judge evidence records the verified activation. Judge role
contents are deliberately not part of the suite digest, matching target roles
(role contents are identified by per-role digests); a changed default role or
role id set is part of the digest.

`graders` names a suite-local JSONL file of grader self-tests (see below). It is
audit metadata: `gradersDigest` is stored in the plan and run record but is not
part of the suite digest or comparison compatibility, so editing only grader
self-tests never invalidates a baseline.

### Agent presets

A suite can select a real DSH agent preset for the target worker and for the
`llm_judge` judge. The preset is not just a recorded name: the trial and judge
children mount the `agentPresets` registry and the selected declaration, write
`meta.agentPreset` when creating the session, call `mount` in the session
`setup`, and prove the live composition before a verdict is trusted.

Two sources are supported, both explicit:

- `presets.local[].file` — a self-contained declaration file inside the suite
  tree, resolved like `target.role` (inside the suite, no symlink in any segment,
  no `.rolebox` segment, at most 256 KiB).
- `presets.installed[].declaration` plus optional `patches` — an authored path to
  a DSH installation/profile declaration file with up to eight ordered override
  patches. Nothing is read implicitly: no `$DSH_HOME`, no profile directory, no
  `~` or environment expansion and no credential source. A profile
  `cordis.patch.yml` that only overrides rows declares no preset and belongs in
  `patches`, never in `declaration`.

A declaration file is a Loader YAML list. The `@deepseek-ai/dsh-agent-preset`
row may be named directly (it joins the base composition) or wrapped in
`insert`; `insert` rows and by-id override rows are patch items applied on top
of the declared rows in order, followed by the explicit `patches` files. A
patch that matches no declared entry fails the load: a preset is never loaded
unpatched and never silently falls back to the unpatched definition.

```yaml
- insert:
    - id: preset-focused
      name: "@deepseek-ai/dsh-agent-preset"
      config:
        id: focused
        name: Focused mode
        description: Adds a focused-mode persona and file tools.
        order: 10
        plugins:
          - id: persona
            name: "@deepseek-ai/dsh-persona"
            config:
              text: "FOCUSED_MODE: answer only what the task asks."
          - id: file-tools
            name: "@deepseek-ai/dsh-tool-fs"
            config: {}
```

The same declaration without the `insert` wrapper is equivalent, and rows may
be mixed in one file: direct rows form the base composition while `insert` rows
and by-id overrides are applied on top of it.

```yaml
- id: preset-focused
  name: "@deepseek-ai/dsh-agent-preset"
  config:
    id: focused
    plugins:
      - name: "@deepseek-ai/dsh-tool-fs"
        config: {}
- id: preset-focused
  config:
    id: focused
    name: Focused mode
    plugins:
      - name: "@deepseek-ai/dsh-tool-fs"
        config: {}
      - name: "@deepseek-ai/dsh-tool-todo"
        config: {}
```

Select a preset with `target.preset`, `judge.preset` (suite default) and
`judge.presets` (extra selectable ids). An `llm_judge` assertion overrides only
the judge preset for that assertion with `preset: <id>`, exactly like `role`.
Every selected id must already be declared: an unknown, duplicate or conflicting
id fails at load with the available ids, and selecting any preset without a
`presets` block is a load error. There is no fallback to the default preset or to
no preset. A declared preset that is not selected is still syntax-checked but
does not enter the suite digest, is not materialized and is not re-verified.

**Preset and role stack.** A preset composition and a rolebox role are
orthogonal: the preset contributes tools, persona and other plugin rows, while
the role contributes its prompt section and role assets. Both remain required
evidence. The role prompt must still appear in the actual system prompt and the
live composition must be the selected revision, so a `complete: true` persona
that replaces the whole system prompt is an incompatible configuration that
fails as `invalid` instead of silently bypassing the role.

**Verification.** The children prove three layers from the live host `resolve`
accepts the declaration with no broken row; `composedPreset` and the session's
recorded preset both equal the selected id; and every row module the definition
requires is an active module of that revision. When
`presets.expectPromptContains.<id>` is declared, that literal must also appear in
the real system prompt of the first request. Anything else is `invalid` and
unscored. A runtime that cannot mount presets (missing Loader/registry/
declaration packages) or a materialized definition whose digest no longer matches
is an `infra_error`; timeout, unscored and usage semantics are unchanged.

**Reproducibility.** A declaration is frozen to a canonical JSON definition at
load; its digest is `sha256(canonicalJson(definition))`, so whitespace and
comments never change it while any configuration change does. Selected preset
ids, digests and the declared prompt marker are part of the suite digest, so
changing a preset or a marker makes historical runs incompatible. Only selected
presets are materialized under `snapshot/presets/<id>.json` and in each trial's
working directory; children re-read that file, refuse symlinks and re-check the
digest. The plan and run record store only id, source, digest and expected row
modules — never declaration paths.

**Limits.** Preset rows must name packages resolvable from the configured dsh
runtime (or the builtins `cordis:group`/`cordis:include`); relative, absolute and
`file:` module rows are rejected at load because a frozen definition must stay
reproducible across trial and judge directories. A row that resolves from
another installation still mounts, but `bench doctor` reports
`installation: "other"` and `expectPromptContains` is the final proof that its
contribution reached the model. The ids `standard` and `rolebox-workbench` are
DSH discovery presets: they change role prompt rendering and tool discovery, so
the same role under two presets is a different condition. The minimal benchmark
host has no profile Loader tree, so it does not derive `rolebox-workbench`;
declare it explicitly if you need it. A preset row that duplicates a module the
host already mounts globally can conflict; prefer rows the host does not
provide.

### Interaction responder

A suite can answer the target agent's `ask_user_question` calls. Without an
`interaction` block the tool is **not mounted**; the suite digest, run record,
plan, snapshots and HTML report are unchanged from a pre-interaction run, and an
episode that needs an answer simply fails its assertions: the benchmark never
fabricates one. Summary JSON (`bench run` and `bench report --format json`)
always carries an `interactionUsage` block, which is empty for an unconfigured
suite.

```yaml
interaction:
  responder: script              # script | simulator
  script:                        # suite default; a case may replace it entirely
    onUnmatched: error           # error | abort | timeout (default error)
    rules:
      - id: confirm-write
        match:                   # every declared criterion is ANDed
          questionId: confirm
          questionContains: overwrite
          # questionRegex: "^Confirm"    # compiled at load
          # headerContains: Confirm
          # optionsContainAll: [yes, no]
          # optionsContainAny: [yes]
          # batchSize: 1
          # any: true                    # the only catch-all; must be alone
        answer:
          selected: [yes]        # exact labels the question offered
          # custom: free text     # instead of labels, or alongside them
      - id: network-trouble
        match: { questionContains: network }
        abort: true              # reject the batch; the episode is still graded
  simulator:                     # responder: simulator only
    provider: example-provider
    model: model-name
    # plugins/env omitted -> inherit host.plugins / host.env
    timeoutMs: 60000             # default; must not exceed run.timeoutMs / 2
    role: ./roles/sim-user       # suite-relative directory or a judge-declared role id
    preset: sim-preset           # must be declared under presets
```

A case may replace the suite default script without merging it:

```json
{"id":"case-1","prompt":"Apply the change.","interaction":{"script":{"onUnmatched":"error","rules":[{"id":"confirm","match":{"questionId":"confirm"},"answer":{"selected":["yes"]}}]}},"assertions":[{"kind":"contains","value":"done"}]}
```

**Script precedence and batch semantics.** Rules are evaluated in authored
order and the first match per question wins; a later rule never overrides an
earlier one, and every declared `match` criterion is ANDed. `any: true` is the
only catch-all and must be the only criterion; `batchSize` matches the whole
batch. A batch is all-or-nothing: one question without a match (or with an
answer the question cannot accept) settles it, the tool call receives one error,
and no partial answer is ever returned. The first non-answer decision in
question order wins. Answers are returned one item per question id in request
order; `selected` uses exact offered labels (never option indices), and a
skipped question is not expressible — every question needs an explicit
decision. `onUnmatched: error` records an `unmatched` ask and makes the trial
`invalid` (unscored); `onUnmatched: abort|timeout` records an intentional
scenario outcome, rejects the batch as a tool error and grades the episode
normally. Script loads reject duplicate rule ids, an empty `match`, a bad
`questionRegex`, an unoffered or oversized `selected` label at answer time, and
more than one of `answer` / `abort` / `timeout`.

**Simulator.** `responder: simulator` runs one isolated child process per ask:
it boots the same minimal host with the simulator's own provider plugins, an
optional rolebox role (`role`) and/or DSH agent preset (`preset`), verifies the
route, the active role and the live preset composition, sends one bounded
instruction containing the question batch and the scenario prompts (never the
case assertions or workspace), and requires exactly one strict JSON answer
block. `role` must be a suite-relative role directory or an id already declared
by `judge.role`/`judge.roles`; the target role and its teammates can never act
as the simulated user, so pointing `role` at either is a load error. The
simulator cannot ask questions itself, and a simulator preset must
not require the ask tool (that host does not mount it). A roleless simulator is
allowed but is weak evidence of an independent user, so configure a role and a
preset for real evidence. Its `timeoutMs` must not exceed half of
`run.timeoutMs`, and the runtime clamps each ask to half of the remaining trial
budget (at least 1,000 ms after the 10 s startup allowance); with less than that
left the ask is recorded as `infra_error` without spawning anything, so a
simulator can never starve the episode into a `task_timeout` that would be
scored as a task failure.

**Failure classification.** Script `abort`/`timeout` are intentional scenario
outcomes and stay graded. An unmatched or invalid script, a simulator
spawn/route/preset/role/timeout/invalid-answer fault, an unconfirmed simulator
teardown or an invalid interaction request make the trial `invalid` or
`infra_error`, which are unscored — never `task_failure` or a zero score. An ask
cancelled by the trial deadline or an external cancel is recorded as cancelled
and keeps the existing cancellation behavior. Every attempted ask is recorded
with its sequence, responder kind, bounded question batch, matched rule ids,
answers, outcome, duration, diagnostic and simulator identity/usage/activation;
an unconfirmed teardown sets `result.terminationConfirmed: false`, aborts the run
and retains the trial directory.

**Isolation and limits.** One responder per trial, one child per ask, and a
private temporary root for each ask (the child never sees the trial workspace,
role snapshot or checks). A simulator child is deliberately not detached: it
stays in the trial worker's process group so a runner group kill reaps it, while
cancellation signals the direct child only and escalates SIGTERM → SIGKILL.
Selection adds a simulator dimension: `interaction.simulator.preset` must be
declared and joins the selected preset set, the role is snapshotted at load and
re-verified before the run, and both are carried by digest. The interaction
condition (responder, script digest, simulator provider/model/timeout) is part
of comparison compatibility; a later simulator-role or preset revision is
identified by its digest and only adds a warning, like judge roles.

A selected preset that mounts `@deepseek-ai/dsh-tool-ask-user` while the suite
configures no `interaction` block still loads: the row's `userQuestions`
injection is unsatisfied, so the tool row stays inactive, and on a host that
mounts the service without an answerer an ask fails with `NO_PROVIDER`. That is
intentional and not an error — a suite without a responder keeps its suite
digest, run record, plan, snapshots, HTML report and ask-tool behavior unchanged
(summary JSON still gains an empty `interactionUsage` block). `validate` and
`doctor` surface it as a non-fatal diagnostic only when it applies:
`presetMountsAskToolWithoutResponder:
true` plus the sorted `presetsMountingAskToolWithoutResponder` ids. The fields
are absent otherwise and never change exit codes.

Human-live interaction, approvals and plan review are out of scope; only the
blocking `ask_user_question` mode is mounted, not timed questions.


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
| `judge.role` | none (roleless judge) | directory path or declared role id |
| `judge.roles` | `[]` | 0–8 references |
| Judge roles selected when roles are configured | 0 (roleless judge) | 1–16 after resolution |
| `target.preset` | none | declared agent preset id |
| `judge.preset` | none (no judge preset) | declared agent preset id |
| `judge.presets` | `[]` | 0–8 unique declared preset ids |
| `llm_judge.preset` | `judge.preset` | declared agent preset id |
| `presets.local` | `[]` | 0–16 suite-local declaration files (≤ 256 KiB each) |
| `presets.installed` | `[]` | 0–16 declaration sources, ≤ 8 patches each |
| `presets.expectPromptContains` | `{}` | ≤ 16 declared preset ids; value 1–200 characters |
| Selected agent presets (target + judge + simulator set) | 0 | 0–16 after resolution |
| `interaction.responder` | none (ask tool unmounted) | `script` or `simulator` |
| `interaction.script.rules` | required for the script responder | 1–64 rules |
| `interaction.script.onUnmatched` | `error` | `error`, `abort` or `timeout` |
| `interaction.simulator.plugins` | inherited from `host.plugins` | 0–32 |
| `interaction.simulator.env` | inherited from `host.env` | 0–64 unique names |
| `interaction.simulator.timeoutMs` | `60000` | 1,000–600,000 ms and ≤ `run.timeoutMs / 2` |
| `interaction.simulator.role` | none (roleless simulator) | suite-relative directory or judge-declared role id; never the target or a teammate |
| `interaction.simulator.preset` | none | declared agent preset id |
| `graders` | none | file ≤ 8 MiB, ≤ 256 tests |
| `dataset` | `cases.jsonl` | file ≤ 16 MiB, 1–1,000 cases |
| Case line | — | ≤ 4 MiB |
| Turns per case | `[]` | 0–19 follow-ups (20 prompts total) |
| Prompt budget per case | — | ≤ 256 KiB of prompt + turns |
| Assertions per case | required | 1–64 |
| `llm_judge` per case | — | 0–4 |
| `run.repetitions` | `1` | 1–20 |
| `run.concurrency` | `1` | 1–8; number of trials in flight, not roles |
| `run.timeoutMs` | `120000` | 100–3,600,000 ms (whole episode) |

### Concurrency and cancellation

`run.concurrency` (default `1`, range 1–8) bounds how many **trials**
(`case × repetition`) are processed at once. It is a trial scheduler, not a role
scheduler: a suite measures one `target.role`, and teammates are roles that an
individual trial may dispatch internally. Each executing trial gets its own
worker process, temporary workspace, copied role and preset snapshots and
private state roots; concurrent trials share only the read-only run snapshot
directories, the run store and the in-memory record. The runner starts exactly
`run.concurrency` consumers and claims each planned job once, so at most
`min(run.concurrency, plannedTrials)` trials are in flight.

There is deliberately no global concurrency cap, provider rate limit, judge
limit or automatic retry: graph, team and subagent activity inside a trial is
managed by the worker and multiplies with the outer trial concurrency. Choose a
concurrency that the provider quota and the cost budget can absorb. Provider
throttling — a rate-limit response or an upstream request timeout, for example —
belongs to provider capacity and external-caller tolerance: it is recorded as
that trial's task or infrastructure evidence, is never attributed to a role
concurrency policy, and never becomes a runner-side retry or limit.

`run.concurrency` is part of the frozen suite condition: it enters the suite
digest together with `repetitions` and `timeoutMs`. Changing it changes resource
contention, throttling exposure and trial-internal orchestration timing, so
historical comparisons are `incompatible` and a baseline must be re-run at the
same concurrency.

A trial-local infrastructure failure that prevents scoring —
temporary-directory creation, trial workspace/role/preset materialization,
artifact capture or temporary-directory cleanup after an already completed
episode — never aborts the run: sibling trials keep running. A creation or
materialization failure leaves the trial unscorable and is recorded as
`infra_error`/`unscored`, settling the run as `incomplete` with the full planned
denominator. Artifact capture or temporary-directory cleanup failure in an
already completed episode keeps the completed episode and downgrades its grade
to `unscored`, recording `completed` + `unscored` when the episode itself
completed, and likewise settling the run as `incomplete`. A cleanup failure
after an already scored `task_failure` or `task_timeout` episode is not a
scoring-preventing failure: the trial keeps its real task status and `fail`
grade, appends only the `Trial workspace cleanup failed.` diagnostic, and the
run remains `completed` because every planned trial has a scored verdict and
confirmed termination; the leaked temporary directory is never counted as a
`task_failure`, a zero score or an unscored trial.

A run aborts when worker termination cannot be confirmed: an execute rejection
with no prior abort, a worker or grader reporting `terminationConfirmed: false`,
or a thrown grader exception, which cannot confirm its own teardown either. The
triggering trial is `infra_error` with `terminationConfirmed: false` and keeps
its temporary directory for inspection. A grader that only fails to confirm its
own teardown, or a grader that throws, keeps its `completed` episode — and, for
a workspace case, its workspace evidence — and is `unscored` with
`grade.terminationConfirmed: false`; a thrown grader exception records
`Grading failed; cleanup could not be verified.` in `grade.error` and retains
the trial's temporary directory. Started siblings
observe the shared abort and are recorded as `cancelled`, and every unstarted job
is recorded as `cancelled` without executing. An external `AbortSignal` or
`SIGINT` propagates the same way without a triggering trial. The run resolves as
`incomplete` and still writes `run.json`; `bench run` exits `130` when interrupted
through its `SIGINT` handler (an aborted programmatic run is an incomplete
result, exit `2`).

A run-level setup failure after the run record exists — shared snapshot
materialization, frozen fixture copies or `plan.json` writing — records every
planned trial as `cancelled`, writes the final snapshot when the store can
settle, and rejects unless the run was already externally cancelled. A failed
`store.recordTrial` write keeps the trial in memory, continues the remaining jobs
and marks the run `incomplete`; the store stays authoritative and `run.json` is
still written when the store can settle. Only a run-level setup failure or a
store that cannot write the final snapshot rejects the call. `onTrial` callback
exceptions are isolated from records, scores and the run status.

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
`hooks`, `subagents`, `skills`, `references`, `interactions`. Only own properties
are read; `__proto__`, `constructor` and `prototype` are rejected, as is an index
beyond an array.

```jsonl
{"id":"tool-use","prompt":"Read note.txt.","workspace":{"fixture":"./fixtures/hook"},"assertions":[
  {"kind":"observed","selector":"tools.byName.read","gte":1},
  {"kind":"observed","selector":"hooks.record-tool.invocations","gte":1}
]}
```

Evidence stores the selector and the resolved JSON value, capped at 4 KiB with a
truncation flag. Observations contain only ids, names, enums, counts and
booleans — never model text, prompts, goals, memory contents, function artifacts
or tool argument values. `interactions` appears only when the suite configures a
responder and carries ask counts by outcome plus, for a simulator, the role and
preset ids, their verified flags and the summed simulator token usage; on an
unconfigured run an `interactions.*` selector resolves `found: false` and its
assertion fails. `subagents.sessions` counts the unique non-primary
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
the effective judge plugins, sends one bounded user message and returns exactly
one structured verdict. When the assertion selects a judge role, the child
applies rolebox against the materialized judge-role directory, activates the
role on the judge session and verifies the actually active role, the wire
provider/model route and that the resolved role prompt reached the model as
system context. The role prompt is never concatenated into the judge message: it
arrives through rolebox's normal system-prompt contribution, so role skills,
functions and hooks run with their real host semantics. The judge workspace is
an empty private directory, so a judge role grades from the prompt (rubric,
driven prompts, output, optional workspace summary and observations) rather than
reading the evaluated workspace:

```json
{"verdict":"pass","score":0.9,"reason":"...","evidence":["..."]}
```

A requested role that cannot be resolved, activated or verified is `invalid`
and the assertion is unscored; there is no silent fallback to a roleless judge
or to a different role. A verdict produced without the requested activation, or
an activation that was not requested, is likewise unscored. A roleless judge
(no `judge.role` and no assertion `role`) keeps the previous behavior exactly
and records no activation.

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

The judge can also compose a DSH agent preset. `judge.preset` sets the suite
default and `preset: <id>` on an assertion overrides it for that assertion; see
[agent presets](#agent-presets). The judge child mounts the registry and the
selected declaration, records `meta.agentPreset`, mounts the preset in `setup`
and verifies the composition (plus the declared prompt marker) before the verdict
is trusted. Preset and judge role stack: both must be verified, and a preset must
never replace the role prompt. A judge that cannot resolve or mount the selected
preset is `invalid` and the assertion is unscored; a runtime that cannot mount
presets is `infra_error`. Judge capability rows can still be configured through
`judge.plugins`, which are resolved, source-digested and frozen like host
plugins.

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
{"id":"judge-role-override","assertion":{"kind":"llm_judge","rubric":"...","minScore":0.5,"includeWorkspace":false,"role":"reviewer"},"input":{"output":"..."},"expect":{"passed":true,"verdict":"pass","judge":{"verdict":"pass","score":0.9,"reason":"...","evidence":[],"role":"reviewer","activatedRole":"reviewer"}}}
{"id":"judge-preset-override","assertion":{"kind":"llm_judge","rubric":"...","minScore":0.5,"includeWorkspace":false,"preset":"focused"},"input":{"output":"..."},"expect":{"passed":true,"verdict":"pass","judge":{"verdict":"pass","score":0.9,"reason":"...","evidence":[],"preset":"focused","activatedPreset":"focused"}}}
```

`input` builds a synthetic worker result (`status` defaults to `completed`,
`output` to `""`, `stopReason` to `turns_complete`), optionally with turns,
observations and a workspace fixture/checks snapshot. `expect.passed` must equal
`expect.verdict === "pass"`. `expect.judge` is required for `llm_judge` and
forbidden otherwise; `verdict: "unscored"` requires `errorContains` or an
`infra`/`timeout` judge sample.

A judge verdict sample may declare `role` (the expected observed activation role
id) and `activatedRole` (the role the canned transport claims; it defaults to
the requested id and `null` reports no activation). Both are validated at load:
`role` must equal the role the suite resolves for that assertion, and
`activatedRole` requires `role`. The report exposes `expected.role` and
`observed.role`; if a sample declares `role` and grading produced `pass` or
`fail`, the observed activation role must match. A missing activation, an
unexpected activation or a mismatched route makes the assertion unscored and is
asserted through `errorContains`.

A judge verdict sample may likewise declare `preset` (the expected observed
preset id) and `activatedPreset` (the preset the canned transport claims; it
defaults to the requested id and `null` reports no activation). `preset` must be
the preset the suite resolves for the assertion, and `activatedPreset` requires
`preset`. The report exposes `expected.preset` and `observed.preset`. When the
suite selects judge presets, coverage requires at least one preset activation
sample, and `validate` reports `judge preset activation sample` when it is
missing. Grader samples can add a judge preset to the recorded set, because every
preset is declared up front.

Grader samples never enlarge the recorded judge role set. A sample assertion's
`role` must already be selected by the suite (the `judge.role` default, a
`judge.roles` entry, or a role named by a case `llm_judge` assertion);
otherwise `test-graders` reports that role as not configured for the suite.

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
fixture/check contents, provider/model, the effective judge configuration and —
only when judge roles are configured — the judge default role and role id set,
but deliberately not role file contents (that is the role digest), so two role
revisions can share one suite. The digest also covers `run` (`repetitions`,
`concurrency`, `timeoutMs`), so changing the number of parallel trials changes
the frozen execution condition and makes historical comparisons incompatible;
re-run the baseline at the same concurrency.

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

Trial-local infrastructure failures that prevent a trial from being scored, and
cancellation, leave the run `incomplete` with a full planned denominator; they
are never `task_failure` or a zero score.
A grader that cannot confirm its own teardown keeps the `completed` episode but
is `unscored` with `grade.terminationConfirmed: false`; a thrown grader exception
cannot confirm its teardown either, aborts the run and records the same shape. An
`onTrial` callback exception is isolated from records and scores.

For completed trials, `turns` lists each driven turn, `output` is the final
driven turn, and `stopReason` is `turns_complete` or `stop_when`. Failed episodes
record `turn_failed` when a driven turn started and `not_started` otherwise.
Observations are bounded evidence produced after settlement and before teardown.

The run record (`schemaVersion: 2`) stores the primary role, sorted roles and
per-role digests, composite `roleDigest`, the selected target preset
(id/source/digest) when configured, the effective judge route plus the judge
default role and per-role digests when judge roles are configured, the judge
default preset and per-preset digests when judge presets are selected, optional
`gradersDigest`, trials with v2 results and grades. A trial's
`result.presetActivation` records the verified composition (id, source, digest,
active-module digest and count, and whether the declared prompt marker was
verified); a completed trial that omits it, or reports a different id, digest or
source than the suite selection, is unscored. `grade.assertions[]` adds
`skipped`, `judge`, `observed` and a bounded `detail`; `judge` evidence exists
only on `llm_judge`, `observed` only on `observed`, `command` only on `command`
and `path` only on file assertions. A run is `completed` only when every planned
trial has a scored verdict and confirmed termination; an unscored trial makes it
`incomplete`.

A run configured with interaction stores `interaction` (responder, the script
digest over the default script and every case override, and the simulator
route/timeout with role and preset digests) and each trial may carry
`result.interactions` with bounded ask evidence: outcome counts, matched rule
ids, question ids, answers, durations and simulator identity, usage and
activation. A completed trial that ran a responder must serialize that evidence;
a trial that ran the script responder but has no effective script, or a recorded
`fatal` whose status differs from the final trial status, is unscored evidence
rather than a trusted result. Observations expose the same counts under the
optional `interactions` root (ids and booleans only), and the HTML report adds an
interaction evidence section per trial plus simulator usage rows. Simulator usage
is aggregated separately from target and judge usage, so it never changes the
target score or its deltas.

The overall `successRate` is the mean of per-case pass rates and stays `null`
until the plan is complete. `judgeUsage` aggregates judge input/output/cost
separately from execution usage. Reports show planned/recorded/scored/unscored/
missing trials, per-case results, driven turns, observations, judge evidence,
workspace changes and command output. HTML remains standalone under a strict
CSP with no external resources.

`compare` compares the judge condition (provider/model/timeout) only, so a
judge-role revision does not make runs incompatible; the same judge role ids
with different digests add a warning instead. Agent preset content, selection
and declared prompt markers are part of the suite digest, so changing a preset
makes runs incompatible without a separate warning. Judge usage is reported but
excluded from comparison deltas; execution/runtime/route checks and
"historical, descriptive only" language are unchanged.

### Saved files

```text
RUN_ID/
  benchmark.sqlite
  plan.json
  snapshot/
    roles/
      <roleId>/
    judge-roles/
      <roleId>/
    simulator-roles/
      <roleId>/
    presets/
      <presetId>.json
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
If a per-trial SQLite write fails, the trial is retained in memory and in the
final `run.json`, the run is `incomplete`, and the SQLite view may report that
trial as missing; `bench report` still reads the committed SQLite rows. A run
rejected by a shared setup failure may still leave a final `run.json` when the
store could settle.
`plan.json` stores role ids/digests, local plugin entries as
`local:<sourceDigest>`, the effective judge config with `$env` references
unresolved plus judge role ids/references/sources/digests when configured,
selected preset ids/sources/digests with their expected row modules and declared
prompt markers, `gradersDigest`, cases and workspace digests. It never stores absolute teammate,
judge-role or plugin paths. A process interruption leaves committed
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
- **Interaction** requires `@deepseek-ai/dsh-user-questions` and
  `@deepseek-ai/dsh-tool-ask-user` at the configured runtime version; both are
  resolved only when a suite configures `interaction`, so a suite without it
  keeps working on a runtime that does not ship them. `bench doctor` reports
  their resolvability and exits `2` when they are missing. The host rejects a
  subagent caller before any answerer runs, so a subagent cannot ask; the
  benchmark mounts the legacy blocking tool only, and timed questions, approvals
  and human-live answers are not supported.
- **Agent presets** are mounted from an explicit declaration source. The minimal
  host mounts the real Loader and anchors preset row resolution to the configured
  runtime, so a trial's working directory cannot inject modules. Rows must name
  packages (not suite-local files), and the benchmark host does not derive
  `rolebox-workbench`.

## Scope

Exit code `0` means every planned trial passed; `1` means the complete run
contains real task failures; `2` means incomplete results, including unscored
infrastructure, invalid or cancelled trials, concurrency cancellation and
trial-local infrastructure failures that prevent scoring; `130` means
cancellation. A cleanup failure after an already scored `task_failure` or
`task_timeout` does not make the run `incomplete`: the trial keeps its real
status and `fail` grade, the run stays `completed`, and it exits `1` when real
task failures are present. Invalid arguments or configuration fail before a run
exists.

`validate` checks the suite, roles, judge, judge roles, presets, interaction,
grader file and coverage without importing provider plugins or calling a model;
its JSON reports `judgeRole`, `judgeRoles`, a `presets` block (`target`,
`judgeDefault`, `judgeSelected`, `declared`, `selected` with
digests/modules/prompt flags) and, only when configured, an `interaction` block
(`responder`, `scriptDigest`, `casesWithScript`, `rules`, `onUnmatched`, and the
simulator route, timeout, role/preset digests and plugin/env inheritance).
Both commands also report, only when a selected preset mounts the ask tool
without an `interaction` block, `presetMountsAskToolWithoutResponder: true` and
the sorted `presetsMountingAskToolWithoutResponder` ids. That diagnostic is
non-fatal and does not affect either exit code: such a suite still loads and the
tool row stays inactive.
`doctor` adds static dsh module resolution plus `presetRuntime`, per-preset row
module resolution (`resolved` and `installation: "runtime" | "other"`),
`judgeConfigured`, `judgeInheritsHostPlugins`, `judgeRole`, `judgeRoles`,
primary/teammate routes, grader-test count and, when interaction is configured,
`interactionConfigured` with the `interactionRuntime`
(`available`/`version`/`diagnostic`); it exits `2` when a required preset row
module or the interaction packages cannot be resolved and always reports
`liveExecutionVerified: false`. Only a real run proves authentication and route
availability. `test-graders` grades canned samples only: it never mounts the ask
tool, calls no model and exercises no responder.

This version does not provide paired experiments, confidence intervals, CI
regression gates, container isolation, replay, benchmark pack import/export,
other hosts, or a complete host/plugin dependency lock. Keep the dsh
installation, provider plugins and local plugin source files unchanged for the
duration of a run; local plugin entries are checked against their digests before
and after import.
