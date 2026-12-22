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

## Output safety, errors and exit codes

- **Human output is display-safe.** Fields read from memory entries, monitor state
  (tasks, agents, graphs, functions, metrics and recovery counters), checkpoint
  tables, benchmark output, logs, manifests, lock entries and config values are
  escaped through the shared display-safety helpers: control characters render as
  `\xNN` and URL userinfo is redacted to `***@`. Multi-line content keeps its line
  structure while each line is escaped.
- **JSON output stays valid JSON.** `--json` and NDJSON surfaces use the redacting
  JSON serializer, so embedded credential-shaped text is redacted without changing
  the document grammar. Pre-serialized JSON/NDJSON records (logs queries/follow,
  benchmark comparison JSON) use the structured writer rather than the human control
  sanitizer, so line-separator and C1 control characters remain valid JSON values.
  JSON field values otherwise keep their data semantics. Machine-readable output is
  available on `list`, `status`, `info`, `doctor`, `search`, `install`, `uninstall`,
  `update`, `sync`, `checkpoint list|clean`, `logs` (query/follow NDJSON;
  `files|prune` JSON documents), `memory` (all
  subcommands), data-producing `bench` subcommands, and `registry
  list|show|add|update|ref|refresh|remove|default|cache list|clear`; warnings stay
  on stderr or in the document's `warnings` array without corrupting stdout.
- **YAML is parsed defensively.** CLI readers parse `role.yaml` and other YAML
  documents through the safe parser, whose errors keep the reason and position but
  drop the source-line snippet and raw parser buffers.
- **Color follows one terminal policy.** Human terminal styling (including `--help`)
  is emitted only when the destination stream is a TTY and `NO_COLOR`, `CI` and
  `TERM=dumb` are absent. `NO_COLOR=0` also disables styling because the variable's
  presence is the opt-out. Only CLI-owned palette styling is rendered; data-derived
  control characters and SGR-shaped sequences are escaped (`\x1B…`) at the human
  output boundary even on an eligible TTY. JSON/NDJSON, log JSON,
  `monitor --export summary` and Prometheus output never contain ANSI styling.
  Non-TTY and piped human output is plain display-safe text.
- **Interactive prompts require a TTY.** Selection wizards and confirmations check
  stdin through the shared prompt layer; on non-interactive stdin they fail before
  drawing prompt UI with one sanitized `Error: ...` line and exit status `1`.
  `--yes`/`-y`, `--dry-run`, `--model`, and explicit command operands remain the
  non-interactive paths. Both `checkpoint clean` paths (expired-only and `--all`)
  require the same interactive terminal or `--yes`/`--dry-run`.
- **Option values are validated consistently.** Invalid numeric or enum option
  values fail with a sanitized `Error: ...` line and exit status `1` instead of
  being silently coerced or ignored. Unknown options are rejected by the shared
  dispatch layer.
- **Help and unknown-command output are independent of command loading.** The root
  command list, `--help`, `--version` and unknown-command diagnostics use static
  metadata and load only the selected command module, so an unrelated command
  loader failure cannot break them. The update-check module and platform-independent
  selected commands (`list`, `logs --help`, `checkpoint --help`) do not load the
  platform adapter/runtime graph, so an unrelated adapter failure cannot break them
  either.
- **Errors are one clean line.** Command failures, unknown options and parse errors
  print a sanitized `Error: ...` line on stderr without stack frames or raw
  `[cause]` dumps. Parse errors additionally print the relevant usage to stderr;
  `--help` still writes to stdout. citty parse-message styling is never
  double-escaped.
- **Failures set a non-zero exit code.** Examples: `info --check` fails (including
  `--json --check`, whose JSON still reports `integrityCheck.passed: false` and
  `resolution.passed: false`) when integrity differs, the installed directory is
  missing, or effective configuration resolution fails; `doctor` fails when any
  reported role has an error-severity finding (`--json` still prints the report);
  `memory show`, `memory update` and `memory delete` fail when the entry does not
  exist, and `memory import` exits `1` when any entry fails validation or conflicts
  with an existing ID; `bench baseline show|delete|rename` fails for a missing
  baseline or invalid/conflicting name; `update`, `search` and `sync` fail when any
  requested role/registry check or deployment failed (partial or total);
  `status --check-updates` prints its report and fails when any update check could
  not complete. Commands use `process.exitCode` and return normally so cleanup
  (including the update notice path) runs.
- **Stdout stays machine-readable.** The update notice writes only to stderr, only
  in an interactive terminal session (suppressed by `CI`, `TERM=dumb`, `NO_COLOR`
  drops its ANSI styling, and `ROLEBOX_NO_UPDATE_CHECK` disables it entirely). It
  reads the cached result and schedules a detached best-effort refresh instead of
  awaiting a network call on the command path. `rolebox mcp` and NDJSON/JSON
  commands never receive notice bytes on stdout.

### Destructive-operation confirmation

Commands that delete, clean or remove (`memory delete`, `memory clean`,
`bench baseline delete`, `bench runs clean`, `checkpoint clean`, `logs prune`,
`uninstall`, `registry remove`, `registry cache clear`) share one convention:

- Interactive terminals are prompted before any mutation, unless `--yes` (`-y`)
  is passed. `memory clean` is the exception: without `--yes` it previews the
  candidates without prompting and only mutates when `--yes` is given.
- A non-interactive mutation must pass `--yes` (`-y`) or use a preview mode;
  otherwise it fails with exit status `1` and one sanitized actionable `Error: ...`
  line naming `--yes` and, where available, `--dry-run`/preview mode. `memory clean`
  without `--yes` is its preview mode and needs no confirmation.
- `--json` is a non-interactive mode: destructive commands that support it
  (`memory delete`, `bench baseline delete`, `bench runs clean`, `uninstall`,
  `registry remove`, `registry cache clear`, `checkpoint clean`, `logs prune`)
  require `--yes` with `--json` unless a preview mode (`--dry-run`, or `memory
  clean` without `--yes`) was requested, so prompts never pollute JSON stdout.
  `uninstall --json` also requires an explicit role specifier.
- Preview mode never mutates and needs no confirmation: `--dry-run` exists on
  `checkpoint clean`, `logs prune`, `registry cache clear`, `bench runs clean` and
  `memory clean` (not on the other destructive commands), and `memory clean`
  defaults to preview when `--yes` is not given.
- An explicitly confirmed operation keeps its exact semantics.

## Commands

### Local roles and unmanaged entries

The CLI manages two role sources in `rolebox.lock`:

- **Registry entries** keep the historical `role`, `registry`, `version`,
  `installedAt` and `integrity` fields and store their tree under
  `~/.local/share/rolebox/roles/<registry>/<role>@<version>/`.
- **Local entries** are user-authored directories registered by `rolebox init`
  with `source: local`, an absolute `sourcePath` and optional `installedAt`; they
  have no registry, version or integrity. The authored directory is the source of
  truth: `sync` links to it (never copies or moves it), `config` edits it, and
  `uninstall` never deletes it.

A local registration whose `sourcePath` is exactly the selected target's role path
(for example a role created in `~/.config/opencode/rolebox/my-role`) is already
active: `sync` treats it as an active no-op and `init` prints active guidance
instead of telling you to run sync. The same applies to a role created in the
current workspace's `rolebox/` directory (active for that workspace; `sync` can
still link it into a harness-wide target for use outside that workspace).

A real directory with a `role.yaml` already present in a runtime-active rolebox
location (any harness target's `rolebox/` or the current workspace's `rolebox/`)
but not registered in the lock is discovered read-only by `list`, `status` and
`info` as `source: "local"`, `managed: false` with its absolute `sourcePath` and
`location`. Discovery, `init`, `sync` and `uninstall` never auto-register, move,
overwrite or delete these unmanaged directories (`sync` and `uninstall` ignore
them for mutation, and `info` inspection does not write the lock). Explicit
`rolebox config` is the exception: it may rewrite only the selected `role.yaml`
in place, whether the unmanaged role is workspace-active (edited from
`<workspace>/rolebox/<role>`) or target-located (edited through its target path),
without registering, copying or moving anything. Rolebox-generated
`<role>.backup-<timestamp>` directories from `sync --relink` are excluded from
discovery and are never reported as unmanaged local roles. There is no command to
register an existing unmanaged directory after the fact, and no option deletes a
local authored source directory. Registered local copies still use the
`local:<role>` selector when a role ID is ambiguous between sources; that selector
prefers a registered local entry and falls back to a registry literally named
`local` only when no local registration of the role exists.

### `init [name]`

Scaffold a new role interactively. Creates a ready-to-use directory structure with all necessary files.

```bash
rolebox init                          # Interactive wizard
rolebox init my-role                  # Create role in ./my-role directory
rolebox init my-role -y               # Skip prompts, use defaults
rolebox init my-role -t subagents     # Use a specific template
rolebox init my-role -y -t subagents --subagents "Researcher,Reviewer"
```

The interactive wizard prompts for the template, role name, description, model and — for the `subagents` template — the subagent count and names. The model prompt offers the models discovered from the default (`opencode`) platform model catalog (global and project documents) plus a `Custom...` option whose identifier is validated with the same non-empty/control-character/length rules as `rolebox config`; the stale bundled model list is no longer used. Passing `--template`/`-t` skips the template prompt and uses the given template; `--subagents` pre-fills the subagent names in the wizard. The template and subagent names chosen in the wizard are used to generate the files (they are not replaced by the `standard` default).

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

After scaffolding, `init` registers the authored directory as a **local lock
entry** (`role: <role-id>`, `source: local`, absolute `sourcePath`, `installedAt`;
no registry, version or integrity). That makes the role visible to `list`,
`status`, `info`, `doctor`, `config` and `sync` without copying or moving the
directory. If the role was created inside a runtime-active rolebox directory —
the matching harness target's `rolebox/` (for example
`~/.config/opencode/rolebox/my-role`) or a workspace `rolebox/` directory — it is
already active: `init` reports that no sync is needed instead of printing the
inactive-path sync hint. A role created outside an active tree still prints the
sync hint; `sync` deploys it by symlinking the authored source. If registering the
lock entry fails, `init` exits non-zero naming the created directory and the lock
error; the authored files are not deleted.

### `install [role]`

Install a role from a role source. The role specifier can be in several formats:

- `rolebox install software-architect` — install latest version, resolved across every configured source
- `rolebox install software-architect@1.0.0` — install specific version
- `rolebox install my-registry:custom-role` — install from a named source
- `rolebox install my-registry:role@2.0.0` — install specific version from a named source
- `rolebox install role --registry my-registry` (or `--source my-registry`) — select a named source with a flag
- `rolebox install role --no-cache` — bypass the cached registry manifest
- `rolebox install role --quiet` (`-q`) — suppress non-error output
- `rolebox install role --verbose` (`-v`) — add per-phase detail
- `rolebox install role --no-progress` — force plain line-based progress even on a TTY
- `rolebox install role --json` — machine-readable result

An unprefixed role is checked against every configured source in resolution order
(default source first, then config order). When exactly one reachable source publishes
the role, that source provides the version, the tarball and the lock entry. When more
than one source publishes it, `install` fails instead of silently choosing one,
listing the candidate `source:role@version` specs and suggesting an explicit
`source:role` spec or `--registry`/`--source`. A source that cannot be fetched is
skipped with a `Warning:` line; ambiguity and not-found errors also name any sources
that could not be checked. `--registry`/`--source` conflicts with a different
`source:` prefix in the role spec. An empty `@version` is rejected.

`--json` prints `{ status, role, registry, version, path?, integrity?, ... }` where
`status` is `"installed"` or `"already-installed"`; optional fields include
`expectedIntegrity`, `carriedOverModel` and `oldVersionRemovalFailed` when
applicable. Interactive install without a role cannot be combined with `--json`.

Omit the role specifier to pick a role interactively:

```bash
rolebox install        # Select a source (if multiple) and a role to install
```

Progress output has three controls on both `install` and `update`: `--quiet`/`-q`
suppresses non-error output (phase progress, success and summary lines; warnings
and errors still print), `--verbose`/`-v` adds per-phase begin/completion detail
(such as received bytes and elapsed time), and `--no-progress` forces plain
line-based progress without bars, spinners or `\r` redraws even on a TTY
(non-TTY, `CI` and `TERM=dumb` streams already use plain progress).

After installing, run `rolebox sync opencode` to deploy the role.

`install` and `update` share the same verification/placement transaction: download
and integrity-check in a temporary tree, stage beside the destination, swap with
rollback, then write the lock entry. Integrity and placement failures report
`verifying`/`installing` progress failures; a failed attempt leaves the previous
copy and lock entry intact. After a successful update the previous version
directory is removed (best-effort; a warning names a path that could not be
removed).

### `uninstall [role]`

Remove an installed role, its lock entry, the sync links that point to it in every sync target, and the host-derived artifacts created during sync; links and files belonging to other roles, built-in skills, or unrelated user content are left untouched. For a local role (`source: local`), uninstall removes only the lock registration, deployed symlinks and host-derived artifacts: **the authored source directory is never deleted**.

```bash
rolebox uninstall software-architect             # Asks for confirmation on a TTY
rolebox uninstall software-architect --yes       # Skip confirmation (required non-interactively)
rolebox uninstall my-registry:software-architect   # One copy when several sources provide it
rolebox uninstall software-architect@1.0.0 --yes   # Require that installed version
rolebox uninstall software-architect --yes --json  # Machine-readable result (requires --yes)
rolebox uninstall     # Select an installed role to remove (asks for confirmation)
```

A role installed from more than one source must be disambiguated with
`source:role`; a bare role then fails with the list of sources instead of picking
one arbitrarily. A local registration uses the selector `local:<role>`; it has no
version, so `@version` is rejected with an explanatory error for a local copy.
`@version` is honored for registry copies: it narrows the selection to an installed
copy with that exact version and fails with the installed versions when it does
not match (so `source:role@version` is the fully explicit form). Interactive `info`
and `uninstall` selectors use the same composite `source:role`/`local:role` spec,
so the chosen copy is unambiguous. An unmanaged local directory discovered in an
active rolebox tree is not an installed registration and cannot be uninstalled;
the error names the directory and nothing is deleted. Uninstall is destructive:
without `--yes`/`-y` it prompts on a TTY and fails with exit status `1` on
non-interactive stdin. `--json` is non-interactive: it requires an explicit role
and `--yes`, and prints `{ role, registry, version, spec, status: "uninstalled",
removedLinks, messages }` for registry roles, or `{ role, source: "local",
sourcePath, spec: "local:<role>", status: "uninstalled", sourcePreserved: true,
removedLinks, messages }` for local roles. There is no option that deletes a local
role's authored source directory.

Host cleanup is platform-owned, best-effort and idempotent:

| Harness | Per-role cleanup | Shared cleanup once no installed roles remain |
| --- | --- | --- |
| Codex | Managed native agent file `agents/rolebox--<role>.toml` and its `rolebox-agents.json` manifest entry; role skill links pointing into the removed role directory | Plugin marketplace bundle and the managed `config.toml` registration |
| Antigravity | Managed native agent `plugins/rolebox/agents/rolebox--<role>.md` and its `rolebox-agents.json` manifest entry; role skill links pointing into the removed role directory | Plugin bundle under `plugins/rolebox` |
| Pi | Role skill links pointing into the removed role directory | Rolebox extension entry in `settings.json` (package registrations and other settings are preserved) |
| opencode / dsh | Role skill links pointing into the removed role directory | — |

A managed generated native-agent file carrying local edits is preserved with a
warning instead of deleted (and keeps the Antigravity plugin bundle in place);
another installed copy of the same role ID keeps its native agent file. Built-in
skill links (`rolebox-config`), other roles' files/links, and unrelated config
entries are never touched. Cleanup failures warn and never abort the uninstall.

Workspace/project-scope native agents are cleaned for managed roles too: when a
role lives in `<workspace>/rolebox/<role>` or is present in the current
workspace's `rolebox/` tree, uninstall also removes its fingerprinted
`<workspace>/.agents/agents/rolebox--<role>.md` (Antigravity) or
`<workspace>/.codex/agents/rolebox--<role>.toml` (Codex) file and manifest entry.
Only the current workspace and the workspace containing the role's local source
are known to the CLI; agents previously generated in other workspaces remain
until that workspace's runtime refreshes/prunes them or they are removed
manually. Local edits are preserved with the same warnings.

### `sync <target>`

Deploy installed roles to a target tool's configuration directory. Supported targets: `opencode`, `pi`, `dsh`, `codex`, `antigravity`.

```bash
rolebox sync opencode
rolebox sync pi
rolebox sync dsh
rolebox sync codex
rolebox sync antigravity
rolebox sync opencode --json   # Machine-readable summary
```

`--json` prints `{ target, synced, skipped, cleaned, relinked, unlinked,
placeholderModels, messages }`; `messages` carries host post-sync lines and
`skipped > 0` still sets exit status `1`. When a registered local role's source is
already the target role path (created inside that harness target's `rolebox/`
directory), sync treats it as an active no-op and adds `active: [{ role, path }]`
only when at least one active role exists; the human summary reports the active
count and lists those paths. Active roles do not set exit status `1`.

This creates symlinks from the target's rolebox directory to the installed role:

| Target | Rolebox directory |
| --- | --- |
| `opencode` | `~/.config/opencode/rolebox/{roleId}` (respects `XDG_CONFIG_HOME`) |
| `pi` | `~/.pi/agent/rolebox/{roleId}` (respects `PI_CODING_AGENT_DIR`) |
| `dsh` | `~/.dsh/rolebox/{roleId}` (respects `DSH_HOME`) |
| `codex` | `~/.codex/rolebox/{roleId}` (respects `CODEX_HOME`) |
| `antigravity` | `~/.gemini/config/rolebox/{roleId}` (respects `ANTIGRAVITY_CONFIG_DIR`) |

Each symlink points to `~/.local/share/rolebox/roles/{registry}/{roleId}@{version}/`
for a registry role, or to the authored absolute `sourcePath` for a registered
local role. Local roles are always linked, never copied or moved. If the source
path already equals the target path, sync leaves it alone and reports it as
active.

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
same role ID from more than one source (including a local registration), `sync`
refuses before changing the target, listing each `registry:role` / `local:role`
spec and suggesting `rolebox uninstall <source>:<role>`; nothing is overwritten
and no built-in skill links are touched. More generally, `sync` validates every
lock entry's source path and target path before it creates the target directory or
synchronizes the built-in skill, so a damaged lock cannot leave a partially updated
target.

Unmanaged local directories discovered in a runtime-active rolebox tree (present
on disk but not registered in the lock) are never auto-registered, overwritten or
deleted by sync; only lock entries are deployed or reported as conflicts. A real
divergent directory occupying a **locked** role's target path remains governed by
the existing `--relink` policy (copy to backup, then link); `--relink` is the only
path that replaces such a directory.

Each run also removes dangling role symlinks in the target only when their stored
destination resolves inside rolebox's installed-role store; unrelated dangling
symlinks and valid manual links are left intact. The summary's `cleaned` count
reports only rolebox-owned links removed.

Role directories are symlinks into that shared source, so a real directory at a
target path is a divergence: it shadows the shared source and never receives
updates from other platforms. By default `sync` only reports such a directory
and leaves it untouched. To repair it, run `rolebox sync <target> --relink`,
which copies the divergent directory to a timestamped `<role>.backup-<timestamp>`
beside the target before removing it and creating the correct symlink — so local
changes are preserved in the backup. These rolebox-owned backup directories are
excluded from unmanaged local-role discovery. The backup path is recorded before the
directory is replaced and is reported in both a warning and the returned error
if removing the original directory or creating the symlink fails. Any skipped
role (missing source, divergent real directory without `--relink`, or regular
file at the target path) sets exit status `1` after the summary;
placeholder-model warnings do not.

### `list`

Show all registered roles (registry-installed and local), plus unmanaged local
roles discovered read-only in runtime-active rolebox directories (each harness
target's `rolebox/` and the current workspace's `rolebox/`).

```bash
rolebox list
rolebox list --json   # JSON output for scripting
```

Human output marks local rows as `(local)` and discovered rows as
`(<target|workspace>, unmanaged)` with their absolute `sourcePath`; registry rows
keep the historical `<role> <version> (<registry>)` form. `--json` entries always
include `source` (`"registry"` or `"local"`) and `managed` (`true` for lock
entries, `false` for discovered unmanaged directories). Registry entries keep
their existing fields; local entries carry `sourcePath` (and `installedAt` when
registered) and discovered entries also carry `location` (`opencode`, `pi`, `dsh`,
`codex`, `antigravity` or `workspace`). Discovery never writes the lock or moves
files, and unmanaged entries do not appear in matching role selection when a
registered copy exists.

### `search [query]`

Search available roles across all configured sources.

```bash
rolebox search                        # List all available roles
rolebox search react                  # Search for roles matching "react"
rolebox search --registry community   # Search one source (comma-separated names allowed)
rolebox search --no-cache             # Bypass registry cache
rolebox search react --json           # JSON results with candidate sources
```

Matches against role names, descriptions, and tags (case-insensitive). Configured
sources are fetched concurrently, but results, per-source warnings, and the
duplicate-publisher note are emitted in deterministic source order. Each source is
reported under its own `Results from <source>:` heading, with a per-source warning
when it could not be fetched. When a role is published by more than one selected
source, a note names the `source:role` specs to choose from; when every selected
source failed, the result is reported as unknown rather than empty. Any failed
source (partial or total) sets exit status `1` after the available results are
printed.

`--json` prints `{ query, results, registries }`: each result has `role`, `version`,
`description`, `tags`, an `ambiguous` flag and a `sources` array with `{ name,
version, description, tags }` for every selected source publishing that role;
`registries` reports each selected source's `{ name, ok, roleCount?, error? }`.
Warnings stay on stderr and a failed source still sets exit status `1`.

### `update [role]`

Update installed roles to the latest versions available in their sources.

```bash
rolebox update                         # Update all installed roles
rolebox update software-architect      # Update every installed copy of a role
rolebox update my-registry:software-architect   # Update one source's copy
rolebox update --no-cache              # Bypass registry cache
rolebox update software-architect --quiet     # Suppress non-error output
rolebox update software-architect --verbose   # Add per-phase detail
rolebox update software-architect --no-progress # Force plain line-based progress even on a TTY
rolebox update software-architect --json # Machine-readable results
```

`update` accepts the same progress controls as `install`: `--quiet`/`-q`
suppresses non-error output, `--verbose`/`-v` adds per-phase detail, and
`--no-progress` forces plain line-based progress without bars, spinners or `\r`
redraws even on a TTY.

`update` always installs the latest version, so it rejects `@version` specifiers
with a clear error instead of ignoring them; use `rolebox install role@version` to
install a specific version. Local entries (`source: local`) have no registry or
version and are skipped with a clear report instead of counted as failures:
human output names the edited source path, JSON includes
`{ role, source: "local", sourcePath, status: "skipped", reason: "local" }` and a
top-level `skippedLocal` count only when a local entry was skipped, and the exit
code stays `0`. `local:<role>` selects the local registration explicitly; a bare
role updates every registered copy (registry copies updated, local copies
skipped). `--json` prints `{ updated, upToDate, failed, roles }` where each
registry role entry has `{ role, registry, from, status, to?, error?,
carriedOverModel?, oldVersionRemovalFailed? }`; a not-installed explicit spec
prints the same shape with `notInstalled: [spec]` and exits `1`.

A bare role updates every copy (one per source) and each success line names the
source it came from; `source:role` narrows the update to that copy. Each source's
manifest is fetched at most once per `update` run (including with `--no-cache`),
then reused for every role installed from that source. Updates use the
same verified-placement transaction as installs, report integrity failures as
verifying-phase failures, and remove the replaced version directory after success.
Before the swap, `update` best-effort reads the previous installed role's
top-level `role.yaml` `model:`; after placing the new tree and before committing
the lock, a differing valid model is re-applied and reported as `Carried over
configured model <model> to <role>@<version>`. Failure while carrying the model
over or writing the lock rolls back the new tree and restores the previous
copy/model; malformed previous `role.yaml` is skipped best-effort. Version
comparison follows semantic precedence including prerelease suffixes, an optional
`v` prefix, and ignored build metadata. A missing installed role, a missing
registry, a failed fetch, a role absent from the manifest, or a failed update is
reported with a warning/message and sets exit status `1`; roles that succeeded in
the same run are still updated and printed.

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
rolebox registry add https://github.com/user/my-roles --json
                                          # Machine-readable result (includes warnings)
rolebox registry show mine                # Details: url, ref, kind, cache, installed roles
rolebox registry show mine --json         # Machine-readable details
rolebox registry update mine --url https://github.com/user/new-roles
rolebox registry update mine --ref v3     # Change ref through update, or:
rolebox registry update mine --clear-ref  # Remove the pinned ref (read the default branch)
rolebox registry update mine --name my-roles --json
rolebox registry ref mine v3              # Set the pinned ref directly (validates the manifest)
rolebox registry ref mine --clear         # Remove the pinned ref (read the default branch)
rolebox registry refresh mine             # Force-refresh the cached manifest from the network
rolebox registry refresh mine --json      # Report manifest summary + cache refresh
rolebox registry cache list               # Inspect cached registry manifests
rolebox registry cache list --json        # Machine-readable cache entries
rolebox registry cache clear mine --dry-run  # Preview clearing one source's cache
rolebox registry cache clear mine --yes   # Clear one source's cache
rolebox registry cache clear --all --yes  # Clear every cached registry manifest
rolebox registry remove my-roles --yes    # Remove a custom source (prompts on a TTY without --yes)
rolebox registry default my-roles         # Make an existing source the default
```

`list` marks each source: `(gitlab)` or `(http)` for a non-GitHub source,
`(ref: <branch>)` when a branch or tag is pinned, `(default)` for the source an
unprefixed role spec resolves from first, and `(built-in)` for the source that ships
with rolebox. The built-in source cannot be removed or renamed — `rolebox registry
default oh-my-role` makes it the default again; its `url`/`ref` can still be
updated, which materializes an explicit `oh-my-role` entry in `config.yaml`.
Removing or renaming a source that still has installed roles warns and names the
affected copies (`registry add|update|ref` JSON mode includes the warnings and
`installedRoles`/`installedRolesFromOldName` where applicable).

`update` changes a source's URL, ref or name, and `--clear-ref` removes a pinned
ref so the source reads the default branch again (`--ref` and `--clear-ref` cannot
be combined); it validates a new URL or ref with a single network manifest fetch
outside the config lock before writing. `ref` is the direct ref setter/clearer and
validates the same way; `refresh` fetches the manifest with `noCache` and rewrites the cache for
the current ref; `show` reports the source kind, current cache state and installed
roles from the lock file without network access. Cache entries live under
`<rolebox-data-home>/cache/<safe-name>-<digest>/` (`registry.yaml`, `.timestamp`,
and `.meta.json` metadata) and `registry cache clear` deletes only direct children
of that cache root (`--dry-run` previews without mutating; `--json` requires
`--yes` unless `--dry-run`). `--json` on `add`/`update`/`ref`/`refresh`/`remove`/
`default` returns stable documents (`status` plus the affected registry snapshot,
with URL credentials redacted). URLs are shown with embedded credentials redacted to
`***@` in human output, warnings, errors/progress lines and `--json`; this also
covers malformed, unparseable or truncated URL values (credentials are removed
before the `new URL` fallback). Human output — including manifests, lock entries,
config values, errors, memory entries, monitor task/agent/graph state, checkpoint
tables and log views — escapes control characters as `\xNN`; JSON output uses the
redacting serializer while remaining valid JSON, and CLI YAML readers use the safe
parser (reason and position only, no source-line snippet).

Reading any registry view (`list`, `show`, `cache list`, `search`, `status` or an
interactive picker) never creates `config.yaml`; the built-in registries are used
in memory when it is absent. `registry add`, `update`, `ref`, `remove` and `default`
perform a locked read-modify-write across processes and preserve unrelated
top-level keys; `add`/`update`/`ref` perform network validation outside the lock,
then re-check against the current file before writing.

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

Show detailed information about a registered role (registry or local), or an
unmanaged local role discovered in a runtime-active rolebox directory,
including its effective configuration (resolved model, skills, functions,
references and subagents), role fields, and per-target sync status for every
registered platform (opencode, pi, dsh, codex, antigravity, and any future
target).

```bash
rolebox info software-architect
rolebox info                    # Select an installed role to inspect
rolebox info software-architect --json    # JSON output
rolebox info software-architect --check   # Verify integrity and effective resolution
rolebox info software-architect --target pi  # Resolve catalog/global assets for pi
rolebox info my-registry:software-architect@1.0.0 --json
```

The effective configuration is produced by the runtime role loader and resolvers
(not a raw YAML read): `skills` lists resolved skill names, `functions` lists the
effective function set (default functions plus declared functions minus
`disable_functions`), `subagents` lists resolved child definitions, and the model is
resolved through the target harness catalog and `role_config.yaml` aliases.
`--target` selects the harness catalog and global skills/functions directory
(default `opencode`). The human output reports configured role fields (permissions,
tools, memory, hooks, extensions, graph, dispatch, notifications, references and
other applicable fields) and a `Resolution` section when issues exist; JSON includes
`top_p`, `variant`, `color`, `prompt`, `prompt_file`, `permission`, `tools`,
`memory`, `hooks`, `extensions`, `graph`, `dispatch`, `notifications`, `copilot`,
`references`, `tool_preload`, `auto_activate`, `disable_functions`, `opencode_skills`,
`exports`, `open_roles`, `locked`, `open` and `roleVersion` when applicable, along
with `resolution: { passed, issues }`.

`@version` is honored: it selects the installed copy with that exact version and
fails with the installed version list on a mismatch; `registry:role@version` is the
fully explicit form. Note: `--json` requires an explicit role so the output stays
machine-readable.

JSON output always includes `source` (`"registry"` or `"local"`) and `managed`
(`true` for a lock entry, `false` for a discovered unmanaged local role). Local
entries include `sourcePath` (and `installedAt` when registered); discovered
entries include `location`. Registry entries keep `version`, `registry`,
`installedAt` and `integrity`. JSON output carries `syncTargets` with one entry per
registered target; a local source that is itself the target role path is reported
with `synced: true`, `symlinkValid: false` and `active: true`. The legacy
top-level `sync` field describes the opencode target only; when no opencode target
is registered it reports unsynced instead of borrowing another target's state.
`--check` fails (exit status `1`) when the computed integrity differs from the
lock (registry roles), when the installed/source role directory is missing, or
when effective resolution fails (YAML/schema errors, unresolved skills/functions/
references/subagents, or asset-validation errors); this applies to `--json --check`
too, where the JSON is still printed and `integrityCheck.passed` and/or
`resolution.passed` is `false` (a missing directory reports `actual: ""`, shown as
`(role directory missing)` in human output). Local roles have no stored integrity
baseline, so `--check` for a local role still runs resolution checks but omits
`integrityCheck`. Unresolved models are reported as warnings and do not fail
`--check` because the runtime passes unknown models through unchanged.

### `doctor [role]`

Diagnose installed roles and local role directories without changing files. With no
operand every installed role from the lock file is diagnosed; `doctor <role>` checks
one installed role (accepting `source:role@version` with the same version/ambiguity
semantics as `info`); `doctor --path <role-dir>` checks a local role directory
instead.

```bash
rolebox doctor                              # Diagnose all installed roles
rolebox doctor software-architect           # Diagnose one installed role
rolebox doctor my-registry:role@1.0.0 --json
rolebox doctor --path ./rolebox/my-role     # Diagnose a local role directory
rolebox doctor --target pi --json           # Use the pi model catalog/global assets
```

With no operand, `doctor` also diagnoses registered local roles from their
authored source directory (`local` entries report `source: "local"` and
`sourcePath`; `local:<role>` selects one explicitly). `doctor` reuses the runtime
loader, resolver, asset-validation and model-resolution rules: it reports YAML/schema validity (including malformed fields the loader ignores),
missing or invalid skills/functions/subagents/references, invalid permissions/tools,
function dependency and transition-condition issues, and model resolution against the
selected target's catalog and `role_config.yaml` aliases. It does not call model
providers or verify lock integrity hashes (use `info --check` for integrity). It
supports human output and `--json` (`{ ok, target, roles: [{ role, registry?,
version?, path, ok, loaded, resolved, errors, warnings, issues }], summary }`).
Errors set exit status `1`; warnings alone keep status `0`. Human output escapes
control characters and `--json` emits a valid display-safe document even when
errors are found. It does not contact model providers, verify credentials, or
validate permission/tool names against a host's live tool catalog.

### `config [role]`

Configure models for a role and its subagents. Registry roles must already be
synced for the selected target (`rolebox sync` first). A registered local role is
resolved from its authored `sourcePath` when no synced copy exists in the target,
a workspace-active unmanaged role in `<workspace>/rolebox/<role>` is selectable
and editable from its source, and a target-located unmanaged role is editable
through its target path. These edits rewrite only the selected `role.yaml` in
place without registering, copying or moving anything. The interactive picker
includes synced target roles plus registered local roles and workspace-local
roles.

```bash
rolebox config software-architect          # Interactive model wizard
rolebox config                             # Select a synced role, then configure
rolebox config software-architect -m gpt-4o # Non-interactive model update
```

Use `--model` (`-m`) for a non-interactive model update; `--primary-only` (`-p`)
limits that update to the top-level `role.yaml` instead of also offering the
subagents. Use `--target` (`-t`) to choose which sync target's copy to configure.
It defaults to `opencode` and accepts every registered sync target (`opencode`,
`pi`, `dsh`, `codex`, `antigravity`), matching the `sync` targets above:

| Target | Rolebox directory |
| --- | --- |
| `opencode` (default) | `~/.config/opencode/rolebox/{roleId}` (respects `XDG_CONFIG_HOME`) |
| `pi` | `~/.pi/agent/rolebox/{roleId}` (respects `PI_CODING_AGENT_DIR`) |
| `dsh` | `~/.dsh/rolebox/{roleId}` (respects `DSH_HOME`) |
| `codex` | `~/.codex/rolebox/{roleId}` (respects `CODEX_HOME`) |
| `antigravity` | `~/.gemini/config/rolebox/{roleId}` (respects `ANTIGRAVITY_CONFIG_DIR`) |

```bash
rolebox config software-architect --target pi
rolebox config software-architect -t dsh -m gpt-4o
```

In interactive mode (no `--model`), omitting `--target` opens a target-selection
menu instead of silently defaulting to opencode. The choices are registry-driven
(opencode, pi, dsh, codex, antigravity, and any future platform), and when the role is already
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

### `memory <subcommand>`

Manage the persistent memory store from the command line. Scope routing follows [Persistent memory](memory.md): project commands use `<workspace>/.rolebox/memory.db`; `--scope role` uses the cross-project `~/.rolebox/memory.db` (or `ROLEBOX_ROLE_MEMORY_DIR`).

```bash
rolebox memory add "Use concise commit subjects" --content "Keep the subject under 72 characters." --category preference --tags git,style
rolebox memory add "Review note" --content "Check transaction rollback." --scope workspace_role --role-id reviewer --json
rolebox memory list --limit 20 --json
rolebox memory show MEMORY_ID --json
rolebox memory search rollback --json
rolebox memory update MEMORY_ID --relevance high --tags git --json
rolebox memory export --format json --output memory.json
rolebox memory export --all --scope both --json > memory-all.json
rolebox memory import memory.json --json
rolebox memory import - --json < memory-all.json
rolebox memory delete MEMORY_ID --yes --json
rolebox memory clean --dry-run --json
rolebox memory clean --yes --json
rolebox memory stats --json
```

| Subcommand | Arguments and flags | Behavior |
| --- | --- | --- |
| `add` | `<title> --content <text> [--scope workspace\|workspace_role\|role] [--role-id <id>] [--category decision\|preference\|fact\|lesson\|note] [--relevance high\|medium\|low] [--tags a,b] [--session-id <id>] [--source-sessions s1,s2] [--json]` | Create an entry. Defaults: `workspace` scope (stored with `role_id: "shared"`), `note` category, `medium` relevance. Non-workspace scopes require `--role-id`; `--role-id` is rejected with `workspace`. Title and content must be non-empty; titles are capped at 200 characters. |
| `update` | `<id> [--title ...] [--content ...] [--category ...] [--relevance ...] [--tags ...] [--session-id ...] [--source-sessions ...] [--json]` | Update only the supplied fields; at least one field is required. Scope and role are immutable. `--tags ""` clears tags, `--session-id ""` clears the session ID, and `--source-sessions` merges additional session IDs. Missing IDs fail with exit status `1`. |
| `list` | `[--scope ...] [--category ...] [--limit N] [--sort recent\|relevance\|accessed] [--json]` | List summaries (JSON array). |
| `show` | `<id> [--json]` | Show one entry; missing IDs fail with exit status `1`. |
| `search` | `<query> [--scope ...] [--limit N] [--json]` | Full-text search returning full matching entries in JSON. |
| `import` | `<file\|-> [--json]` | Import a JSON array produced by `memory export`. Validates each full exported entry (including ISO-8601 date-time timestamps with a timezone), preserves IDs/scopes/timestamps/access metadata/provenance through the memory store (non-UTC offsets are normalized to canonical UTC), skips an existing ID with identical content (ignoring access metadata), reports an existing ID with different content and invalid entries as failed, and prints imported/skipped/failed counts (JSON includes `errors`). Exits `1` when any entry fails; `-` reads stdin. |
| `export` | `[--scope workspace\|workspace_role\|role\|both] [--format markdown\|json] [--output\|-o file] [--limit N] [--offset N] [--all] [--json]` | Export entries. Default is Markdown for project scopes (`workspace`, `workspace_role`) in one deterministic order (`updated_at` descending, then ID), capped at 1,000 entries. `--limit` (default 1000) and `--offset` (default 0) paginate that same ordering, so every page is a slice of the `--all` order; `--all` removes the cap and cannot be combined with `--limit` or `--offset`. `--scope role` selects cross-project role entries and `--scope both` includes all three scopes. `--format json` and `--json` always emit a JSON array even for an empty store (Markdown keeps `No memory entries to export.`); with `--output` the array is written to the file (`--json` also prints the `{ exported, output }` summary). |
| `delete` | `<id> [--yes\|-y] [--json]` | Prompt on a TTY; non-TTY and `--json` runs require `--yes`; missing IDs fail with exit status `1`. |
| `clean` | `[--max-age-days N] [--min-relevance high\|medium\|low] [--dry-run] [--yes\|-y] [--json]` | Preview by default (`--dry-run` or without `--yes`) or delete stale project entries with `--yes` (`--max-age-days`, default 180; `--min-relevance`, default `low`). JSON returns `{ dryRun, deleted, candidates, cutoff, minRelevance }`. |
| `stats` | `[--json]` | Totals grouped by scope, category and relevance. |

All memory subcommands accept `--json` and use the shared redacting JSON serializer. Unknown `--scope` values on `list`, `search` and `export` fail with exit status `1` and list the accepted scopes. Human output remains display-safe, and prompts/`--yes` and exit codes follow the shared destructive-operation and error conventions above.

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
rolebox bench baseline rename main release-1
rolebox bench baseline delete release-1 --yes
rolebox bench watch output-quality --baseline main
rolebox bench compare benchmark-results/CANDIDATE_RUN_ID --baseline main --format html --output comparison.html
rolebox bench compare benchmark-results/CANDIDATE_RUN_ID --against benchmark-results/BASELINE_RUN_ID --format json
rolebox bench run output-quality --resume benchmark-results/RUN_ID
rolebox bench roles lock output-quality
rolebox bench roles lock output-quality --role emperor --offline
rolebox bench roles check output-quality
rolebox bench runs list --output benchmark-results --json
rolebox bench runs clean --output benchmark-results --dry-run --json
rolebox bench runs clean --output benchmark-results --yes --json
```

Configure `target.provider`, `target.model`, trusted `host.plugins` and `host.env` in the generated `suite.yaml` before running. Replace `RUN_ID` with the directory component printed by `run`.

| Subcommand | Arguments and flags | Behavior |
| --- | --- | --- |
| `init` | `<directory> [--template response\|code-fix\|full-chain] [--json]` | Create a new suite (v2 `suite.yaml`) and starter roles; `response` has three text cases, `code-fix` includes a broken module and checks, `full-chain` is a multi-role suite with skill, reference, function, hook, memory, graph, loop, team and judge cases plus one full-chain integration episode and grader self-tests; `--json` prints `{ directory, template }` |
| `validate` | `<suite> [--json]` | Validate the suite/cases, every target/candidate and judge role snapshot, agent preset declarations, judge and interaction inheritance, and grader-file schema and coverage without importing plugins; report the interaction summary when configured and the non-fatal preset ask-tool diagnostic when it applies; matrix suites report `candidates` and `schedule` instead of a single primary/teammate summary (`--json` is accepted; output is always JSON) |
| `doctor` | `<suite> [--json]` | Check installed dsh module resolution; report `presetRuntime`, per-preset row module resolution, `pluginsConfigured`, `judgeConfigured`, `judgeInheritsHostPlugins`, `judgeRole`, `judgeRoles`, the non-fatal preset ask-tool diagnostic when it applies, `interactionConfigured`/`interactionRuntime` when configured, primary/teammate routes (or matrix `candidates`/`schedule`) and grader-test count; no live provider request; exits `2` when configured interaction packages cannot be resolved (`--json` is accepted; output is always JSON) |
| `test-graders` | `<suite> [--format json\|text] [--json]` | Run grader self-tests offline with canned judge responses, including the requested and observed judge role and preset; no model calls and no responder exercise; `--json` selects JSON output and cannot combine with `--format text` |
| `run` | `<suite> [--output <directory>] [--resume <run-directory\|run-id>] [--baseline <name>] [--allow-cross-role] [--json]` | Execute the planned `case × repetition × candidates` trials with `run.concurrency` parallelism and commit v2 results to SQLite, printing throttled progress lines and applying any authored `run.budget`/`run.stallTimeoutMs`; `--resume` validates and continues a saved run; optionally print a historical comparison (cross-role only when `--allow-cross-role` is explicit); `--json` suppresses progress lines so stdout is one final JSON summary |
| `watch` | `<suite> [--output <directory>] [--baseline <name>] [--allow-cross-role] [--json]` | Rerun stable changed revisions after cleanup; compare current results with the baseline pinned at startup; matrix fingerprint includes candidate identities/digests and schedule; `--json` suppresses the human status line and emits one JSON summary line per completed run while keeping diagnostics on stderr |
| `report` | `<run-directory> [--format html\|json] [--output <file>] [--json]` | Read saved results and write a standalone HTML report or JSON result plus summary and `judgeScores.trials` (and `candidateComparisons` for a matrix), including turns, observations, judge evidence, run `budget`, progress summaries and partial workspace capture markers; `--json` selects `--format json` (default report file `report.json`) and cannot combine with `--format html` |
| `baseline set` | `<name> <run-directory> [--json]` | Capture a complete v2 run and append a baseline revision (`--json` is accepted; output is always JSON) |
| `baseline show` / `history` | `<name> [--json]` | Show the captured summary or preserved revision metadata (`--json` is accepted; output is always JSON) |
| `baseline list` | `[--json]` | List the latest revision of every baseline (`--json` is accepted; output is always JSON) |
| `baseline rename` | `<old-name> <new-name> [--json]` | Move all saved revisions to an unused new name; rejects an existing target name or an unchanged name without modifying history |
| `baseline delete` | `<name> [--yes\|-y] [--json]` | Delete every saved revision and unreferenced records; prompts on a TTY, requires `--yes` in non-TTY runs, and `--json` is non-interactive and requires `--yes` |
| `runs list` | `[--output <directory>] [--json]` | List saved run directories under the benchmark output root (default `<dataDir>/benchmarks`) with status, trial counts, start time, directory and (in JSON) summary; unreadable run directories are listed as `unreadable` without failing the listing |
| `runs clean` | `[--output <directory>] [--dry-run] [--yes\|-y] [--json]` | Remove saved run directories under the output root (default `<dataDir>/benchmarks`); prompts on a TTY, requires `--yes` in non-TTY runs, and `--dry-run` previews without mutation; JSON returns `{ dryRun, directory, matched, removed, failed, candidates }` and exits `1` when any removal fails |
| `compare` | `<candidate-run-directory> (--baseline <name> \| --against <baseline-run-directory>) [--allow-cross-role] [--baseline-candidate <id>] [--candidate <id>] [--format json\|html] [--output <file>] [--json]` | Compare saved v2 evidence; default JSON to stdout, optional offline report file; matrix sides select one candidate each (single-candidate sides auto-select); `--json` selects JSON and cannot combine with `--format html` |
| `roles lock` | `<suite> [--role <roleId>] [--offline] [--json]` | Resolve git role references (https/ssh/file/local `source` + `roleId`, optional `ref`/`commit`) and write the suite `roles.lock.json` atomically; the only command that resolves movable refs. `--role` recomputes only that entry (others must already be valid); `--offline` accepts only exact commits already cached or locked. Prints a JSON lock summary (`--json` is accepted as a no-op). Exit `0` on success, `2` on usage/configuration/environment failure (missing git, network, cache) |
| `roles check` | `<suite> [--json]` | Completely offline verification of suite git role references against `roles.lock.json`, the cached source trees (digest match) and the rewritable effective role snapshots; prints a JSON summary (`--json` is accepted as a no-op) and never writes the cache or suite. Exit `0` when valid, `1` on lock/install/content drift or digest verification failure (missing/stale lock entry, source digest mismatch, invalid role content or snapshot), `2` on usage/configuration/schema/IO/infrastructure failure (missing suite or argument, malformed suite.yaml or roles.lock.json, cache miss/corruption, unavailable cache or git) |

`<suite>` accepts a directory containing `suite.yaml` or the YAML file itself. Without `run --output`, results are stored under the rolebox data directory's `benchmarks/` subdirectory. Reports default to `report.html` or `report.json` in the saved run directory.

Data-producing bench subcommands accept `--json` consistently while preserving their existing default formats and exit codes: commands that already printed JSON keep accepting `--json` as a no-op (`validate`, `doctor`, `baseline set|show|list|history|delete|rename`, `roles lock|check`); `init`, `run`, `watch`, `report`, `compare`, `test-graders` and `runs list|clean` use it to switch or restrict output to JSON/NDJSON. `bench runs list` and `bench runs clean` only recognize immediate, real child directories of the output root that contain a regular `benchmark.sqlite` file; the output root itself may be a symlink to a directory, while the `baselines/` catalog, hidden entries, files, child symlinks, unrelated directories, run artifacts outside a recognized run directory and the baseline database are never treated as runs or removed. Deleting saved run directories never deletes named baselines; baselines remain independently stored in the baseline catalog.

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

Show runtime dispatch activity, activated functions, and agent workflows for the current project. Reads persisted state files from the project-local `.rolebox/state/` directory and renders them with the CLI's built-in text renderer as boxed panes (System Pulse, Orchestration, Graphs, Tasks, Functions, Recovery, Metrics and optional Notifications); it does not launch the Solid.js/OpenTUI sidebar. Styling uses the shared color/TTY policy, so non-TTY, `NO_COLOR`, `CI` and `TERM=dumb` output is plain without SGR escapes.

```bash
rolebox monitor                              # text dashboard of active tasks and functions (ANSI styling on eligible TTYs)
rolebox monitor --all                        # Include completed/cancelled tasks
rolebox monitor --json                       # JSON snapshot output
rolebox monitor --no-status                  # Hide the status overview panel
rolebox monitor --watch                      # Live-refresh dashboard (1s default interval)
rolebox monitor --watch --interval 5000      # Custom refresh rate
rolebox monitor --watch --json               # Pure NDJSON: one JSON document per interval line
rolebox monitor --watch --full-redraw        # Force a full frame each refresh (interactive terminals)
rolebox monitor --export json --output monitor.json
rolebox monitor --export prometheus          # Export metrics in Prometheus text format
rolebox monitor --export summary             # Plain-text summary export
rolebox monitor --task-id <id> --json        # Task detail as JSON (also honors --export/--output)
```

The human dashboard shows active loops, graph workflows, dispatch summary (queue depth, concurrent slots), task table, and concurrency pool health. Use `--no-status` to hide the overview panel and `--no-metrics` to suppress recovery/metrics; `--show-notifications` adds the notification state panel.

Task selection is consistent across output modes: `--all`, `--agent`, `--status` and `--sort` apply to human output, `--json`/NDJSON, and the JSON and summary exports (Prometheus export is metric-only and is not task-filtered). `--export` is a one-shot export that overrides `--json` and `--watch`, accepts `json`, `prometheus` or `summary`, writes to stdout by default, and writes the file plus `Exported to <path>` when `--output <path>` is given. The summary export is ANSI-free plain display-safe text containing project/time/health, filtered task counts, concurrency, function/loop/graph counts, and the filtered/sorted task list. `--task-id` is one-shot and honors `--json`, `--export json|summary` and `--output` (plus `--offset`/`--limit` for result pagination); `--task-id --export prometheus` is rejected because task detail is not a metrics snapshot.

Dispatch summaries count `timeout` as `error` and `awaiting_approval` as `running`, matching snapshot health (`timeout` is ERROR, `awaiting_approval` is ACTIVE). Task-list numeric filters (`--offset`, `--limit`) and `--watch --interval`/`--tail` are validated as whole numbers within their documented bounds and fail cleanly with `Error: ...` and status `1` otherwise.

Task snapshots in monitor output report `toolCalls` from the dispatch task's current-run `progress.toolCalls` (assistant tool calls observed at the latest transcript check), not from event message counts. Older state files without `progress` leave `toolCalls` absent; the task detail output displays 0.

Watch mode on an interactive terminal (stdout is a TTY and neither `CI` nor `TERM=dumb`) enters the alternate screen, redraws incrementally, prints a refresh line, and appends a diff summary (`+added -removed ~changed`); `~` counts only tasks whose displayed state changed (not elapsed duration or activity age). `--full-redraw` forces a full frame each refresh and skips the diff line. Non-TTY, `CI` and `TERM=dumb` runs never emit alternate-screen or clear-screen control sequences: human watch appends frames with the refresh/stop lines, while `--watch --json` emits only NDJSON on stdout (one JSON document per interval line, honoring `--tail` and task filters) with no alternate-screen entry, clear escapes, or refresh/stop text. SIGINT, SIGTERM and SIGHUP abort watch mode, leave the alternate screen and remove signal listeners; errors during a refresh also restore the terminal and propagate. `--export prometheus` writes Prometheus text whose HELP/TYPE appear once per metric family, label values are escaped per the exposition format, metric and label names are sanitized into the exposition grammar with deterministic unique suffixes on collision, and histogram buckets merge `le` into the single label group.

### `checkpoint`

Manage dispatch checkpoint files under `.rolebox/state/checkpoints/`.

```bash
rolebox checkpoint list
rolebox checkpoint list --task <id>      # filter to one task ID (-t alias)
rolebox checkpoint list --json           # JSON output ({ directoryExists, checkpoints })
rolebox checkpoint clean                 # remove expired checkpoints (24h TTL); asks on a TTY
rolebox checkpoint clean --yes           # non-interactive expired cleanup
rolebox checkpoint clean --dry-run       # preview expired cleanup, no mutation
rolebox checkpoint clean --all           # remove every checkpoint; asks on a TTY
rolebox checkpoint clean --all --yes     # non-interactive --all cleanup
rolebox checkpoint clean --all --dry-run # preview --all cleanup, no mutation
rolebox checkpoint clean --all --dry-run --json  # preview counts as JSON
```

`checkpoint list [--task <id>]` (`-t`) filters to one task ID; `--json` reports
`directoryExists` and sorted `checkpoints` entries
(`taskId`, `checkpointId`, `phase`, `completed`, `remaining`, `createdAt`, `ttlMs`).
`checkpoint clean --json` reports `{ mode: "expired"|"all", dryRun, directoryExists,
filesScanned, matchedEntries, removedEntries, removedFiles, rewrittenFiles }`; like
other destructive commands it requires `--yes` with `--json` unless `--dry-run` is
given.

`checkpoint clean` removes expired entries using the global
`DEFAULT_CHECKPOINT_TTL_MS` (24 hours) and does not consult per-entry `ttl_ms`.
File parsing, expiry evaluation, rewrites and deletion all go through
`FileSystemCheckpointStore`, and the reported "Found"/"Removed" entry counts
match the entries actually removed (a partially expired task file is rewritten
with its remaining entries). `--dry-run` previews the same counts without
changing checkpoint files. `--all` (`-a`) removes every `.json` checkpoint file
regardless of age or validity. Both expired-only and `--all` cleanup prompt for
confirmation on a TTY and require `--yes` (`-y`) on non-interactive stdin;
without `--yes`, a non-TTY deletion run exits with status `1`, while `--dry-run`
always previews without confirmation.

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
rolebox logs --log-file /path/to/rolebox.log    # one file and its rotated copies
rolebox logs --follow                           # stream new records, Ctrl-C to stop
rolebox logs files                              # channel, rotation, size and mtime
rolebox logs files --log-file /path/to/rolebox.log
rolebox logs files --json                       # structured file listing
rolebox logs prune --dry-run                    # what would be removed, and how much that frees
rolebox logs prune --dry-run --json             # structured prune preview
rolebox logs prune --yes --max-total-bytes 50000000 # keep the whole log directory under ~50 MB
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
| `--log-dir <path>` | Read from exactly this directory instead of the resolved log directory. It beats `ROLEBOX_LOG_FILE`, so the files listed, read and pruned are the ones in `<path>`; without a source flag the resolved chain applies, and `ROLEBOX_LOG_FILE` makes the one file it names the source. Cannot be combined with `--log-file` |
| `--log-file <path>` | Read exactly this single file and its rotated copies instead of a directory; applies to the query, `files` and `prune`. It beats `ROLEBOX_LOG_FILE` and cannot be combined with `--log-dir` (combining them is a usage error). `files` names the file as the source, and `prune` can only remove its rotated siblings — never the active file |
| `--json` | Query: one raw JSON record per line, for `jq`; `files`: one JSON document `{ source, files, activeFiles, rotatedFiles, totalBytes }`; `prune`: one JSON document `{ source, dryRun, removed, freedBytes, kept, activeFiles, keep?, days?, maxTotalBytes?, budget? }` (requires `--yes` unless `--dry-run`) |
| `--follow`, `-f` | Stream records written after the command starts (does not replay history; `--limit`/`--order` do not apply; a source with no files yet is waited for, like `tail -f`, and the first record written is delivered) |
| `--dry-run` | (`prune`) report what would be removed and remove nothing |
| `--yes`, `-y` | (`prune`) skip the confirmation prompt and delete (required on non-TTY stdin) |

**Exit codes.** `0` for any answer — including "no records matched" and a source that does not exist yet, where the command names the location it actually read (the directory, the file `--log-file` names, or the one file `ROLEBOX_LOG_FILE` names) and how to point it elsewhere — and `1` for an argument the command cannot honour, reported with the usage line, or for a non-interactive `prune` that omits `--yes` without `--dry-run`. Records go to stdout; the notes about the answer (an empty result, a truncation at `--limit`, skipped malformed lines) go to stderr, so `--json` stays parseable.

Options can be placed before or after a subcommand: `rolebox logs --log-dir /path files`, `rolebox logs --log-file /path/mine.log files`, `rolebox logs --dry-run prune` and `rolebox logs --days 7 prune` behave the same as `files --log-dir /path`, `files --log-file /path/mine.log` and `prune --dry-run`/`prune --days 7`. Options the selected command does not accept (for example a query flag on `prune`) are rejected with the matching usage line and exit code `1` instead of being ignored.

**`rolebox logs files`** lists every log file with the channel its name spells, its rotation (`active`, `.1`, `.2`, …), its size and its modification time. The active file of a channel is the one being written. The heading names the source that was read: the `--log-dir` directory, the `--log-file` file, or — when no source flag was given and `ROLEBOX_LOG_FILE` names one file — that file. With `--json` the document still reports the resolved `source` and empty counts when the directory or file is missing; the same "no log directory/file/files" line and hint go to stderr so stdout stays parseable JSON.

**`rolebox logs prune`** removes rotated copies only — an active `<channel>.log` is never a candidate, and the report says so. It acts inside the source it names (`--log-dir`, `--log-file`, else the resolved chain), so it can never remove a file outside it. Three gates apply. `--keep <n>` is how many of a channel's newest rotated copies stay (default: the writer's `ROLEBOX_LOG_RETAIN` as this process sees it, else 3), and `--days <n>` is how old by mtime a candidate must additionally be. `--max-total-bytes <n>` is a byte budget for the whole source: after the other two gates, the oldest surviving rotated copies go until every log file left (active files included) fits — it may reach inside the kept window, but never past `--days` and never at an active file, and the report says whether the budget was met. `--dry-run` reports what would go and removes nothing; a real prune prompts on a TTY and requires `--yes` (`-y`) on non-interactive stdin. The relation between the flags and the write-side variables, with measured boundaries, is in [logging.md](logging.md#files-and-pruning).

### `status`

Show overall health of the rolebox installation: version, registries, installed roles, and — for **every** registered platform (opencode, pi, dsh, codex, antigravity, and any future harness) — its sync target, per-target synced role count, host integration/registration status, and skill symlink integrity.

```bash
rolebox status
rolebox status --check-updates   # Also check for newer versions in registries
rolebox status --check-updates --no-cache  # Bypass cached manifests while checking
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

Each lock entry is reported independently by its composite `registry:role` or
`local:role` identity: `targets[].roles[]` includes `source` and `managed` (plus
`registry`/`version` for registry entries or `sourcePath` for local entries), and
sync attribution follows the link's actual destination, so a link to another
source's copy is not reported as synced for this one. A local role whose source is
the target role path is reported as active (`synced: true`, `active: true`,
`symlinkValid: false`) and counted as available; unmanaged local directories
discovered in active rolebox locations appear in the top-level `roles` list with
`source: "local"`, `managed: false`, `sourcePath`, `location` and
`active: true`. `--check-updates` checks configured sources concurrently (once per
source) for registry entries only while warnings stay in deterministic order, and
reports each copy's own source version; local entries are not fetched or treated
as failures. If any source check fails (including a lock entry whose source is no
longer configured), the warning names the source, the report/JSON is still
printed, and the command exits `1`. JSON registry URLs have credentials redacted
to `***@` (malformed URL values are redacted and control-escaped as a valid JSON
string); other JSON field values keep their data semantics while any embedded URL
userinfo is still redacted. Human output escapes control characters.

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

### `mcp [harness]`

Run the rolebox MCP server on stdio for a harness that ships one. Supported
harnesses are `codex` and `antigravity` (default: `codex`), derived from the
platform registry's MCP-capable descriptors; a new MCP-capable host adds itself
to dispatch and `rolebox mcp --help` without editing this command.

```bash
rolebox mcp                      # Codex MCP server on stdio (default)
rolebox mcp antigravity          # positional harness
rolebox mcp --harness antigravity
```

Unknown harnesses fail with one sanitized `Error: ...` line naming the supported
harnesses. MCP protocol traffic goes to stdout; the update notice is suppressed
so stdout stays protocol-clean. Direct entry modules (`dist/entries/codex.js`,
`dist/entries/antigravity.js`) remain available as documented in
[codex.md](codex.md) and [antigravity.md](antigravity.md).

## Configuration

The CLI stores its state in these files and cache directory:

- `~/.config/rolebox/config.yaml` — role sources (the built-in `oh-my-role` source plus any you add)
- `~/.config/rolebox/rolebox.lock` — registered roles: registry copies with version and integrity tracking, plus local entries with `source: local` and an absolute `sourcePath`
- `~/.local/share/rolebox/cache/` — cached registry manifests (inspect/clear with `rolebox registry cache list|clear`)

Lock files remain backward compatible: existing registry entries keep their
historical fields and serialization (`role`, `registry`, `version`, `installedAt`,
`integrity`); local entries add `source: local`, `sourcePath` (absolute) and an
optional `installedAt`, and omit registry/version/integrity. `loadLock` parses
both shapes and rejects a relative `sourcePath` or an unknown `source` value.

Reading config is side-effect free: `status`, `search`, `registry list`, `pick`
and the other read-only commands return the built-in default registries in memory
when `config.yaml` is absent instead of creating the file, so they also work in a
read-only home. Only mutating operations write it. Saves of both files write a
sibling unique temp file, `fsync`, atomically rename, preserve the existing file
mode, and keep the previous document as `<file>.bak`. `addToLock`/`removeFromLock`
and config mutations (`registry add`, `update`, `ref`, `remove`, `default`, via a
locked read-modify-write) serialize their whole read-modify-write across processes
with an advisory `<file>.lock` (bounded wait, stale/dead-PID breaking), preserving
unrelated top-level keys; `registry add`/`update`/`ref` validate their manifest
outside the lock so network I/O does not block other config writers. `loadLock`
stays strict without silently falling back to `.bak`.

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
| `ROLEBOX_NO_UPDATE_CHECK` | unset | Disable the interactive update notice and its background cache refresh (any non-empty value). |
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
An unprefixed `rolebox install <role>` consults every source in that order — default
first, then the order in the file — and fails with the candidate list when more than
one publishes the role (`source:role`, `--registry`/`--source` selects one explicitly);
`rolebox update` works from the lock file instead
(see above). `registries: []` opts out entirely, the built-in included:
`rolebox registry list` reports that no source is configured, `rolebox install` and
the interactive pickers stop with `No registries configured`, and a search has no
source to look in — it reports that it found no roles rather than falling back to
the built-in silently. See [registry.md](registry.md) for the
per-source `ref` and resolution rules, and for the GitHub/GitLab/HTTP source kinds
and the layout a plain HTTP server must serve.
