# Runtime features

## Browser and desktop gates

Global gates live in `<rolebox-config-home>/config.yaml`; project gates live in
`<workspace>/.rolebox/config.json`. DSH also exposes host plugin options. Any
explicit `false` or invalid/unreadable configuration disables that family at
startup; an enablement elsewhere cannot override the veto. Gate files are
parsed with a `(path, mtime, size)` cache shared by both gates, and the optional
Playwright probe is cached, so building many role configs does not re-read or
re-probe them; a rewritten file is detected on the next lookup. Entries resolve
gates once at startup, so restart the host after changing a gate that controls
tool registration.

```yaml
computerUse: false
browseUse: false
```

Computer tools are available by default, subject to host and OS permissions.
`computer_status` diagnoses availability and `computer_permissions` checks or
requests OS permissions. Enabling the family does not confer OS permission.

For multiple windows, discover current IDs with `computer_windows`, use
`computer_focus` to bring a window forward for observation, then capture a
fresh image with `computer_screenshot` when observing without acting. All seven
input tools (`computer_click`, `computer_move`, `computer_type`, `computer_key`,
`computer_scroll`, `computer_drag` and `computer_focus`) accept optional
`window_id` on macOS, Windows and Linux X11 and shared optional `observe`
(default `true`) and `observe_wait_ms` (integer 0–5000, default 0) arguments.
Each targeted call focuses and verifies the selected window before sending
input within the same helper command and process-local queue slot. A missing,
ambiguous or refused target stops the operation. Repeat `window_id` on each
call; no selection persists, and omitting it uses the current desktop focus.
Windows discovery includes multiple visible top-level windows per process.

For example, call `computer_type` with `{"window_id":42,"text":"Example"}`
after observing window 42. Default `"foreground"` targeting brings a window
forward. To avoid hijacking the host mouse or foreground focus, use either
**host background delivery** (`delivery`) or an **isolated off-screen virtual
display** (`computer_virtual` + `session_id`):

- Pass `delivery: "background"` with `window_id` (or a window `screenshot_id`)
  for strict no-hijack delivery on both `computer_screenshot` and input tools
  (omitting `window_id` refuses rather than downgrading): macOS uses
  `screencapture -o -l`, `AXUIElement` hit-testing (`AXPress`/`AXShowMenu`/
  `AXFocused` on text inputs) and `CGEventPostToPid` (`type`, `key`, `scroll`);
  Windows uses `PrintWindow(PW_RENDERFULLCONTENT)` and `PostMessageW` to
  resolved child HWNDs (`click`, `move`, `scroll`, `drag`, `type`, `key`); Linux
  X11 uses `import -window <id>` and `xdotool --window <id>` (`type`, `key`,
  unpositioned `scroll`). Unsupported host background actions refuse cleanly
  with `background_unsupported: true` instead of moving the host mouse.
  Automatic post-action observation preserves `background` or `auto` delivery
  for host window targets; non-window observations use foreground capture and
  never send background delivery.
- Pass `delivery: "auto"` to attempt background delivery first and explicitly
  fall back to foreground only when background is unavailable (never on invalid
  arguments, OS permission denials, or stale screenshot geometry guards).
  Results report `effective_delivery`, `fell_back` and `fallback_reason`.
- Configure the default delivery mode with `computerDelivery` (`foreground`,
  `background`, or `auto`) in `<rolebox-config-home>/config.yaml` or
  `<workspace>/.rolebox/config.json`, or `ROLEBOX_COMPUTER_DELIVERY`
  (precedence: per-call `delivery` > `ROLEBOX_COMPUTER_DELIVERY` > project JSON
  > global YAML > `foreground`). Invalid values or malformed config files fail
  closed instead of silently defaulting to foreground.
- Computer-use user awareness is on by default: the first non-dry-run active
  call shows a system toast (toast modes) and starts a persistent desktop
  indicator (macOS menu bar item, Windows tray icon, or Linux desktop
  notification), kept across repeated, nested or concurrent calls. After the
  last call finishes, a 5-second idle grace period keeps it alive; new activity
  during grace cancels the timer without announcing again, and expiry stops the
  indicator and shows an end toast for toast modes. Active tools are
  `computer_screenshot`, `computer_windows`, `computer_click`, `computer_move`,
  `computer_type`, `computer_key`, `computer_scroll`, `computer_drag`,
  `computer_focus` and `computer_record` (`start`/`stop`); `dry_run: true`,
  `computer_record` `action: "status"`, and `computer_status`,
  `computer_permissions`, `computer_displays` and `computer_virtual` never
  trigger notices. Configure `computerNotice` (`"both"` default, `"toast"`,
  `"indicator"`, or `"off"`) in `<rolebox-config-home>/config.yaml` or
  `<workspace>/.rolebox/config.json`, or `ROLEBOX_COMPUTER_NOTICE` (precedence:
  environment > project JSON > global YAML > `"both"`). Invalid values or
  malformed files log a warning and skip notices without failing or altering
  the tool result. Notices contain static text only (no screen content, input
  text, session IDs or secrets); the Linux persistent indicator is best-effort
  via `notify-send` and closes through `gdbus` or `busctl` when available.
- Use `computer_virtual` for completely isolated off-screen desktops with full
  pointer/drag/keyboard fidelity and per-session operation queues:
  `{"action":"start","kind":"xvfb"}` on Linux (uses `-displayfd`, supports
  `action: "launch"` for apps, and works even on a Wayland host) or
  `{"action":"start","kind":"vnc","host":"127.0.0.1","port":5900,"password_env":"..."}`
  on macOS, Windows and Linux (loopback-only unless `allow_remote: true`,
  `password_env` only — plaintext passwords are not accepted in tool args,
  extraneous args per action/kind are rejected, max 4 concurrent sessions,
  default 30-minute idle cleanup). Pass the returned `session_id` to
  `computer_screenshot`, `computer_displays`, input tools and `computer_record`
  (which also supports `delivery` and validates targets eagerly on `start`), and
  stop with `{"action":"stop","session_id":"..."}`. `computer_status` reports
  `default_delivery` (outside `dry_run`), `background_delivery` and
  session-scoped `virtual_sessions`.

Pointer positions remain absolute screen coordinates unless `screenshot_id` is
supplied; `window_id` does not translate or constrain them. Use fresh
coordinates inside the target window. For targeted scrolling, supply both `x`
and `y` to place the pointer; omitting them scrolls at its current position.
Windows and X11 foreground window captures copy visible screen content,
including covering windows; X11 excludes decorations. Focus first (in foreground
mode) and verify the UI after each action. Restart the host after updating
rolebox to load the updated schemas.

Every successful non-dry-run input action automatically captures a fresh
post-action screenshot of the same target and folds it into the action result
(same queue slot; no nested tool call). The result keeps the action title and
metadata, appends the normal screenshot output including `[image: ...]`, the
saved path, coordinate notes and `Screenshot ID: <new id>`, includes the PNG
attachment, sets `metadata.observed: true`, and stores the full screenshot
metadata (new `screenshot_id`, path, origin, screen bounds, displays and
per-axis pixel scales) at `metadata.observation`. An input `screenshot_id`
already in action metadata is preserved; the fresh one is
`metadata.observation.screenshot_id` and can be chained into the next pointer
action. Target derivation: explicit `window_id` wins; otherwise a supplied
`screenshot_id` reuses its stored capture target (window, region bounds or
display) and virtual session; otherwise the host captures its default screen
and a virtual session captures its full display. Virtual sessions capture
through the same session backend (Xvfb allows `window_id`; VNC rejects host
`window_id` before the action). Pass `observe: false` for intermediate actions
in a sequence: no wait or capture occurs and the exact existing action output,
metadata and attachments are returned. `dry_run` performs no observation, and
a failed or refused action never attempts observation. `observe_wait_ms`
inserts an abortable wait after the action and before capture for asynchronous
UIs. If the action succeeded but automatic observation fails or times out, the
action result stays successful (no `metadata.error` or `metadata.timed_out` on
the action): the text states that the action completed, gives the failure cause
and says the action must not be repeated; `metadata.observed` is `false` and
`metadata.observation` holds the failed observation metadata. Do not retry the
action; inspect the current UI with `computer_screenshot` or another observation
capability. Use `computer_screenshot` whenever observing without acting or
re-reading the UI after observation was skipped or failed.

For multiple monitors, call `computer_displays` for current IDs, bounds, names,
UI scales and primary flags. IDs are 1-based on macOS and 0-based on Windows
and X11; refresh them after changing the display layout. X11 lists RandR
monitors on the current `DISPLAY` screen, not independent X screens. Its
default capture uses the primary monitor, or the first if none is primary.

Every successful `computer_screenshot` returns `screenshot_id`,
`screen_bounds: {x,y,w,h}`, `origin`, `pixel_scale_x`, `pixel_scale_y`, and
`displays` (the same fields appear nested at `metadata.observation` for an
input action's automatic observation). A uniform ratio is also exposed as
`pixel_scale`. Ratios come from
the actual PNG size and captured geometry, including fractional scales and
negative origins. Display UI scale is separate: Windows and X11 input uses
desktop/root pixels (X11 reports scale 1), while macOS uses global screen points.
macOS window capture preserves the native raster and reports its per-axis
ratios to the window bounds. Region/display
capture composites separate monitor intersections onto a uniform canvas, so
global regions may span monitors with different scales.

Pass `{"screenshot_id":"<returned id>","x":100,"y":60}` to `computer_click`
or `computer_move` to use image pixels. `computer_drag` maps both endpoints;
`computer_scroll` requires both coordinates with an ID. The captured window is
selected automatically; any explicit `window_id` must match that window.
Display/region screenshots cannot be combined with `window_id`. Outside-image
points and monitor gaps are refused. Without an ID, coordinates keep their
absolute-screen meaning. Manual conversion is `origin.x + image_x /
pixel_scale_x` and `origin.y + image_y / pixel_scale_y`.

Capture verifies geometry before and after the image. Input with an ID checks
it again after focus: moving/resizing a captured window or changing display
bounds, order, identities or scales requires a fresh screenshot. Recapturing
after a cross-monitor move uses the new origin and scale; stale UI positions
are never silently rebased. IDs are session/workspace/platform scoped, expire
after ten minutes, and the host retains at most 64; restart clears them. This
does not freeze the desktop or detect scrolling/content changes within an
unchanged frame. Observe the UI again after each action: input tools do this
automatically by default, while `computer_screenshot` covers observing without
acting, re-reading after `observe: false`, or inspecting after an observation
failure without repeating the action.

Capture paths are workspace-confined: a custom `path` may be relative or
absolute but must resolve inside the session worktree; `..` escapes, any
symbolic-link component, and existing symlink/non-regular/multi-hard-linked
destinations are refused. The dedicated `.rolebox/computer/` directory and
capture files are owner-only on POSIX; the captured file is tightened to `0600`
through a no-follow descriptor rather than a path `chmod`, and an existing custom
parent directory's permissions are not changed. `dry_run` validates the same
path rules; the same constraints cover host screenshots and `computer_virtual`
Xvfb/VNC screenshots.

macOS captures use the built-in `screencapture` through JXA. Window captures
exclude shadows and preserve native raster resolution; display/region captures
compose individual monitor tiles onto a uniform logical canvas. X11 geometry needs `xrandr`
with RandR 1.5 plus `awk`; window geometry also uses `xdotool`. X11 targets must
fit inside the current root screen. Wayland remains unsupported.

Browser tools default to auto-detecting optional Playwright from the rolebox
installation. `browseUse: true` registers them even if the driver is missing so
`browse_status` can explain the gap; `false` disables them. A project dependency
that the rolebox package cannot resolve is insufficient. Use the status tool's
installation guidance rather than assuming the browser executable is present.
These settings are global/project/host options, not `role.yaml` fields.

Restart the host after updating Rolebox. The Playwright driver checks for the
matching headless shell, full Chromium build and then a system installation in
standard locations (macOS Applications, Linux system binaries or Windows
Program Files). `browse_status` checks executable presence without launching.
`driver_available` reports the package and `available` reports an active engine
or default Chromium availability. Launch can still fail due to OS permissions.
`chromium_source` is `playwright-shell`, `playwright`, `system` or null.
The tools do not download a browser or accept an executable path or channel.
Use the managed temporary browser for local previews. Pass an absolute
`file:` URL to an authorized HTML file. Avoid personal profiles and CDP.
On DSH, worker end and session disposal release the owner's browser and terminals.
DSH reports browse errors with the error code in the failed tool response.
Identical consecutive failures on the same compiled browse, hashline or
terminal tool can add a retry hint for that agent. Calls still execute.
Check whether a screenshot has an image block. A path alone provides no pixels.

Call `browse_open` again without a URL to resize the same page or set
`color_scheme` (`light` or `dark`) and `reduced_motion` (`reduce` or
`no-preference`). Refresh snapshot refs after changes. For several measurements
pass 1–16 `scenarios` to `browse_eval`. Each requires a viewport (width and
height from 1 to 10000 CSS pixels). Media defaults to light and no-preference
per scenario. The expression runs once per scenario in order on the same
page. DOM state persists, including the last emulation. Results include
zero-based index, success flag and output or failure code. The scenarios
share the evaluation timeout and split the output character allowance.
Use the authorized interaction and screenshot tools separately.

```json
{"expression":"[innerWidth, document.body.scrollWidth]","scenarios":[{"viewport":{"width":360,"height":800}},{"viewport":{"width":1280,"height":900},"color_scheme":"dark","reduced_motion":"reduce"}]}
```

`browse_open` accepts `allow_remote` (default `false`). `cdp_url` must be a valid
`ws:`, `wss:`, `http:` or `https:` URL and, by default, must target a loopback
host (`localhost`, `127.0.0.0/8`, `::1`, or an IPv4-mapped loopback address);
attaching to any other host requires explicit `allow_remote: true`. Other schemes
and non-loopback endpoints without opt-in fail with `invalid_arguments` before
any connection. Explicit `allow_remote: true` still reuses that Chromium's
cookies/logins and leaves it running. Browse artifact paths are revalidated
after the component walk by opening parent directories with
`O_NOFOLLOW|O_DIRECTORY`, checking descriptor identity and canonical realpath,
and writing the target through a no-follow descriptor with `0600` permissions;
an intermediate directory swapped to a symlink is refused.

`browse_eval` runs `expression` in the selected page without automatically waiting
for DOM elements or retrying failures. Its `metadata.code` distinguishes
`script_error` (an identifiable JavaScript exception or rejected Promise) from
`execution_context_destroyed` (navigation or frame detachment), `browser_closed`,
`timeout`, `cancelled`, and `protocol_error` (driver/protocol or unrecognized
failures). Script exceptions are identified by JavaScript error prefixes or page
execution frames; ambiguous errors such as thrown primitives without those
markers remain `protocol_error`. For script errors, fix syntax or page globals;
for null/undefined access, confirm the page and selector with `browse_snapshot`,
wait with `browse_wait`, and guard missing values. Navigation interruptions need
a fresh page observation after navigation finishes. Script errors leave the page
open; timeout/cancellation closes it, so reopen with `browse_open`. Raising
`timeout_ms` does not fix a synchronous script exception. Reserve `browse_status`
for driver availability or persistent protocol failures. This behavior applies
to every harness exposing `browse_eval`; restart the host after updating rolebox.

### Operation videos and timelines

Use `browse_record` and `computer_record` with `action: start`, `status` or `stop`
to record AI tool use as an MP4 plus a synchronized JSONL timeline and local HTML
replay. These tools inherit their family's global/project/host gate, role tool
rules and worker grants; there is no separate recording config or `role.yaml`
field. DSH, Pi, Codex and Antigravity expose them when the corresponding family is registered;
the OpenCode plugin does not register either family. Restart the host after
updating rolebox to load the schemas.

Open a browser page first, then call `browse_record` with
`{"action":"start","page":"main","fps":2,"max_duration_ms":120000}`.
The page defaults to the active page at start and stays fixed across tab switches
and navigation. Closed pages stop sampling rather than reopening. For desktop
recording, call `computer_record` with `{"action":"start","window_id":42}`;
select at most one of `window_id`, `region` or `display`, or omit them to capture
the default display. Capturing does not focus a window and keeps the same
platform/occlusion limitations as screenshots. Recording samples do not consume
desktop screenshot IDs. Browser recording samples do not reset idle expiry.

Both tools require `ffmpeg` with `libx264` on the host's `PATH`. Desktop recording
also needs the normal screen-capture helpers and OS authorization; start never
opens an OS permission prompt. Browser recording uses the existing Playwright
driver, including its supported browser engines and CDP sessions. `status` does
not launch or capture. `fps` requests 1–5 sampled screenshots per second, default
2; capture time and the existing operation queues can reduce the rate. There is
no audio, and brief changes between samples may be missed. Encoding preserves
wall-clock intervals and uses a fixed canvas within 1920×1080; stop attempts a
final frame before encoding.

Continue normal tool calls after start, then call `{"action":"stop"}`. The
result contains `video_path`, `timeline_path`, `replay_path` and `directory` under
`.rolebox/<browse|computer>/recordings/<generated-id>/`; `manifest.json` is saved
there too. Open `replay.html` locally to play the video and select a step to seek.
Timeline steps cover calls to the corresponding tool family in that host session
and worktree. They include relative start/end milliseconds (including queue
time), success or an incomplete marker, and safe arguments such as coordinates,
element refs and input lengths. Typed text, raw key contents, arbitrary selectors,
URLs, cookies, evaluated code and raw results are omitted. Video retains visible
content; inspect artifacts before sharing. POSIX directories/files are created
with owner-only permissions.

One recording per family/session/worktree runs at once, with at most four active
recordings per family in a process. Recording persists across turns and stops on
`stop`, capture failure, 256 MiB of raw frames, 5,000 tool steps or
`max_duration_ms` (default 120000; range 1000–600000). Check `status` for automatic
stop reasons. `stop` is idempotent and waits for MP4 encoding, with a 60-second
encoding limit. Failure/cancellation keeps raw frames for recovery. Stop before
closing a target or ending the host. A host restart does not resume live state.
Each family retains 32 recent session records in memory; older completed records
may be forgotten by `status`, while their files remain on disk.
Use the actual `browse_record` name; the browser family is `browse_*`.

## Directory discovery

Where `hashline_read` is granted, pass a workspace directory as `filePath`
to list relative file and directory names. Start at `.` before guessing
filenames. The default depth is 2 (range 1–8). Optional `glob` matches paths
relative to the requested directory. Listings skip dot entries, node_modules,
symlinks and files excluded by applicable workspace `.gitignore` files.
Page with the returned 1-based `offset`. The default `limit` is 100, capped
at 300 entries and about 16000 characters. Narrow the directory after a
20000-entry scan limit. Listing never satisfies a file read-before-edit check.

```json
{"filePath":".","depth":4,"glob":"**/*.css"}
```

For a file you already read, pass its 64-character lowercase hex `version`
as `if_version` for a short unchanged response. The file is read again and
changes return the normal annotated content. Omit the option for a new window
or an independent review. DSH counts hashline read and edit errors as failed calls.

## Reuse an interactive terminal

Use `bash` for independent commands where available. If absent, use
`interactive_terminal` with `action: run`, an executable `command` and optional
`args`. This uses the same startup authorization as `open`, closes stdin, waits
for completion and releases the handle. Omit `id` and `reuse_key`. For shell
syntax use `shell: true` with the complete command and no args. `timeout_ms`
defaults to 30000 and is capped at 600000. Results include `exitCode`,
`signal`, `durationMs`, `timedOut`, the last 64000 characters each of `stdout`
and `stderr`, and `truncated`. DSH marks unsuccessful runs as errors.

```json
{"action":"run","command":"node","args":["--version"]}
```

Use `interactive_terminal` with `open` when later
steps need the same REPL, shell variables, working directory or TUI.

Open a named terminal once. For example, start a Node REPL with this call.

```json
{"action":"open","reuse_key":"math","command":"node","args":["-i"]}
```

Use the returned `id` on later turns. These two writes use the same REPL.

```json
{"action":"write","id":"<returned id>","data":"let n = 40","wait_ms":200}
```

```json
{"action":"write","id":"<returned id>","data":"n + 2","until":"42"}
```

`write` with `until` or `wait_ms` sends the input and returns terminal output
in one call. A quiet period signals a pause in output. For completion, wait
for the program's result or next prompt. If the wait times out, continue with
`read` to avoid sending the input twice.

If you lose the handle, use `list` or repeat the named `open`. A live match
returns its ID and `reused: true`, preserving process state and unread output.
Repeating the original launch options also starts a fresh process if the old
one exited. A conflicting option on a live match returns an error.
Omit `reuse_key` when you want a separate process.

Use `close` when the whole interaction is finished. Terminals belong to the
current host session and plugin process; plugin shutdown terminates and clears
them, exited records are bounded, and the idle timeout closes the process
(escalating to SIGKILL) rather than leaving it live. The default idle timeout is
ten minutes and can be set at creation with `idle_timeout_ms`. Child processes
inherit the host environment and merge the optional `env` object; `shell: true`
rejects non-empty `args` (put them in `command`). Set
`ROLEBOX_TERMINAL_BACKEND=auto|pty|pipe` (default `auto`) to choose the default
backend preference when an open call does not set `backend`: `auto` prefers
node-pty and falls back to pipes if unavailable or failing to spawn; `pty`
requires node-pty; `pipe` forces line-oriented pipes.

An `until` pattern is limited to 512 characters and refuses backreferences,
lookaround, named groups, nested repetition, quantified alternation, and patterns
with more than one repetition quantifier (`a*a*a*b`, `.*foo.*bar`); a single
quantifier such as `(?:read)+` is accepted. The pattern is matched only against
the last 8,000 characters of the retained output (or the screen snapshot), so
older output is not searched; unchanged text is not re-tested on every poll and
the deadline is checked before each match attempt. Terminal `cols` are clamped
to 2–1,000 and `rows` to 1–500 with a 100,000-cell total budget; the tool schema
rejects `cols > 1000` or `rows > 500`, while direct registry calls are silently
clamped and resize reports the actual clamped size.

## Web tools

`web_fetch`, `web_read` and `web_search` share one local HTTP safety/IO boundary:

- Only `http`/`https` URLs are fetched. Loopback, private, link-local, CGNAT,
  multicast/reserved/test IPv4 ranges and the equivalent IPv6 ranges (unspecified/
  loopback, IPv4-compatible/mapped-private, NAT64, ULA, link-local, site-local,
  multicast, documentation) are refused, as are `localhost`, `*.local` and
  `*.internal`. Every hostname is also resolved before the request and refused if
  any address is in those ranges.
- Redirects are followed manually for at most five hops; every hop re-runs the URL
  and DNS checks. Cross-origin hops drop `Authorization`,
  `Proxy-Authorization` and `Cookie`; a 303 (and 301/302 from a non-GET/HEAD
  request) becomes a bodyless GET. Cross-origin redirects strip standard
  credential headers (`Authorization`, `Proxy-Authorization`, `Cookie`,
  `Set-Cookie`) and any header whose normalized name matches a credential term
  (`authorization`, `auth`, `token`, `apikey`, `accesskey`, `privatekey`,
  `secret`, `credential`, `password`, `passwd`, `bearer`, `cookie`, `signature`,
  `private`), covering `x-api-key`, `api-key`, `x-auth-token`, `private-token`,
  `x-amz-*`, `x-goog-*` and custom bearer headers; same-origin hops and
  non-credential headers (such as `X-Trace`) are preserved. Security refusals
  are terminal: they are not retried and never escalate to the Jina or browser
  engine.
- Host resolution is a pre-connection check, so a resolver may return a different
  address at connect time (DNS-rebinding TOCTOU); a resolver error is treated as
  "no result" and left to the connection to fail (fail-open). Playwright/Crawlee
  browser engines install a per-request route guard that validates every
  navigation, redirect and subresource with the same literal-URL plus DNS
  `validateResolvedUrl` policy, allowing only `http:`/`https:` navigation plus
  passive `about:`/`data:`/`blob:` schemes; blocked requests abort and any
  violation terminates the fetch with a security error (no downgrade to another
  engine). Only the pre-connection DNS-rebinding TOCTOU remains as a residual
  browser risk.
- `web_read` is local-first: default uses local static fetch, `browser` uses the
  local browser, and only a local failure for a URL without credentials falls
  back to Jina Reader (`r.jina.ai`). `web_read`, and `web_fetch` with
  `engine: "jina"` or its automatic fallback, never send a URL containing
  userinfo or credential-like query/fragment parameters to r.jina.ai; both tool
  descriptions disclose the third-party forwarding and credential refusal. Jina
  itself fetches the target from Jina's servers, so local SSRF checks do not
  constrain the remote Jina request.
- Response bodies are hard-capped (20 MiB shared reader, registry limits are
  separate) and streaming readers cancel on overflow; search providers fail a
  provider on an oversized/truncated body. Browser `page.content()` /
  `innerHTML` and HTML-to-Markdown input are byte-capped at 2 MiB (UTF-8 safe
  truncation) before parsing; page output is truncated by UTF-8 byte budget,
  counting the truncation marker, never splitting a multi-byte character.
- Jina Reader/Search share one anonymous 15 RPM token bucket across tools (burst
  capacity is 15), and DuckDuckGo parsing skips malformed/unsafe result entries
  (including bad percent-encoding and non-http(s) schemes) instead of failing the
  whole search.

`ROLEBOX_WEB_USER_AGENT` overrides the neutral User-Agent (printable ASCII, max
256 characters); `ROLEBOX_WEB_HOST_MIN_INTERVAL_MS` adjusts the default minimum
gap between same-origin request starts. The built-in `webfetch_redirect_guard`
hook is only an error hint and does not replace this SSRF protection.

## Hooks and recovery

Antigravity installs native command lifecycle hooks (`SessionStart`, `PreInvocation`,
`PreToolUse`, `PostToolUse`, `Stop`) via `<antigravity-config>/plugins/rolebox/hooks.json`.
`SessionStart`, `PreInvocation`, and `PreToolUse` correlate graph worker conversations via
single-use `<!-- rolebox-worker-launch:<token> -->` markers with a 30-minute default TTL
for both host-driven dispatches and direct `ConversationService/CreateConversation`
launches. The token remains valid until the child `SessionStart` consumes it or its TTL
expires (it is not cleared when creation succeeds), and is cleared only on creation failure
or adapter close while creation is in flight; the adapter records the confirmed conversation
id and graph binding immediately after creation so late `SessionStart` hooks are accepted and
restart reconciliation can bind the execution. Expired or replayed markers still fail closed
(blocking `defaultRole` takeover and denying tools). `SessionStart` otherwise activates project `defaultRole`,
`PreInvocation` injects prompts after `role_switch`, `PreToolUse` enforces active role denials
(recording pending MCP call attribution only on permitted calls and returning
`{"decision": "allow"}` so Antigravity's default permission prompts remain unchanged),
`PostToolUse` updates transcript metadata, marks `invoke_subagent` worker launch tokens as
dispatched, and cleans up unconsumed pending MCP call entries, and `Stop` handles one-shot
pending continuations before recording idempotent worker terminal states only on final stops
(skipping `continuationActive: true` and `fullyIdle: false` intermediate stops). PluginCore
hot reload, extensions, recovery engine, and TUI are not installed on Antigravity.
Antigravity `PreToolUse` fails closed: an internal hook error or a malformed
`PreToolUse` payload returns an explicit `deny` decision instead of `allow`,
while other hook events keep the permissive `{}` fallback. Tool-policy lookups
treat prototype names such as `toString` or `__proto__` as ordinary tool names.
A worker rejected by its launch marker terminates at its first `PreInvocation`
even when `SessionStart` did not run. `ConversationService` worker polling stops
and marks the worker failed after 10 consecutive missing or unknown `runState`
responses. Antigravity state-file locks record an owner token, quarantine stale
locks through rename with inode verification, and fail with
`antigravity-state-lock-unavailable` when the lock cannot be acquired within the
wait timeout or created instead of writing unlocked (hooks then fail closed).

Codex's app-server adapter observes events only for managed worker threads. It does
not install rolebox's `chat.message`, native tool-interception or idle hooks into
UI-owned Codex conversations, and it does not install PluginCore hot reload,
extensions, recovery or a role switcher. Native-agent files and graph execution do
not change that boundary.

DSH runs custom hooks through a role-scoped turn runtime. Each role gets its own
`CustomHookRegistry`; a hook declared by role R only runs when R is the acting role
for the session. Graph-worker sessions are excluded. `hooks.builtin` and
`hooks.recovery` are still not composed on DSH, and the shared `HookService` is not
installed.

| `hooks.custom` event | DSH seam | Behavior |
| --- | --- | --- |
| `chat.message` | `agent/pre-step` (before), `session/event` `turn/end` (after) | Input `{ text }` is the admitted message (genuine user or synthetic rolebox/dispatch notice). Before hooks observe/`inject`; they cannot rewrite the message text. After hooks run once per completed turn. |
| `tool.execute.before` | `tools/pre-execute` waterfall | Input `{ tool, args }`; args are frozen. The listener always calls `next()` and returns its decision. |
| `tool.execute.after` | `tools/post-execute` waterfall | Input `{ tool, args, output }`; `output` is a bounded text projection with an error marker. The listener returns `next()` unchanged. |
| `event` | `session/event` | Canonical types: `turn/start`→`session.status`, `turn/end`→`session.idle`, `assistant/message`→`message.updated`, `tool/result`→`part.updated`, `session/disposed`→`session.deleted`. Properties carry `sessionID`, `rawType` and a turn-end reason kind; no message content. |
| `system.transform` | — | Accepted by the parser but **not invoked on DSH**; the DSH prompt registry is a synchronous section seam without the shared hook phases. |

A failed, blocked or aborted turn still runs the `event` hooks, but the
`chat.message` after hook runs only once for a turn whose reason is
`completed`.

Hook modules resolve relative to their declaring role directory. A module that
fails to load is logged and skipped; the rest of the role's hooks and functions
still run. Hook failures are contained and counted; hook `inject(text)` appends a
correction that appears in a later model request. Tool before/after hooks cannot
rewrite arguments or short-circuit a tool. A re-apply clears the module cache so
edited hook code is re-imported, and disposal runs each module's `onDispose`.

DSH also runs rolebox functions natively; see
[assets.md](assets.md#functions-on-dsh). Teams on DSH require a mounted
session-persistence service (the benchmark host mounts the packaged JSONL
module); `team_create` otherwise reports that durable team sessions are
disabled. On Pi, durable teams are wired in the top-level Pi entry: the parent
owns one shared-team runtime per realpath workspace, restores existing workspace
team state after tool/prompt registration, forwards canonical
`session.idle`/`session.status`/`session.error`/`session.deleted` events, and
disposes runtimes/subscriptions on `session_shutdown` or signal/exit shutdown.
Managed peers are Pi child processes with durable native sessions under
`.rolebox/pi-sessions` and descriptors/leases under `.rolebox/pi-team-sessions`;
member child processes are marked `ROLEBOX_TEAM_MEMBER` with their seeded
`ROLEBOX_ACTIVE_AGENT` role and shared workspace, expose only
`team_list_roles`/`team_send_event`/`team_status`, and never start a delivery
loop. Pi has no agent-preset registry, wakes the tracked interactive creator
from peer events through the Pi host message API with the exact team delivery
marker (busy/idle gated with busy kept through auto-retry/post-run-compaction
`agent_end` until `agent_settled`/shutdown or the host reports idle; the
creator's active role is re-checked before each wake and a role change refuses
the prompt and pauses the team with the cursor retained; host session entries or
the native Pi session file acknowledge a final assistant turn after the marker;
because Pi's void messaging APIs swallow async failures, acceptance is confirmed
from host lifecycle/message events or session entries within a bounded window
and an unconfirmed or failed host injection pauses the team and retains its
cursor without marking the session busy; the tracked session must match the
current top-level session id, and child/team-member/graph-worker processes are
not tracked), and keeps lifecycle tools only in the creator's top-level
process; see [orchestration.md](orchestration.md#role-teams-dsh-and-pi) for
the full Pi contract and limits. Loop dispatch resolves the acting role rather than the live session
id, so a multi-round loop can complete. Prompt/context delivery still uses the
host `systemPrompt` registry (full profiles); memory recall/scout are wired
separately in the DSH entry, while Pi renders memory focus/recall (and its
optional query scout) in the `before_agent_start` prompt transform described
below.

Pi memory awareness lives in the same `before_agent_start` transform: it appends
the bounded `## Relevant memory` and `## Session focus` blocks from the shared
memory store, so Pi memory is no longer limited to the static session-start
summary table. The current user prompt is captured from Pi
`message_start`/`before_agent_start` session state (never by reading a stale
previous-turn transcript); synthetic user injections clear the captured prompt.
Recall caches renders per session/prompt/role, excludes focus-owned entries,
does not repeat an existing block heading, and honors role `memory.recall`,
`recall_mode`, `max_inject` (0 hides recall) and `min_relevance`, plus the role
`tools` map and registered-tool availability. Prompt extraction first honours
the last labelled line, then a long prompt's final question paragraph, and
otherwise (for prompts up to 400 characters) uses the last question-bearing
sentence/clause (newlines and sentence/clause punctuation such as `。`, `！`,
`；`, `:`, `：`, `?`, `？`), falling back to the whole prompt when the clause
yields fewer than two usable terms; this keeps short Chinese instruction-plus-question prompts from spending
the 24-term budget on instruction bigrams. Session focus reads the one
agent-curated focus entry and detects a newer compaction from Pi `compaction`
session entries or the `session_compact` event marker using timestamps only —
compaction summary text is never copied, stored or rendered. Both blocks are
fail-soft and never break `before_agent_start`. Pi's optional query scout uses
the extension context model seam (`ctx.modelRegistry.streamSimple`, falling back
to `stream`/`complete`, with the active `ctx.model`) when present, applying the
same `auto`/`always`/`deterministic` gates, 3-second hard deadline, 600-token
cap, query sanitization/caps and content-free miss logging as DSH; without that
seam, or for child/worker sessions, recall stays deterministic. Pi child/subagent
processes run only this memory-aware prompt transform on top of
`--append-system-prompt` and resolve the child subagent's own or inherited
`memory` options; worker/child sessions without authorized memory tools receive
no memory blocks. Focus/recall reads reuse the Pi hook pipeline's lazy store
connection when available and still work when summary injection is disabled.

Pi runtime notes: Pi registers the shared six-tool `loop_*` surface backed by
its live LoopCoordinator and starts loops from `|loop|` through the shared
chat-message logic; `/stop-loop` cancels the active loop. Top-level Pi roots its
`LoopStore` at the workspace (`<workspace>/.rolebox/state/loops-<hash>.json`),
child/team-worker processes use an isolated per-pid store and never load
workspace loop state, and listeners are re-subscribed only for the current
session on `session_start` and `agent_settled` instead of touching every stale
loop. `graph_wait` waits against the same outcome store as the other Pi graph
tools; an active `graph_wait` or one that already returned a terminal
(`complete`/`stopped`) result suppresses the duplicate durable graph
notification wake, while non-terminal attention results, timed-out waits and
aborted waits do not, and a
worker's subprocess failure diagnostics include the exit code/signal plus a
bounded, sanitized stderr tail. Top-level Pi defers declared-graph boot
recovery to the first top-level `session_start` (non-session CLI invocations do
no recovery), skips recovery in child/team-worker/graph-worker processes, and
filters recovery and graph notification capture/delivery to Pi-owned session
ids collected from the active Pi session directory, workspace
sidecars/native transcripts, team peer descriptors and the current session;
DSH behavior is unchanged when no ownership filter is passed. The Pi host
`tool_call` hook and tool interceptor enforce the acting top-level role's
`tools:` map for every tool call, including Pi's built-in tools (`bash`,
`read`, `write`, `edit`, `grep`, `find`, `ls`, ...) and rolebox-registered
tools, with host names and common aliases (`Bash`, `Read`, `Write`, `Edit`,
`Glob`, `Grep`, `ApplyPatch`, `ReadImage`, `WebFetch`, `WebSearch`),
exact-over-longest-trailing-wildcard precedence, fail-closed policy lookup, and
the base agent unrestricted; child subagent roles are skipped (their spawned
tool allowlist/worker grant governs them). Rolebox-registered tools invoked by
a graph worker through the host worker channel are checked against the known
worker agent's `tools:` map in addition to the worker grant;
`graph_submit_outcome` and the worker process's native Pi tools follow the
worker grant/allowlist instead, not the role `tools:` map (matching DSH's
worker exemption). Pi graph workers support native, discover and code tool
presentation: code exposes `graph_worker_tools` and `graph_worker_code` and
keeps granted native/proxy tools active but hidden from model declarations via
`prepareLoadout`; `graph_worker_tools(action: "call")` and `graph_worker_code`
broker through the per-call Pi `ctx.executeTool` pipeline (validation,
`tool_call`/`tool_result` hooks, permissions and nested-call semantics; Pi's
never-reject `isError` outcomes map to failed worker results). Code
presentation and the broker require a Pi host exposing
`ExtensionToolContext.executeTool` and `exposure`/`prepareLoadout` (verified
against Pi 1.9); older hosts report broker unavailability. A Pi worker role
with direct private subagents and `graph_declare` enabled receives downward
delegation tools and direct-child instructions; the shared host boundary
enforces direct-child targets, own-graph scope, attempt credentials and refusal
of `graph_audit`. Leaf workers cannot delegate. Computer-use/browse-use family
seams keep their own per-role decisions.
Pi maps the host `tool_result` event into the shared tool-after pipeline
(`handleToolAfter`) with the shared text projection of result content
(`[tool error]` prefix on errors): custom `tool.execute.after` hooks and
function `tool_after` observe/evidence and `onToolAfter` handlers run once per
result, the handler never blocks or mutates the Pi results, failures are
contained/logged, and shutdown unsubscribes it. Pi custom hook `module` paths
resolve relative to each declaring role's own directory rather than the
workspace working directory.
Pi chat activation subscribes to both `message_start` and host `session_start`:
for `startup`, `reload`, `resume` and `fork` it replays the session's last user
message to restore function activation, while `reason: "new"` and ordinary live
assistant `message_start` events do not read/parse the transcript. Live and
fallback paths share a timestamp + content-hash deduplication fingerprint, and
`unsubscribe()` calls the host `pi.on` disposer. Pi subprocess failures, signal
exits, cancellation and timeouts end with an error (`session.error` with raw
type `process.exit`, including the exit code/signal and a bounded sanitized
stderr tail) instead of an empty successful completion; process failure logs
and graph-worker observations include the same bounded stderr/exit diagnostics;
graph workers treat a truncated (`length`) response as failed. Pi continuation reuses the
native session file without re-embedding prior history. Sidecar state under
`.rolebox/pi-sessions` lives in private directories/files (`0700`/`0600`),
rejects symlinked or non-regular sidecar files along with symlinked sidecar
roots/ancestor components (including a symlinked `.rolebox`), skips symlinked
native workspace session directories when listing/reading, writes prompt/dedup
files atomically, and transcript replay/restore is read-only without synthetic
completion events. Pi active-role state is session-scoped: `/role`,
`/role none`/`off`/`clear` and `Ctrl+Shift+R` resolve the current session from
the command/event/extension context, `/role` persists `rolebox-active-role`
into that session, and `session_start` restores that session's own entry
(including an explicit `null` clear, which stays the base agent and is never
replaced by `defaultRole`) without re-persisting or announcing. A `defaultRole`
activation or fork-inherited selection is persisted as that session's own
`rolebox-active-role` entry without announcing the switch, so reload/resume and
later forks keep the role. A fork with no
own entry inherits the parent selection from `session_start.previousSessionFile`
(or explicit previous entries) when the host exposes it; an in-memory parent
with neither cannot be inherited. Explicit event/context `agent` fields still
take precedence over the session-scoped role in agent extraction and tool
policies. Project `defaultRole`
is promoted and validated before agent registration and applied only to
`new`/`startup` sessions with no persisted/in-memory selection and no
`ROLEBOX_ACTIVE_AGENT` seed; invalid values warn and are ignored. Child and
graph-worker Pi processes do not register the switcher or `/rolebox-reload` and
keep their seeded role fixed. Top-level Pi sessions register `/rolebox-reload`,
which runs the host `reload()` flow and reports an error through `ui.notify`
when the host lacks command-context `reload()` or the reload fails, without
throwing into Pi. Pi `resources_discover` is scoped to the session's active
role/agent: it returns only that role's registered skill directories, resolves
a child process's seeded `ROLEBOX_ACTIVE_AGENT` id to that subagent's own
skills, and falls back to the deduplicated union of every registered
role/subagent skill directory when no active role resolves (unrecorded session
or explicit base-agent clear). Global skill-name deduplication keeps the first
role/subagent occurrence, so a later role exposing the same skill name does not
receive that directory while active. Pi discovers resources only at startup and
reload. After a successful user-initiated `/role` switch or clear (command
argument, selector, or shortcut when the host context exposes `reload()`),
rolebox invokes the host command-context `reload()` last so role-scoped skills
and prompts refresh automatically; when `reload()` is unavailable or rejects,
the switch still succeeds and a concise `ui.notify`/log reminder says to run
`/rolebox-reload` or `/reload`. Session-start restore and `defaultRole`
activation never auto-reload. `/rolebox-reload` remains the manual top-level
command and reports a missing or failed `reload()` through `ui.notify` without
throwing into Pi. Reload emits `session_shutdown`/`session_start`/
`resources_discover`, rolebox disposes and reinitializes its runtime, and the
session's persisted role (including a persisted `defaultRole` activation) is
restored before rediscovery. Child model configs resolve configured models
against the captured host model registry (keeping resolvable `provider/id`
models unchanged) and otherwise fall back to the captured host model or
`pi.getSettings()` `defaultProvider`/`defaultModel` as a qualified
`provider/id`, re-registering configs on `session_start` and `model_select`.
Clearing restores that session's pre-role base
model, whose
reference is kept across role switches and persisted with the active-role entry
so it survives `/resume`; if a role model cannot be parsed/resolved, is absent
from the Pi model registry, or `setModel()` returns false/throws, Pi still
switches (or keeps the current model on restore), surfaces a `ui.notify`
`warning` when UI exists plus `log.warn` on every host, and never throws in
non-UI/print/JSON modes.

Pi TUI startup header: a top-level Pi extension that initializes with at least
one resolved role installs a rolebox-branded startup header through
`ctx.ui.setHeader` on every interactive TUI `session_start`
(`startup`/`reload`/`new`/`resume`/`fork`). Pi resets extension UI and restores
its built-in header on reload and session switches, so the header is
reapplied each time. The component embeds brand-colored half-block logo art
(sky `#38BDF8`/`#0EA5E9`/`#0284C7` on a `#0D1117` tile with a white R) plus a
`rolebox` wordmark and a tagline when width permits, styles text with the Pi
`text`/`muted` theme tokens so it follows light and dark themes, measures
ANSI/wide-character display width so every line fits, and falls back to a
compact colored `R` badge + `rolebox` text header on narrow widths and Apple
Terminal. It replaces Pi's whole built-in header (version line, key hints and
onboarding are hidden), has no rolebox option or opt-out, and is skipped on
failed/zero-role initialization, in child processes, outside
`ctx.mode === "tui"`, when the handler context lacks `mode`/`ui.setHeader`, and
when `pi.getSettings().quietStartup` is `true` (`"header"` still shows the
header). The CLI `--verbose` override of `quietStartup` is not visible to the
extension API, so a quiet startup with `--verbose` keeps Pi's built-in header.

Declare custom hooks in `role.yaml`:

```yaml
hooks:
  builtin:
    session_error: true
    bash_file_read_guard: false
  custom:
    - name: quality-check
      description: Check changed files after an edit.
      events: [tool.execute.after]
      module: hooks/quality-check.js
      filter:
        tools: [edit, write, hashline_edit]
      priority: 50
      phase: after
      config:
        severity: warn
```

Hook modules resolve relative to the role directory or from an absolute path.
They use named exports `onChatMessage(ctx, input)`, `onToolBefore(ctx, input)`,
`onToolAfter(ctx, input)`, `onSystemTransform(ctx, input)` and/or
`onEvent(ctx, input)`. Optional `onLoad(ctx)` and `onDispose(ctx)` manage
lifecycle. For example, `hooks/quality-check.js` can export:

```javascript
export async function onToolAfter(ctx, input) {
  if (input.output == null) ctx.inject("The edit returned no output; verify the file before continuing.");
}
```

Supported events are `chat.message`,
`tool.execute.before`, `tool.execute.after`, `system.transform`, and `event`.
`filter.tools` selects tool names, `filter.eventTypes` selects event subtypes;
with a filter present, an input missing its string tool name or event type is
excluded rather than matched. `events` must be an array (the declaration is
rejected before loading otherwise), and a hook module that fails to load is
skipped without registering it. Lower priorities run earlier; default is 50.
Phase is `before` or `after` built-ins, default `after`. A hook failure is logged
independently. Both built-in and custom `tool.execute.after` hooks run their
`before` and `after` phases even when the session has no active functions.
`onLoad` and `onDispose` receive the same hook `config` payload. Hook modules are
re-imported after hot reload; custom hooks with the same `name` declared by
different roles each receive `onDispose`.

Known `hooks.builtin` keys:

| Default | Keys |
| --- | --- |
| Enabled | `session_error`, `edit_error`, `json_error`, `context_window`, `empty_response` |
| Disabled | `tool_pair_validation`, `write_existing_file_guard`, `bash_file_read_guard`, `webfetch_redirect_guard` |
| Enabled master switch | `recovery` |

Unknown keys warn and have no effect. Loaded roles' flags are combined by the
service; do not assume the block is an isolated per-call policy.
`webfetch_redirect_guard` matches both `webfetch` and DSH's `web_fetch` tool name,
so enabling it covers either spelling.

Recovery chain options belong under `hooks.recovery`, not a root `recovery` key:

```yaml
hooks:
  recovery:
    enabled: true
    max_total_attempts: 10
    persist_state: true
    collect_metrics: true
    edit_error:
      chain:
        - strategy: remind_and_retry
          config:
            max_retries: 2
            reminder_text: Re-read the changed file before retrying the edit.
```

Chain categories include `session_error`, `context_window`, `edit_error`,
`json_error`, `empty_response`, `tool_pair`, `guard_violation`. Known strategies
are `retry`, `compact`, `fallback_model`, `abort`, `remind_and_retry`, `truncate`
and `summarize`. Strategies need host support for their action. With multiple
roles, the service uses the first supplied recovery configuration; configure a
consistent policy rather than relying on role discovery order. Disabling
`hooks.builtin.recovery` prevents creating the recovery engine.

`fallback_model` and `summarize` require a real host `providerID` (or
`provider_id`) and `model` in the step `config`:

```yaml
hooks:
  recovery:
    context_window:
      chain:
        - strategy: summarize
          config:
            providerID: example-provider
            model: example-model
```

Without both fields, `fallback_model` skips to the next strategy and `summarize`
injects the summarize directive and retries instead of sending an invalid
`"fallback"` provider. A category block whose `chain` is missing, empty, or
contains only unknown strategy names warns and falls back to the default chain
for that category; an explicit `enabled: false` remains disabled. Recovery state
files are pruned after 7 days (throttled opportunistic sweep) and session signal
ledger sessions after 24 hours; those TTLs are code constants, not configurable
through role YAML yet.

## Copilot suggestions and automatic continuation

`copilot.draft` generates a possible next human message. Browser modes choose
whether to show it as a hint card or send it automatically to continue the
session. It is a dsh web feature: the host exposes
`POST /rolebox/copilot/suggest` and the dsh web client adds the button. Other
harnesses do not register either half.

Configure it in any of three places; the effective config merges field by field
with the highest source first:

| Precedence | Source | Key |
| --- | --- | --- |
| 1 (highest) | Acting role's `role.yaml` | `copilot.draft` |
| 2 | `<workspace>/.rolebox/config.json` | `copilot.draft` |
| 3 (lowest) | `<rolebox-config-home>/config.yaml` | `copilot.draft` |

A role does not need to configure the feature: a role-less session (or a role
with no `copilot` block) simply contributes no fields, and the project/global
files can supply everything. All three sources use the same block:

```yaml
copilot:
  draft:
    enabled: true
    provider: example-provider
    model: example-model
    timeout_ms: 4000
    max_chars: 120
    window_size: 40
    transcript_max_chars: 24000
```

The same shape is the `copilot` value in `.rolebox/config.json`:

```json
{
  "copilot": {
    "draft": {
      "enabled": true,
      "provider": "example-provider",
      "model": "example-model"
    }
  }
}
```

| Field | Default | Bounds / requirement |
| --- | --- | --- |
| `enabled` | `false` | Master toggle; three-state: a present `true`/`false` wins, absent inherits, final default off. Boolean strings are coerced. |
| `provider` | — | Required with `model` when enabled; non-empty string. |
| `model` | — | Required with `provider` when enabled; non-empty string. |
| `timeout_ms` | `4000` | Clamped to 200–10000; one model call, no retry. A ceiling, not added latency: the call answers as soon as the provider responds, and a timeout degrades to a silent `none`. |
| `max_chars` | `120` | Clamped to 16–500; draft length, word-boundary preferred. |
| `window_size` | `40` | Clamped to 2–200; recent text-bearing user/assistant messages, plus initial user goal and latest exchange when outside the window. Tool-only messages do not count. |
| `transcript_max_chars` | `24000` | Clamped to 500–128000; total transcript cap, preserving user goal and latest exchange before filling other context. |

The host reads the requested session's available history and selects the window
locally. It retains the first user message, latest user message and latest
assistant reply as additional excerpts when outside that window. Ignored and
synthetic text parts and reasoning are excluded. Within the character cap,
those anchors receive reserved space, recent user constraints take priority
over older assistant progress, and long messages retain both opening and
closing text with a truncation marker and their role label. Whitespace is
collapsed within each message. Only the last 12 tool-result summaries are
eligible, using leftover space up to one eighth of the budget and at most 2000
characters. Content already removed from the host's history cannot be recovered.
Tool summaries are retained for `manual` requests (human-reviewed card). For
`intent: "auto"`, the suggester strips tool-summary lines from the model prompt
before language detection and prompt assembly (`stripToolSummaries`) because
automatic answers can be submitted; dialogue excerpts remain in the prompt and
remain untrusted data.

Explicit settings still win: an existing `window_size: 8` or
`transcript_max_chars: 4000` retains that smaller budget. Remove those fields to
use the new defaults, or increase them explicitly.

Merge rules: every field resolves independently. An invalid value warns once and
is treated as absent, so a lower-precedence source can still supply it. A role
`enabled: false` overrides an enabled project/global config. Both files are read
once at plugin boot with no watching; an unreadable or malformed file warns and
contributes nothing (it never fails the boot). Restart the host or reload the
plugin after editing a file.

A request also needs the host's `llm` service. Anything missing answers
`disabled` (`not-enabled`, `model-not-configured`, `llm-unavailable`), and the
browser stops asking for that session. The single model call disables reasoning
(`reasoningEffort: "off"`) when the selected route advertises an `off` effort: a
one-line next-message prediction must not pay for chain-of-thought, which spends
seconds before the first token and leaves only a silent `none`. The suggester
reads the route's capability metadata first (a read-only lookup, not a model
call) and omits the field for a route with no reasoning metadata, because the
host rejects an unsupported effort (`UNSUPPORTED_REASONING_EFFORT`) before the
adapter runs; that route then uses the provider's own reasoning default instead
of failing. In automatic modes, an eligible idle session with an empty draft
and no attachments waits 300 ms and posts once. An automatic timeout, `none`,
HTTP failure or network error is silent (no status card) and is not retried until
the next turn or a mode change; choosing a different automatic mode can start a
fresh attempt for the current idle. A manual click cancels the pending automatic
timer and can ask again. The browser bounds each request with
`SUGGEST_TIMEOUT_MS` (15 s) combined with the component `AbortController` via
`AbortSignal.any` (or the controller signal where unavailable); a manual timeout
is aborted at the deadline and reported as a retryable error notice, while an
automatic timeout returns silently to idle.

When no result is open, hover or keyboard-focus Suggest / 建议 to open the
settings panel. This panel alone contains the **Copilot mode / Copilot 模式**
selector and a short description of the selected mode:

| Mode | UI label | Behavior |
| --- | --- | --- |
| `none` | Off / 关闭 | No requests or automatic sends; the suggestion button is disabled, settings stay reachable. |
| `manual` | Manual suggestions / 仅手动建议 | Clicking Suggest generates a hint card. Fill writes the draft; the user sends it. |
| `auto-advise` (default) | Automatic suggestions / 自动建议 | An eligible idle automatically generates a hint card. The user chooses whether to fill and send it. |
| `auto-mated` | Automatic continuation / 全自动接续 | The first automatic answer per session is shown as a card with **Confirm auto-send** / 确认自动发送; clicking it enables automatic sending for that session and sends that message, and later turns keep auto-submitting. Dismiss/Fill never enable auto-send. Hosts without a composer submit action degrade to a card; manual clicks still show a normal card. |

Full automation must be selected explicitly. Its pill reads Auto continue /
自动接续. It runs in the mounted DSH browser control, not as a host background
job, and has no separate turn budget. It still requires an enabled host config
and a configured model. Host submission admission and failure handling apply;
a failed send is not retried automatically. If the host lacks a composer submit
action, the answer falls back to a hint card. The first-use confirmation is a
per-session safety gate against indirect prompt injection; after confirmation the
model output is submitted through the host composer with user authority. Residual
risk remains because dialogue excerpts in the transcript are also untrusted input;
keep `copilot.draft.enabled` off where untrusted content must not reach the
configured provider. Confirmation is remembered in mounted component memory per
session id, so a reload or new session re-confirms.

All other answers appear as a card above the button with the eyebrow
Suggestion / 建议, the text, Fill / 填入 and Dismiss / 忽略. Fill writes the
composer without sending, even in full automation mode. Dismiss writes nothing.
Typing, adding attachments, leaving the plain input phase, a new turn, a
session switch, unmount, Fill and Dismiss clear the card. Dismissal does not
re-ask during the same idle. The card contains only the suggestion and its
Fill / Dismiss actions, with no mode settings. The card takes no focus; hover
settings stay hidden while a suggestion or status card is open. To change the
mode, close the result first with Fill, Dismiss or Escape as applicable, then
hover again or move keyboard focus out of the control and back in.
Loading reads Suggesting / 生成中. Disabled reasons
remain available through the button's accessible description.

Clicking Suggest while a card is visible keeps the existing card mounted and
marks it busy until the replacement arrives. A new suggestion replaces its
text; a `none`/`disabled` result replaces it with a short status card. Starting
a manual request closes hover settings. Fill, Dismiss and Escape close the
result directly and cancel a pending manual replacement, so late answers cannot
reopen it or flash settings underneath. A fresh pointer entry or focus from
outside the control can open settings again. Floating panels use a solid
theme background and no opacity transition. While the first automatic `auto-mated`
answer awaits confirmation, the card adds **Confirm auto-send** / 确认自动发送
alongside Fill and Dismiss; only that button enables auto-send for the session.
When an auto-confirmed or auto-mated card holds focus and is filled, dismissed or
auto-confirmed away, focus is restored to the control root rather than dropped to
the document body.

Changing modes cancels the pending automatic timer and request, drops late
automatic responses and dismisses an automatic card. Switching to `none` also
cancels manual requests and clears manual cards. Other mode changes preserve
manual work and never promote a displayed card or a pending request into an
automatic send. Typing, attachments, an editor revision change, a new turn,
a session switch or unmount invalidates requests before they can fill or send.
Existing text and attachments are never submitted by Copilot.

The pointer can move into the panel without closing it. Tab reaches the native
mode selector, arrow keys choose a mode (Enter confirms where needed), and
Escape closes the panel/card and restores focus. Loading is conveyed with
`aria-disabled` (the button stays natively enabled and focusable) and activation
is guarded, so keyboard focus and Escape keep working while a request is in
flight. Truly unavailable states (blank session, subagent, config off, draft
already typed, attachments) still use native `disabled` with the accessible
reason description. Busy role rows, roles refresh/reload and monitor refresh use
the same `aria-disabled` + handler-guard pattern; Logs refresh stays natively
enabled while polling so focus is not dropped.

The preference is browser-local, stored in `localStorage` under
`rolebox.copilot.mode`. A valid mode takes precedence over the former
`rolebox.copilot.autoSuggest` key. When the new key is absent, the old string
`false` maps to `manual`; any other old value or no preference maps to
`auto-advise`. An invalid new value also falls back to `auto-advise`, never
full automation. It applies across sessions on the same DSH origin, survives
reloads and synchronizes mounted controls and browser tabs. Blocked storage
still permits a page-local preference. It is not a `role.yaml` or project/global
configuration field and cannot override `copilot.draft.enabled: false`.
Refresh after installing the updated browser bundle; choosing a mode needs
no host restart.

The request body is `{ "session": "<id>", "intent": "auto" | "manual" }`.
`intent` is optional and defaults to `"auto"` (any other present value is a
400). It selects the prompt's miss rule and, for `auto` only, strips
tool-summary lines from the prompt (`stripToolSummaries`); manual keeps tool
summaries for review. An automatic request is
conservative and may answer nothing when the task looks finished, while a
manual request (the button click) looks for a useful continuation of the current
task but may answer nothing when no grounded candidate exists. Both intents
must follow the session's user goal and constraints, with the latest user
instructions and topic changes taking precedence. They must avoid unrelated
tasks, repeating completed work and generic testing/review/refactoring without
an unresolved need. They must not guess facts or preferences only the user
knows; an assistant's optional offer alone is not a new user request. A
transcript without a usable user/assistant exchange returns `none` without a
model call. A manual request that still yields no draft shows a separate
4-second status card — "No suggestion right now" / 暂时没有合适的建议. A manual
`disabled` answer shows the disabled title and reason the same way.
A manual HTTP non-2xx (for example 404/405/413/500), invalid response, network
failure or browser timeout shows a separate ~4-second error status card naming
the condition (HTTP `{status}`, network unavailable, timed out, or invalid
response) and keeps the button re-clickable; true component aborts (session/draft
change/unmount) and all automatic failures stay silent. Typing, a new turn, a
session switch, Escape or unmount clears the notice; expiry closes it without
revealing hover settings.

Privacy: selected excerpts from this session, including initial/latest user
messages and the latest assistant reply even when outside `window_size`, plus
recent dialogue (and, for manual requests only, up to 12 recent tool summaries)
within `transcript_max_chars`, are sent to the configured `provider`/`model` —
which may differ from the model running the session. Automatic prompts omit
tool-summary lines; even without them, transcript text is untrusted and prompt
injection remains a residual risk in `auto-mated` after the first-use
confirmation. Output is one-line/length sanitized but becomes a submitted user
message in `auto-mated`.

The old top-level `copilot.enabled`, `copilot.rules` and `copilot.llm` turn-end
decision modes were removed. They are ignored with one warning per key; use
`copilot.draft` instead. Built-in function auto-continuation is unchanged and
independent of `copilot`.

### DSH web UI localization

`rolebox.suggest` and `rolebox.tools` are localized en+zh; `rolebox.dock` covers
the composer role chip, the Rolebox settings/roles page and the Logs conversation
view (en+zh, with per-key English fallback for other languages). Known
limitations in this release: the Rolebox monitor conversation view remains
English-only (its dynamic verdict/vocabulary helpers are not yet localized), and
navigation labels registered by the shell (`Rolebox`, `Logs`) are literal
English. Configure and expect English copy in the monitor view. Locale
dictionaries are bundled in the browser client; refreshing the web bundle picks
up changes without a host restart for locale selection.

## Codex session and worker runtime

The six Codex session tools browse native threads through app-server, with
workspace filtering and paginated turns/items. `session_diff` shows recorded file
patches. `session_fork` requires host sandbox metadata and a completed turn boundary:
use a turn ID or that turn's final message ID, never a message in the middle of a
turn. With a completed turn/final-message fork point the `thread/fork` request
carries `excludeTurns: false` and `lastTurnId` (copying turns up to the fork
point); without a `message_id` it carries `excludeTurns: true` and omits
`lastTurnId` (turn-less fork). This request shape was inferred from the external
Codex protocol description and has not been verified against a live Codex
app-server/schema in this environment. As with `thread/start`, a `thread/fork`
response must report exactly one environment whose `environmentId` equals the
controlled executor; a missing or mismatched environment closes the connection
and refuses the fork with no local fallback. Live todos and execution state require
events from an app-server this adapter owns; another process's thread may report
`notLoaded` here and remains unknown. Token/cost telemetry is not supplied by
this adapter.

Fatal transport failure rejects pending calls and terminates the app-server process
tree. MCP close, `SIGINT` and `SIGTERM` also clean up managed descendants. Local
close does not establish a native turn outcome. External connection loss also
leaves execution state `unknown` (no completed, interrupted or failed turn event
is invented), but the Codex graph host records a failed control decision for an
in-flight graph worker attempt so it does not hang; a wait whose deadline already
fired does not record an extra failure. The adapter does not automatically restart
the transport or retry a worker.

Each adapter bounds execution connections (at most 16 by default, `maxConnections`
programmatic override). Worker creation, forks, tool inventory checks, and running
turns keep the connection busy. Idle connections close after 60 seconds
(`connectionIdleMs` override). At the connection cap, a new execution connection
requires an idle connection to evict. Replacing or removing a launch authority
releases its connections as soon as they are idle.
History for released managed threads falls back to the reader connection, while
new prompts on a released connection are refused; managed-thread state can be
evicted at the thread cap after preserving a lightweight summary. An MCP stdio
input line is capped at 16 MiB by default (`maxMessageBytes` programmatic
override): an oversized line returns JSON-RPC `-32600` and stops reading further
input. Explicit `arguments: null` yields an isError tool result (omitted
`arguments` means `{}`), output respects write backpressure under a bounded queue,
and after `close()` new input lines are ignored while in-flight responses can
still flush.

Per-call `_meta.threadId` supplies thread identity; `_meta.sessionId` may be shared
by forks and is not a worker identity. Legacy connection identity remains usable
for standalone tools but cannot execute graph tools. Native role attribution reads
the thread's `agentRole`; attributed roles narrow rolebox tool calls. Global
browser/desktop gates still control registration, and OS permissions still apply.

Codex graph declarations report `parent_notification.available`. A verified shared
app-server connection lets the parent end its turn; graph completion or attention
then delivers tool output to that host and starts a new parent turn if idle.
The durable outbox retries unavailable delivery with the same notification ID.
Delivery never starts another app-server or cold-resumes an external UI thread.
Missing or unowned shared connections report unavailable rather than promising a
wake-up. `ROLEBOX_CODEX_PARENT_SOCKET` selects an absolute socket path, defaults to
discovery under the Codex home, and accepts `off` to disable this channel.

As a fallback, Codex's `graph_wait` holds the current tool call until its selected
run completes, stops or needs attention. Use it instead of polling status when the
parent notification channel is unavailable.
It returns a committed snapshot and accepted output; only `status: "complete"`
permits dependent work. Timeout defaults to 540000 ms; renew a timed-out wait with
its returned graph/run IDs. Cancelling a wait or closing the MCP connection releases
the wait without issuing graph control. It cannot wake an ended UI turn. See
[Codex orchestration](orchestration.md#codex-execution) for fields and limits.

The MCP `ask()` callback remains unavailable for standalone tools. Managed graph
workers reject fresh interactive approval/input requests and use native task tools
inside the inherited sandbox. Their outer-process dynamic face contains only
outcome submission and allowed scoped resource reads. They do not receive
`hashline_edit`, interactive terminal, desktop or browser tools through that face.
Cancellation during a pending turn start is queued until the turn ID arrives;
`requested` is distinct from Codex's interrupted confirmation. A positive node
`timeout_ms` includes launch time, records timeout control for the exact attempt and
requests interruption. Zero disables the watchdog, and expiry never retries work.
See [Orchestration](orchestration.md#codex-execution) for graph result collection,
cancellation and restart behavior.

## Notifications

Set `ROLEBOX_NOTIFICATIONS_CONFIG` to a YAML file containing the notification
block directly, without a `notifications:` wrapper:

```yaml
enabled: true
mainSessionOnly: true
idleDelayMs: 1500
channels:
  - kind: system_toast
    enabled: true
events:
  approval_pending:
    enabled: true
  idle:
    enabled: false
quietHours:
  enabled: true
  timezone: Asia/Shanghai
  ranges:
    - start: "23:00"
      end: "08:00"
throttle:
  windowMs: 3000
  maxPerWindow: 3
```

Global defaults enable notifications but supply no channels. Channel kinds are
`system_toast`, `sound` (`soundPath`), `custom_command` (`command`, optional
`passAsStdin`, `env`), `webhook` (`url`, optional `headers`, `timeoutMs`), `file`
(`path`) and `log` (optional `level`). Keep URLs/headers with credentials in
environment placeholders such as `{env:NOTIFICATION_URL}`. Configure external
delivery only within the user's requested scope.

Events include `idle`, `question`, `permission`, `error`, `dispatch_complete`,
`dispatch_progress`, `loop_complete`, `approval_pending`, `session_deleted` and
custom names. Per-event settings include `enabled`, `channels`, `titleTemplate`,
`messageTemplate`, `throttle` and `quietHoursOverride`; an event's `channels`
replace the global channel list only for that event and are cached separately
from other events. Per-event throttle windows/maxima are evaluated independently
of the top-level window (the top-level prune never shortens them).
`questionToolNames` customizes detection. Quiet-hours ranges evaluate in the
configured timezone; `days` names the day the range starts (a 22:00–07:00
Monday range includes Tuesday morning), and `nextActiveTime` returns the
timezone-aware end. Full-day (`start == end`) ranges are quiet all day and end
at the next same-time boundary.
Custom-command and webhook logs keep only the executable/URL without arguments,
userinfo, query or fragment; toast failure logs contain the sender error code.
`ROLEBOX_NOTIFICATIONS_ENABLED=false` or `0` disables the global configuration.
Notification startup probes only commands supported by the current platform
(`terminal-notifier`, `osascript`, `afplay` on macOS; `notify-send`, `paplay`,
`aplay` on Linux; `powershell` on Windows), and a normally absent command is
logged at debug level rather than as a warning.

A role file declares the same schema under a `notifications:` wrapper in
`role.yaml`; the loader validates and normalizes it with the same defaults and
warnings as the global file, and a non-object block is warned about and
ignored. Role notification configuration replaces scalar defaults and the
channel list, merging events by key on top of the global configuration. Role
notifications are wired on OpenCode v2 and Pi; DSH, Codex and
Antigravity do not install the notification service. On Pi, prompts delivered
to the top-level interactive session are checked against the tracked current
session id: a different target (or an unknown current session) is refused with
a warning and a `session.error` when a bridge is present instead of being
injected into the wrong session; external per-message model overrides are
refused as unsupported, and an explicit `agent` must match the interactive
session's active role (base-agent or unknown role refuses). Matching sessions
and callers that omit agent/model keep the existing delivery path, managed
child/team-member sessions bypass the interactive checks, and a host without a
tracker retains the legacy fallback.

## Dispatch checkpoints

Dispatch checkpoints (`FileSystemCheckpointStore`,
`.rolebox/state/checkpoints/{task_id}.json`) have no automatic writer in the
current dispatch lifecycle: `task_retry` does not inject a checkpoint resume
context, and `rolebox checkpoint list|clean` plus monitor snapshots operate on
checkpoint files written explicitly through the exported programmatic API (or
externally seeded files). `checkpoint list --task <id>` (`-t`) filters to one
task ID; `checkpoint clean --all` (`-a`) removes every `.json` checkpoint file. Dispatch error/timeout/completion cleanup still deletes
or prunes a task's checkpoint files when they exist. Checkpoint saves serialize
read-modify-write per checkpoint file across store instances and use a unique temp
path plus rename-over. Reads validate each entry at runtime and drop invalid
entries with a warning; a structurally corrupt JSON file is quarantined as
`<taskId>.json.corrupt-<timestamp>` on save instead of being overwritten,
a non-ENOENT read error during save propagates instead of resetting the file, and
one failed file does not abort `cleanupExpired`/`cleanupCheckpoints` for the rest.
`rolebox checkpoint clean` delegates listing, expiry evaluation, rewrites and
deletion to `FileSystemCheckpointStore`; expiry uses the global 24-hour
`DEFAULT_CHECKPOINT_TTL_MS` (per-entry `ttl_ms` is not consulted), and
"Found"/"Removed" counts reflect the entries actually removed. `--dry-run`
previews both expired and `--all` cleanup without changing checkpoint files.
Both expired-only and `--all` cleanup prompt on a TTY and require `--yes`
(`-y`) on non-interactive stdin; a non-TTY destructive run without `--yes`
prints one sanitized `Error: ...` line and exits 1 unless it is in a preview
mode (`--dry-run`; `memory clean` previews by default without `--yes`).
`checkpoint list --json` returns `{ directoryExists, checkpoints }` with camelCase
row fields (`taskId`, `checkpointId`, `phase`, `completed`, `remaining`,
`createdAt`, `ttlMs`), and `checkpoint clean --json` returns mode/dryRun and the
store's scan/removal counts; destructive `--json` runs require `--yes` unless
`--dry-run` is given. `logs --json` writes one raw record per line (NDJSON) and
keeps notes on stderr. `logs files --json` emits one document with source/files/
counts/bytes (a missing or empty source still yields the document with empty
counts, and the "no log directory/file/files" line and hint go to stderr), while
`logs prune --json` emits source/dryRun/removed/freedBytes/kept/activeFiles and
optional gates (requiring `--yes` unless `--dry-run`). `--log-dir <path>` and
`--log-file <path>` choose an explicit directory or single file (and its rotated
copies) for all three commands, override `ROLEBOX_LOG_FILE`, and cannot be
combined (usage error); a single-file source reports `source.kind: "file"` and
prune only considers that file's rotated siblings.
Interactive mutations for `logs prune`, `memory delete`, `uninstall`,
`registry remove` and `registry cache clear` follow the same prompt-unless-`--yes`
rule and the same non-TTY failure presentation (`--json` invocations are
non-interactive and need `--yes` unless previewing; `uninstall --json` also
requires an explicit role); `memory clean` mutates only with `--yes`. Periodic
checkpoint GC uses the 24-hour checkpoint TTL rather than the task-record TTL
and follows workspace directory changes. Task state, metrics, progress and
result-sidecar files use unique-temp atomic replacement with temporary cleanup
on failure (including Windows replace fallback), and orphan sidecar garbage
collection also removes stale `.tmp` files. Debounced dispatch-state writes
keep dirty state and retry with exponential backoff on failure; dirty state
clears only after a successful save, and flush/dispose failures are logged or
surfaced rather than silently dropping state.

## Extensions

The extension registry supports custom conditions, graph topologies, recovery
strategies/patterns, notification channels and observe events. It is additive;
module failures are logged and skipped. Extension modules are re-imported after
hot reload, and unloading the registry removes the registrations it added
(conditions, observe handlers, channel factories, recovery strategy names and
engine strategies/patterns). A `recovery_patterns` module is validated
at load: a category outside the built-in vocabulary or a non-callable `match`
export is skipped with a warning, and a malformed match result is treated as no
match with one warning per pattern. A role `role.yaml` declares `extensions:`
directly: each scope (`conditions`, `recovery_strategies`, `recovery_patterns`,
`notification_channels`, `notification_events`, `observe_events`) is a list of
entries with a non-empty `name` (`kind` for `notification_channels`), a
`module` path relative to the role directory or absolute, and scope-specific
optional fields (`description`, `categories` for recovery strategies,
`category` for recovery patterns). The loader warns about and skips malformed
entries or unknown scopes without dropping the role or its valid entries. Role
extensions are loaded by the PluginCore extension service in the OpenCode
plugin; Antigravity, Codex, DSH and the Pi lightweight stack do not compose
that service.

## LSP

OpenCode, Pi and DSH expose the same 32 `lsp_*` tools. The Codex and Antigravity integrations do
not expose this family. Rolebox selects the server by file extension and starts
it on the first file operation; the server reads the workspace's project
configuration. Servers are not installed automatically. Put the relevant
executable on the host process's `PATH`:

| Languages | Executable |
| --- | --- |
| TypeScript / JavaScript | `typescript-language-server` |
| Python | `pyright-langserver` |
| Go | `gopls` |
| Rust | `rust-analyzer` |
| C / C++ | `clangd` |
| Java | `jdtls` |
| Ruby | `solargraph` |
| Shell | `bash-language-server` |
| Lua | `lua-language-server` |
| Kotlin | `kotlin-lsp` |

There is no general `lsp:` block in `role.yaml`. Install/configure the server
through its own supported mechanisms, then restart the host if its environment
was changed. TypeScript/JavaScript also needs a TypeScript installation that
`typescript-language-server` can resolve.

Language-server subprocesses do not inherit the full host environment. Rolebox
forwards only an allowlist: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`,
`TMP`, `TEMP`, locale (`LANG`, `LANGUAGE`, `LC_ALL`, `LC_CTYPE`, `LC_MESSAGES`,
`LC_NUMERIC`, `LC_TIME`, `LC_COLLATE`, `LC_MONETARY`, `TZ`), Windows basics
(`SystemRoot`, `SystemDrive`, `windir`, `COMSPEC`, `PATHEXT`, `APPDATA`,
`LOCALAPPDATA`, `USERPROFILE`, `HOMEDRIVE`, `HOMEPATH`), and documented non-secret
toolchain variables (`JAVA_HOME`, `JDK_HOME`, `GOROOT`, `GOPATH`, `GOMODCACHE`,
`GOCACHE`, `GOFLAGS`, `GOTOOLCHAIN`, `CARGO_HOME`, `RUSTUP_HOME`,
`RUSTUP_TOOLCHAIN`, `RUSTFLAGS`, `VIRTUAL_ENV`, `CONDA_PREFIX`, `PYENV_ROOT`,
`PYTHONPATH`, `NODE_PATH`, `NODE_ENV`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`,
`XDG_CACHE_HOME`, `XDG_STATE_HOME`). API keys, tokens, secrets and other host
variables are never passed to language servers. Auto-detection reports a language
only when its executable is available and its project marker file exists in the
target workspace directory (`tsconfig.json`/`package.json` for TypeScript;
`pyproject.toml`/`setup.py`/`requirements.txt` for Python; `go.mod` for Go;
`Cargo.toml` for Rust; `compile_commands.json`/`CMakeLists.txt` for C/C++;
`pom.xml`/`build.gradle`/`build.gradle.kts` for Java; `Gemfile` for Ruby;
`.luarc.json` for Lua; `build.gradle.kts`/`build.gradle`/`settings.gradle.kts`
for Kotlin); the process working directory is not scanned as a fallback. Shell
(`bash-language-server`) has no file patterns and is detected from the
executable alone. Open LSP documents are bounded to the 32 most recently
used documents and 4 MiB of UTF-8 content; least-recently-used documents receive
`textDocument/didClose`, trigger `forgetDocument`, and drop cached diagnostics,
while the current operation's document stays synchronized for edit/format
baselines. A single document is also bounded by the 4 MiB UTF-8 budget: an
oversized file is rejected at the `stat` check before any `didOpen`/`didChange`
and is not retained, while updating an open document to oversized content keeps
the previous snapshot and version and returns a structured error. Synchronization
for one URI is serialized, and closing a document (`close`/`closeAll`)
invalidates pending syncs so a late server startup cannot reopen it after
`didClose`.

On DSH the family is enabled by default. `enabledNamespaces: ["lsp"]` registers
only LSP tools; `["*", "!lsp"]` excludes them. Exact names such as `lsp_hover`
also work. This is the normal plugin namespace filter, not an LSP-specific
setting. A host-owned name uses the usual `rb_` collision fallback (for example
`rb_lsp_hover`); use the names actually discovered in the session. Restart DSH
after changing the plugin's registration settings.

DSH keeps separate language-server processes, open documents and diagnostic
caches per session workspace. The host working-directory service takes
precedence, then the latest `working-directory/change` event, then the session
header's `cwd`; calls without session workspace metadata fall back to the
process working directory. Sessions in the same workspace share its servers.
The service tracks sessions that have used LSP. Changing one of those sessions'
workspaces transfers its reference; `session/disposed` releases it. When the last
such session leaves a workspace, it is retired immediately, even if no further
tool is called. Accepted calls finish on that generation before its documents,
diagnostic state and child processes are closed. Other sessions using the same
workspace keep their shared servers. Calls without a known session retain a
workspace only while their calls are in flight. Plugin unload releases all
remaining workspaces and waits for their cleanup.

Cleanup drains accepted calls first; ordinary LSP requests can each take up to
30 seconds to time out. The shutdown request has a separate two-second deadline,
followed by SIGTERM and, if the process remains alive for another two seconds,
SIGKILL with a short bounded wait for its exit event. This bounds shutdown
negotiation, not the total time spent draining a tool that performs several
requests. Failed or timed-out initialization also
awaits this termination sequence before another start can use that language.
Three consecutive startup failures require `lsp_restart_server`; a successful
initialization resets the failure count, so healthy restarts do not accumulate
past crashes. In-flight requests are cancelled when their server shuts down.

Start with `lsp_servers` to inspect discovery without launching a process, then
call `lsp_hover` or `lsp_diagnostics` with an absolute project file path. For
example, `lsp_hover` accepts:

```json
{"filePath":"/path/to/project/src/index.ts","line":0,"character":0}
```

Positions are zero-based UTF-16 line/character offsets. Document synchronization,
requests and diagnostic caches use the same canonical file URI, including
Windows drives, UNC paths and reserved filename characters. Equivalent file URI
encodings returned by a server are normalized before diagnostics are cached.
Position conversion clamps out-of-range lines/characters and handles the empty
final line after a trailing newline, CRLF endings and multi-byte characters
consistently.

File diagnostics use pull diagnostics when advertised, otherwise they wait for
the server's publication after synchronization. The initial read has a five-second
budget. A missing result is reported as unavailable, without claiming the file
is clean. For the same document version, another wait is suppressed for 30 seconds;
a publication is visible immediately, and an edit, restart or cooldown expiry
allows a new attempt. Quickfix tools wait for current diagnostics before building
their context; if diagnostics remain unavailable, the context is explicitly empty.
Closing a document removes its cached diagnostics and ignores late publications.
Without `filePath`,
`lsp_diagnostics` reads the workspace's cached diagnostics. `lsp_workspace_symbols`
queries every already-started server in that workspace that advertises
`workspace/symbol`, concurrently, and aggregates the results; per-server
failures or timeouts are listed under `### Server failures`. If every supporting
server fails it returns an error with details rather than reporting no results;
a plain no-results message means all supporting servers succeeded with no
matches. `lsp_restart_server` accepts a detected `languageId`, any language in
the built-in server registry (such as `typescript`), or a server the manager
already tracks (including one started from a file extension outside
auto-detection); the next file call reopens its document in the replacement
process.

Individual operations depend on the server's advertised capabilities. An
unsupported operation reports that limitation. Capabilities are negotiated at
initialization; dynamic capability registration is not implemented or advertised.
Rename, formatting and execute-code-action tools can write files only inside
the workspace: non-`file:` or outside-workspace edit URIs are refused, writes
use the atomic replace path under path locks, and a file changed while the
server was computing edits is not overwritten. `lsp_rename` applies text edits
from `changes` or `documentChanges` (`documentChanges` is authoritative when
both are present), reports the files it modified, and refuses file resource
operations or malformed edits without writing. Both `lsp_execute_code_action`
and `lsp_rename` reject `create`/`rename`/`delete` file resource operations as a
whole and validate a numeric `textDocument.version` against the synchronized
document version (a mismatch or unopened document is refused; `version: null`
is unversioned and a malformed version is rejected). Reversed ranges or
overlapping text edits are refused with a structured error before any file is
written, and edit offsets are computed once from the original content. Use host
logs for discovery, startup and protocol failures.

DSH graph workers can use registered LSP tools allowed by the node role, including the file-writing
`lsp_format_document`, `lsp_format_range`, `lsp_execute_code_action` and `lsp_rename` tools.
There is no additional default LSP write gate. Set these entries in the node
role's `tools` map to exclude them:

```yaml
tools:
  lsp_format_document: false
  lsp_format_range: false
  lsp_execute_code_action: false
  lsp_rename: false
```

These policies also match `rb_` collision aliases by their canonical names.
Node `tools` lists are legacy metadata and cannot grant a denied tool; native,
discovery and code presentation use the same worker permissions. On Pi, code
presentation's hidden-declaration view and `ctx.executeTool` broker preserve
the same worker grant, `tool_call` hook and permission decisions as native
calls.
