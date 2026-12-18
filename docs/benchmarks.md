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
has no default model picker. A matrix candidate's `role` and `teammates` follow
the same rules per candidate; see [candidate matrices](#candidate-matrices).

Every role position above — `target.role`, `target.teammates[]`,
`candidates[].role`, `candidates[].teammates[]`, `judge.role`, `judge.roles[]`
and `interaction.simulator.role` — also accepts a git role reference object
`{ source, roleId, ref?, commit? }` instead of a suite-relative path or declared
id. String references keep the exact legacy behavior; see
[Git role sources](#git-role-sources) for the pinning, lock, cache, model
rewriting and provenance contract.

`host.moduleRoot` is the directory containing the package manifest of the dsh
installation to resolve. Use one compatible set of dsh packages. If omitted,
resolution starts from the rolebox installation.

`judge` is required when any case uses `llm_judge`. When `judge.plugins` is empty
the already-resolved `host.plugins` are inherited; when `judge.env` is empty
`host.env` is inherited. Explicit non-empty lists override and are resolved and
digested independently. An effective judge with no plugin list is a spec error.

### Candidate matrices

A suite measures either one `target` or a `candidates` matrix, never both. A
matrix declares 1–8 candidates that share the suite's cases, fixtures, judge,
presets, interaction condition and `run` settings, so one run compares several
role configurations under the same frozen evaluation conditions:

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
`candidates` (a v1 suite with `candidates` fails with `candidates require
schemaVersion 2`). Candidate ids use the suite identifier pattern, are unique,
and every canonical output (digest, plan, record, schedule, summaries and
comparisons) sorts candidates by id, so authored order is not semantic. Within
one candidate the primary and teammate role ids must be unique; across
candidates the same role id may appear only when every reference resolves to the
same real directory (for example one shared reviewer teammate), and two
different directories claiming one role id fail at load with `Role id "<id>" is
declared by two candidates with different directories`. Candidate presets must
be declared under `presets`; every candidate role directory is snapshotted,
materialized and re-verified at run/watch start, fixtures and presets are shared
once, and the interaction simulator must be independent of every candidate role
and teammate. Judge role references may name any candidate role, and the total
plan `cases × repetitions × candidates` is capped at 20,000 trials at load. A
one-candidate matrix is allowed and remains distinct from `target`.

`schedule.mode` is `interleaved` by default, `sequential`, or `random`; `random`
requires an integer `seed` (0–4,294,967,295) and other modes forbid a seed.
`interleaved` schedules one job per slot `(case, repetition)` across all
candidates in a rotating order so every block of `C` consecutive scheduled jobs
covers all candidates; `random` uses seeded Fisher–Yates over the sequential
order. The effective schedule (`mode` and optional `seed`) enters the matrix
suite digest, `record.schedule` and `plan.json.schedule`, and
`plan.json.schedule.order` records the full ordered plan. Trial identity is the
explicit triple `(candidateId, caseId, repetition)` with the existing
zero-padded global trial id (`000000`…), and `plannedTrials = caseIds ×
repetitions × candidates`. Completion still requires every planned trial to be
recorded, scored and termination-confirmed across all candidates.

The matrix digest replaces the single `target` digest part with sorted candidate
definitions (`id`, `provider`, `model`, sorted `teammateIds`, optional selected
preset digest ref) plus `schedule`. Candidate role contents are identified by
per-candidate role digests stored in `plan.json`, `run.json` and SQLite, not by
the suite digest; changing candidate ids/routes/teammate ids/presets or schedule
mode/seed makes matrix runs incompatible and requires a fresh baseline. A
single-target suite (no `candidates`) keeps its exact pre-P1 suite digest bytes,
plan and job order: candidate and schedule fields are never added to a
single-target digest or plan, and old v2 records without candidate fields remain
readable. Matrix records add `candidates` entries (`id`, `primaryRoleId`,
`provider`, `model`, sorted roles/digests, composite `roleDigest`, optional
`targetPreset`) plus `schedule` (`mode`, optional `seed`, `trialCount`);
matrix plans add `candidates` entries (`id`, `primaryRoleId`, `target` with
`host`/`provider`/`model`/optional selected `preset`, sorted roles/digests and
composite `roleDigest`) and `schedule` including `order`; matrix trials add
`candidateId`. The existing SQLite tables and `(run_id, id)` primary key are
unchanged.

### Judge roles

`judge.role` selects a default rolebox role for the judge; an `llm_judge`
assertion may override it for that assertion with `role: <id>`. A reference
containing `/` is a suite-relative role directory resolved with the same rules
as `target.role` (inside the suite tree, no symlink escape, no `.rolebox`
segment), and a mapping reference is a [git role source](#git-role-sources)
materialized with the judge route. Any other reference is a role id that must
already be declared by `target.role`, `target.teammates` or a path/git entry in
the same `judge` block; an id never creates a role. Two different directories claiming one id is a load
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
| `candidates` | none (single `target`) | 1–8; mutually exclusive with `target` |
| `candidates[].teammates` | `[]` | 0–16 directories per candidate |
| `candidates[].preset` | none | declared agent preset id |
| `schedule.mode` | `interleaved` | `interleaved`, `sequential` or `random`; only with `candidates` |
| `schedule.seed` | none | required for `random`, forbidden otherwise (0–4,294,967,295) |
| Planned trials | — | `cases × repetitions × candidates` ≤ 20,000 |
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
| Selected agent presets (target/candidate + judge + simulator set) | 0 | 0–16 after resolution |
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
(`case × repetition`, or `candidate × case × repetition` for a matrix) are
processed at once. It is a trial scheduler, not a role scheduler: a trial
measures one `target.role` or one matrix candidate role, and teammates are roles
that an individual trial may dispatch internally. Each executing trial gets its own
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

The worker drives one turn at a time and records every driven turn in `turns`
(and the last driven turn in `output`). After the driven episode, asynchronous
orchestration work — a graph or loop completion notice, a team delivery, or a
native subagent/agent message — can wake the primary session. The final
assistant text of the last completed wake turn becomes `result.finalReply`
(`output`, source, turn and truncation flags) and is the default graded output
for assertions without `turn`; driven turns stay intact, explicit `turn`
assertions still select driven turns, and `stopWhen` applies only to driven
turns. A waiting or graph-declared first reply never overwrites the final reply.
Only host inbox source kinds `rolebox`, `subagent-settled`, `agent-message` and
`team-message` count as async wakes, only turns completing after the driven
episode are considered, known `[RECOVERY]` rolebox notices and non-waking
context injection are excluded, and a rolebox notice is accepted only when the
trial actually observed async orchestration state (graph, loop, team, another
session or native wake). Unattributable, empty, tool-only, aborted or unrelated
wake turns never become the final reply: default selection falls back to the
last driven turn. Wake turns are still counted in observations.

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
| `observed` | `selector`, exactly one of `equals`/`gte`/`lte`/`contains`; optional `where` (1–8 conditions, exactly one of numeric `equals`/`gte`/`lte`) | Selector resolves (with `where`, to an array) and the comparator holds, or the matched element count satisfies the count comparator |
| `llm_judge` | `rubric` 1–20,480, `minScore` 0–1 (0.5), `includeWorkspace` (false), optional `turn` | Judge verdict is `pass` **and** score ≥ `minScore`; infra failures are unscored |
| `file_exists` | `path` | Regular file exists in the captured workspace |
| `file_equals` / `file_contains` | `path`, `value` ≤ 16,384 | Captured file text equals/contains `value` |
| `command` | `argv` 1–64 × ≤4,096, `timeoutMs` (10,000), `expectedExitCode` (0) | Exit code matches before the deadline, cleanup confirmed |

`turn` is 1-based into the driven turns. Without `turn`, assertions grade
`result.finalReply.output` when a post-episode async wake produced one and fall
back to the last driven turn otherwise; `llm_judge` uses the same selection.
Selecting a turn the episode never produced is an assertion failure, not an
infrastructure error. The default output semantics changed in the P0 suite
semantics version, so pre-change baselines must be re-run.

`file_*` and `command` require `workspace`; `command` containing `{checks}`
requires `workspace.checks`. `observed` may be used with or without a workspace.
Regex patterns and `stopWhen.regex` are compiled at load; JSON schemas and
observed selectors are structurally validated at load, so an unsupported schema
fails validation instead of never passing at runtime.

### Observed selectors

Selectors are dot-separated segments with optional `[n]` array indices, at most
200 characters and 12 segments. The first segment must be one of the allowlisted
roots: `turns`, `tools`, `team`, `graphs`, `loops`, `memory`, `functions`,
`hooks`, `subagents`, `skills`, `references`, `interactions`, `sessions`,
`fileEvents` and `trace`. Only own properties are read; `__proto__`,
`constructor` and `prototype` are rejected, as is an index beyond an array.

```jsonl
{"id":"tool-use","prompt":"Read note.txt.","workspace":{"fixture":"./fixtures/hook"},"assertions":[
  {"kind":"observed","selector":"tools.byName.read","gte":1},
  {"kind":"observed","selector":"hooks.record-tool.invocations","gte":1}
]}
```

Evidence stores the selector and the resolved JSON value, capped at 4 KiB with a
truncation flag; for a `where` query the evidence `actual` is the matching
element count (a number) with `truncated: false`. Observations contain only ids,
names, enums, counts and booleans — never model text, prompts, goals, memory
contents, function artifacts, file contents, tool argument values or
machine-absolute paths. `interactions` appears only when the suite configures a
responder and carries ask counts by outcome plus, for a simulator, the role and
preset ids, their verified flags and the summed simulator token usage; on an
unconfigured run an `interactions.*` selector resolves `found: false` and its
assertion fails. `subagents.sessions` counts the unique non-primary
sessions observed during the trial, including durable team peers and graph
worker sessions; `subagents.graphNodes` and `subagents.teamMembers` count the
graph nodes and team members in the same snapshot. Graphs are ordered by graph
id and loops by start time, and both lists are capped at 32 entries.

Observations include the compiled graph topology. Each graph node records its
compiled `agent`, and each graph adds `edges` (`from`, `to`, `outcome`; capped
at 128), `loopGroups` (`id`, member `nodes` capped at 64, `maxTraversals`,
`continuationOutcome`, `exitOutcome` and current `traversals`; capped at 16),
`terminalOutcomes` (`node`, `outcome`; capped at 64) and an optional stop
reason (`loop-exhausted`, `progress-stalled`, `unreachable-pending-node`, `control-stopped`).
Each graph node also records its attempt `status` (`pending`, `dispatched`,
`settled` or `cancelled`); a run a trusted control stop ended records its
abandoned attempts as `cancelled` and its stop reason as `control-stopped`.
Selectors such as `graphs[0].nodes[0].agent`, `graphs[0].edges[0].to`,
`graphs[0].loopGroups[0].maxTraversals`, `graphs[0].terminalOutcomes[0].node`
and `graphs[0].stopReason` resolve on observation records; labels are sanitized
and capped like every other observation label.

### Trace observations and query assertions

Observation version 3 is the single current schema: it keeps the graph-topology
sections and adds bounded sections plus an optional graph origin. The asset
fields are additive optionals — a tree without them parses to the exact same
shape:

- `sessions` (capped at 64; ordered primary first, then first-seen order with a
  session-id tie-break): `session`, `parent` (nullable), `primary`, `kind`
  (`primary`/`subagent`/`other`), `relation` (`primary`/`descendant`/`other`),
  `roleId`/`roleSource`, `agent`/`agentSource`, `lineageSource` (`primary`,
  `subagent-start`, `session-header`, `graph-origin`, `unknown`), optional
  `graph` dispatch binding (`graph`, `node`, `attempt`), per-session `tools`
  (`total`, `errors`, `byName` capped at 32 keys with excess folded into
  `other`), per-session `files` counts (`reads`, `writes`, `deletes`,
  `repeatedReads`, `changedReads`, `freshReads`, `independentReads`,
  `finalReads`, `errors`) and, when the host reports asset telemetry, an
  optional `assets` summary derived from the retained `assetEvents` prefix
  (`skills`/`references` each `{ ok, failed }`, plus counts of successful
  events with `beforeFirstWrite`, `beforeFirstWriteInTurn` and
  `beforeFirstGraphDeclare` true; zero-load sessions report zero counts).
  Attribution precedence is primary role, graph node agent mapped
  through the resolved role catalog to its owning root role, team member role,
  subagent provider mapped through the catalog, then the active role; anything
  unobserved stays `null` with `unknown` source (no id-splitting or guessing).
  Lineage comes from `subagent/start`, the session header parent, or the graph
  declaration origin fallback; nested graphs declare an origin session.
- `fileEvents` (capped at 256, ordered by `seq`): bounded filesystem activity
  captured from the real host `fs/observed` event — native host file tools and
  the rolebox `hashline_read`/`hashline_edit` tools, which report real reads and
  writes through an optional host observation port (`seq`, elapsed
  `at`, `actor` with session/role/agent/relation, `tool`, `op`
  `read`/`write`/`delete`/`other`, `workspace`, normalized `path`, hashed
  `version`, `exists`, call-level `result`, read-only `readClass`
  `first`/`repeat`/`changed`, `fresh`, `independent`, `final` and optional
  `lastMutation` with its actor attribution). Workspace paths become
  workspace-relative POSIX paths; longer or control-character paths become
  `~long/<hash>` and external paths become `~external/<hash>` (never a raw
  absolute path, basename, file content or raw version token; present version
  tokens are hashed opaque host freshness tokens comparable within the trial).
  A read is `fresh` only when the latest *preceding* write on the same path has
  the same version token; `independent` additionally requires a different
  session; `readClass: "repeat"` means the same session reread the same version
  with no intervening mutation and `"changed"` means it reread after a change.
  Every read also carries `final`: it is `fresh` **and** no later write/delete
  on the same path was observed anywhere in the trial, including fs observations
  beyond the 256-event storage cap (the recorder keeps a compact latest-mutation
  map per path over all observed events). `final` is `false` for reads of
  pre-existing/unwritten files, reads before any write, reads after a delete,
  and reads later superseded by a write/delete (including delete-then-recreate);
  `fresh: true, final: false` is a stale read and must not be used as evidence
  of reviewing the final version. `finalReads` counts stored reads with
  `final: true` (like the other file counters, stored events only; overflow
  stays visible through `trace.fileEvents.total > stored`).
  `result` is joined from the matching `tools/result` call id when present; a
  read that proved the path absent (`exists: false`) is pinned `result: "error"`
  regardless of the tool's string error contract.
- `assetEvents` (optional, capped at 256, ordered by capture `seq`): real
  skill/reference load **attempts** captured from host tool and session events,
  never inferred from role configuration. Each event carries `seq`, elapsed
  `at`, `actor` (session/role/agent/relation), optional `graph`
  `{ graph, node, attempt }` when the session is graph-dispatched, `tool`
  (the published tool name, or `skill-invocation` for a user `/<skill-name>`
  skill invocation),
  `loader` (`native-skill`, `role-skill`, `role-reference`,
  `native-skill-invocation`, `unknown`), `kind` (`skill`/`reference`), cleaned
  `name`, `success`, optional failure `error` category (`not-found`,
  `unreadable`, `no-roles`, `no-active-role`, `denied`, `invalid-name`,
  `invalid-arguments`, `cancelled`, `unavailable`, `invalid-output`,
  `tool-error` or `unknown`), optional `turn`/`step`/`callSeq` (the
  `tool/call` session event seq) and `sessionSeq` (the durable `tool/result`
  session event seq), and optional `beforeFirstWrite`,
  `beforeFirstWriteInTurn` and `beforeFirstGraphDeclare` booleans. Success and
  its error category come from the structured outcome the rolebox loaders
  report through the optional `observeAssetLoad` canonical port (projected into
  DSH `meta.assetLoad`); the native `skill` tool is classified from its real
  result (`isError`/error code) and its fine-grained failure reason is not
  available, so a native failure is `tool-error` (or a mapped structured code
  such as `cancelled`/`unavailable`/`denied`/`invalid-output`). A rolebox
  loader call that fails at the DSH layer before producing a descriptor (for
  example cancelled, denied, tool unavailable or output validation) uses the
  same code mapping on both the live `tools/result` path and the durable
  fallback path, with `tool-error` when no code is present; error text is never
  read, and malformed metadata is dropped or normalized to `unknown`, never
  copied. Failed attempts
  are events with `success: false`; a load that never happened has no event at
  all (failed vs not-loaded is distinguishable). The legacy trial-level
  `skills.loaded`/`references.loaded` name sets remain unchanged (they still
  include failed attempts and prefixed `rb_` loader aliases). No file content,
  skill/reference body, prompt or message text, raw tool arguments, error
  message/reason, raw metadata, machine-absolute path or raw version token is
  stored; a path-shaped asset name is replaced by `~name/<sha256-16>`, and
  labels are sanitized and capped at 200 characters.
  Ordering/timing flags are derived per session from a trial-monotonic capture
  order assigned in the synchronous host listeners: the first observed
  `fs/observed` write/delete (any path, including external hashes and events
  beyond the 256 cap), the first `graph_declare` tool-call request and each
  asset-load completion. `beforeFirstWrite` is `true` only when the load
  succeeded and finished before that session's first observed write/delete;
  `beforeFirstWriteInTurn` compares only against writes attributed to the
  same turn (via the tool-call association); `beforeFirstGraphDeclare` compares
  the load completion against the session's first `graph_declare` request
  (parallel calls in one step follow real callback arrival order, so a load
  finishing after the declaration request is `false`). A failed attempt with a
  reference point is `false`; when the session (or turn) has no reference point
  the flag is omitted rather than assumed `true`. All thresholds are scoped by
  session, so parent and child sessions never affect each other's flags.
  Turn/step/seq are omitted when unavailable (for example a transport that
  invokes a loader without its own session `tool/call` event).
- `trace`: `sources` (`fsObserved`, `subagentStart`, `sessionCreated`,
  `graphOrigin` listener/query availability, plus optional `assetEvents` when
  the asset listener chain is attached), `sessions`, `fileEvents` and optional
  `assetEvents` `{ total, stored }` counters; `stored` equals the array length
  and `total` counts all attributed observations even beyond the caps.

Graphs carry an optional `origin` `{ session, agent?, relation }`
projected from the graph store's declaration record; a graph without a stored
origin omits it rather than fabricating a session. A graph is nested when its
origin session differs from the primary session; `sessions[].graph` links a
worker session to the graph/node/attempt that dispatched it and
`sessions[].parent`/`relation` describe the subtree.

The deterministic assertion surface adds optional `where` conditions to
`observed`; without `where` every existing selector/comparator behaves exactly
as before. With `where` the selector must resolve to an array, 1–8 conditions
are ANDed per element, and exactly one numeric count comparator (`equals`,
`gte` or `lte`) applies to the number of matching elements (`contains` is
rejected at load). Each condition has a relative own-property `field` path
(at most 120 characters and 8 segments) and exactly one operator: `equals`,
`notEquals`, `prefix`, `in` (1–8 scalar values), `gte`, `lte`, `exists`,
`equalsField`, `notEqualsField`, `equalsTarget` or `notEqualsTarget` with
target `role`/`session`/`agent` resolved from the primary session record.
Missing fields do not satisfy `notEquals`; `exists: false` matches missing or
`null`; comparisons against a missing target value are false. Prototype keys
are rejected in every path, a non-array or unresolved selector fails cleanly
and never throws. The target comparisons let one shared assertion refer to the
candidate role/session/agent without naming a specific role. Examples:

```jsonl
{"kind":"observed","selector":"fileEvents","where":[{"field":"op","equals":"write"},{"field":"workspace","equals":true},{"field":"path","prefix":"src/"},{"field":"actor.relation","equals":"primary"}],"gte":1}
{"kind":"observed","selector":"fileEvents","where":[{"field":"op","equals":"read"},{"field":"fresh","equals":true},{"field":"independent","equals":true},{"field":"actor.session","notEqualsField":"lastMutation.session"}],"gte":1}
{"kind":"observed","selector":"fileEvents","where":[{"field":"op","equals":"read"},{"field":"fresh","equals":true},{"field":"final","equals":true},{"field":"independent","equals":true},{"field":"workspace","equals":true},{"field":"path","prefix":"src/"}],"gte":1}
{"kind":"observed","selector":"fileEvents","where":[{"field":"op","equals":"read"},{"field":"final","equals":true},{"field":"workspace","equals":true},{"field":"path","equals":"src/app.ts"},{"field":"actor.session","notEqualsTarget":"session"}],"gte":1}
{"kind":"observed","selector":"fileEvents","where":[{"field":"op","equals":"read"},{"field":"fresh","equals":true},{"field":"final","equals":false}],"gte":1}
{"kind":"observed","selector":"fileEvents","where":[{"field":"readClass","equals":"repeat"},{"field":"workspace","equals":true}],"gte":1}
{"kind":"observed","selector":"sessions","where":[{"field":"relation","equals":"descendant"},{"field":"roleId","equalsTarget":"role"},{"field":"tools.total","gte":1}],"gte":1}
{"kind":"observed","selector":"graphs","where":[{"field":"origin.session","exists":true},{"field":"origin.session","notEqualsTarget":"session"}],"gte":1}
{"kind":"observed","selector":"trace.sources.fsObserved","equals":true}
{"kind":"observed","selector":"assetEvents","where":[{"field":"kind","equals":"skill"},{"field":"name","equals":"fixture-note"},{"field":"success","equals":true},{"field":"actor.relation","equals":"primary"},{"field":"beforeFirstWrite","equals":true}],"gte":1}
{"kind":"observed","selector":"assetEvents","where":[{"field":"kind","equals":"skill"},{"field":"success","equals":true},{"field":"actor.session","equalsTarget":"session"}],"gte":1}
{"kind":"observed","selector":"assetEvents","where":[{"field":"kind","equals":"skill"},{"field":"success","equals":true},{"field":"actor.relation","equals":"descendant"}],"equals":0}
{"kind":"observed","selector":"assetEvents","where":[{"field":"kind","equals":"skill"},{"field":"name","equals":"missing-skill"},{"field":"success","equals":false}],"gte":1}
{"kind":"observed","selector":"assetEvents","where":[{"field":"turn","gte":2},{"field":"success","equals":true},{"field":"beforeFirstWriteInTurn","equals":true}],"gte":1}
{"kind":"observed","selector":"assetEvents","where":[{"field":"kind","equals":"reference"},{"field":"success","equals":true},{"field":"beforeFirstGraphDeclare","equals":true}],"gte":1}
{"kind":"observed","selector":"assetEvents","where":[{"field":"actor.roleId","notEqualsTarget":"role"},{"field":"success","equals":true},{"field":"beforeFirstWrite","equals":true}],"gte":1}
{"kind":"observed","selector":"sessions","where":[{"field":"relation","equals":"primary"},{"field":"assets.skills.ok","gte":1}],"equals":1}
{"kind":"observed","selector":"trace.sources.assetEvents","equals":true}
```

`assetEvents` is a supported `observed` root alongside `sessions`/`fileEvents`,
and the per-session `assets` counts are selectable through `sessions` (for
example `assets.skills.ok`, `assets.references.failed`,
`assets.beforeFirstWrite`); no new `where` operator is needed because the
existing `equals`/`notEquals`/`prefix`/`in`/`gte`/`lte`/`exists`/field/target
comparators cover session, role/agent, turn, kind/name/success/error, graph
binding and the before-* booleans. When a `where` query selects
`fileEvents` or `assetEvents` and the underlying trace stream was truncated
(`trace.fileEvents.total > stored` or `trace.assetEvents.total > stored`), the
evaluation sets `truncated: true` and its detail states that the matched count
is a lower bound over the retained prefix; all other queries keep
`truncated: false`. A missing `assetEvents` match means the load was not
attempted; a matching `success: false` event means it was attempted and failed.

The canonical final-version independent review query requires
`op=read`, `fresh=true`, `final=true`, `independent=true`, an exact or prefix
`path` on the workspace, and optionally an independent-session comparison such
as `actor.session notEqualsTarget session`. Use `fresh=true` alone only when
stale reads are acceptable: a read of v1 followed by a write of v2 still has
`fresh: true` but `final: false`. Reads of a pre-existing file (no prior write)
have `final: false`, so final-version queries should be paired with the
workspace write assertion.

Known trace limitations: `fileEvents` comes from host `fs/observed` activity —
native host file tools (`read`, `read_image`, `write`, `edit`, `apply_patch`) and
the rolebox `hashline_read`/`hashline_edit` tools, which report a successful read
or landed write as `present` (with the same host target/version semantics), a
missing read as `absent` + `result: "error"`, and produce no event for a failed
edit or other read error. Shell/bash commands and other indirect mutations are
not attributed to paths or versions; their invocation remains visible in
`sessions[].tools`
(`total`/`errors`/`byName`) and the global `tools` aggregate. A case that
requires proving no implementation happened should guard with
`trace.sources.fsObserved equals true` and, where relevant, tool-count
assertions before treating zero writes as zero activity. Trials without
workspace tools mounted emit no file events; actor-less `fs/observed` events are
skipped; failed file tools that emit no observation have no path-level record
(only tool error counts); external or overlong paths are tokenized, so exact or
prefix path matching applies to normalized workspace paths only; events/sessions
beyond the caps are visible through `trace.*.total` (`final` is still derived
over all observed fs events including beyond-cap mutations, but stored
`fileEvents` and the per-session file counters only cover the retained prefix);
attribution with no recorded source is honestly `null`/`unknown`.

Known asset-trace limitations: `assetEvents` comes from real tool/session
events only — the rolebox `load_role_skill`/`load_reference` loaders (and their
`rb_` collision aliases) through the optional `observeAssetLoad` port projected
into `meta.assetLoad`, the native `skill` tool result, and user
`/<skill-name>` skill invocations (`user/message` source `skill-invocation`,
recorded as `loader: "native-skill-invocation"`, `tool: "skill-invocation"`
with no tool call). Non-DSH hosts install no port and emit no asset telemetry (the optional
fields stay absent); role configuration or an asset catalog is never used to
infer a load. The native `skill` tool throws a plain error without a structured
code, so its failures are `tool-error` (finer categories are not guessed from
error text). Loaders invoked through an internal transport without a session
`tool/call` event still produce an event from `tools/result` but may omit
`turn`/`step`/`callSeq`/`sessionSeq`. The before-* flags compare only against
observed `fs/observed` write/delete events: shell/bash and other indirect file
mutations produce no event and therefore no threshold (a session with only
shell writes omits `beforeFirstWrite` instead of reporting `true`; guard with
`trace.sources.fsObserved equals true` and tool counts). Parallel tool calls in
one model step are ordered by real callback arrival, not by the order the model
emitted them, so a load and a write in the same step can yield either flag
value; require separate steps for "load before action" semantics. Events
beyond the 256-event cap are dropped from `assetEvents` while
`trace.assetEvents.total` still counts them (`sessions[].assets` and the judge
summary cover the retained prefix only). Asset names are cleaned and capped at
200; absolute-path-shaped names become `~name/<hash>` and cannot be matched by
original path. `assetEvents[].seq` is a trial-global capture sequence assigned
across sessions in callback arrival order, so it can order events across
sessions; `callSeq` and `sessionSeq` are sequence numbers within each session's
persisted event log and are not comparable across sessions. Across sessions use
actor attribution, capture `seq`, flags and per-session counts.

The judge-only `traceSummary` and `traceEvidence` projections are derived at
grading time from this saved observation tree; they are never stored in run
records and do not extend the observation schema.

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
output (the final reply by default) truncated to 32 KiB, an optional bounded
workspace summary (default 16,384 characters; configurable per case from 1,024
to 65,536), the bounded observations (≤8 KiB) and the target role identity:
`roleId`, `displayName` when the role declares one, `roleDigest`, and the
selected target `preset` id/source/digest when configured. Prompt text,
credentials and paths are never included. Before spawning, the parent scans the
serialized payload (including the target identity) for allowed environment
values; a hit is unscored and no judge call is made. Judge evidence records the
target identity and, when a workspace summary was included, its selection,
budget, truncation and redaction metadata. Judge usage is reported separately
from execution usage and is excluded from comparison deltas.

When observations exist the judge request also always carries a derived,
bounded `traceSummary` (at most 4,096 serialized characters) appended as a
`Trace summary: ...` line after `Observed execution: ...`. It exposes trace source availability (including optional `sources.assetEvents`), the primary session/role/agent,
up to six sessions (primary first) with relation, role/agent attribution, graph
dispatch binding, declared graph count, top tool names and file counts
(including repeated/changed/fresh/independent/final reads, with `finalReads`
per session and in `totals.files`), up to four graphs with
origin/nested/stop metadata, totals and truncation flags. When observations
carry asset telemetry (the `trace.sources.assetEvents` flag or `assetEvents`
section present), every displayed session also gets an `assets` summary —
even with zero load attempts — with `attempts`/`ok`/`failed`, up to four
first-seen success names (`skills`/`references`), up to four failed names
(`failedSkills`/`failedReferences`), deduplicated failure categories
(`errors`) and successful load `turns` (ascending), plus counts of successful
events with `beforeFirstWrite`/`beforeFirstWriteInTurn`/
`beforeFirstGraphDeclare`, and a per-session `truncated` flag; the top-level
`assets` aggregate carries the same totals across stored events,
`sessionsWithAttempts`/`sessionsWithSuccess`, capacity overflow (`attempts`
uses `trace.assetEvents.total`) and its own `truncated` flag. Sessions without
asset telemetry and legacy synthetic observations keep the exact previous
summary shape. The raw observations
keep their legacy ≤8 KiB rule and may still be omitted when oversized; the
summary is always present then, and any summary or observation truncation
(including `truncated.assets`) sets
`judge.inputTruncated: true` so trimming is visible. The summary is
deterministic: it caps sessions at six and graphs at four, folds tool names to
the top four plus `other`, and when over budget clears tool-name maps, then
asset name/turn/error lists (marking asset truncation while keeping counts and
flags), then session graph bindings and graph origin role/agent detail, then
drops per-session asset objects, then keeps three sessions and two graphs
(marking asset truncation when a dropped session had load attempts), then
shortens labels to 12 characters, and finally drops the top-level asset
aggregate if still needed; the serialized summary never exceeds 4,096
characters. The
summary contains ids, enums, counts and booleans only — no file paths, file
contents, asset bodies, prompts or raw arguments.

When observations exist the judge request also always carries a derived,
bounded `traceEvidence` (≤16,384 serialized characters, `version: 1`), appended
as a `Trace evidence: ...` line after `Trace summary:` (never persisted in run
records; the observation schema is unchanged). Its sections are: `complete`
(top-level completeness), `primary` (`session`/`roleId`/`agent` or null),
`assets` (only when asset telemetry exists) with `total`/`stored`/`shown`/
`complete` and up to 64 events `{seq, at?, session, roleId, agent, relation,
kind, name, success, error?, loader?, turn?, beforeFirstWrite?,
beforeFirstWriteInTurn?, beforeFirstGraphDeclare?}` (primary-session events are
kept first under the cap), `graphs` with `total`/`shown`/`complete` and up to 8
entries `{id, phase, attempts?, nodesTotal, nodes[], nodesTruncated, origin?,
stopReason?}` where `nodes[]` is up to 12 entries of `{id, agent, status,
outcome?}`, `writes` with `complete`/`totalEvents`/`storedEvents` and up to 16
per-session rows `{session, roleId, agent, relation, deliveryWrites,
controlWrites, externalWrites, unknownWrites, firstDeliveryWriteAt?}` counting
`write`/`delete` file events (delivery = workspace path outside `.rolebox/`
and `.git/`; control = `.rolebox/` or `.git/` runtime/probe outputs; external =
non-workspace; unknown = hashed `~long/` workspace path), and
`truncated: {assets, graphs, writes, timing, detail}`. Structural caps and
completeness are explicit: `assets.complete` requires the `trace.assetEvents`
`{total, stored}` counters to be present with both equal to the stored event
count and no cap/trim loss (telemetry present without counters is conservatively
incomplete: `assets.complete: false` and `truncated.assets: true`);
`graphs.complete` requires all
graphs shown (`observations.graphs.length < 32`), every `nodesTruncated` false
including the conservative node-cap-64 assumption; `writes.complete` requires
`trace.fileEvents.total <= stored` and every write/delete session displayed.
When over budget the projection trims deterministically and flags each step:
drop loader and graph attempts/origin/stopReason (`truncated.detail`), drop
`at` and `firstDeliveryWriteAt` (`truncated.timing`), keep the first four nodes
per graph (`truncated.graphs`), keep only primary-session asset events
(`truncated.assets`), keep the primary write row plus at most four others
(`truncated.writes`), keep at most two graph entries with primary-origin first
(`truncated.graphs`), then clear events/entries/rows in that order. Any
summary/evidence truncation (including a section `complete: false`) sets
`judge.inputTruncated: true` alongside the unchanged raw-observations ≤8 KiB
omission rule; `traceEvidence` contains no paths (not even workspace-relative
ones), file contents, asset bodies, prompts, model text or raw tool arguments.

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

### Judge workspace evidence

A case can select which workspace files reach the judge and size the summary
budget with case-level `judgeEvidence`:

```jsonl
{"id":"core-evidence","prompt":"Fix src/core.mjs.","workspace":{"fixture":"./fixtures/core"},"judgeEvidence":{"includePaths":["src/core.mjs"],"summaryMaxChars":2048},"assertions":[{"kind":"file_contains","path":"src/core.mjs","value":"export function core"},{"kind":"llm_judge","rubric":"Does the summary show the final core implementation?","includeWorkspace":true}]}
```

`includePaths` lists up to 64 unique workspace-relative paths (no absolute
paths, `..`, backslashes, control characters, duplicates or `.rolebox`) in
priority order; `summaryMaxChars` is an integer from 1,024 to 65,536 (default
16,384). `judgeEvidence` requires a `workspace` fixture and invalid values fail
suite validation before any trial runs. Selected paths are placed first from
the final workspace snapshot (unchanged files included) in declared order,
followed by the remaining changed files in path order; a selected path missing
from the final workspace becomes a `MISSING <path>` block and a binary or
non-UTF-8 file becomes `OMITTED <path>`, both recorded in the judge workspace
metadata instead of failing the trial. The summary is deterministic and bounded:
truncation adds a `[truncated]` marker when it fits, records `truncated: true`
and counts included/omitted blocks; allowed environment values are redacted
before measuring the budget and set `redacted: true`. The judge still receives
only the bounded summary string in an empty private workspace (no read-only
workspace mount). Absent `judgeEvidence` keeps the legacy behavior
byte-for-byte: changed files only, path-sorted, 16,384-character cap and no
workspace metadata. `judgeEvidence` enters the suite digest as normalized
`{ includePaths, summaryMaxChars }`, so changing selection or budget makes
historical comparisons incompatible.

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
observations, a `finalReply` (`output`, `source`, `turn`, optional `truncated`;
attached only when the synthetic result is completed with driven turns) and a
workspace fixture/checks snapshot. Without `turn`, assertions grade the
synthetic final reply when present and otherwise the last driven turn. `expect.passed` must equal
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

## Git role sources

A role reference can come from a git repository instead of a checked-in suite
directory. The authored form is a mapping with only `source` + `roleId`:

```yaml
target:
  host: dsh
  role:
    source: https://github.com/EricMoin/oh-my-role
    roleId: emperor
    # ref: main            # optional branch/tag/default branch (needs roles.lock.json)
    # commit: 85ebbdd...   # exact commit, mutually exclusive with ref
  teammates:
    - source: https://github.com/EricMoin/oh-my-role
      roleId: reviewer
      ref: 85ebbdd048bafae69d829a0426cfb57a91064c3b   # full 40/64-hex ref is exact
  provider: example-provider
  model: model-name
judge:
  provider: example-provider
  model: model-name
  role:
    source: ./vendor/role-sources
    roleId: grader
```

- **Positions.** The object form is accepted at `target.role`,
  `target.teammates[]`, `candidates[].role`, `candidates[].teammates[]`,
  `judge.role`, `judge.roles[]` and `interaction.simulator.role`. Unknown keys,
  an invalid `roleId`, an invalid `ref`/`commit` or both `ref` and `commit` are
  spec errors (`Suite configuration has invalid or unsupported fields: ...`).
- **Source forms.** `https://host/path[.git]`, `ssh://[user@]host/path[.git]`,
  `git@host:path[.git]`, `file://...`, and relative/absolute local paths.
  Embedded credentials/URL credential fields, `ext::`/`git::`/`fd::` helpers,
  plain `http://`, option-like sources starting with `-`, control characters and
  unknown schemes are rejected without echoing the source. `https://`,
  `ssh://` and scp sources are canonicalized (lowercase scheme/host, default
  port removed, trailing `/` and `.git` stripped); `file://` URLs and local
  paths keep their filesystem spelling for origin/digest (only trailing slashes
  are dropped from `file://`, so a `.git` suffix in a filesystem path is
  preserved) and are resolved at fetch time without being serialized. A source
  is limited to 4,096 characters both as declared and after canonicalization:
  URL normalization percent-encodes non-ASCII and reserved characters, so a
  declared source within the limit can normalize to a longer canonical form,
  and that canonical form is rejected as an invalid configuration (without
  echoing the source) once it exceeds 4,096 characters. Valid origins and lock
  entries therefore always stay within the 4,096-character `origin.source`
  bound of saved plans and run records.
- **Role path.** A role is always read from `roles/<roleId>/` in the repository;
  `role.yaml` must exist at its root. `roleId` follows the shared identifier rule
  (no `/`, `..`, `--`, leading dot or control characters). There is no extra
  path field.
- **Version pinning.** An exact commit (`commit: <40/64 hex>` or `ref` set to a
  full 40/64-hex commit) needs no lock file and never resolves a branch. Any
  movable reference (branch, tag, or omitted `ref` for the default branch)
  requires a suite-level `roles.lock.json` next to `suite.yaml`; ordinary
  commands (`validate`, `doctor`, `test-graders`, `run`, `watch`, `resume`,
  `report`, `compare`) only read that lock and never resolve a movable ref over
  the network. A missing/stale lock entry is invalid:
  `Git role "<id>" is not locked; run rolebox bench roles lock <suite>` or
  `roles.lock.json is stale (...); run rolebox bench roles lock <suite>`. The
  lock stores `roleId`, canonical `source`, declared `ref` (or `null`), full
  `commit`, `sourceDigest` (pre-rewrite file-tree digest), `files` and `bytes`,
  sorted by `roleId`; its entry set must equal the suite's unique git role ids.
- **Explicit locking.** `rolebox bench roles lock <suite> [--role <roleId>]
  [--offline]` is the only command that resolves refs: it fetches with a
  temporary bare repository (`git init --bare`, `git fetch --depth=1 --no-tags`,
  `ls-tree` + `cat-file`; never `checkout`, clone, hooks or submodules), computes
  the source tree digest and writes `roles.lock.json` atomically (2-space JSON
  with a trailing newline, no timestamps or machine paths). `--role` recomputes
  only that entry and requires every other entry to already be valid; `--offline`
  only accepts exact commits resolvable from the cache or an existing lock.
  `rolebox bench roles check <suite>` verifies the suite ↔ lock ↔ cached source
  tree and effective rewrite completely offline without writing the cache or the
  suite and prints a JSON summary. Exit codes: `1` for lock/install/content
  drift and digest verification failures (missing or stale lock entry, source
  or cache digest mismatch against the lock, invalid role content or snapshot);
  `2` for usage, configuration, schema, IO or infrastructure failures (missing
  suite or argument, malformed suite.yaml or roles.lock.json, cache
  miss/corruption or unavailable cache, git/unstartable environment errors).
- **Cache and offline behavior.** Trees are cached content-addressed under
  `ROLEBOX_BENCH_GIT_CACHE` or `<dataDir>/cache/git-roles`: raw trees under
  `trees/<sourceDigest>/`, resolved metadata under
  `resolved/<sha256(source, roleId, commit)>.json`, rewritten effective trees
  under
  `effective/<sha256(sourceDigest, roleId, route, rewriteVersion)>/<roleId>/`,
  and scratch bare repos under `tmp/` (removed in `finally`). Cache directories
  are `0700`, files `0600` (executables `0700`), and symlinks are never followed
  or created. Cache hits let every normal command run without git or network;
  set `ROLEBOX_OFFLINE=1` to fail with an infrastructure error on a cache miss or
  corrupt tree instead of fetching. A corrupt cached tree is repaired by refetch
  while online; a source tree digest that disagrees with the lock is an invalid
  suite, not a cache miss. `ROLEBOX_BENCH_GIT` overrides the git executable
  (default `git`) for tests/environments where git is elsewhere or missing.
- **Safety limits.** Role extraction rejects symlinks (`120000`), submodules
  (`160000`/commit), non-`blob` entries, modes other than `100644`/`100755`,
  paths that escape `roles/<roleId>/`, `..`/empty segments, control characters,
  `.git`/`node_modules`/`.rolebox` segments, case-folded duplicate paths, and
  trees exceeding 2,048 files or 16 MiB. Git is always spawned with an argv
  array (no shell), `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1`,
  `LC_ALL=C`, `GIT_ALLOW_PROTOCOL` limited to the source protocol, a private
  hooks directory, a timeout and bounded output capture; raw git stderr is never
  copied into records or reports.
- **Model route rewriting.** A materialized git role has its top-level
  `model:` line in every `role.yaml` (root and nested `subagents/**/role.yaml`)
  replaced by the slot route `<provider>/<model>` before the existing snapshot
  pipeline runs: `target`/`candidates` primary and teammates use that
  candidate's route, `judge.role`/`judge.roles` use the judge route and
  `interaction.simulator.role` uses the simulator route. Replacement is a pure
  byte-level line edit: only lines matching `^model:(?:[ \t].*)?$` at column 0
  are replaced (`model: <yamlScalar(route)>`, original newline preserved, inline
  comment on that line dropped); all other bytes, line endings, executable bits
  and files are untouched. Files with no model line are unchanged and no model
  line is added. A top-level string model the line rewrite cannot match fails as
  `Role "<id>" declares a model that cannot be rewritten`. Local path roles are
  never rewritten. The rewrite counts (`files`, `lines`, `route`) are recorded
  in provenance.
- **Provenance and digest.** Every git-resolved role carries an `origin` object
  `{ kind: "git", source, roleId, ref, commit, sourceDigest, modelRewrites: {
  route, files, lines } }` in plan/record role entries, judge role entries and,
  where applicable, candidate and simulator roles (`digest` remains the effective
  rewritten snapshot digest). The suite digest gains a sorted `roleSources`
  array with `roleId`, `source`, `ref`, `commit`, `sourceDigest` and
  `modelRewrites` only when at least one role position uses a git reference; a
  suite with no git roles keeps the exact pre-git digest and plan/record bytes.
  Because the effective directory feeds `snapshotBenchmarkRole`, role digests,
  watch fingerprints, resume plan comparison and composite digests change when
  the locked commit, source digest, route or lock changes. A role id may be
  referenced from several slots only with the same source/ref/commit/route;
  conflicting sources or routes fail with
  `Role id "<id>" uses conflicting role sources or routes`.
- **Errors.** Invalid configuration/content (bad schema/source, missing or stale
  lock, role not found at the commit, unsafe tree, digest mismatch, snapshot
  validation, unrewritable model, conflicting role id) raises
  `BenchmarkSpecError`; environment/dependency failures (missing/unstartable
  git, unreachable source, fetch/auth/timeout, unavailable cache, offline cache
  miss, corrupt cache offline) raise `BenchmarkRoleSourceInfraError`. Both fail
  the CLI; `watch` keeps polling and reports the controlled message. `validate`
  and `doctor` add a sorted `roleSources` array (roleId, source, ref, commit,
  sourceDigest, modelRewrites, effective digest) only when the suite configures
  git roles; without git roles their JSON output is byte-identical to earlier
  versions.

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
driven turn, `stopReason` is `turns_complete` or `stop_when`, and the optional
`finalReply` records the post-episode async wake reply (`output`, `source`,
`turn`, truncation flags). Default grading selects `finalReply` when present;
a waiting or declared driven reply remains in `turns` and `output`. Failed
episodes record `turn_failed` when a driven turn started and `not_started`
otherwise. Observations are bounded evidence produced after settlement and
before teardown, recording graph topology, trace sections and graph origin.
Temporary and control-directory cleanup restores owner permissions
before removing read-only files and directories (0500/0400/0000), never follows
symbolic links and retries bounded filesystem failures, so recoverable
read-only artifacts no longer discard a completed trial; unrecoverable cleanup
failures keep their existing classifications and diagnostics.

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
and `path` only on file assertions. Judge evidence may also carry the target
role identity (`target`) and the workspace summary metadata (`workspace`:
budget, selected/included/missing paths, counts, truncation/redaction flags),
validated against the run record. A run is `completed` only when every planned
trial has a scored verdict and confirmed termination; an unscored trial makes it
`incomplete`.

A matrix record stores sorted `candidates` (id, primary role, route, roles and
role digests, optional `targetPreset`) and `schedule` (mode, optional seed,
trialCount) instead of a single `primaryRoleId`/`targetPreset`; each matrix
trial adds `candidateId` while the SQLite tables and trial primary keys stay
unchanged. A run configured with interaction stores `interaction` (responder, the script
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

The suite digest includes `semanticsVersion` (`BENCHMARK_SEMANTICS_VERSION`,
currently `2`) together with the case-level `judgeEvidence` selection and
budget. The default final-reply semantics, judge target/topology payload and
case evidence config therefore change every suite digest; earlier baselines
report `incompatible` ("Suite identity or frozen non-role conditions differ.")
and must be re-run. `plan.json` records `semanticsVersion`.

The overall `successRate` is the mean of per-case pass rates and stays `null`
until the plan is complete. `judgeUsage` aggregates judge input/output/cost
separately from execution usage. Reports show planned/recorded/scored/unscored/
missing trials, per-case results, driven turns, the distinct final reply block
when present, observations (including graph topology), judge evidence
with target identity and workspace metadata, workspace changes and command
output. HTML remains standalone under a strict
CSP with no external resources.

`compare` compares the judge condition (provider/model/timeout) only, so a
judge-role revision does not make runs incompatible; the same judge role ids
with different digests add a warning instead. Agent preset content, selection
and declared prompt markers are part of the suite digest, so changing a preset
makes runs incompatible without a separate warning. Judge usage is reported but
excluded from comparison deltas; execution/runtime/route checks and
"historical, descriptive only" language are unchanged.

### Continuous judge scores

Judge assertions produce a continuous score in 0–1 in addition to the
pass/fail verdict. Pass/fail semantics are unchanged: an `llm_judge` assertion
passes only when `verdict === "pass"` and `score >= minScore`, and deterministic
assertions still run first. The summaries aggregate the continuous score
additively:

- A judge evidence entry is valid only when it carries `judge` evidence with a
  finite `score`; skipped, unavailable and missing entries have no score and are
  never counted as zero. A trial's observed judge score is the unweighted mean
  of its valid `llm_judge` assertion scores when the trial has a scored
  pass/fail verdict; a trial is judge-complete only when its case declares a
  known count `N(c) > 0` and every one of those assertions scored.
- `task_failure`/`task_timeout` are task failures with unknown judge score
  (`task_failed`); `unscored` trials (judge infra/timeout/invalid, grading
  error, unconfirmed termination, cleanup/preset/secret failure) are unknown
  (`trial_unscored`) and prior partial evidence is shown but never aggregated;
  a counted trial with no judge evidence is `judge_not_run`, and one with a
  scored prefix is `partial_judge_evidence`. Missing planned trials stay in the
  planned denominator; none of these values ever enter a mean as zero.
- Per case, `declaredAssertions = N(c) × plannedTrials(c)`,
  `scoredAssertions` sums valid judge assertion scores on counted trials,
  `assertionCoverage = scoredAssertions / declaredAssertions`, and
  `observedScore` is the mean of recorded trials with an observed score.
  The complete case `score` is the mean over all planned trials only when every
  planned trial is recorded and judge-complete; otherwise it is `null`.
- Globally (and per matrix candidate), `observedScore` is the unweighted mean
  of per-case observed scores, and the complete `score` is the unweighted mean
  of per-case complete scores only when every judge-eligible case has a complete
  score and the scope itself is complete (`summary.successRate !== null` for the
  whole-run or candidate scope). Weighting is **equal per case**, mirroring
  `successRate` vs `observedCaseSuccessRate`; within a trial the score is the
  mean over valid judge assertions. Incomplete observations never become an
  authoritative overall score.

New run records store `caseJudgeAssertions` (case id → declared `llm_judge`
count 1–4, omitted when the case declares none). Old v2 records without the
field remain readable and derive `N(c)` from the maximum `llm_judge` evidence
entry count for the case; if no positive evidence exists the count is unknown
(`null`, never zero) and the summary reports `provenance: "derived"` (new
records report `"recorded"`). Every summary carries `judgeScore` fields
`weighting`, `provenance`, `eligible`, `trials`, `recordedTrials`,
`scoredTrials`, `completeTrials`, `unknownTrials`, `missingTrials`,
`partialTrials`, `declaredAssertions`, `scoredAssertions`,
`assertionCoverage`, `observedScore`, `score`, `complete` and `unknownReasons`;
matrix summaries also carry per-candidate `candidates[]` summaries with their
own cases, judge scores and usage. `bench report --format json` adds
`judgeScores.trials` with per-trial and per-assertion detail (assertion index,
status, score, passed/counted bits and fixed enum reasons only — never prompt,
rubric or output text), and matrix report JSON adds `candidateComparisons` for
every unordered candidate pair sorted by id. HTML reports render observed and
complete judge scores, assertion coverage, unknown reasons, per-case judge
columns and per-trial/per-assertion detail.

Comparison judge deltas use the complete `score` only: `judgeScoreDelta` is
`candidate − baseline` when the comparison is comparable, both sides are
complete and both complete scores exist; otherwise it is `null` with a fixed
`judgeScoreReason` (`conditions not comparable`, `at least one side is
incomplete`, `one or both sides have no judge assertions`, `legacy record has no
authoritative judge score` or `judge score coverage incomplete`). Per-case
`judgeScoreDelta`/`judgeScoreChange` follow the same rule and require both case
complete scores; observed scores remain visible but never drive deltas.

### Cross-role comparisons

Historical comparison rejects different primary roles by default (`Primary
roles differ.` in `compatibility.reasons`). Cross-role comparison is explicit
opt-in only: `compareBenchmarkRuns(baseline, candidate, { allowCrossRole: true,
baselineCandidate?, candidateCandidate? })` or the CLI flag `--allow-cross-role`
on `bench compare`, `bench run --baseline` and `bench watch --baseline` (all
default `false`; `run`/`watch` never enable it implicitly). Relaxing the
primary-role identity is the only compatibility change: suite identity/digest,
cases/repetitions/effective plan, preset declarations, judge condition,
interaction condition, isolation, runtime versions, observed provider/model
routes, candidate definitions and `run.concurrency` remain gates, and the
comparison is always marked as a different experimental condition with
`condition` metadata (`samePrimaryRole`, `crossRole`, `allowCrossRole`,
`baselinePrimaryRoleId`, `candidatePrimaryRoleId`, optional candidate ids and
`candidateAlignment: "single-target" | "same-candidate" | "cross-candidate" |
"mixed"`), `crossRole`, and a warning that deltas describe differences between
roles rather than the effect of editing one role. Without the opt-in the same
warning states that cross-role comparison is disabled by default. JSON and HTML
show the condition, warnings, side judge summaries and per-case judge deltas.

For matrix runs, `bench compare` selects one comparison pair per invocation:
a side with exactly one candidate auto-selects it; a side with multiple
candidates requires `--baseline-candidate <id>` / `--candidate <id>`; unknown or
omitted selections throw a clear error instead of silently choosing. Selecting
different candidate ids on the two sides is allowed as an explicitly requested
cross-candidate comparison and is labeled (`candidateAlignment:
"cross-candidate"` plus a warning); differing primary roles still require
`--allow-cross-role`. `compareBenchmarkMatrixRuns` aligns matrix records by
exact candidate id (never position or role id): aligned pairs are compared with
the single-pair rules, unaligned ids are reported in `unaligned`
(`baselineOnly`/`candidateOnly`), a single-target vs matrix pair yields an
`incompatible` reason, and overall `compatibility` is `incompatible` when any
candidate is unaligned or any pair is incompatible, `unverified` if only
unverified, otherwise `comparable`. `run --baseline` and `watch --baseline` emit
`mode: "historical-matrix"` when either record is a matrix; a pinned baseline
never pairs candidates by index. Within one matrix run,
`compareBenchmarkCandidates(run, baselineCandidateId, candidateCandidateId)`
(and report JSON `candidateComparisons`, HTML candidate tables) gives a
descriptive candidate-to-candidate comparison with overall and per-case pass
rate and continuous judge-score deltas, unknown/coverage reasons, and
cross-role/cross-candidate warnings; declaring the matrix is the explicit opt-in
for this within-run view, and it remains labeled descriptive. There are no
significance tests, confidence intervals or CI regression gates.

### Run budgets

Suites may author an explicit run-level resource ceiling under `run.budget`; it is a hard ceiling on the whole run and never a concurrency or role-level gate. `run.concurrency` remains the only trial scheduling control, and `run.stallTimeoutMs` sets the observational stall threshold described below.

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

Every dimension is optional and at least one limit is required: `wallMs` (100–2,147,483,647), `inputTokens`/`outputTokens` (1–1,000,000,000,000) and `costUsd` (positive, ≤ 1,000,000,000). A limit is reached when observed usage is `>=` the limit. Counted sources are the target trial, the judge and the simulator; there is no way to exclude judge or simulator usage. A dimension with unknown or partial metering never passes: any usage entry that is not provably complete (including partial call coverage or a dimension value that is `null`) turns the budget `unknown` and stops scheduling. dsh reports `costUsd: null`, so a suite with a `costUsd` budget becomes `unknown` once the first metered trial settles and stops; costs are never estimated from tokens. Wall time counts active run time across attempts (setup, execution, grading and teardown) and is not counted while a run is interrupted between attempts. The saved `budget` block is derived only from recorded trials and elapsed wall time: in-flight progress snapshots drive the stop decision as lower bounds, but a token or cost limit is written as `exceeded` only at the triggering trial's settlement (or at finalize) once recorded usage proves it — a worker whose termination cannot be confirmed contributes unknown usage instead of an unprovable limit — while a wall-time trigger is persisted immediately. Elapsed time is persisted at each settlement and at finalize, so a crash between the last commit and the next settlement can lose a snapshot-triggered stop and that elapsed tail on resume.

When the budget is reached the runner stops scheduling new trials, cancels in-flight trials through the existing process-group termination path, and records every unstarted job as `cancelled` with `interruptionReason` `budget_exceeded` or `budget_unknown`, a fixed diagnostic, empty turns and confirmed zero-call usage. The trigger is sticky for the run while recorded evidence or elapsed time still supports it. Budget-stopped runs end `incomplete` (CLI exit `2`), including when the limit is first reached at the final settlement or while finalizing; report validation rejects a `completed` record whose budget is not `within`, so such a run cannot be pinned as a baseline. A user SIGINT/SIGTERM still exits `130`. Resume recomputes the budget from reused trials plus the persisted elapsed time; a budget-exceeded or unknown run resumed with the same budget starts nothing and finalizes `incomplete` — start a fresh run with a larger or complete-metering setup to continue. There is no automatic retry and no global concurrency cap.

The run record and summary carry a `budget` block (present only when the suite authors `run.budget`) with limits, sticky status and trigger, elapsed time, observed totals per source and total, per-dimension coverage counts, and trial accounting (`planned`, `recorded`, `started`, `unstarted`, `cancelled`, optional `reused`). The block is validated by the report schema and rendered in HTML and CLI JSON output, and `bench validate` reports the authored `budget`/`stallTimeoutMs` keys only when present.

### Partial artifacts and incremental usage

New worker, judge and simulator results carry additive call coverage on usage: `coverage: { started, accounted, status }` with status `none` (confirmed zero calls, known zero), `complete`, `partial` (observed totals are lower bounds) or `unknown` (calls started, none accounted). Legacy usage without `coverage` keeps its previous meaning. Unknown is never reported as `0`: started calls with no valid usage stay `null` totals with `unknown` coverage. Usage summaries add a `coverage` block (`completeEntries`, `partialEntries`, `unknownEntries`, `missingEntries`, `startedCalls`, `accountedCalls`) only when at least one entry carries coverage, and a summary with any partial entry is never `complete`.

After confirmed termination the runner preserves bounded partial workspace artifacts for timeout, failure, infrastructure, invalid and cancelled trials, and for completed trials whose full capture fails or contains an explicitly allowed environment value. Captures live at the existing `artifacts/<trialId>/workspace` path via a staging directory and carry `capture: { completeness, trialStatus, files, bytes, omittedFiles, omittedBytes, reason?, omittedPaths? }`. The bounded subset uses the same limits as a full snapshot (1,000 files, 1 MiB per file, 16 MiB total, 4,096 entries, depth 64); symbolic links, unsafe entries, unreadable files and oversized files are skipped with omitted counts, and omitted counts are `null` when enumeration stopped. Files whose path or content contains an explicitly allowed environment value in its raw or JSON-escaped form are dropped from artifacts and changes (never redacted-in-place), and `omittedPaths` excludes them; saved fixture inputs and completed-trial full captures are scanned with the same forms, so a leak can never reach a `complete` capture or grading. Partial evidence never feeds grading: a completed trial with partial capture is `unscored` with a fixed error and no assertions, non-completed trials keep their normal status and grade, and report validation rejects partial evidence that claims completeness or supports file/command assertions.

### Heartbeat and stall observation

A trial worker atomically rewrites a bounded `progress.json` (≤ 262,144 bytes) in its private control root every 250 ms and immediately on phase changes. Snapshots contain a strictly validated monotonic sequence, phase (`boot`, `activate`, `drive`, `settle`, `teardown`), elapsed and heartbeat/activity timestamps, started/completed turn counters with bounded model-output previews (16,384 chars per turn, 49,152 total), usage with coverage, and orchestration inventory counts only (graphs, nodes, loops, teams, agents) — never prompts, tool arguments, paths, session/agent ids or environment values. The parent polls the file, ignores corrupt/truncated/oversized snapshots, keeps the last valid snapshot across worker termination, redacts allowed environment values from previews, and never trusts a snapshot from an unconfirmed process group.

Snapshots synthesize the worker result only when no valid `result.json` exists (outer deadline, cancel, crash, invalid result): partial turns, output and usage are retained after confirmed termination; the final `result.json` stays authoritative when present. The parent stores only a summary projection in `result.progress` (no output text) and exposes live progress to the CLI. `bench run` prints throttled per-trial progress lines (first snapshot, phase change, stall transition, then at most every 5 seconds) with phase, elapsed, turns, activity counts, usage state and a stall marker; completion lines are unchanged.

`run.stallTimeoutMs` (1,000–3,600,000) overrides the effective threshold, which defaults to `min(run.timeoutMs, 60_000)` and is not written into the suite digest or plan unless authored. A running worker is observable as stalled when no valid snapshot has been accepted for longer than the threshold or when its reported last activity is older than the threshold. Stall observation is recorded in `result.progress.stalled`, surfaced in HTML/report JSON and the CLI line, and never aborts, retries or changes concurrency or the trial outcome; `run.timeoutMs` remains the hard per-trial bound. Because the report schema bounds `progress.stallTimeoutMs` to 1,000–3,600,000 ms, the saved record clamps that field into the range when a valid sub-second `run.timeoutMs` makes the effective threshold smaller; live stall observation and the CLI `STALLED` marker still use the effective threshold.

### Resume

`rolebox bench run <suite> --resume <run-directory | run-id>` continues a saved run. A bare run id is resolved under `--output` (default `<dataDir>/benchmarks`); a path containing a separator or an existing directory is used directly. The suite must match the stored run; the saved directory basename must equal its run id and must stay outside role, fixture and check directories.

Before any mutation resume validates the suite digest, a freshly derived plan against `plan.json`, role/judge-role/simulator-role/preset snapshot contents, fixture/check digests, recorded dsh and rolebox runtime versions (when recorded trials carry them), budget equality, recorded trial keys and unconfirmed termination. Any execution-relevant drift is a hard rejection with a fixed message, leaving the saved directory untouched; trials whose termination is unconfirmed cannot be resumed and must be inspected or re-run fresh.

Reuse and rerun policy: confirmed scored `completed` trials and recorded `task_failure`/`task_timeout` trials with a `fail` grade are reused exactly once (no worker, no store write, no artifact rewrite); `completed` trials with verdict `unscored`, `infra_error`, `invalid` and `cancelled` trials are rerun (or settled as budget-cancelled when the recomputed budget is blocked); missing trials run; budget-cancelled trials rerun only when the recomputed budget is within. Rerunning a trial removes its old `artifacts/<trialId>` directory and leftover staging directories, replaces its SQLite row in place (same trial id/key), and never creates duplicate ids or results. Reused usage is counted once toward a run budget; usage of discarded rows from earlier attempts is not reconstructed. Resume reuses `snapshot/` and `fixtures/` for runs with committed trials; a zero-trial crash after store creation rebuilds partial shared setup, while a valid `plan.json` must still match the derived plan. Resume after `run.json` was lost, corrupt or stale uses SQLite as authoritative and rewrites `run.json` from the saved record without executing trials or changing rows; resuming an already completed fully reusable run whose `run.json` is present and consistent is a validated no-op that leaves files unchanged. `watch` never resumes and always starts fresh runs.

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
`plan.json` stores `semanticsVersion`, role ids/digests, local plugin entries as
`local:<sourceDigest>`, the effective judge config with `$env` references
unresolved plus judge role ids/references/sources/digests when configured,
selected preset ids/sources/digests with their expected row modules and declared
prompt markers, `gradersDigest`, cases and workspace digests. It never stores absolute teammate,
judge-role or plugin paths. A process interruption leaves committed
trials readable and reports the run incomplete; `bench run --resume` continues
the saved run while a plain `run` creates a new run. New records may carry
additive `usage.coverage`, `workspace.capture`, `result.progress`,
`result.interruptionReason` and a run `budget` block; old v2 records without
them remain readable.

### v1 compatibility

- v1 suites load and are upgraded in memory; `validate` reports
  `upgradedFromV1: true`.
- v1 run records, baseline catalog records and run directories are **not
  readable**. Re-run under v2 and recreate baselines. This is deliberate: v2
  records carry observations, turns and judge facts that a v1 record never
  captured, and inventing them would corrupt comparisons.
- fixture/check semantics, command defaults, termination confirmation, secret
  redaction, watch behavior and exit-code policy are unchanged.
- v2 run records stay readable: optional `result.finalReply`, judge `target`
  and `workspace` metadata, optional `caseJudgeAssertions`, matrix
  `candidates`/`schedule`/trial `candidateId`, and run records carrying
  observations in the current schema are accepted. Old records without the new
  fields keep the last-driven-turn interpretation and derive judge-score
  denominators with `provenance: "derived"`; new runs emit observations in the
  current schema.
- Additive failure/timeout metering, partial-artifact, budget, heartbeat and
  resume fields — usage `coverage`, workspace `capture`, `result.progress`,
  `interruptionReason` and run `budget` — are optional; old v2 records without
  them parse, summarize and render with unchanged summary shapes. Suites that
  omit `run.budget` and `run.stallTimeoutMs` keep byte-identical digests and
  plans; authoring either enters the suite digest. No semantics-version bump
  is required.
- The P0 semantics version 2 (default final reply, judge target/topology
  payload, case `judgeEvidence` in the suite digest) intentionally breaks
  historical comparison with pre-change baselines; re-run the baseline.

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
For a matrix suite `validate` reports `candidates` (sorted, with `primaryRoleId`,
`roles`, `roleDigest`, `provider`, `model`, optional `targetPreset`) and
`schedule` instead of a single `primaryRoleId`/`roles`/`roleDigest`, with
`trials = cases × repetitions × candidates`; `presets.target` stays `null` and
`presets.candidates` maps candidate ids to selected preset ids. `doctor` reports
per-candidate `{ id, primaryRoleId, provider, model, preset?, teammates }` and
`schedule` for a matrix suite instead of the single primary/teammate fields.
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

This version does not provide paired experiments, significance statistics,
confidence intervals, CI regression gates, container isolation, replay,
benchmark pack import/export, other hosts, or a complete host/plugin dependency
lock. Keep the dsh
installation, provider plugins and local plugin source files unchanged for the
duration of a run; local plugin entries are checked against their digests before
and after import.
