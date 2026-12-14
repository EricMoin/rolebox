# Limitations

> Part of the rolebox documentation. See [README](../README.md) for overview.

- No role inheritance
- No in-session role switcher on OpenCode or Codex; on DSH the composer tool-row chip switches the session's active role, Pi selects a role with `/role <role-id>` (`/role none`, `/role off` or `/role clear` clears it and restores the pre-role base model), and Antigravity switches roles in-session via `role_switch` paired with lifecycle hooks.
- Functions persist for the entire session (no per-message deactivation yet)
- No conditional functions based on project context
- Recursive file-based subagent nesting is supported (max depth: 3). `--` is reserved as the parent/child separator.
- `--` is reserved in role IDs (used as the parent/child separator)
- **Multi-source role conflict:** one harness target can hold only one directory per
  role ID. If the same role ID is installed from several registry sources, `sync`
  refuses instead of guessing which copy to deploy; uninstall the unwanted
  `registry:role` copy. There is no automatic default-source selection for sync.
- **CLI display safety:** terminal output escapes control characters from untrusted
  fields, and URL credentials are redacted in human and JSON output; the underlying
  stored config/lock values are unchanged.
- **CLI config/lock persistence boundaries:** `config.yaml`/`rolebox.lock` saves
  use sibling temp + `fsync` + atomic rename, preserve existing mode, and retain
  the previous document as `<file>.bak`; `loadLock` stays strict and does not
  auto-fallback to `.bak`. `addToLock`/`removeFromLock` serialize their whole
  read-modify-write across processes via an advisory `<file>.lock`, but callers
  that separately load, modify and save are not transactionally merged across
  processes.
- **Host hook boundaries:** Codex installs no rolebox host hook handlers, so
  `hooks.custom`, `hooks.builtin` and `hooks.recovery` declarations have no effect
  there. DSH runs `hooks.custom` for the acting role on `chat.message`,
  `tool.execute.before/after` and `event`, but still does not compose
  `hooks.builtin`/`hooks.recovery` or `system.transform`. Antigravity installs
  its native lifecycle hooks rather than custom hook modules. See
  [hooks.md](hooks.md).

## Pi (plugin platform) parity

Tool-surface parity with the opencode plugin is enforced by `tests/platform/adapters/pi/parity.test.ts`: the shared opencode tool surface — hashline/memory/web/signal/asset/reference/session/task_* plus memory_update/lsp_*/function_graph/skill_compose/context_assemble — is registered by `PiLightweightServiceStack` on Pi. The graph tools are not part of that shared surface: they come from each host's own outcome capability layer instead — on Pi that layer supplies `graph_declare` / `graph_submit_outcome` / `graph_status` / `graph_audit` / `graph_control` to the stack, and both opencode entries register the same five tools through the composition seam. See [compatibility.md](compatibility.md) for the parity matrix.

- `dispatch_*` / `loop_*` / `task_retry` are intentionally withheld on both platforms: orchestration is graph-only, and bare dispatch/loop calls would bypass the graph engine's budget accounting, approval gates, and loop caps.
- `asset_hot_reload` is opencode-only and is deliberately not forwarded to Pi.

### Pi-specific limits

- **Role clearing restores the base model:** `/role none`, `/role off`, `/role clear`, or the selector's clear entry restores the host model that was active before the first role switch. The base-model reference is kept across role-to-role switches and persisted with the active-role entry, so clearing after `/resume` still restores the pre-role model; if the model cannot be resolved or `setModel()` fails or returns false, Pi logs debug and still completes the role clear.
- **Sidecar path confinement:** Pi session IDs are model-controlled and validated as filename-safe components (at most 200 characters, no `..` substring, no trailing dot, no separators and no Windows reserved names). Sidecars and system-prompt companions live under `<workspace>/.rolebox/pi-sessions`; that sidecar root and its ancestor path from the workspace (including `.rolebox` and `pi-sessions`) must be real directories with no symlink components, path helpers fail closed on symlinked roots/ancestors, directories are `0700` and files `0600`, and symlinked or non-regular sidecar files are rejected. Native session listing and reads skip symlinked workspace session directories.

### Platform-inherent gaps (explicit non-goals on Pi)

Pi runs `PiLightweightServiceStack` instead of the full PluginCore service stack, so the following opencode-only subsystems are out of scope on Pi:

- Hot reload (`asset_hot_reload` tool + `HotReloadService`)
- Extensions (the PluginCore `ExtensionService` extension loader)
- Recovery engine (`RecoveryService` / `RecoveryEngine` crash and error-recovery strategies; only graph-engine startup recovery runs on Pi)
- TUI (the interactive terminal UI binary is opencode-only)

## Codex (MCP) parity

The Codex MCP runtime registers 30 base tools, including six native session tools and
six declared-graph tools, plus gated desktop/browser families. Public roles become
native agents; private children stay scoped graph execution targets. See
[compatibility.md](compatibility.md) and [codex.md](codex.md) for the supported surface.

- Graph execution and session forks require Codex's per-call thread, opaque sandbox
  state and launcher metadata. Missing authority refuses execution; there is no
  unsandboxed fallback or model-controlled substitute for that metadata.
  Native command/filesystem tools run in a separate sandboxed exec-server, while
  model requests stay in app-server. Codex must support executor registration and
  thread/turn environment binding; an unavailable executor never falls back to
  local command execution.
- Native files can reduce supported feature groups but cannot supply arbitrary native
  per-tool permissions, change the inherited provider, or widen sandbox/approval
  policy. Rolebox MCP calls apply their own attributed-role restrictions.
- Managed workers expose outcome submission and scoped resource reads through dynamic
  callbacks. File/shell operations use sandboxed native Codex tools. `discover` and
  `code` worker presentation are unsupported.
- Session forks stop at completed turn boundaries. Live state/todos from an external
  UI process may be unavailable; recorded file patches do not describe current files.
- A loaded parent thread in an existing shared app-server is woken on graph
  completion, stop or attention through the durable notification outbox; when that
  channel is unavailable, `graph_wait` is the bounded fallback and keeps the turn
  open. An external UI-owned chat cannot be woken without its own shared connection,
  and a new stdio app-server does not acquire the capability merely because another
  daemon runs. Boot does not redispatch persisted attempts; lost executions remain
  unknown and uncertain create claims are retained. Attempt credential values are
  not durable.
  Fatal transport failure or shutdown cleans up app-server and executor process trees but
  does not fabricate a failed, completed or interrupted native turn.
- Node token/cost ceilings are refused because the adapter has no measured usage feed.
  Execution-count budgets and timeouts remain available. A positive `timeout_ms`
  includes startup time and records a durable timeout decision for the exact attempt,
  followed by an interrupt request. Zero disables it; timeout does not imply confirmed
  interruption or an automatic retry.
- `dispatch_*`, `loop_*`, `task_*`, `lsp_*`, `function_graph`, `skill_compose`,
  `context_assemble` and `asset_hot_reload` are not on this MCP surface.
- MCP `context.ask()` has no permission-dialog callback. Existing standalone tools
  retain that behavior; managed worker approval/input requests are rejected rather
  than automatically approved.

### Remaining Codex integration gaps

The Codex MCP/app-server runtime does not install the PluginCore service stack, so
these opencode-only subsystems remain out of scope:

- Hot reload (`asset_hot_reload` tool + `HotReloadService`)
- Extensions (the PluginCore `ExtensionService` extension loader)
- Recovery engine (`RecoveryService` / `RecoveryEngine`)
- TUI (the interactive terminal UI binary is opencode-only)
- Role switching (no in-session active-role switcher)
- Hooks-driven activation (`chat.message` / `session.idle` / tool interception) in native UI conversations; managed app-server events do not supply those host hooks

## Antigravity (Plugin + MCP + Hooks) parity

The Antigravity plugin runtime registers 33 base tools (plus gated `computer_*` and
`browse_*` families), lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`,
`PostToolUse`, `Stop`), and native custom-agent `.md` files. See [antigravity.md](antigravity.md).

- `ConversationService` does not expose native fork, per-conversation diff, or abort RPCs:
  `session_fork` returns null, `session_diff` reports no diffs, and `graph_control` cancellation
  reports `unsupported` for running workers. In host-driven subagent mode, neither `graph_control`
  nor node `timeout_ms` cancels the native Antigravity subagent — use Antigravity's native
  `manage_subagents` to cancel stuck subagents.
- Session listing/status (`session_list`, `session_info`, `session_status`) uses
  `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` when present; `graph_declare` works
  without them via host-driven native `define_subagent` + `invoke_subagent` dispatches.
- Host-driven graph workers rely on `graph_submit_outcome` or the worker `Stop` hook for terminal
  observation (set node `budget.timeout_ms` to guard against lost `Stop` hooks). Across an MCP
  server restart, confirmed workers still settle via durable hook records, while unconfirmed
  in-memory pending dispatches cannot be reconstructed and surface `status: "attention"` /
  `unrecoverable_dispatches` for explicit `graph_control` retry.
- Node token/cost ceilings (`max_input_tokens`, `max_output_tokens`, `max_cost_usd`) and
  non-native `toolPresentation` modes (`discover`, `code`) are refused; execution-count
  budgets and `timeout_ms` remain supported.
- Antigravity custom-agent `.md` files support model tiers (`inherit`, `flash_lite`, `flash`,
  `pro`) and explicit native tool lists; non-tier model values and sampling parameters
  (`temperature`, `top_p`) are omitted with warnings.
- `dispatch_*`, `loop_*`, `task_*`, `lsp_*`, `function_graph`, `skill_compose`,
  `context_assemble`, `asset_hot_reload`, PluginCore extensions, recovery engine, and TUI
  remain out of scope on Antigravity.

## hashline_edit concurrency semantics

`hashline_edit` serializes edits to the same file **within a single process** (per-path async mutex covering the full read → validate → compute → recheck → write cycle) and rejects duplicate file paths in one batch, folding them by filesystem identity (dev+inode) so symlink aliases, hardlink aliases, case aliases on case-insensitive filesystems (darwin/win32), and trailing-slash spellings of the same file are all caught.

- **In-process safety**: concurrent `hashline_edit` calls to the same file cannot lost-update each other — they serialize, and the stale caller fails with a version-mismatch error. Overlapping multi-file batches acquire locks in a global sorted order, so they cannot deadlock.
- **External / cross-process changes** are only caught by a best-effort pre-write re-check: each file's content version is recomputed immediately before writing and compared to the version observed during the read phase (to-be-created files must still be absent). A file changed between that re-check and the rename (a small window) is not detected — this is **not** a strict cross-process CAS. On any detected conflict the whole batch fails with zero writes; re-run `hashline_read` and retry.
- **A batch is not a cross-file transaction**: temp files for all members are staged first and then committed. Hardlinked (in-place) members are written in the COMMIT phase after all temp files are staged, so a staging failure leaves zero writes; a commit-phase (rename) failure can still leave earlier files updated and later files untouched. In-place writes remain non-atomic. Writes are not fsync-durable; they protect against torn/partial writes within the process, not power loss. On a write failure, the error names the failed file and states which files were and were not written.
- **All `hashline_edit` failure results start with `Error:` and identify the affected file** — including pre-write re-check I/O errors such as `EISDIR` — so a caller never has to guess which file or phase a failure came from.
- **Ambiguous fuzzy anchor corrections are rejected, not silently resolved**: when multiple hash-equal candidate lines carry *differing* content (a width-2 hash collision), the edit fails with an explicit re-read error instead of picking the nearest line; same-position collisions remain accepted by the position+hash anchor contract.
- **Writes preserve permission bits.** The normal temp+rename path captures the existing target's permission bits (`0o7777`) and applies them to the sibling temp file before the atomic rename; the shared LSP edit atomic writer uses the same helper. Newly created files receive the process's default umask mode. Hardlinked in-place writes already preserve inode mode. POSIX mode tests skip on Windows because Windows chmod cannot represent POSIX `0600`/`0755`.

## Computer use

Rolebox's `computer_*` family drives the real desktop and is available by default
on DSH, Pi, Codex and Antigravity (see [compatibility.md](compatibility.md#computer-use)).
Operating-system permissions and these platform limits still apply.

- **No rollback of delivered input.** A click, a keystroke or a typed string
  that reached an application is already part of the desktop's state; there is
  no undo call (`deepseek-harness/docs/subsystems/computer-use.md`). Use
  `dry_run` to see the exact command before a gesture you cannot take back.
- **The desktop is shared.** Another person or process can move it between two
  calls, so a result must be verified from fresh state, never assumed.
- **Permissions belong to the application that launched the host.** On macOS,
  Screen Recording, Accessibility and Automation for System Events are granted
  to the terminal or agent process — not to rolebox — and installing the package
  grants none of them (`src/computer/drivers/darwin/index.ts`).
  `computer_permissions` reads this process's own TCC Accessibility trust
  (`AXIsProcessTrusted` through JXA), never the global `UI elements enabled`
  preference, which is a System Events UI-scripting setting and can answer `true`
  while the OS is already blocking input. `request: true` requests missing
  Accessibility and Screen Recording permissions, then probes again; the user
  must approve OS requests and may need to restart the host. A host that is already granted cannot exercise the denial path in a
  test — that needs the grant revoked in System Settings and the host restarted
  — so the fail-closed reading of an empty or unrecognized probe answer is
  covered by unit tests over the verdict, not by a real denial. The window list
  is the exception: it reads the window server's own list and needs no grant at
  all, though its title column stays empty without Screen Recording.
- **Screenshot coordinates need a current snapshot.** Pointer tools map image
  pixels automatically with `screenshot_id`; without it they take absolute
  screen coordinates. Captures report their origin and per-axis pixel scales.
  Window moves/resizes and display changes invalidate guarded input and require
  recapture. This detects geometry changes, not every UI content change, and
  cannot lock out another process after the check or during a drag. IDs expire
  after ten minutes and are scoped to the session, workspace and platform.
- **Screenshot paths are confined and owner-only.** A custom `path` must resolve
  inside the worktree; traversal, any symbolic-link path component, and existing
  symlink/non-regular/multi-hard-linked destinations are refused. The captured
  file is tightened to `0600` through a no-follow descriptor rather than a path
  chmod, and an existing custom parent directory's permissions are not changed.
  The same rules cover host screenshots and `computer_virtual` Xvfb/VNC
  screenshots, and `dry_run` validates paths too. On Windows there is no POSIX
  `O_NOFOLLOW`/`O_DIRECTORY`, so checks fall back to `lstat`+`realpath`; a native
  host screenshot helper still writes by path after validation, leaving a narrow
  TOCTOU window outside rolebox's control.
- **Capture support has platform limits.** macOS screenshots require Screen Recording
  permission for the application launching the host. Windows and X11 window
  captures include occluding content; focus first. X11 captures client areas
  without decorations, requires RandR 1.5 monitor support, and refuses regions
  outside the current X root screen. See [computer-use.md](computer-use.md#screenshots-and-coordinates).
- **Linux is X11 only.** A Wayland session is an explicit refusal — `scrot`,
  `import` and `xdotool` cannot inject through a Wayland compositor, and
  rolebox declares no Wayland driver (`src/computer/drivers/linux/index.ts`) —
  and a missing `import`/`scrot`/`xdotool` is an explicit refusal naming the
  install (`src/computer/drivers/linux/index.ts`,
  `src/computer/exec.ts:112-119`).
- **Codex MCP has no permission-dialog callback.** The global `computerUse` gate
  controls registration; attributed native roles additionally apply their tool
  restrictions. OS permissions remain separate. Managed graph workers do not receive
  outer-process `computer_*` dynamic tools.
- **A screenshot needs an image-capable model route.** Each host translates the
  image attachment its own way
  ([computer-use.md](computer-use.md#image-transport-per-host)); on dsh the bytes
  must be committed through the host attachment service, and with no attachment
  service wired the model gets the text line plus the saved path under
  `.rolebox/computer/` instead of an image.
- **Registration is host-side.** dsh, Pi, Codex and Antigravity register the 14 tools
  themselves (`src/entries/dsh.ts:2237-2246`, `src/entries/pi.ts:1244`,
  `src/entries/codex.ts:138`, `src/entries/antigravity.ts:182`); the two opencode entries enforce the gate and the
  explicit role restrictions as agent-config tool rules
  (`src/prompt/agent-config.ts:119-144`). A host that registers no `computer_*`
  tool shows none to any role, whatever that role's `tools:` map says.
- **Windows needs PowerShell and an interactive session**, and an unlisted
  platform is refused outright
  (`src/computer/drivers/win32/index.ts`, `src/computer/drivers/unsupported.ts:13-17`).
- **The Linux and Windows drivers require live desktop validation.** Tests
  cover command plans, fake-helper execution, permission verdicts, cancellation,
  and host transport. They do not establish live behavior on every operating
  system. The separate macOS capture tests require a GUI session and OS grants.
  No test sends real mouse or keyboard input.

## Web tools

`web_fetch`, `web_read` and `web_search` enforce a local HTTP safety boundary, with
these residual limits:

- **Pre-connection DNS check only.** The hostname is resolved and checked before each
  request, but the runtime resolves again when connecting, so a malicious resolver can
  change the answer between the two (DNS-rebinding TOCTOU). A resolver failure is
  fail-open (the connection failure is then reported) and this is not connection-level
  IP pinning. Redirects are followed manually (max 5, every hop re-validated).
  Cross-origin hops strip standard credential headers (`Authorization`,
  `Proxy-Authorization`, `Cookie`, `Set-Cookie`) and headers whose normalized names
  match credential terms (authorization/auth/token/apikey/accesskey/privatekey/secret/
  credential/password/passwd/bearer/cookie/signature/private), including `x-api-key`,
  `api-key`, `x-auth-token`, `private-token`, `x-amz-*`, `x-goog-*` and custom bearer
  headers; same-origin hops and non-credential headers are preserved. The heuristic
  may over-strip benign custom headers whose names contain those terms.
- **Browser engines enforce the same URL/DNS boundary per request.** Playwright and
  Crawlee install a request route guard that validates every navigation, redirect and
  subresource through the same literal-URL plus DNS `validateResolvedUrl` policy,
  allowing only `http:`/`https:` navigation plus passive `about:`/`data:`/`blob:`
  schemes. A blocked request aborts and any violation terminates the fetch with a
  security error (no downgrade); a local security refusal never escalates. Only the
  pre-connection DNS-rebinding TOCTOU remains as a residual browser risk. Crawlee
  fails closed if its page route hook is unavailable.
- **Jina Reader is a downgrade, never for credential URLs.** `web_read` is
  local-first (default static fetch; `browser` uses the local browser) and falls
  back to Jina Reader only when local reading fails and the target URL carries no
  credentials. `web_read` and `web_fetch` (`engine: "jina"` and automatic fallback)
  never send URLs containing userinfo or credential-like query/fragment parameters
  to `r.jina.ai`, and their tool descriptions disclose the third-party forwarding.
  A URL with no detected credentials may still be forwarded on local failure, and
  Jina fetches it from Jina's servers, so local validation does not constrain
  Jina's remote request.
- **Bounds are byte-level.** Response bodies are capped (20 MiB shared reader; search
  providers fail when truncated); browser `page.content()`/`innerHTML` and
  HTML-to-Markdown input are capped at 2 MiB (UTF-8-safe truncation) before parsing.
  Page output is truncated by UTF-8 byte budget with the marker counted; very large
  legitimate pages are truncated, not fully returned. Browser engines still
  materialize the full DOM string before rolebox truncates it.
- **Diagnostic log boundary.** Write-side and read-side redaction strip URL userinfo
  and replace credential-like query/fragment values (plus free-text `Bearer`/`Basic`
  credentials); field-name redaction still applies on write, while read-side
  sanitization intentionally does not retroactively redact historical values by key.
  CLI/read/route limits default to 1000 records and clamp at 4096 (reporting
  `truncated`); same-millisecond bursts may exceed a cursor page slightly. Internal
  scripts reading with an oversized limit are capped at 4096.
- **Shared Jina quota and SERP skipping.** Jina Reader/Search share one 15 RPM anonymous
  token bucket (burst up to 15), so concurrent tools wait for the same quota.
  DuckDuckGo entries with invalid encoding or non-http(s) URLs are skipped instead of
  failing the whole search.

## Browser use

Rolebox's `browse_*` family drives a real Playwright browser and exists only
when its `browseUse` gate is on (see
[compatibility.md](compatibility.md#browser-use)). These limits remain:

- **Playwright is optional, so the family can be absent.** With no explicit
  setting the gate is on only when `playwright` resolves from the rolebox
  install. An explicit `browseUse: true` registers the 24 tools even without the
  driver so `browse_status` can report the gap, but every action fails until the
  driver (`npm install playwright`) and a browser build
  (`npx playwright install chromium`) are installed. The gate is read at boot;
  a change needs a restart.
- **The browser has this machine's network reach.** `browse_open` validates
  only that the target is an absolute URL with a scheme a browser can load
  (`http`, `https`, `file`, `about`, `data`); there is no SSRF filter and no
  block list for loopback, private or link-local addresses. That is what makes a
  `localhost` development server a normal target, and it also means a page can
  reach whatever the host can reach.
- **An attached browser belongs to someone else.** `cdp_url` (Chromium only)
  reuses the context of a browser that is already running, so its cookies,
  logins and open tabs are the user's existing state. The family closes only the
  pages it created and never sends `Browser.close` to a browser it did not
  launch, which also means the user can see and change that browser between two
  calls. `cdp_url` accepts `ws:`/`wss:`/`http:`/`https:` and must target a
  loopback host (`localhost`, `127.0.0.0/8`, `::1`, IPv4-mapped loopback) by
  default; a non-loopback endpoint requires explicit `allow_remote: true`, and
  other schemes or remote endpoints without opt-in fail with `invalid_arguments`
  before connecting.
- **CDP attachment uses the Node runtime.** The supported CLI/MCP path runs on
  Node.js 26.4+. A host that embeds the plugin in another runtime needs its own
  transport compatibility verification; the Node acceptance suite does not
  establish compatibility for those hosts.
- **Refs are not durable identifiers.** A ref exists only in the snapshot that
  printed it, is per page, is replaced by the next snapshot, and is dropped by
  navigation. An older ref is refused as `stale_ref` rather than resolved
  against whatever element now occupies its place. Iframes are reported as a
  line and not entered, and content inside a shadow root or a canvas has no ref,
  so a page built that way may have to be read with `browse_read` or driven with
  `browse_eval`.
- **A pending dialog blocks every other action on the page.** Only
  `browse_dialog` (and a non-blocking look through `browse_status`) is usable
  until the dialog is accepted or dismissed.
- **No action has rollback, and delivery is not effect.** A click or a
  keystroke that returned successfully changed the page already, and a
  successful call proves only that the browser delivered it. `browse_eval` runs
  arbitrary JavaScript in the page context, with a default 15-second limit.
  Cancelling or timing out an evaluation closes its page to release the session
  queue; reopen it with `browse_open`. Verify a change with a snapshot, a
  read, a console check or a screenshot before reporting it.
- **Artifacts stay in the worktree.** Screenshots and downloads are written
  under `.rolebox/browse/` in owner-only files and directories, a screenshot
  above 32 MiB is refused, and a download's filename is sanitized — but its
  contents are whatever the page served. A capture can show a page that holds
  sensitive data, so treat the directory like the page. Screenshot writes
  revalidate parent directories after the `lstat` walk by opening them with
  `O_NOFOLLOW|O_DIRECTORY`, checking descriptor identity and canonical realpath,
  then writing the target through a no-follow descriptor with `0600`
  permissions; an intermediate directory swapped to a symlink is refused. This
  leaves only a narrow final path-replacement race, and the download `saveAs`
  path is not covered by the same descriptor pipeline.
- **Browser builds are per engine, and only Chromium can be checked.**
  `browse_open` accepts `firefox` and `webkit`, and each fails at launch until
  its own Playwright build is installed. `browse_status` reports Chromium's
  presence only when `PLAYWRIGHT_BROWSERS_PATH` names the cache; otherwise the
  binary state is reported as unknown rather than guessed.
- **Codex MCP has no permission-dialog callback.** Its global `browseUse` gate
  controls registration, with additional restrictions for attributed native roles.
  Managed graph workers do not receive outer-process `browse_*` dynamic tools.
  OpenCode registers no `browse_*` tool, whatever a role's `tools:` map says.
- **The default test suite never launches a browser.** The family's tests run
  against an in-memory driver, and the live Playwright check is skipped unless
  `ROLEBOX_BROWSE_LIVE=1`. Unit tests establish the tool, session and result
  contracts; they do not establish how any particular site behaves.

## Interactive terminal

- **`until` regexes are restricted.** Patterns are limited to 512 characters and
  reject backreferences, lookaround, named groups, nested repetition, quantified
  alternation, and more than one repetition quantifier (`a*a*a*b`, `.*foo.*bar`);
  a single quantifier such as `(?:read)+` is accepted.
- **Matching is bounded to a tail window.** `until` matches only the last 8,000
  characters of retained output (or the screen snapshot), so older output is not
  searched. Unchanged text is not re-tested on every poll and the deadline is
  checked before each match attempt.
- **Dimensions are clamped.** `cols` are clamped to 2–1,000 and `rows` to 1–500
  with a 100,000-cell total budget; the tool schema rejects `cols > 1000` or
  `rows > 500`, while direct registry calls are clamped and resize reports the
  actual clamped size. `ROLEBOX_TERMINAL_BACKEND=auto|pty|pipe` sets the default
  backend preference (`auto` prefers node-pty and falls back to pipes).
