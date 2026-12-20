# CLI Reference

> Part of the rolebox documentation. See [README](../README.md) for overview.

rolebox includes a command-line interface for installing and managing AI agent roles from remote registries.

## Usage

```bash
npx rolebox <command> [options]
```

Or if installed globally:

```bash
rolebox <command> [options]
```

## Commands

### `init [name]`

Scaffold a new role interactively. Creates a ready-to-use directory structure with all necessary files.

```bash
rolebox init                          # Interactive wizard
rolebox init my-role                  # Create role in ./my-role directory
rolebox init my-role -y               # Skip prompts, use defaults
rolebox init my-role -t subagents     # Use a specific template
rolebox init my-role -y -t subagents --subagents "Researcher,Reviewer"
```

**Templates:**

| Template | Description |
|---|---|
| `minimal` | Just `role.yaml` and `PROMPT.md` |
| `standard` | Role with skills, functions, references directories and the default functions |
| `subagents` | Parent role with child sub-agent scaffolding |

The template definitions are the single source of generated files and all YAML is
serialized, so names/descriptions containing `:`, `#`, quotes or newlines round-trip
safely. `--subagents`/`--subagent` takes comma-separated names; the flag may be
repeated and every occurrence is collected in command-line order. It is required
for `-t subagents` with `--yes`; other templates reject it in that mode. Names use role-ID rules and must be unique after lowercasing and
whitespace-to-hyphen normalization; path separators, control characters, reserved
Windows names and `--` are refused before writing. The positional target name is
validated with the shared safe-path-segment rule before any target path is
computed: separators, `..`, a leading dot, control characters and
Windows-invalid/reserved names are refused, while valid simple relative names keep
scaffolding at `./<name>`. Child directories use the
normalized slug (`Researcher` -> `subagents/researcher`) while the YAML `name` and
prompt title keep the display name. Scaffolding is transactional: a missing target
is published with one rename, an existing target is updated with backups and
rollback, and a failure leaves no half-written role or temp directory.

### `install [role]`

Install a role from a role source. The role specifier can be in several formats:

- `rolebox install software-architect` — install latest version, resolved across every configured source
- `rolebox install software-architect@1.0.0` — install specific version
- `rolebox install my-registry:custom-role` — install from a named source
- `rolebox install my-registry:role@2.0.0` — install specific version from a named source

An unprefixed role is looked up in the default source first and then in the remaining
sources in config order; the first source that publishes the role provides both the
version and the tarball, and the lock file records it. A source that cannot be
fetched is skipped with a `Warning:` line and the lookup continues with the next one.
When no source publishes the role the error names the sources that were searched (and
any that could not be reached). When several sources publish the same role,
`rolebox search` prints a note with the `source:role` specs to choose from —
`install` itself takes the default source's copy.

Omit the role specifier to pick a role interactively:

```bash
rolebox install        # Select a source (if multiple) and a role to install
```

After installing, run `rolebox sync opencode` to deploy the role.

`install` and `update` share the same verification/placement transaction: download
and integrity-check in a temporary tree, stage beside the destination, swap with
rollback, then write the lock entry. Integrity and placement failures report
`verifying`/`installing` progress failures; a failed attempt leaves the previous
copy and lock entry intact. After a successful update the previous version
directory is removed (best-effort; a warning names a path that could not be
removed).

### `uninstall [role]`

Remove an installed role and the sync links that point to it, in every sync target; links belonging to other roles, or a real directory at a target path, are left untouched.

```bash
rolebox uninstall software-architect
rolebox uninstall my-registry:software-architect   # One copy when several sources provide it
rolebox uninstall     # Select an installed role to remove (asks for confirmation)
```

A role installed from more than one source must be disambiguated with
`source:role`; a bare role then fails with the list of sources instead of picking
one arbitrarily. Interactive `info` and `uninstall` selectors use the same
composite `source:role` spec, so the chosen copy is unambiguous.

### `sync <target>`

Deploy installed roles to a target tool's configuration directory. Supported targets: `opencode`, `pi`, `dsh`.

```bash
rolebox sync opencode
rolebox sync pi
rolebox sync dsh
```

This creates symlinks from the target's rolebox directory to the installed role:

| Target | Rolebox directory |
| --- | --- |
| `opencode` | `~/.config/opencode/rolebox/{roleId}` (respects `XDG_CONFIG_HOME`) |
| `pi` | `~/.pi/agent/rolebox/{roleId}` (respects `PI_CODING_AGENT_DIR`) |
| `dsh` | `~/.dsh/rolebox/{roleId}` (respects `DSH_HOME`) |

Each symlink points to `~/.local/share/rolebox/roles/{registry}/{roleId}@{version}/`

For `pi`, `sync` also registers the rolebox extension entry in
`<pi-config>/settings.json` (creating it when absent), preserving every other
key, array entry and file permissions, treating a zero-byte file as empty
settings (whitespace-only content is malformed JSON), and refusing malformed
JSON without touching the file. If top-level `extensions` filter entries would
still disable the appended entry — a plain include glob that does not match it,
a matching `!` exclusion, or a matching `-` force-exclude — `sync` refuses
without modifying the file and prints an actionable error naming the concrete
conflicting patterns instead of appending a duplicate.
`rolebox status` reports Pi registration only when Pi would load rolebox's
extension: plain package manifests (an explicit `pi.extensions: []`, a manifest
declaring only other resources, or manifest `!`/`-` overrides that exclude the
entry count as unregistered), package object filters (`extensions`, `autoload`,
evaluated with Pi 1.9's `collectManifestFiles`/`collectDefaultResources` rules,
including the `<root>/extensions` convention fallback for filtered packages
with `pi.extensions: []` or skills-only manifests and default collection for
manifests without an `extensions` field), top-level `extensions` patterns
(files are collected only from plain entries; plain include globs, `!`
exclusions and `+`/`-` overrides modify that candidate set, so a standalone
`+entry` loads nothing), and directory entries are evaluated against Pi's
resource rules, inspecting directory entries for rolebox's discovered entry.
When filtered package objects disable rolebox and appending the extension entry
enables it, `sync` appends the extension entry. Only the user-level
`<pi-config>/settings.json` is inspected, not project `.pi/settings.json` or
auto-discovered `<pi-config>/extensions`.

A harness target can hold only one directory per role ID. If the lock contains the
same role ID from more than one source, `sync` refuses before changing the target,
listing each `registry:role` spec and suggesting `rolebox uninstall <registry>:<role>`;
nothing is overwritten and no built-in skill links are touched.

Role directories are symlinks into that shared source, so a real directory at a
target path is a divergence: it shadows the shared source and never receives
updates from other platforms. By default `sync` only reports such a directory
and leaves it untouched. To repair it, run `rolebox sync <target> --relink`,
which copies the divergent directory to a timestamped `<role>.backup-<timestamp>`
beside the target before removing it and creating the correct symlink — so local
changes are preserved in the backup.

### `list`

Show all installed roles with versions and their source registries.

```bash
rolebox list
rolebox list --json   # JSON output for scripting
```

### `search [query]`

Search available roles across all configured sources.

```bash
rolebox search                        # List all available roles
rolebox search react                  # Search for roles matching "react"
rolebox search --registry community   # Search one source (comma-separated names allowed)
rolebox search --no-cache             # Bypass registry cache
```

Matches against role names, descriptions, and tags (case-insensitive). Each source is
reported under its own `Results from <source>:` heading, with a per-source warning
when it could not be fetched. When a role is published by more than one selected
source, a note names the `source:role` specs to choose from; when every selected
source failed, the result is reported as unknown rather than empty.

### `update [role]`

Update installed roles to the latest versions available in their sources.

```bash
rolebox update                         # Update all installed roles
rolebox update software-architect      # Update every installed copy of a role
rolebox update my-registry:software-architect   # Update one source's copy
rolebox update --no-cache              # Bypass registry cache
```

A bare role updates every copy (one per source) and each success line names the
source it came from; `source:role` narrows the update to that copy. Updates use the
same verified-placement transaction as installs, report integrity failures as
verifying-phase failures, and remove the replaced version directory after success.
Before the swap, `update` best-effort reads the previous installed role's
top-level `role.yaml` `model:`; after placing the new tree and before committing
the lock, a differing valid model is re-applied and reported as `Carried over
configured model <model> to <role>@<version>`. Failure while carrying the model
over or writing the lock rolls back the new tree and restores the previous
copy/model; malformed previous `role.yaml` is skipped best-effort. Version
comparison follows semantic precedence including prerelease suffixes, an optional
`v` prefix, and ignored build metadata.

### `registry <subcommand>`

Manage role sources. The built-in source (`oh-my-role`) is always available; custom
sources are added on top of it, so searching and installing span every configured
source instead of replacing a single one.

```bash
rolebox registry list                     # Show every effective source
rolebox registry list --json              # JSON output for scripting
rolebox registry add https://github.com/user/my-roles
                                          # Add a source (name defaults to the repo name)
rolebox registry add https://github.com/user/my-roles --name mine --ref v2
                                          # Custom name, and a branch/tag to read
rolebox registry add https://gitlab.com/group/sub/my-roles
                                          # GitLab project (nested groups work)
rolebox registry add https://roles.example.com/acme/registry.yaml
                                          # A plain HTTP server's registry.yaml
rolebox registry add https://github.com/user/my-roles --default
                                          # Make it the default source
rolebox registry remove my-roles          # Remove a custom source
rolebox registry default my-roles         # Make an existing source the default
```

`list` marks each source: `(gitlab)` or `(http)` for a non-GitHub source,
`(ref: <branch>)` when a branch or tag is pinned, `(default)` for the source an
unprefixed role spec resolves from first, and `(built-in)` for the source that ships
with rolebox. The built-in source cannot be removed — `rolebox registry default
oh-my-role` makes it the default again. Removing a source that still has installed
roles warns and names the `rolebox uninstall <source>:<role>` command that removes
them. URLs are shown with embedded credentials redacted to `***@` in human output,
warnings, errors/progress lines and `--json`; this also covers malformed,
unparseable or truncated URL values (credentials are removed before the
`new URL` fallback). Other CLI human output escapes control characters from
manifests, lock entries, config values and errors as `\xNN`.

Adding a source validates its `registry.yaml` with a single fetch at the requested
`--ref` before anything is written. The source kind is detected from the URL alone:
a GitHub project (`https://github.com/owner/repo`), a GitLab project (gitlab.com or a
`gitlab`-family host, nested groups included, and a pasted `/-/` route is normalized
to the project root), or a plain HTTP server's `registry.yaml` URL. A URL that
identifies none of those — a bare `owner/repo` on an unknown host, for example — is
refused with a hint naming the recognizable forms; nothing is probed over the
network. The inferred name is the project basename, or the base path of a direct
`registry.yaml` URL. A name that is already configured is rejected (pass `--name` to
choose another one); a manifest that declares a different name than the source only
produces a warning, as does a URL another source already uses (which is how one
repository is pinned to two branches).

### `info [role]`

Show detailed information about an installed role, including model config, skills, functions, subagents, and per-target sync status (opencode, pi, dsh).

```bash
rolebox info software-architect
rolebox info                    # Select an installed role to inspect
rolebox info software-architect --json    # JSON output
rolebox info software-architect --check   # Verify integrity hash
```

Note: `--json` requires an explicit role so the output stays machine-readable.

JSON output carries `syncTargets` with one entry per registered target. The
legacy top-level `sync` field describes the opencode target only; when no
opencode target is registered it reports unsynced instead of borrowing another
target's state.

### `config [role]`

Configure models for a role and its subagents. The role must already be synced (`rolebox sync` first).

```bash
rolebox config software-architect          # Interactive model wizard
rolebox config                             # Select a synced role, then configure
rolebox config software-architect -m gpt-4o # Non-interactive model update
```

Use `--target` (`-t`) to choose which sync target's copy to configure. It
defaults to `opencode` and accepts `opencode`, `pi`, or `dsh`, matching the
`sync` targets above:

| Target | Rolebox directory |
| --- | --- |
| `opencode` (default) | `~/.config/opencode/rolebox/{roleId}` (respects `XDG_CONFIG_HOME`) |
| `pi` | `~/.pi/agent/rolebox/{roleId}` (respects `PI_CODING_AGENT_DIR`) |
| `dsh` | `~/.dsh/rolebox/{roleId}` (respects `DSH_HOME`) |

```bash
rolebox config software-architect --target pi
rolebox config software-architect -t dsh -m gpt-4o
```

In interactive mode (no `--model`), omitting `--target` opens a target-selection
menu instead of silently defaulting to opencode. The choices are registry-driven
(opencode, pi, dsh, and any future platform), and when the role is already
synced to one or more targets only those targets are offered, so you are not
steered into a target where `config` would immediately fail. If the role is not
synced anywhere yet, every valid target is listed. Passing `--target`/`-t`
skips the menu; in the non-interactive `--model` path an omitted target still
defaults to opencode.

Model identifiers are trimmed, non-empty, limited to 500 characters and must not
contain newlines/control characters. The role operand is validated with the shared
safe-path-segment rule before any target path is computed: separators, `..`, a
leading dot, control characters and Windows-invalid/reserved names are refused
without rewriting files. The command updates only the top-level `model`
field: a simple block-style line is replaced in place preserving the rest of the
file and comments; flow/quoted-key/multi-line structures fall back to a semantic YAML
rewrite (comments may be lost there). Invalid YAML and non-mapping files are refused
without writing. Batch updates stage every temp file before committing and restore
already replaced files on failure. "Apply one model to all subagents" offers "Keep
current" only when all children already share the same non-empty model; choosing it
changes nothing. Paths in messages are relative to the project directory.

### `bench <subcommand>`

Create and run local role benchmarks on dsh. Evaluate final response text (the post-episode async final reply by default, or an explicit driven turn), captured workspace files, trusted local command checks, allowlisted observations and a separate LLM judge, with frozen multi-role snapshots and an independent process per trial. See [Benchmarks on dsh](benchmarks.md) for the v2 suite schema, provider configuration, scoring and execution boundaries.

```bash
rolebox bench init output-quality
rolebox bench init code-quality --template code-fix
rolebox bench init full-chain --template full-chain
rolebox bench validate output-quality
rolebox bench test-graders output-quality --format text
rolebox bench doctor output-quality
rolebox bench run output-quality --output benchmark-results
rolebox bench watch output-quality --output benchmark-results
rolebox bench report benchmark-results/RUN_ID
rolebox bench report benchmark-results/RUN_ID --format json --output report.json
rolebox bench baseline set main benchmark-results/RUN_ID
rolebox bench watch output-quality --baseline main
rolebox bench compare benchmark-results/CANDIDATE_RUN_ID --baseline main --format html --output comparison.html
rolebox bench compare benchmark-results/CANDIDATE_RUN_ID --against benchmark-results/BASELINE_RUN_ID --format json
rolebox bench run output-quality --resume benchmark-results/RUN_ID
rolebox bench roles lock output-quality
rolebox bench roles lock output-quality --role emperor --offline
rolebox bench roles check output-quality
```

Configure `target.provider`, `target.model`, trusted `host.plugins` and `host.env` in the generated `suite.yaml` before running. Replace `RUN_ID` with the directory component printed by `run`.

| Subcommand | Arguments and flags | Behavior |
| --- | --- | --- |
| `init` | `<directory> [--template response\|code-fix\|full-chain]` | Create a new suite (v2 `suite.yaml`) and starter roles; `response` has three text cases, `code-fix` includes a broken module and checks, `full-chain` is a multi-role suite with skill, reference, function, hook, memory, graph, loop, team and judge cases plus one full-chain integration episode and grader self-tests |
| `validate` | `<suite>` | Validate the suite/cases, every target/candidate and judge role snapshot, agent preset declarations, judge and interaction inheritance, and grader-file schema and coverage without importing plugins; report the interaction summary when configured and the non-fatal preset ask-tool diagnostic when it applies; matrix suites report `candidates` and `schedule` instead of a single primary/teammate summary |
| `doctor` | `<suite>` | Check installed dsh module resolution; report `presetRuntime`, per-preset row module resolution, `pluginsConfigured`, `judgeConfigured`, `judgeInheritsHostPlugins`, `judgeRole`, `judgeRoles`, the non-fatal preset ask-tool diagnostic when it applies, `interactionConfigured`/`interactionRuntime` when configured, primary/teammate routes (or matrix `candidates`/`schedule`) and grader-test count; no live provider request; exits `2` when configured interaction packages cannot be resolved |
| `test-graders` | `<suite> [--format json\|text]` | Run grader self-tests offline with canned judge responses, including the requested and observed judge role and preset; no model calls and no responder exercise |
| `run` | `<suite> [--output <directory>] [--resume <run-directory\|run-id>] [--baseline <name>] [--allow-cross-role]` | Execute the planned `case × repetition × candidates` trials with `run.concurrency` parallelism and commit v2 results to SQLite, printing throttled progress lines and applying any authored `run.budget`/`run.stallTimeoutMs`; `--resume` validates and continues a saved run; optionally print a historical comparison (cross-role only when `--allow-cross-role` is explicit) |
| `watch` | `<suite> [--output <directory>] [--baseline <name>] [--allow-cross-role]` | Rerun stable changed revisions after cleanup; compare current results with the baseline pinned at startup; matrix fingerprint includes candidate identities/digests and schedule |
| `report` | `<run-directory> [--format html\|json] [--output <file>]` | Read saved results and write a standalone HTML report or JSON result plus summary and `judgeScores.trials` (and `candidateComparisons` for a matrix), including turns, observations, judge evidence, run `budget`, progress summaries and partial workspace capture markers |
| `baseline set` | `<name> <run-directory>` | Capture a complete v2 run and append a baseline revision |
| `baseline show` / `history` | `<name>` | Show the captured summary or preserved revision metadata |
| `baseline list` | None | List the latest revision of every baseline |
| `compare` | `<candidate-run-directory> (--baseline <name> \| --against <baseline-run-directory>) [--allow-cross-role] [--baseline-candidate <id>] [--candidate <id>] [--format json\|html] [--output <file>]` | Compare saved v2 evidence; default JSON to stdout, optional offline report file; matrix sides select one candidate each (single-candidate sides auto-select) |
| `roles lock` | `<suite> [--role <roleId>] [--offline]` | Resolve git role references (https/ssh/file/local `source` + `roleId`, optional `ref`/`commit`) and write the suite `roles.lock.json` atomically; the only command that resolves movable refs. `--role` recomputes only that entry (others must already be valid); `--offline` accepts only exact commits already cached or locked. Prints a JSON lock summary. Exit `0` on success, `2` on usage/configuration/environment failure (missing git, network, cache) |
| `roles check` | `<suite>` | Completely offline verification of suite git role references against `roles.lock.json`, the cached source trees (digest match) and the rewritable effective role snapshots; prints a JSON summary and never writes the cache or suite. Exit `0` when valid, `1` on lock/install/content drift or digest verification failure (missing/stale lock entry, source digest mismatch, invalid role content or snapshot), `2` on usage/configuration/schema/IO/infrastructure failure (missing suite or argument, malformed suite.yaml or roles.lock.json, cache miss/corruption, unavailable cache or git) |

`<suite>` accepts a directory containing `suite.yaml` or the YAML file itself. Without `run --output`, results are stored under the rolebox data directory's `benchmarks/` subdirectory. Reports default to `report.html` or `report.json` in the saved run directory.

`run` has no `--concurrency` flag: the number of parallel trials comes only from `run.concurrency` in the suite (default `1`, range 1–8). It bounds trials (`case × repetition`, or `candidate × case × repetition` for a matrix), not roles or providers: each executing trial has its own process, workspace and role/preset snapshots, and graph, team and subagent activity inside a trial keeps its own concurrency. There is no global cap, provider rate limit or retry, so raise concurrency only when the quota and cost budget can absorb it; provider throttling is provider capacity, not a benchmark limit. Under concurrency the per-trial progress lines appear in completion order. Local trial failures that prevent scoring — temporary directory, materialization, artifact capture or temporary-directory cleanup after an already completed episode — are recorded as unscored infrastructure evidence and other trials keep running. A cleanup failure after an already scored `task_failure` or `task_timeout` keeps the trial's real status and `fail` grade, appends a cleanup diagnostic and leaves the run `completed`, so other trials keep running there too. A worker whose termination cannot be confirmed aborts the run, cancels started siblings and records every unstarted job as `cancelled`; a thrown grader exception cannot confirm its own teardown and aborts the same way, keeping the triggering trial's completed episode and temporary directory; all of these resolve with an `incomplete` run. Only a run-level setup failure or an unwritable result store rejects.

`run --resume <run-directory|run-id>` continues a saved run with the same suite. A bare run id resolves under `--output` (default `<dataDir>/benchmarks`); a path with a separator or an existing directory is used directly. Resume validates the suite digest, plan, role/preset/fixture snapshots, recorded runtime versions, budget equality and trial keys before touching the saved directory, reuses confirmed scored `completed` trials and recorded `task_failure`/`task_timeout` trials, reruns `completed`+`unscored`/`infra_error`/`invalid`/`cancelled`/missing trials in place without new trial ids, rejects unconfirmed termination and execution-relevant drift, leaves an already completed fully reusable run byte-identical when `run.json` is present and consistent with SQLite, and otherwise rewrites a missing, corrupt or stale `run.json` from the authoritative SQLite record without executing trials or changing rows. The CLI JSON output adds a `resume` object (`directory`, `reusedTrials`, `rerunTrials`, `unstartedTrials`, optional `budgetBlocked`) only when resuming.

Suites may author a run-level `run.budget` (`wallMs`, `inputTokens`, `outputTokens`, `costUsd`, at least one; reaching `>=` a limit triggers) and an observational `run.stallTimeoutMs`. The budget is an explicit run cap on top of `run.concurrency`: it stops scheduling, cancels in-flight trials with confirmed termination, records unstarted jobs as `cancelled` with `interruptionReason` `budget_exceeded`/`budget_unknown`, and ends the run `incomplete` (exit `2`) with a sticky trigger in the run `budget` block, including when the limit is reached only at the final settlement or during finalization; target, judge and simulator usage count, and unknown or partial metering (including dsh's `costUsd: null` for a cost limit) fails closed to `unknown`. The saved budget block is computed from recorded trials and elapsed time only: a stop detected from in-flight snapshots is persisted at the triggering settlement/finalize when recorded usage proves it (a wall trigger is persisted at once), so a crash before that commit keeps the last valid budget and elapsed state; report validation rejects a `completed` record with a non-`within` budget. `validate` prints authored `budget`/`stallTimeoutMs` only when present. During execution `run` prints throttled progress lines (first snapshot, phase change, stall transition, then at most every 5 seconds) with phase, elapsed, turns, activity counts, usage state and stall marker while completion lines stay unchanged; `result.progress` and `workspace.capture` (including partial artifacts for non-completed trials and failed/leaked completed captures) are additive record fields exposed in JSON/HTML reports. Resume with the same exhausted budget runs nothing and finalizes `incomplete`; start a fresh run to continue with more budget. See [run budgets](benchmarks.md#run-budgets), [partial artifacts](benchmarks.md#partial-artifacts-and-incremental-usage), [heartbeat and stall observation](benchmarks.md#heartbeat-and-stall-observation) and [resume](benchmarks.md#resume).

`test-graders` exits `0` when every test matched and coverage is complete, `1` when at least one observed grading outcome differs, and `2` for an invalid suite/grader file or incomplete coverage. Its JSON output is `{ suite, tests, coverage }`; each test carries `expected` (verdict and, for a judge sample, the expected activation `role` and `preset`) and `observed` (verdict, optional `error` and the observed activation `role`/`preset`). `text` prints one line per test. When the suite selects judge agent presets, coverage requires at least one preset activation sample.

When a suite references git role sources (see [Benchmarks on dsh](benchmarks.md#git-role-sources)), `validate` and `doctor` add a sorted `roleSources` array (`roleId`, canonical `source`, declared `ref`, pinned `commit`, pre-rewrite `sourceDigest`, `modelRewrites` counts and the effective rewritten role `digest`); suites without git role references keep the previous JSON shape exactly. Plain local path roles are never model-rewritten and keep their previous behavior. Git role `source` strings are limited to 4,096 characters both as declared and after canonicalization: a source whose normalized form exceeds that limit is an invalid suite configuration (exit `2`, message without the source text) and is never written to a plan, run record or `roles.lock.json`; `roles lock` and `roles check` reject such lock entries with exit `2` as well.

`validate` reports a `presets` block (`target`, `judgeDefault`, `judgeSelected`, `declared`, and `selected` with digest, expected row modules and whether a prompt marker is declared); a matrix suite adds `candidates` (sorted candidate id/primary role/roles/role digests/route/optional `targetPreset`), `schedule`, `trials = cases × repetitions × candidates`, and `presets.candidates` (candidate id → selected preset id), omitting the single `primaryRoleId`/`roles`/`roleDigest` keys. `target`/`candidates` are mutually exclusive; `schedule` is only valid with `candidates` (`mode` `interleaved` default/`sequential`/`random`, with an explicit `seed` required for `random` and forbidden otherwise), and `cases × repetitions × candidates` is capped at 20,000 at load. `validate` also checks candidate role ids, shared-directory role reuse, candidate presets, the judge role union across candidates and simulator independence from every candidate role/teammate. When a selected preset mounts `@deepseek-ai/dsh-tool-ask-user` while the suite configures no interaction, both `validate` and `doctor` add `presetMountsAskToolWithoutResponder: true` and the sorted `presetsMountingAskToolWithoutResponder` ids; that diagnostic is non-fatal, such a suite still loads with the tool row inactive, and it never changes either exit code. When the suite configures interaction `validate` also reports an `interaction` block (`responder`, `scriptDigest`, `casesWithScript`, `rules`, `onUnmatched`, and the simulator provider/model/timeout, role and preset digests and `inheritsHostPlugins`/`inheritsHostEnv`); a suite without an `interaction` block omits those interaction keys and otherwise keeps the previous keys exactly, apart from the non-fatal preset ask-tool diagnostic above. `doctor` reports `presetRuntime` (loader/registry/declaration/group/include resolvability) and, for each selected preset, its row modules with `resolved` and `installation: "runtime" | "other"`; a required row module that cannot be resolved exits `2`. A configured interaction adds `interactionConfigured: true` and `interactionRuntime` (`available`, `version`, `diagnostic`); when the two interaction packages are missing or do not match the runtime version, `doctor` exits `2`. Neither prints declaration paths.

`doctor` reports `liveExecutionVerified: false`; resolvable modules and configured plugins do not prove that credentials or a selected provider/model work. For a matrix suite it reports `candidates` (each with `id`, `primaryRoleId`, `provider`, `model`, optional `preset`, and `teammates[{id, model}]`) and `schedule` instead of the single `primaryRoleId`/`teammates` fields; suite-level runtime, plugin, preset, judge and interaction checks and exit codes are unchanged. Execution uses `trusted-process` isolation, not an operating-system sandbox, and requires a compatible dsh installation on a system with POSIX process groups. Credentials are passed explicitly through the plugin group's `env` list and `{ $env: VARIABLE_NAME }` plugin config references; judge env values are redacted too.

For runs that reach result reporting, exit codes are `0` when every planned trial passes, `1` for a complete run with real task failures, `2` for incomplete results (including unscored/invalid/cancelled trials, trial-local infrastructure failures that prevent scoring and concurrency cancellation), and `130` for cancellation. Progress lines from `run`/`watch` prefix the candidate id when a trial belongs to a matrix candidate (`<candidateId> <caseId> #<repetition+1>: ...`); single-target lines are unchanged. A cleanup failure after an already scored `task_failure` or `task_timeout` is not an incomplete result: the run stays `completed` and exits `1` when real task failures are present. A run-level setup failure that rejects exits non-zero through the generic error path. Incomplete overall scores and unobserved usage remain `null`; judge usage is reported separately. Continuous judge scores are additive summary fields (`judgeScore` on the run/candidate/case summary and `judgeScores.trials` in `bench report --format json`): equal weight per case, per-trial mean over valid `llm_judge` assertions, unknown/coverage counts and reasons, observed vs complete score (complete `score` is `null` unless the scope and every judge-eligible case are complete), `caseJudgeAssertions` on new records and derived `provenance` for legacy v2 records. `llm_judge` pass/fail semantics remain `verdict === "pass" && score >= minScore`. Judge usage stays excluded from comparison deltas; comparison judge deltas are `null` unless both sides are comparable, complete and have complete judge scores, with a fixed `judgeScoreReason` otherwise.

Watch polls content every 500 ms with a 300 ms debounce, including all target, judge and simulator role directories, suite-local agent preset declaration files, installed declaration sources (re-read from their explicit paths) and fixture/check contents, runs the suite's configured plan, and preserves superseded run records. Invalid saves pause execution; unconfirmed worker, judge or grader cleanup — including a thrown grader exception — stops the watcher, while trial-local infrastructure failures that prevent scoring produce an `incomplete` run without stopping it; a cleanup failure after an already scored `task_failure` or `task_timeout` leaves the run `completed` and does not stop the watcher either. Keep output outside every role, fixture and checks directory. Named baselines capture v2 result records in the rolebox data directory; explicit updates preserve history and do not move an active watch's pinned baseline.

The v2 assertion surface adds `regex`, `json_schema`, `observed` and `llm_judge` to the v1 `equals`, `contains`, `file_*` and `command` kinds. A case can drive up to 20 ordered turns with a deterministic `stopWhen`; deterministic assertions run first and a failure skips judge calls. Workspace cases keep their v1 shape, copies and isolation; command checks run without an implicit shell and execute trusted model-produced code with the user's operating-system permissions. Reports retain bounded file-change previews, command stdout/stderr, per-turn output, the final reply block when present, observation tables (including graph topology) and judge evidence with target identity and workspace summary metadata. See [assertions](benchmarks.md#assertions) and [workspace cases](benchmarks.md#workspace-fixtures-and-checks).

Suite `schemaVersion: 1` files are upgraded in memory and reported as `upgradedFromV1`. Saved run records and baselines are v2 only; a v1 record fails with a migration message and must be re-run and re-baselined. Historical comparisons check suite/plan, role list, the judge condition (provider/model/timeout), observed route and runtime compatibility; different primary roles are incompatible by default (`Primary roles differ.`) and only `--allow-cross-role`/`allowCrossRole: true` relaxes that identity check, marking the result `crossRole` with condition metadata and a different-condition warning while every other gate stays enforced. Matrix suites add sorted `candidates` and `schedule` to the suite digest (a single-target digest/plan is byte-identical and has no candidate fields), so changing candidate definitions or schedule mode/seed requires a fresh baseline; old v2 records without candidate fields stay readable. `compare` on matrix runs selects one pair explicitly (`--baseline-candidate`/`--candidate`; a one-candidate side auto-selects, and unknown/multiple-without-selection fails clearly) and labels cross-candidate selections; `run --baseline`/`watch --baseline` use `mode: "historical-matrix"` when either record is a matrix and align candidates by exact id, reporting unaligned ids instead of pairing by position. Baseline info includes sorted `candidateIds` for matrix records and candidates' summaries in `baseline show`; SQLite tables and trial primary keys are unchanged. Candidate-to-candidate comparisons inside one run are descriptive (overall and per-case pass rate + judge score), with no significance tests, confidence intervals or CI gate. `run.concurrency` participates in the suite digest together with repetitions and timeout, so runs with a different concurrency are incompatible and need a fresh baseline; a judge-role revision stays comparable and adds a warning, while agent preset content, selection and declared prompt markers are part of the suite digest and therefore change compatibility. Deltas require complete comparable runs; unknown usage remains unknown, and judge usage is excluded from deltas. `compare` exits `0` for complete comparable evidence regardless of score direction, and `2` for incomplete, incompatible or unverified evidence. It does not perform a statistical regression gate; candidate matrices and within-run candidate comparisons are descriptive only, with no significance statistics, confidence intervals or CI gate. Watch starts fresh runs with a new run id and directory and never resumes a saved run; any authored `run.budget` applies per watch run in the suite. See [baseline semantics](benchmarks.md#reading-results).

By default a trial's graded output is the final assistant reply of the last completed post-episode async wake (graph, loop, team or native subagent/agent-message delivery): `result.finalReply` is recorded alongside every driven turn, explicit `turn` assertions still address driven turns, `stopWhen` applies only to driven turns, and a waiting first reply never overwrites the final reply. Unrelated notifications, recovery notices, unattributable or empty/aborted wake turns never become the final reply and default grading falls back to the last driven turn. Case-level `judgeEvidence` selects workspace files (`includePaths`, priority order) and a summary budget (`summaryMaxChars`, 1,024–65,536, default 16,384) for the LLM judge in addition to its target role identity and bounded graph topology observations; absent `judgeEvidence` keeps the legacy path-sorted changed-file summary byte-for-byte. Temporary and control-directory cleanup restores owner permissions before removing read-only files/directories (0500/0400/0000) without following symbolic links, so recoverable read-only trial artifacts no longer fail a completed trial; unrecoverable cleanup keeps its existing classification. The suite digest includes `semanticsVersion` together with `judgeEvidence`, so the changed default output/judge semantics and any evidence-selection or budget change make earlier baselines incompatible (`compare` reports `incompatible`) and require a fresh baseline. `plan.json` records `semanticsVersion` and the frozen cases.

### `monitor`

Show runtime dispatch activity, activated functions, and agent workflows for the current project. Reads persisted state files from the project-local `.rolebox/state/` directory. Supports a TUI dashboard (Solid.js + OpenTU) with live-updating status panels, task tables, and function state tracking.

```bash
rolebox monitor                              # TUI dashboard with snapshot of active tasks and functions
rolebox monitor --all                        # Include completed/cancelled tasks
rolebox monitor --json                       # JSON output
rolebox monitor --no-status                  # Hide the status overview panel
rolebox monitor --watch                      # Live-refresh dashboard (1s default interval)
rolebox monitor --watch --interval 5000      # Custom refresh rate
rolebox monitor --watch --json               # NDJSON output (one JSON line per interval)
rolebox monitor --watch --full-redraw        # Force a full frame each refresh
rolebox monitor --export prometheus          # Export metrics in Prometheus text format
rolebox monitor --export json --output monitor.json
```

The TUI dashboard shows: active loops, graph workflows, dispatch summary (queue depth, concurrent slots), and concurrency pool health. Use `--no-status` to hide the overview panel.

Dispatch summaries count `timeout` as `error` and `awaiting_approval` as `running`, matching snapshot health (`timeout` is ERROR, `awaiting_approval` is ACTIVE).

Task snapshots in monitor output report `toolCalls` from the dispatch task's current-run `progress.toolCalls` (assistant tool calls observed at the latest transcript check), not from event message counts. Older state files without `progress` leave `toolCalls` absent; the TUI detail panel displays 0.

Watch mode redraws incrementally and prints a diff summary (`+added -removed ~changed`);
`~` counts only tasks whose displayed state changed (not elapsed duration or activity
age). `--full-redraw` forces a full frame each refresh and skips the diff line. Ctrl+C
exits the alternate screen through the normal cleanup path (errors during a refresh
also restore the terminal and propagate). `--export prometheus` writes Prometheus text
whose HELP/TYPE appear once per metric family, label values are escaped per the
exposition format, and histogram buckets merge `le` into the single label group.

### `checkpoint`

Manage dispatch checkpoint files under `.rolebox/state/checkpoints/`.

```bash
rolebox checkpoint list
rolebox checkpoint clean --dry-run   # or omit --all for TTL-based cleanup
rolebox checkpoint clean --all
```

Dispatch checkpoints have no automatic writer in the current dispatch lifecycle:
`task_retry` does not load a checkpoint resume context, and these commands plus
monitor snapshots operate on files written explicitly through the exported
programmatic API (or externally seeded files). Checkpoint saves use a unique temp
path plus rename-over and serialize read-modify-write per file across store
instances. Dispatch error/timeout/completion cleanup still deletes or prunes a
task's checkpoint files when they exist.

### `logs`

Read the rolebox log files: answer the records a query matches, list the files on disk, and prune rotated copies. The pipeline itself — the two audiences, the record shape, the environment variables and the `jq` recipes — is documented in [logging.md](logging.md).

```bash
rolebox logs                                    # the last 100 records, newest first
rolebox logs --level warn --channel graph:host  # warn and above, one channel
rolebox logs --since 2h --text timeout          # the last two hours mentioning "timeout"
rolebox logs --graph g-42 --json | jq .         # one raw JSON record per line
rolebox logs --follow                           # stream new records, Ctrl-C to stop
rolebox logs files                              # channel, rotation, size and mtime
rolebox logs prune --dry-run                    # what would be removed, and how much that frees
rolebox logs prune --max-total-bytes 50000000   # keep the whole log directory under ~50 MB
```

| Flag | Meaning |
| --- | --- |
| `--level <level>` | Lowest level to show: `warn` shows warn, error and fatal (a threshold, like `ROLEBOX_LOG_LEVEL`) |
| `--channel <a,b>` | Only these channels, exact match |
| `--code <a,b>` | Only these event codes, exact match |
| `--graph <id>` / `--session <id>` | Only records whose scope carries that id |
| `--since <time>` / `--until <time>` | Time window: a duration (`30s`, `10m`, `2h`, `1d`, `1w`), an ISO 8601 instant, or epoch milliseconds |
| `--limit <n>` | How many records to show (default: 100, hard maximum 4096; larger values clamp and mark the result truncated) |
| `--order <asc\|desc>` | Newest first (`desc`, the default) or oldest first |
| `--text <substring>` | Case-insensitive substring looked for in the message, the channel, the code and the field values |
| `--log-dir <path>` | Read from exactly this directory instead of the resolved log directory. It beats `ROLEBOX_LOG_FILE`, so the files listed, read and pruned are the ones in `<path>`; without the flag the resolved chain applies, and `ROLEBOX_LOG_FILE` makes the one file it names the source |
| `--json` | One raw JSON record per line, for `jq` |
| `--follow`, `-f` | Stream records written after the command starts (does not replay history; `--limit`/`--order` do not apply; a source with no files yet is waited for, like `tail -f`, and the first record written is delivered) |

**Exit codes.** `0` for any answer — including "no records matched" and a source that does not exist yet, where the command names the location it actually read (the directory, or the one file `ROLEBOX_LOG_FILE` names) and how to point it elsewhere — and `1` only for an argument the command cannot honour, reported with the usage line. Records go to stdout; the notes about the answer (an empty result, a truncation at `--limit`, skipped malformed lines) go to stderr, so `--json` stays parseable.

**`rolebox logs files`** lists every log file with the channel its name spells, its rotation (`active`, `.1`, `.2`, …), its size and its modification time. The active file of a channel is the one being written. The heading names the source that was read: the `--log-dir` directory, or — when `ROLEBOX_LOG_FILE` names one file and no `--log-dir` was given — that file.

**`rolebox logs prune`** removes rotated copies only — an active `<channel>.log` is never a candidate, and the report says so. It acts inside the source it names (`--log-dir`, else the resolved chain), so it can never remove a file outside it. Three gates apply. `--keep <n>` is how many of a channel's newest rotated copies stay (default: the writer's `ROLEBOX_LOG_RETAIN` as this process sees it, else 3), and `--days <n>` is how old by mtime a candidate must additionally be. `--max-total-bytes <n>` is a byte budget for the whole source: after the other two gates, the oldest surviving rotated copies go until every log file left (active files included) fits — it may reach inside the kept window, but never past `--days` and never at an active file, and the report says whether the budget was met. `--dry-run` reports what would go and removes nothing. The relation between the flags and the write-side variables, with measured boundaries, is in [logging.md](logging.md#files-and-pruning).

### `status`

Show overall health of the rolebox installation: version, registries, installed roles, and — for **every** registered platform (opencode, pi, dsh, and any future harness) — its sync target, per-target synced role count, host integration/registration status, and skill symlink integrity.

```bash
rolebox status
rolebox status --check-updates   # Also check for newer versions in registries
rolebox status --json            # JSON output for scripting
```

The set of reported platforms is driven by the platform registry
(`src/platform/registry.ts`); each harness contributes a descriptor declaring
its paths and how to detect that rolebox is registered with the host tool. The
JSON output includes a `targets` array (one entry per platform) alongside the
legacy `opencode` field retained for backward compatibility. Each role's
top-level `synced` and `symlinkValid` flags are host-neutral: they are true when
any registered target reports the role as synced or valid, rather than reading
opencode's copy. Read a specific harness from the `targets` array.

Each lock entry is reported independently by its composite `registry:role` identity:
`targets[].roles[]` includes `registry` (and `version`), and sync attribution follows
the link's actual destination, so a link to another source's copy is not reported as
synced for this one. `--check-updates` reports each copy's own source version. JSON
registry URLs have credentials redacted to `***@` (malformed URL values are
redacted and control-escaped as a valid JSON string); other JSON field values keep
their data semantics while any embedded URL userinfo is still redacted. Human output
escapes control characters.

### `host <harness> <connection> <action>`

Manage harness host connections, including Unix sockets and native IPC adapters.
The command tree groups each harness's connection modes and actions under `host`:

```sh
rolebox host --help
rolebox host codex --help
rolebox host codex desktop --help
```

Currently only `codex desktop` is implemented, with `prepare` and `probe` actions.
Each adapter defines its own transport, binding format, permissions and activation
steps; a shared command group does not make those protocols interchangeable.
There is no default harness or action. Unknown harnesses, connection modes and
actions fail without selecting another adapter. Future harness connection
adapters belong under this group. Role installation and synchronization remain
available through `install` and `sync`.

#### `host codex desktop probe`

Probe the original Codex desktop MCP using an explicit desktop IPC binding.
This experimental Unix-only command checks a loaded parent in the existing shared
app-server, then attempts MCP initialization, tool discovery and a read of that
same chat.

```bash
rolebox host codex desktop probe --binding /path/to/binding.json \
  --thread THREAD_ID --peer-log /path/to/current-desktop-main.log
```

| Option | Meaning |
|---|---|
| `--binding <file>` | Required JSON with `pluginRoot`, `nodePath` and `pipePath` from the current desktop launch |
| `--thread <id>` | Existing parent chat; defaults to `CODEX_THREAD_ID` |
| `--socket <path>` | Existing shared Unix socket; defaults to parent notification discovery |
| `--peer-log <file>` | Current desktop main-process log; reads only new rejection events |
| `--timeout-ms <n>` | One MCP probe deadline, `1`–`60000` milliseconds, default `10000` |
| `--max-response-bytes <n>` | Maximum bytes per MCP response line, `1024`–`104857600`, default `16777216` (16 MiB) |
| `--report <file>` | Save the sanitized JSON report with owner-only permissions |

Exit `0` requires a verified read of the selected chat; exit `2` reports a blocked
stage. Exit `1` covers command errors such as invalid input JSON or an unwritable
report file. Oversized response lines use `response_too_large`; framing or JSON
errors use `invalid_protocol`. This command leaves host configuration unchanged. It does not install a
native desktop tool catalog. Binding format, measured native authorization
limitations and activation details are in the
[Codex bridge guide](codex.md#desktop-ipc-bridge-probe).

#### `host codex desktop prepare`

Prepare an experimental Unix startup adapter for a desktop-owned shared Codex
host. The command writes a new executable and its private adjacent `.json` file;
it refuses to overwrite either file. It does not change the desktop environment.

```sh
rolebox host codex desktop prepare --config /path/to/launcher-input.json \
  --output /path/to/private/codex-desktop
```

`--config` and `--output` are required. The output must be an absolute path.
The output directory must be owned by the invoking user with owner-only
permissions, including when it already exists. The JSON selects the original CLI, Node runtime, desktop executable, Unix socket
and diagnostic log. The [desktop launch adapter guide](codex.md#desktop-launch-adapter-experimental)
describes its fields, activation, rollback and acceptance checks. The installed
rolebox build must contain both adapter process modules. Keep the original signed CLI
unchanged; this wrapper is a separate executable selected for the next desktop
launch with `CODEX_CLI_PATH`.

The generated files contain absolute paths to the package's internal launcher
and relay processes. After upgrading from the earlier experimental `dist/entries/`
desktop layout, run `prepare` at a new output path and select that executable
before the next desktop launch. Rebuilding rolebox does not rewrite generated
launchers.

## Configuration

The CLI stores its state in two files:

- `~/.config/rolebox/config.yaml` — role sources (the built-in `oh-my-role` source plus any you add)
- `~/.config/rolebox/rolebox.lock` — installed role manifest with version and integrity tracking

Saves of both files write a sibling unique temp file, `fsync`, atomically rename,
preserve the existing file mode, and keep the previous document as `<file>.bak`.
`addToLock`/`removeFromLock` serialize their whole read-modify-write across
processes with an advisory `<file>.lock` (bounded wait, stale/dead-PID breaking);
callers that separately load, modify and save are not transactionally merged, and
`loadLock` stays strict without silently falling back to `.bak`.

Runtime/operations environment variables (see the shipped configuration skill for
full scope notes):

| Variable | Default | Effect |
|---|---|---|
| `ROLEBOX_HEALTH_CHECK` | enabled | Literal `false` or `0` disables PluginCore health monitoring on OpenCode. |
| `ROLEBOX_HEALTH_CHECK_INTERVAL_MS` | `30000` | Health-monitor poll interval in ms; invalid/non-positive falls back to 30000. |
| `ROLEBOX_STATE_RETENTION_DAYS` | `7` | On DispatchService init, sweeps stale `.rolebox/state/dispatch-*.json{,.lock}` older than this many days. Non-positive, `NaN` or non-finite values (including `Infinity`/`-Infinity`) fall back to `7`. |
| `ROLEBOX_TERMINAL_BACKEND` | `auto` | Default interactive-terminal backend: `auto`, `pty`, or `pipe` (auto prefers node-pty and falls back to pipes). |
| `ROLEBOX_HASHLINE_WIDTH` | auto (2/3/4) | Hash width 2–8 for hashline read/edit anchors; invalid values use automatic width by line count. |
| `ROLEBOX_CLIENT_TIMEOUT_MS` | `30000` | Shared default deadline for guarded external client/session calls (read once at module load). |
| `ROLEBOX_ENGINE_RECOVERY` | enabled | Pi declared-graph boot sweep (deferred to the first top-level `session_start`, scoped to Pi-owned session origins, skipped in child processes); trimmed lowercase `off`/`0`/`false` disables it. Other hosts do not read it. |
| `ROLEBOX_DEBUG` | unset | Lowers the dispatch compatibility logger's own gate to debug (the global/channel log-level gate still applies) and enables one-line postinstall stderr diagnostics (also npm verbose/silly level). |
| `ROLEBOX_REGISTRY_LIVE` | unset | Test-only opt-in: `ROLEBOX_REGISTRY_LIVE=1 npm test -- tests/cli/registry-client.test.ts` runs the live-network registry test. |

```yaml
registries:
  - name: oh-my-role
    url: https://github.com/EricMoin/oh-my-role
    default: true
  - name: mine
    url: https://github.com/user/my-roles
    ref: v2          # optional: branch or tag for registry.yaml and the role tarballs
  - name: static-roles
    url: https://roles.example.com/acme/registry.yaml   # a plain HTTP server's manifest
```

A source's kind is detected from its `url`; there is no `kind` setting.

The built-in `oh-my-role` source is available even when the file does not list it, and
an entry that does list it keeps its own `url` and `ref`. A custom source with
`default: true` takes over the default slot; otherwise the built-in is the default.
An unprefixed `rolebox install <role>` consults the sources in that order — default
first, then the order in the file; `rolebox update` works from the lock file instead
(see above). `registries: []` opts out entirely, the built-in included:
`rolebox registry list` reports that no source is configured, `rolebox install` and
the interactive pickers stop with `No registries configured`, and a search has no
source to look in — it reports that it found no roles rather than falling back to
the built-in silently. See [registry.md](registry.md) for the
per-source `ref` and resolution rules, and for the GitHub/GitLab/HTTP source kinds
and the layout a plain HTTP server must serve.
