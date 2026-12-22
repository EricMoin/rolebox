# dsh (DeepSeek Harness) Plugin Contract

## Current 0.3.x compatibility

The runtime is verified against the installed `0.3.0-rc.4` packages (Cordis
`4.2.1`) and a built source checkout. The 0.2.x adapter branches are retained
for older hosts; the same extension points changed across lines, so the adapter
supports both APIs:

- DSH 0.3.x mounts the native tool registry with
  `@deepseek-ai/dsh-tool-registry-native` and selects it through
  `ctx.tools.setRoot`; the old scoped executor (`ctx.tools.setExecutor`,
  `@deepseek-ai/dsh-tool-executor-native`) is the 0.2.x branch. The registry
  path exposes the declaring agent's `getAll(parent)` catalog, filters the
  model's tool list before DSH captures the step, and enforces the compiled
  node role's task-tool grant at execution. `tools.execute` takes a captured
  `toolStep` (0.2.x used `toolSet`).
- DSH 0.3.x moves the session service to `@deepseek-ai/dsh-session-store` and
  creates/forks sessions through `ctx.sessionData`
  (`@deepseek-ai/dsh-session-data-persisted`) with
  `ctx.sessions.prepare(data, { mode: "create" })`, `data.flush()`,
  `ctx.sessions.enter(session)` and `ctx.sessions.announce(session)`. The
  SessionStore no longer exposes `create`/`fork`; rolebox uses the
  `sessionData` path when present and falls back to the 0.2.x `create`/`fork`
  methods otherwise. A created Session data handle closes when the host emits
  `session/disposed`.
- DSH 0.3.x `system-prompt/assemble` carries `{ session, scope, signal }` (and
  the agent loop still passes `agent`/`session` through `assembleContextFor`).
  Rolebox resolves the session from explicit `sessionID`/`sessionId`, then
  `session.id`, then `agent.id`.
- On DSH 0.3.x an undisclosed main-session tool call is refused by host step
  admission (`UNKNOWN_TOOL`) before `tools/pre-execute`; the model exposes a
  tool with `role_tools` (action `describe`) for the next step. The pre-0.3
  scoped-executor path keeps the automatic-disclosure notice.
- Published rc3 reads activation task options from `spec.request`; current
  source hosts read `spec.parent`, `spec.prompt` and the other task options
  directly. Graph and loop dispatch send the same composed task in both
  locations in a single activation call, retaining parent identity, role model,
  cancellation and caller-owned result delivery without retrying child creation.
- Recovery uses published rc3's `listChildren` or current source hosts'
  `listDescendants`, accepting only direct-child rows owned by the declaring
  parent. Nested descendants and diagnostic rows cannot establish an execution
  binding; missing, ambiguous or unreadable matches remain `unknown`.
- Published rc3 exposes `ctx.tools.presentAs("native")`; `0.2.2-rc.5` removes
  that presentation call, rejects the old tools-service `mode` option and takes
  complete tool batches through an executor plugin. Rolebox treats
  `presentAs` as optional, mounts no host executor itself, and invokes tools
  through the host's pipeline.
- Worker discovery and code subcalls use the host invocation pipeline, keeping
  the original agent, parent token, cancellation and step tool admission.
  Executor modules resolve through the host plugin loader.
  The Loader is accessed inside a `ctx.inject(["loader"], ...)` child so
  Cordis permits the loader's own service reads during plugin activation.
- Local `startActivation` children are `continuable`. Recovery correlates both
  `one-shot` and `continuable` catalog rows by the stable dispatch label;
  duplicate matches remain ambiguous.
- A worker published outside its async start scope recovers its startup role
  and tool grant from that descriptor label before its first prompt assembly.
- Rolebox's DSH entry runs `hooks.custom` through a role-scoped turn runtime
  (`hooks/turn-runtime.ts`) that subscribes directly to `agent/pre-step`,
  `tools/pre-execute`, `tools/post-execute` and `session/event`. It does not
  compose the shared hook pipeline or a DSH hook-provider adapter, so
  `system.transform`, `hooks.builtin` and `hooks.recovery` have no effect on
  DSH. The same runtime drives function activation/observations/gates. Prompts
  and context flow through `systemPrompt`, role tool policy through the DSH
  guards/discovery adapters, and memory recall/scout separately in the entry.

Run the deterministic SDK graph smoke against the installed packages:

```sh
node --import tsx scripts/graph-smoke/dsh.ts
```

To verify a built source checkout, set `DSH_SOURCE_DIR=/path/to/harness-checkout`
for the same command. It covers native, discovery and code tools, downstream
inputs, execution recovery, cancellation, retry, approval and process restart.
The earlier source contract below records its own historical baseline.

### Web agent presets

The rolebox entry mounts a child Cordis plugin with `inject: ["loader", "agentPresets"]`.
The parent still requires only `tools`, `sessions` and `subagents`. Hosts that
provide the two additional services can advertise **Rolebox Workbench** in the
new-conversation preset picker. The user's existing default stays in effect.

On a native DSH tool backend, both Standard and Workbench show `role_tools`
and the active role's initial tools in the main session. Rolebox graph nodes
get `graph_worker_tools`, their outcome tool and their own role's initial
tools. See [Tool discovery in Standard and Workbench](../skills/rolebox-config/references/roles.md#tool-discovery-in-standard-and-workbench).

The child enumerates `loader.entries()` for the enabled native agent-preset
declaration with `config.id === "standard"`. It reads the Loader's
`entry.disabled` getter, which evaluates `!!js` conditions. The derived
plugin list preserves profile overrides and defers child expressions until
mount. An enabled profile declaration with ID `rolebox-workbench` takes
precedence. A Cordis `internal/status` event triggers a fresh comparison when
`fiber.entry.options.name` identifies a native preset row.

`agentPresets.register(definition)` takes one argument. The registry reads
`baseUrl` from the calling Cordis context. Rolebox registers from Standard's
resolution base so relative imports resolve beside the declaring profile.
The registry returns an asynchronous, idempotent disposer. Rolebox calls it
when replacing or withdrawing its definition and on shutdown. The registry
retains a retired revision while live agents use it.

The registry reserves a preset ID before its plugins finish loading. A native
Workbench declaration can arrive during that interval, before rolebox receives
the disposer. Cordis routes the declaration's service read through
`internal/get(context, name, error, next)`. For this declaration's
`agentPresets.register` call, rolebox waits for its queued registration and
releases its own definition before forwarding the call to the registry returned
by `next()`. The native declaration therefore waits as part of its own startup
and retains its resolution base for relative plugins. Other declarations and
service reads proceed through Cordis as usual.
See the [configuration guide](../skills/rolebox-config/references/configuration.md)
for changes to the model-facing tools and guidance.

The source check in §9 covers the registry, Loader and Cordis service-read hook.
It passed on DSH `0.2.1-alpha.3`, `0.2.1-rc.3` and `0.2.3-alpha.2`.
The SDK graph smoke runs against the installed `0.3.0-rc.4` packages; earlier
releases were exercised on the `0.2.2-rc.5` line.
The runtime contract test uses the actual Web registry, native
preset declaration and Cordis Loader from a built public
[DeepSeek Harness checkout](https://github.com/deepseek-ai/deepseek-harness).
It starts Workbench before Standard, loads a relative plugin, keeps a conditional
plugin disabled, observes a profile update and verifies teardown. It also holds
a derived plugin mid-activation while the Config Editor and HMR recomposition
paths each apply a native Workbench declaration. Each first save must succeed,
load a relative plugin beside the nested profile, and keep its registration
after rolebox unloads. The checkout must have its dependencies installed
and its packages built. This test runs
locally without credentials or model calls.

```sh
DSH_SOURCE_DIR=/path/to/harness-source npm test -- tests/platform/adapters/dsh/workbench-host-contract.test.ts
```

The locked SDK has no Web preset registry. Without `DSH_SOURCE_DIR` the above
test is skipped. The ordinary Workbench lifecycle tests still exercise delayed
service activation with the installed Cordis runtime.

## Historical source baseline: 0.1.5-rc.1

> Contract gate for "Adapt rolebox to run as a `@deepseek-ai/dsh` cordis plugin".
> **The reference of record is the dsh SOURCE checkout**, not published npm
> tarballs: `/path/to/harness-checkout`, version **`0.1.5-rc.1`**
> (`package.json`). Every claim below is grounded in a source file under that
> checkout, and where noted, in executable behavior at runtime. Anything not
> verifiable from source is flagged `[UNVERIFIED]`.
>
> rolebox's own alignment: every `@deepseek-ai/dsh-*` devDependency is pinned to
> **`0.1.5-rc.1`** and `@deepseek-ai/cordis` to **`4.0.2`** (`package.json`).
> `@deepseek-ai/dsh-client-runtime` has been **removed** (zero references remain
> in the repo); its successor surfaces are `@deepseek-ai/dsh-client-ui-slots` and
> `@deepseek-ai/dsh-client-ui-settings`. See §6.
>
> Citation format: `source:<packages/.../src/file.ts>:<line>` (e.g.
> `source:packages/core/tools/src/schema.ts`) refers to a file in the source
> checkout, relative to its root. `live:` marks an executable runtime check
> performed against the installed `@deepseek-ai/dsh-*` packages (the
> `0.1.5-rc.1` line) — re-confirm it when the pinned version moves. Claims
> retained from the superseded published-`0.1.0-rc.6`-tarball verification are
> no longer carried in this document; that material is superseded and lives only
> in git history.
>
> The `0.1.0-rc.6` published-npm-tarball verification is **superseded** and has
> been removed from this document. The source checkout above is the sole
> reference of record.

---

## 0. Contract seams at a glance (source of record: dsh 0.1.5-rc.1)

The original 0.1.5-rc.1 contract grouped the following interfaces into six
families. The 0.2.x Web preset contract above adds an optional host interface.
Source paths in the table are relative to the historical checkout.

| Seam | Surface | Source of truth |
|---|---|---|
| 1. Tool registration | `ToolDefinition`, `ToolOutputDefinition`, `ToolSchema` | `packages/core/tools/src/index.ts`; `packages/core/tools/src/schema.ts`; `packages/core/tools/src/json-schema.ts`; `packages/core/tools/src/presentation.ts`; `ToolSchema` in `packages/llm/llm/src/types.ts` |
| 2. Skill provider | `SkillProvider` / `SkillCandidate` / `SkillDefinition`; rank constants | `packages/skill/skill/src/index.ts`; `packages/skill/skill-filesystem/src/index.ts` |
| 3. Subagent provider | `SubagentCapabilities`, `SubagentProvider`, `ResolvedSubagentStartRequest.descriptor`, `ContinuableCreateRequest` / `ContinuableCreateSpec`; `SubagentRuntime` | `packages/subagent/subagent/src/types.ts`; `packages/subagent/subagent/src/index.ts`; `packages/subagent/subagent/src/descriptor.ts` |
| 4. Session store / events | `SessionStore`, `Session`, `SessionEvent`, known-event catalog | `packages/core/session/src/index.ts`; `packages/core/session/src/types.ts`; `packages/core/session/src/known-event-types.ts` |
| 5. Cordis Config / StandardSchema | `Plugin.Base.Config` = `StandardSchemaV1` | `vendor/cordis/src/registry.ts`; `vendor/cordis/src/context.ts`; `vendor/cordis/src/service.ts` |
| 6. Bundle patch + client envelope/slots | `EntryOptions`; profile boot; slot contracts; client module registry | `vendor/loader/src/config/entry.ts`; `vendor/include/src/index.ts`; `packages/boot/app-boot/src/{profile.ts,index.ts}`; `packages/client/ui-conversation/src/client/contract/slots.ts`; `packages/client/ui-settings/src/client/contract/slots.ts`; `packages/client/modules/src/index.ts`; `packages/client/tsdown.client.ts` |

The read-only drift detector in §9 checks individual members and slot names
against the current checkout. Its count reflects those checks.

---

## 1. Executive summary for the implementer

- A dsh plugin is a **Cordis plugin**: a function `(ctx, config)`, a class
  `new (ctx, config)`, or an object `{ apply(ctx, config) }`, optionally with a
  `Config` schema, an `inject` dependency list, a `name`, and `provide`/`intercept`
  metadata. (`source:vendor/cordis/src/registry.ts`)
- The runtime `ctx` exposes services as properties. Relevant injected services for
  rolebox's adapters: **`ctx.tools`** (register tools), **`ctx.sessions`**
  (session lifecycle), **`ctx.agents`** (agent registry), **`ctx.subagents`**
  (subagent spawn seam), **`ctx.skills`** (skill registry, §4.6). All five
  services are `Service` subclasses mounted by loading the corresponding
  `@deepseek-ai/dsh-*` package as a plugin.
- Tools are registered via `ctx.tools.register(defineTool({...}))`. The `defineTool`
  contract requires a **typed value-schema DSL** for `parameters` and
  `output.schema` (NOT raw JSON Schema — see §3.3 for the raw-JSON-schema path),
  a mandatory `output.render(args, value)` returning `ContentBlock[]`, and an
  `execute(args, exec)` returning the canonical JSON value.
- The plugin is delivered to dsh as a **profile bundle**: an npm package whose
  `package.json` declares `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`
  and ships a `cordis.patch.yml` containing an entry list with an `insert:` block
  (`{id, name, config, disabled}` entries). Bundles are installed with
  `dsh plugin --profile <name> add <package>` which **forwards to pnpm** and then
  reconciles `dsh.profile.bundles`. (§5)
- **Migration status (§6): complete.** rolebox now pins every `@deepseek-ai/dsh-*`
  dependency at `0.1.5-rc.1` and `@deepseek-ai/cordis` at `4.0.2`;
  `@deepseek-ai/dsh-client-runtime` is removed (zero references remain). The
  superseded `0.1.0-rc.6` published-tarball installability verdict is no longer
  part of this contract — the source checkout is the reference of record.

---

## 2. Cordis plugin conventions (`@deepseek-ai/cordis`, vendored at `4.0.2`)

### 2.1 What the package exports

`source:vendor/cordis/src/index.ts` re-exports `context`, `events`, `fiber`,
`logger`, `registry`, `service`, `utils`. Live runtime export check:

```
live: import * as cordis from '@deepseek-ai/cordis'
live: Object.keys → Context, CordisError, DisposableList, EventsService, Fiber,
      Inject, Logger, LoggerService, RegistryService, Service, ValidationError,
      buildOuterStack, composeError, createCallable, defaultFormatters, isBailed,
      isConstructor, isObject, joinPrototype, resolveConfig, symbols, ...
live: default → undefined  (no default export; named exports only)
```

Key named exports: **`Context`** (class + interface), **`Service`** (abstract
base class), **`Inject`** (decorator + namespace), **`Fiber`**, **`Logger`**,
**`EventsService`**, **`RegistryService`**.
(`source:vendor/cordis/src/index.ts`,
`source:vendor/cordis/src/registry.ts`)

### 2.2 Plugin entrypoint shapes

`source:vendor/cordis/src/registry.ts`:

```ts
export type Plugin<T = any> =
  | Plugin.Function<T> | Plugin.Constructor<T> | Plugin.Object<T>;

export namespace Plugin {
  interface Base<T = any> {
    name?: string;                       // fiber diagnostics + logger name
    Config?: StandardSchemaV1<any, T>;   // config validator (see §2.4)
    inject?: Inject;                     // required services; plugin waits for them
    provide?: string | string[];
    intercept?: Dict<boolean>;
  }
  interface Function<T> extends Base<T> { (ctx: Context, config: T): any; }
  interface Constructor<T> extends Base<T> { new (ctx: Context, config: T): any; }
  interface Object<T> extends Base<T> { apply(ctx: Context, config: T): any; }
}
```

Live-verified all three shapes run: function plugin `(ctx, config)`, class
plugin `new (ctx, config)`, object plugin `{ apply(ctx, config) }` —
`live: ctx.plugin(fn, {..}); ctx.plugin(Cls, {..}); ctx.plugin({apply}, {..})`.

### 2.3 Loading plugins: `ctx.plugin()` and `ctx.inject()`

`source:vendor/cordis/src/registry.ts` (module augmentation on `Context`):

```ts
ctx.plugin<P extends Plugin>(plugin: P, ...args): Fiber & PromiseLike<Fiber>;
ctx.inject(deps: Inject, callback: Plugin.Function<void>): Fiber & PromiseLike<Fiber>;
```

- `ctx.plugin(plugin, config)` validates `config` against `plugin.Config`, starts a
  fiber, returns a `Fiber` that is awaitable. `live: await ctx.plugin(fn, {name:'test'})`
  ran the body with defaults applied.
- `ctx.inject(['svc'], cb)` is shorthand for `ctx.plugin({ inject, apply: cb })`.
- Config validation is live-verified: a schemastery `z.object` schema applied
  defaults (`retries: 3`) and rejected an invalid value
  (`live: invalid config rejected: $.name expected string but got 42 (at name)`).

### 2.4 Config schemas: the schemastery fork

The `Config` field type is `StandardSchemaV1<any, T>` (the standard-schema
interface, `source:vendor/cordis/src/registry.ts`). The dsh packages use the
**`@deepseek-ai/schemastery` fork** (a republish of
[shigma/schemastery](https://github.com/shigma/schemastery)) as their schema
DSL. Verified from the vendored source:

- `@deepseek-ai/schemastery` default-exports a callable `Schema` function.
  (`source:vendor/schemastery/src/index.ts` — `export default Schema`)
- Factory methods: `string()`, `number()`, `natural()`, `percent()`, `boolean()`,
  `date()`, `regExp()`, `array(inner)`, `dict(inner, sKey?)`, `tuple([...])`,
  `object({...})`, `union([...])`, `intersect([...])`, `transform(inner, cb)`,
  `lazy(cb)`, `const(v)`, `from(v)`, `is(ctor)`, `any()`, `never()`, `extend(type, resolve)`.
  (`source:vendor/schemastery/src/index.ts`)
- Instance chainables: `required()`, `default(v)`, `description()`, `comment()`,
  `pattern(re)`, `min/max/step`, `hidden()`, `disabled()`, `role()`, `link()`,
  `set()`, `push()`, `i18n()`, `extra()`. (`source:vendor/schemastery/src/index.ts`)
- Schemas implement `'~standard'` (StandardSchemaV1). Verified:
  `live: obj['~standard'] → yes`, and a `z.object({...})` schema worked directly as
  a Cordis plugin `Config` (defaults applied + validation error surfaced, §2.3).
- The fork is a **fork of upstream schemastery** (`README.md` "Type Driven Schema
  Validator"), published under the `@deepseek-ai` scope.

Usage pattern in dsh-tools: `ToolRuntime.Config` is declared as `static Config: z<Config>`
(`source:packages/core/tools/src/index.ts`) where `z` is the schemastery default
import (`source:packages/core/tools/src/index.ts` —
`import z from '@deepseek-ai/schemastery'`).

### 2.5 `Context` API

`source:vendor/cordis/src/context.ts`:

- `Context` is a **proxy**: property reads resolve services (`ctx.tools`,
  `ctx.sessions`, ...); `extend(meta)`, `isolate(name, label?)`, `intercept(name, config)`
  create scoped child contexts.
- Built-in services on every context: `ctx.events` (event bus), `ctx.logger`
  (logger factory), `ctx.reflect` (service resolver/proxy backing), `ctx.registry`
  (plugin registry). (`source:vendor/cordis/src/context.ts`)
- `ctx.root` — the root context; `ctx.baseUrl` — base URL for relative module
  specifiers (set by the loader to the config directory, §5.4).
- Live-verified: `new Context()` boots with `root, baseUrl, fiber, reflect,
  registry, events, logger` present.

### 2.6 `Service` base class

`source:vendor/cordis/src/service.ts`:

```ts
export abstract class Service<out T = never> {
  protected ctx: Context;
  name: string;
  constructor(ctx: Context, name: string);   // registers this as ctx[name]
  static readonly init / check / config / invoke / extend / tracker / resolveConfig: unique symbol;
}
```

- Subclass constructor `super(ctx, name)` registers the instance as `ctx[name]`,
  auto-removed when the owning fiber unloads. All dsh services follow this:
  `ToolRuntime`, `SessionStore`, `AgentRegistry`, `SubagentRuntime`, `SkillRegistry`
  all `extends Service` with `static inject` (dependency services) and
  `static Config` (config schema).

---

## 3. Tool registry: `ctx.tools` (`@deepseek-ai/dsh-tools`, source)

### 3.1 Service mounting and interface

- Mounted by loading the package default export as a plugin:
  `await ctx.plugin(dshTools)`. The default export IS the `ToolRuntime` class
  (`source:packages/core/tools/src/index.ts` — `export default ToolRuntime`).
- `static inject = ['systemPrompt']` — **`ctx.tools` only mounts after a
  `systemPrompt` service exists** (`source:packages/core/tools/src/index.ts`).
  Live-verified: `ctx.plugin(dshTools)` alone leaves `ctx.tools` undefined;
  after mounting a stub `systemPrompt` service, `ctx.tools` is a `ToolRuntime`.
  In a full dsh profile this dependency is satisfied by the `@deepseek-ai/dsh-system-prompt`
  bundle row (see §5.5 example, `id: system-prompt`).
- Public API (`source:packages/core/tools/src/index.ts`):
  - `register(definition: ToolDefinition): () => void` — global or scope-local
    registration; returns the disposer.
  - `restrict(filter: ToolRestriction): () => void` — per-scope allow/deny mask.
  - `guard(guard: ToolGuard): () => void` — monotonic deny-after-pre-execute gate.
  - `get(name, scope?): ToolDefinition | undefined` — resolve as one scope sees it.
  - `schemas(scope?): ToolSchema[]` — model-facing schema projection (whitelists
    name/description/parameters only).
  - `execute(args, exec): Promise<unknown>` — dispatch a call through the full
    pipeline (the class-level execution method; see `ToolDefinition.execute`).
  - `presentAs(mode: ToolPresentationMode): () => void` — per-scope presentation
    mode (`'native' | 'ptc' | 'both'`).
  - Config: `mode?: ToolPresentationMode` (default `native`), `maxParallelSubCalls?: number`
    (default 10). (`source:packages/core/tools/src/index.ts`)

Live round-trip (stub systemPrompt):

```
live: ctx.tools.register(defineTool({name:'echo_test', ...}))
live: ctx.tools.get('echo_test') → ToolDefinition (present)
live: ctx.tools.schemas() → [{name:'echo_test', description, parameters}]  (name/description/parameters only)
live: ctx.tools.execute({callId, name, arguments:{text:'hi'}, signal}) → {isError:false, value:{echoed:'hi'}}
live: ctx.tools.execute({... arguments:{text:42}}) → {isError:true, error.message:'invalid arguments: "text" must be a string'}
live: disposer() → ctx.tools.get('echo_test') → undefined
```

### 3.2 `defineTool` signature and parameter schema DSL

`source:packages/core/tools/src/schema.ts`:

```ts
export function defineTool<
  const S extends ParameterSchemaSpec,
  const O extends ValueSchemaSpec
>(options: DefineToolOptions<S, O>): ToolDefinition;
```

`DefineToolOptions` (`source:packages/core/tools/src/schema.ts`):

```ts
{
  name: string;                       // unique tool name
  description: string;                // model-facing
  parameters: S;                      // ParameterSchemaSpec — per-property map
  output: {
    schema: O;                        // ValueSchemaSpec — canonical output
    render(args: InferArgs<S>, value: InferValue<O>): ContentBlock[];
    presentationMeta?(args, value): JsonValue;
  };
  timeoutMs?: number;                 // cooperative budget; never model-visible
  isConcurrencySafe?(args): boolean;
  execute(args: InferArgs<S>, exec: ToolRunContext): Promise<InferValue<O>>;
  finalizeContent?(exec, result): ContentBlock[] | undefined;
  presentCall?(args): ToolCallView | undefined;
  presentResult?(args, result): ToolResultView | undefined;
}
```

**Parameter schema DSL** (`source:packages/core/tools/src/schema.ts`): the
parameters object is an implicit open object root; each property is a
`ValueSchemaSpec` (one of
`type: 'string' | 'number' | 'integer' | 'boolean' | 'null' | 'array' | 'object' | 'json' | oneOf`)
plus optional `required: true`, `description`, `title`, `default`, `examples`,
`enum`, `const`, `items`, `additionalProperties`. Requiredness is per-property
(`required: true`), never a top-level `required` array.

- `ParameterPropertySpec = ValueSchemaSpec & { required?: true }` (`source:packages/core/tools/src/schema.ts`)
- `ParameterSchemaSpec = { [key: string]: ParameterPropertySpec }` (`source:packages/core/tools/src/schema.ts`)
- Value schemas compile to raw JSON Schema via `valueSchemaSpecToJsonSchema` /
  `parameterSchemaSpecToJsonSchema` (`source:packages/core/tools/src/schema.ts`);
  args are validated with `validateArgs(spec, args): string[]`
  (`source:packages/core/tools/src/schema.ts`).

**Live-verified DSL boundary**: passing a raw JSON-Schema `required` array inside
`output.schema` throws
`JsonSchemaError: unsupported JSON schema: schema.required is not supported by the value schema DSL`
— i.e. the DSL rejects raw JSON Schema keywords; use the DSL types or the explicit
raw-schema functions in §3.3.

### 3.3 Raw JSON-schema tool support

`source:packages/core/tools/src/json-schema.ts` — an **enforced JSON Schema subset**:

```ts
interface JsonSchemaNode {              // json-schema.ts:31-58
  type?: 'object'|'array'|'string'|'number'|'integer'|'boolean'|'null';
  oneOf?: JsonSchemaNode[];             // exact-one; ≥2 branches
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];                  // each must appear in properties
  additionalProperties?: boolean;
  items?: JsonSchemaNode;
  enum?: JsonSchemaScalar[];            // string|number|boolean|null
  const?: JsonSchemaScalar;
  description? / title? / default? / examples?: ...  // annotations, non-validating
}
```

- `assertSupportedJsonSchema(schema)` — accepts the subset, annotation-only
  schema = unconstrained JSON. (`source:packages/core/tools/src/json-schema.ts`)
- `assertObjectJsonSchema(schema)` — subset + object root (used by subagent
  `outputSchema`, §4.3). (`source:packages/core/tools/src/json-schema.ts`)
- `validateJsonSchemaValue(schema, value, path?)` — path-qualified violations.
  (`source:packages/core/tools/src/json-schema.ts`)
- The subset is enforced: unsupported/misplaced keywords **reject** rather than
  pass through (`source:packages/core/tools/src/json-schema.ts`).
- Tool *output* declaration always uses the value-schema DSL (`output.schema: O`);
  the raw JSON-schema path is for **external inputs** (e.g.
  `SubagentStartRequest.outputSchema`), validated through `assertObjectJsonSchema`.

### 3.4 `output.render` contract

- `ToolOutputDefinition` (`source:packages/core/tools/src/index.ts`):
  `{ schema: JsonSchemaNode; render(args, value): ContentBlock[]; presentationMeta?(args, value): JsonValue }`
  — "Pure projection from validated arguments and value to Native/model content."
- `ToolDefinition.output` is **mandatory** (`source:packages/core/tools/src/index.ts`).
  `execute` must return a JSON value matching `output.schema`; violations throw
  `ToolOutputError` (`source:packages/core/tools/src/index.ts`).
- `ContentBlock` comes from `@deepseek-ai/dsh-llm`
  (`source:packages/core/tools/src/index.ts` re-exports;
  `source:packages/llm/llm/src/message.ts` +
  `source:packages/llm/llm/src/types.ts`):
  `{type:'text', text}`, `{type:'reasoning', text}`,
  `{type:'image', attachment}`, `{type:'tool-call', id, name, arguments}`,
  `{type:'tool-result', toolCallId, content, isError?}` — merge-extensible
  `ContentBlockMap`.
- Result contract (`ToolExecutionResult`, `source:packages/core/tools/src/index.ts`):
  success `{isError:false, value: JsonValue, content: ContentBlock[], meta?, additionalContexts?, concludesTurn?}`;
  failure `{isError:true, error: {message, info?: {name, code}}, content, meta?, additionalContexts?}`.
- Failure codes: `TOOL_ABORTED = 'ABORTED'` (body invoked then cancelled) and
  `TOOL_ABORTED_BEFORE_DISPATCH` (cancelled before body started)
  (`source:packages/core/tools/src/index.ts`). Live-verified both paths (§3.5).
- Presentation intents (`source:packages/core/tools/src/presentation.ts`):
  `ToolCallView` = `generic | terminal | diff` cards; `ToolResultView` = adds
  `search | read | web` cards. Pure, replayable, side-effect-free.

### 3.5 `exec.signal` / `exec.agent` / `exec.token` semantics

`ToolRunContext` (`source:packages/core/tools/src/index.ts`):

```ts
interface ToolRunContext extends ToolExecution {
  deferContext(context: UserMessage): void;   // attach context to this call's result
  concludeTurn(): void;                       // mark result as terminal for the agent turn
}
```

`ToolExecution` / `ToolExecutionInput` (`source:packages/core/tools/src/index.ts`):

```ts
interface ToolExecutionInput {
  callId: CallId;                 // provider-issued call id (branded string)
  rootCallId?: CallId;            // root model-requested call (nested dispatchers propagate)
  name: string;
  arguments: unknown;             // lossless JSON, deep-frozen before policy
  agent?: Agent;                  // the agent on whose behalf the call runs
  parent?: ToolExecutionToken;    // set for SDK/transport sub-dispatches
  signal: AbortSignal;            // REQUIRED caller-owned cancellation
}
```

- **`exec.signal`** — required `AbortSignal`; async tool bodies must observe or
  forward it and settle only after owned work reaches quiescence. The registry
  cannot hard-kill same-process code
  (`source:packages/core/tools/src/index.ts`). Live-verified:
  aborting before the body starts → `{isError:true, code:'ABORTED_BEFORE_DISPATCH'}`;
  aborting after the body started (body observing `exec.signal`) →
  `{isError:true, code:'ABORTED'}`.
- **`exec.agent`** — optional `Agent` (from `@deepseek-ai/dsh-agent`); set by the
  agent loop; scope-filtered dispatch keys on it. The tool receives it in
  `ToolExecutionInput.agent`.
- **`exec.token`** — `ToolExecutionToken`, an opaque `symbol & { brand }`
  registry-assigned identity (`source:packages/core/tools/src/index.ts`);
  callers do not choose it; nested calls see only the parent's token as `parent`
  (`source:packages/core/tools/src/index.ts`).
- Events (for plugins that want to observe instead of dispatch):
  `tools/pre-execute` (allow/deny/ask waterfall), `tools/execute`
  (around-dispatch, may replace `exec.signal`), `tools/post-execute`
  (accept/replace/block), `tools/ptc-dispatch-log` (the PTC
  sub-dispatch waterfall — the `0.1.5` rename of the earlier
  `tools/code-dispatch-log`), `tools/result` (frozen final outcome),
  `tools/change` (registry changed).

### 3.6 `ToolSchema` base (model-facing projection)

`source:packages/llm/llm/src/types.ts`:

```ts
export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;   // JSON Schema object for arguments
}
```

`ToolDefinition extends ToolSchema` and adds `output`, `execute`,
`finalizeContent?`, `timeoutMs?`, `isConcurrencySafe?`, `presentCall?`,
`presentResult?` (`source:packages/core/tools/src/index.ts`). `schemas()`
returns only the `ToolSchema` projection (execution/presentation callbacks never
model-visible).

### 3.7 Intentionally-unused optional surfaces (and why)

`defineTool`/`ToolDefinition` expose two optional fields rolebox deliberately
does NOT set. The decision is recorded here so a future maintainer does not
"fill them in" without the evidence they require:

- **`timeoutMs` — OMITTED.** `timeoutMs?: number` is a "cooperative tool-call
  timeout budget in milliseconds. Omit for no deadline. … Declaring it asserts
  this tool forwards `exec.signal` to a cooperative implementation that can reach
  quiescence when the signal aborts." (`source:packages/core/tools/src/index.ts`;
  same contract in `DefineToolOptions.timeoutMs`, §3.2). rolebox's dsh tools do
  not have a truthful fixed deadline — their work is caller-bounded dispatch, not
  a duration-bounded operation — so declaring a number would assert a deadline
  the tool cannot honor. Omitted; the harness's
  `@deepseek-ai/dsh-tool-call-timeout-policy` wrapper leaves the call unbounded.
- **`isConcurrencySafe` — SET ONLY FOR PROVABLY READ-ONLY TOOLS.** The classifier
  is a "pure synchronous classifier for overlap with sibling tool calls. Only
  `true` opts in; omission, exceptions, non-`true` returns, and invalid
  `defineTool` arguments are exclusive. Opted-in executions must not mutate
  parent-owned state." (`source:packages/core/tools/src/index.ts`).
  rolebox sets it to `true` only where the tool is provably read-only (no
  mutation of parent-owned state, no shared-state race); every other tool omits
  it and stays exclusive. It is never inferred.
- **`output.presentationMeta` / `presentCall` / `presentResult` — OMITTED WHERE
  NO TRUTHFUL DATA.** These are the pure, replay-safe projections: the durable
  result `meta` (`output.presentationMeta`), the pending-state call view
  (`presentCall`), and the completed-state result view (`presentResult`)
  (`source:packages/core/tools/src/index.ts`). rolebox emits them
  only for tools whose display data it actually holds — enumerated in
  `DSH_TOOL_PRESENTATION` (`src/platform/adapters/dsh/tools/tool-factory.ts`)
  with the field-by-field rationale at
  `src/platform/adapters/dsh/tools/tool-factory.ts`. For every other tool the
  field is absent, which is the honest dsh generic fallback — never an
  `undefined` placeholder.
  An installed `output.presentationMeta` callback must return lossless JSON on
  every successful result, including plain-text results and argument corrections.
  `web_fetch` and `interactive_terminal` return `null` when a result has no
  display metadata; `presentResult` then returns `undefined` for the generic
  fallback. Returning `undefined` from the metadata callback fails output
  validation even if the tool body completed successfully.

All three groups of fields are never model-visible — `schemas()` whitelists only
`name`/`description`/`parameters` (§3.1) — so they cannot leak into the model's
view of the tool.

---

## 4. Sessions, agents, and subagents — public APIs needed by the adapters

### 4.1 `ctx.sessions` — session lifecycle (`@deepseek-ai/dsh-session-store`, source)

On DSH 0.3.x the store plugin is `@deepseek-ai/dsh-session-store`; mounting it
provides `ctx.sessions` as a `SessionStore`. Session creation and forking moved
to the SessionData service (`ctx.sessionData`, provided by
`@deepseek-ai/dsh-session-data-persisted`): `create(id, meta)` /
`create(header)` returns writable Session data, `data.fork(childId, { at, meta })`
returns a child's data, and a caller publishes a Session with `prepare`,
`flush`, `enter` and `announce`.

```ts
class SessionStore extends Service {
  prepare(data, { mode: "create" | "restore" }): Session;
  enter(session): () => void;
  announce(session): void;
  flush(session): Promise<boolean>;
  get(id): Session | undefined;
  list(): Session[];
}
```

Older 0.2.x hosts (mounted from `@deepseek-ai/dsh-session` itself) also expose
`create(id?, options?)` and `fork(source, boundary?, childSessionId?)`; rolebox
keeps that branch when those methods exist. The structural contract consumed by
rolebox is in `src/platform/adapters/dsh/session/session-types.ts`.

`Session` class (`source:packages/core/session/src/index.ts`):

```ts
class Session {
  static create(id, seed?, header?): Session;      // detached create :508
  static fromRestore(id, seed, header): Session;   // :530
  get id(): SessionId;                             // :470
  get seq(): SessionLogOffset;                     // :662 — next seq == log length
  get surface(): SessionSurface;                   // :452
  readonly header: SessionHeader;                  // :464 — format version, cwd, lineage, seed boundary
  snapshotEvents(fromSeq?, toSeqExclusive?): readonly SessionEvent[]; // present in 0.3.0-rc.4 (deprecated)
  eventAt(seq): SessionEvent | undefined;          // present in 0.3.0-rc.4 (deprecated)
  ownEvents(): readonly SessionEvent[];            // present in 0.3.0-rc.4 (deprecated)
  append<T>(type, data, ...opts): SessionEvent<T>; // :703 — message append
  deriveMessages(): Message[];                     // :825 — LLM history from surface
  requestHeader(): EpochHeader | undefined;        // :769
  requestContext(): RequestContext | undefined;    // :790
}
```

The pinned `@deepseek-ai/dsh-session@0.3.0-rc.4` `Session` exposes **no public
`events` property**; read the log through `snapshotEvents()` / `eventAt()` /
`ownEvents()`. Event envelopes carry `{ type, seq, time: number, data }`, and
`SessionStore.list()` returns sessions in creation order (oldest first).

**Message append** — `append(type, data, ...opts)`
(`source:packages/core/session/src/index.ts`):
- Surface event types (`source:packages/core/session/src/types.ts`):
  `'system/message' | 'user/message' | 'assistant/message' | 'tool/result'` —
  these REQUIRE a `surfaceOp` in `opts`.
- `SurfaceOp` (`source:packages/core/session/src/types.ts`): `'append'` or
  `{ op: 'replace', startSeq, endSeq }` (compaction).
- `SurfaceIntent = { surfaceOp, sourceEventSeqs? }`
  (`source:packages/core/session/src/types.ts`).
- Log-only event types (no surfaceOp): `turn/start`, `turn/end`, `step/start`,
  `step/end`, `tool/call`, `todo/write`, `request/header`, `request/context`,
  `session/end-seed`, and the rest of `SessionEventMap`
  (`source:packages/core/session/src/types.ts`). The earlier
  `assistant/chunk` no longer exists — the assistant stream now travels inside
  `assistant/message` (`stream: AssistantStreamRecord[]`) and the separate
  `assistant/attempt` event.
- Data must be lossless JSON; invalid data throws at the append site.
- `Message`/`UserMessage`/`AssistantMessage`/`ToolResultMessage` shapes come from
  `@deepseek-ai/dsh-llm` (`source:packages/llm/llm/src/message.ts`): each
  message has `{ id: MessageId, role, content: ContentBlock[], source }`.

Live round-trip:

```
live: const data = await ctx.sessionData.create(SessionId("s-1")); const s = ctx.sessions.prepare(data, {mode:'create'}); await data.flush(); const detach = ctx.sessions.enter(s); ctx.sessions.announce(s) → seq 0
live: s.append('user/message', {content:[{type:'text',text:'hello'}], source:{kind:'user'}}, {surfaceOp:'append'})
live: s.append('assistant/message', {turn, step, message:{role:'assistant', content, source:{kind:'model',provider,model}}, stream:[]}, {surfaceOp:'append'})
live: s.append('tool/result', {turn, step, message:{role:'user', content:[{type:'tool-result',...}], source:{kind:'tool',callId}}, isError:false}, {surfaceOp:'append'})
live: s.deriveMessages() → 3 messages [user, assistant, tool]  (derived history correct)
live: ctx.sessions.get(s.id) === s → true; flush(s) → false (no persistence listener mounted)
```

Events (for persistence/telemetry plugins): `session/created`, `session/disposed`,
`session/event`, `session/flush`
(`source:packages/core/session/src/index.ts`). Persistence is a plugin
concern: subscribe `session/event`, drain on `session/flush`.

#### 4.1.1 Rolebox boundary rule — session-event write discipline

rolebox is a downstream, out-of-repo plugin: it consumes the harness session log
but must not extend the harness's event vocabulary. The boundary is:

- **MAY read harness logs.** Reading the session log through
  `session.snapshotEvents()` (or `eventAt()` / `ownEvents()`; the pinned
  `@deepseek-ai/dsh-session@0.3.0-rc.4` `Session` has no public `events`
  property) / subscribing to `session/event` is permitted and is how rolebox
  derives session status, todos, and diffs (`session.ts`, via the shared
  `sessionEvents()` helper which prefers `snapshotEvents()` and keeps a legacy
  `events` fallback only for old fixtures). Reads are non-mutating and never
  affect a log's reloadability.
- **MUST NOT append rolebox-owned state.** rolebox MUST NOT write its own event
  types — anything outside `KNOWN_SESSION_EVENT_TYPES`, such as the former
  `rolebox/active-role` — into the session log. The persistence read path refuses
  to interpret a log containing a type outside the catalog unless the event
  envelope carries `ignorable: true`
  (`source:packages/session/session-persistence/src/storage-contract.ts`), and
  the public `append()` surface exposes no option to set that marker — its
  `...opts` are `SurfaceIntent` only and the envelope is built internally with
  `{type, seq, time, data, ...surfaceMetadata}`
  (`source:packages/core/session/src/index.ts`; the `ignorable?` field is
  declared on `SessionEvent`, `source:packages/core/session/src/types.ts`,
  but not settable through `append`). Writing such an event would make the
  harness refuse to reload the session it just wrote. Durability for
  rolebox-owned state lives in a rolebox-owned sidecar under `.rolebox/state`
  (e.g. `active-role-store.ts`), never in the session log.
- **Only harness-catalog-declared types may be written.** Any
  `session.append(type, …)` call in rolebox MUST pass a type that is a member of
  `KNOWN_SESSION_EVENT_TYPES` — the event vocabulary generated from the harness's
  own `SessionEventMap`
  (`source:packages/core/session/src/known-event-types.ts`). This is
  enforced mechanically by `tests/platform/adapters/dsh/contracts/no-custom-session-events.test.ts`,
  which scans `src/platform/adapters/dsh/**` and `src/entries/dsh.ts`; it resolves
  inline literals, named string constants, and non-interpolated template
  literals, and fails on any non-catalog or statically unresolvable type. The
  guard is pinned to the installed `@deepseek-ai/dsh-session` catalog, so an
  upgrade that moves the vocabulary re-runs the check against the new set.

This rule closes the defect where a rolebox-owned event made the harness refuse to reload the session log.

#### 4.1.2 Rolebox active-role durability — the sidecar

The concrete instance of the §4.1.1 boundary is the per-session **active-role**
selection. rolebox persists it in a rolebox-owned, workspace-scoped JSON sidecar
at `.rolebox/state/activerole-<dirHash>.json`
(`src/platform/adapters/dsh/roles/active-role-store.ts`; schema `version: 1`,
`{ version, sessions: [{ sessionId, roleId, updatedAt }] }`), never in the
session log. The store is constructed from the workspace directory
(`process.cwd()`) and injected into the shared `ActiveRoleRef` at
`src/entries/dsh.ts`; the holder hydrates synchronously from the sidecar
at construction, writes back best-effort on every switch, and is pruned on load
by TTL + a session cap. The switcher's `session/created` restore uses the
precedence **sidecar entry → read-only legacy-event adoption → fork
inheritance** via `header.parentSession` (`role-switcher.ts`); the legacy
adoption scans a loadable session's existing `rolebox/active-role` events and
copies the last selection into the sidecar — it never writes the log.

**Migration non-goal.** Pre-fix persisted logs that already contain the custom
event are already unreloadable by the current harness (`assertEventsSupported`),
and repairing them is a **harness-layer non-goal**: rolebox cannot make an
already-rejected log loadable and does not attempt to. Post-fix sessions reload
cleanly because they contain no custom event. The read-only adoption above is a
best-effort salvage for a session that is loadable in the running process; it is
not a log repair.

### 4.2 `ctx.agents` — agent registry (`@deepseek-ai/dsh-agent`, source)

Mounted by `await ctx.plugin(dshAgent)` → `ctx.agents` is an `AgentRegistry`
(`source:packages/core/agent/src/index.ts`):

```ts
class AgentRegistry extends Service {
  setFactory(factory: AgentFactory): () => void;         // :355  — loop registers the creation factory
  create(options: CreateAgentOptions): Promise<AgentHandle>;  // :388
  resume(options: ResumeAgentOptions): Promise<AgentHandle>;  // :407
  register(agent: Agent): () => void;                    // :434  — record already-constructed agent
  enter(agent, owner): () => void;                       // :458  — insert without announcing
  announce(agent): void;                                 // :533
  get(id: SessionId): Agent | undefined;                 // :567
  isOwnedBy(id, owner): boolean;                         // :579
  list(): Agent[];                                       // :587
  roots(): Agent[];                                      // :597
  currentInitiator(): Agent | undefined;                 // :292
  requireInitiator(): Agent;                             // :305
  withInitiator<T>(agent, operation): T;                 // :324
  withoutInitiator<T>(operation): T;                     // :339
}
```

- **`AgentFactory`** (`source:packages/core/agent/src/index.ts`):
  `{ createAgent(ownerCtx, options): Promise<AgentHandle>,
  resume(ownerCtx, options): Promise<AgentHandle> }` — the loop implementation
  (`@deepseek-ai/dsh-agent-loop`) provides it via `setFactory`. Creation is
  delegated; `create()` rejects if no factory is registered.
- `AgentHandle = { agent: Agent; dispose(): Promise<void> }`
  (`source:packages/core/agent/src/index.ts`).
- `Agent` (`source:packages/core/agent/src/types.ts`): `{ id: SessionId,
  options: AgentOptions, session: Session, inbox: Inbox, status: 'idle'|'running',
  ctx: Context (agent-scoped), cancel(cause, opts?), whenIdle(), runMaintenance(task),
  send(msg, target, wakeup), followup(msg), steer(msg), inject(msg) }`.
- `AgentOptions = { provider?, model?, maxTokens? }`
  (`source:packages/core/agent/src/runtime-types.ts`).
- Events: `agent/created`, `agent/disposed`, `agent/status`, `agent/session-start`
  (`source:packages/core/agent/src/runtime-types.ts`, module augmentation).

Live-verified: `ctx.agents` mounts; `list()` empty; `currentInitiator()` undefined
outside an initiator boundary; `withInitiator` preserves the operation return;
`setFactory` returns a disposer.

#### 4.2.1 Rolebox model mapping → `AgentOptions` (provider + model)

`AgentOptions = { provider?, model?, maxTokens? }`
(`source:packages/core/agent/src/runtime-types.ts`) is the create/resume seed.
rolebox stores each role's `model:` as a canonical `provider/model-id` string
(`src/resolver/model-resolver.ts`; see the
[role.yaml reference](role-yaml.md#model-references)) and maps it at spawn time
in `DshAgentRegistrar`:

- The model string is split on the **first** slash by the shared `splitModel`
  helper (`src/platform/model-ref.ts`) into `provider` (segment before the
  first slash) and `model` (everything after, so multi-segment ids survive —
  e.g. `openrouter-anthropic/anthropic/claude-opus-4.8` → provider
  `openrouter-anthropic`, model `anthropic/claude-opus-4.8`). Both
  `AgentOptions.provider` and `AgentOptions.model` are set
  (`src/platform/adapters/dsh/roles/agent-registrar.ts`).
- A bare name, `"default"`, or a malformed value (no slash / leading slash /
  trailing slash) has no split: it overrides `model` only and leaves the base
  `provider` untouched (the pre-split behavior).
- The per-session active-role seam reuses the same mapping: when a role is
  active for the session, its model override is split and merged over the
  definition's options (`agent-registrar.ts`), so a role switch routes
  the **next spawn** through the role's provider.

**Provider-route safety path (degrade, not fail).** Emitting a `provider` that
dsh has no registered llm adapter for would turn a working spawn into a hard
`NO_ADAPTER` dispatch failure (`source:packages/llm/llm/src/index.ts`; see
[dsh provider notes](dsh-provider-notes.md) §2/§4). When the plugin can resolve
the `ctx.llm` service, it probes `listProviders()` (the
`probeLlmRoutes`/`providerRoutes` seam in `src/entries/dsh.ts`) and hands the
registrar a spawn-time route probe. If the split provider is absent from that
list, the registrar logs ONE warning and **degrades to a model-only override** —
leaving the base provider intact so the spawn inherits the runtime default route
instead of failing. A probe that throws is treated as "no routes registered"
(degrade). If no `ctx.llm` service is available (headless profiles, test
doubles), the split is emitted unchanged (the pre-safety behavior). This is the
actual fallback: it is best-effort and only fires when the llm service is
probeable — it is not a provider-validation guarantee.

**Known limitation — a role switch does not change the live session's model.**
The switch records the active role for the session and the override is applied
to **subsequent spawns** through the active-role seam; the currently running
session's model is not mutated. The `model` field on the `GET /rolebox/roles`
list item (`RoleSwitchRoleDto.model`,
`src/platform/adapters/dsh/web/routes/web-role-switch-route.ts`)
is **display-only** — it reports the role's configured model for the UI and does
not participate in switching. The same list item reports the definition's tool
policy as `tools: { allow: string[], deny: string[] } | null` (both arrays are
always present when `tools` is non-null, empty when that half is absent; `null`
when the definition declares no tool policy at all) and its step budget as
`maxSteps: number | null` (`null` when the definition declares none); like
`model`/`mode`, both are display-only and do not participate in switching.

### 4.3 `ctx.subagents` — subagent spawn seam (`@deepseek-ai/dsh-subagent`, source)

Mounted by `await ctx.plugin(dshSubagent)` → `ctx.subagents` is a `SubagentRuntime`
(`source:packages/subagent/subagent/src/index.ts`). This is the **abstract
seam**: the concrete spawn providers
(`@deepseek-ai/dsh-subagent-spawn-in-process`, `-fork-in-process`, `-acp`) are
separate packages that register providers into it.

**Concrete providers in the base profile.** The dsh base bundle registers the
two in-process providers as profile rows
(`source:packages/bundle/base/cordis.patch.yml`):
`@deepseek-ai/dsh-subagent-spawn-in-process` with `providerName: spawn`
 and `@deepseek-ai/dsh-subagent-fork-in-process` with
`providerName: fork`. Each provider defaults its registry name to
that value (`source:packages/subagent/subagent-spawn-in-process/src/index.ts`
— `providerName: z.string().default('spawn')`;
`source:packages/subagent/subagent-fork-in-process/src/index.ts` —
`default('fork')`) and registers it via
`ctx.subagents.registerProvider(new …Provider(config.providerName))`
(`source:packages/subagent/subagent-spawn-in-process/src/index.ts`). A
deployed dsh profile therefore has at least `spawn` and `fork` in
`ctx.subagents.list()`. rolebox registers its own per-agent providers under the
agent ids and **delegates real spawning to one of these host providers by name**:
`DshAgentRegistrar.buildProvider().start()` forwards the resolved request to the
provider named by its `spawnProviderName` option (default `"spawn"`, wired from
config in `src/entries/dsh.ts`), refusing recursion when that name
collides with a rolebox agent id
(`src/platform/adapters/dsh/roles/agent-registrar.ts`).

```ts
class SubagentRuntime extends Service {
  registerProvider(provider: SubagentProvider): () => void;   // :509
  getProvider(name: string): SubagentProvider | undefined;    // :532
  list(): string[];                                           // :540
  start(name: string, request: SubagentStartRequest): Promise<SubagentRun>;  // :556
  startContinuable(spec: ContinuableStartSpec): Promise<ContinuableStart>;   // :228
  sendMessage(sender, targetId, content, options): Promise<MessageId>;       // :246
  interrupt(targetSessionId, authority): void;                // :295
  drainContinuableDescendants(parents): Promise<void>;        // :309
  listChildren(parentSessionId, signal?): Promise<SubagentCatalogEntry[]>;   // :349
  listDescendants(rootSessionId, signal?): Promise<SubagentDescendantListEntry[]>; // :368
}
```

Direct-child catalog rows are `{id, createdAt, mode, label?}` with mode
`one-shot`, `continuable`, `external` or `unknown`
(`source:packages/subagent/subagent/src/projection-types.ts`). They carry no
`kind`; that discriminator belongs to descendant-list rows. Graph recovery
correlates the stable dispatch label on `one-shot` and `continuable` rows.
Legacy rows with `kind: "child"` and no mode remain compatible; `external`
and `unknown` modes are refused even when their labels match.

**`SubagentProvider`** (`source:packages/subagent/subagent/src/types.ts`):

```ts
interface SubagentProvider {
  name: string;                       // unique registry name (e.g. 'spawn', 'fork', 'acp')
  capabilities: SubagentCapabilities; // start-time features (see below)
  inheritsParentContext: boolean;
  agentRouteDefaults?: Readonly<{ provider: string; model: string }>;
  start(request: ResolvedSubagentStartRequest): Promise<SubagentRun>;
  prepareContinuable?(request: ContinuableCreateRequest): Promise<ContinuableCreateSpec>;  // optional: continuable capability
}
```

**`SubagentCapabilities` — the five required keys.**
(`source:packages/subagent/subagent/src/types.ts`):

```ts
interface SubagentCapabilities {
  readonly agentOptions: boolean;
  readonly outputSchema: boolean;
  readonly depthLimit: boolean;
  readonly toolFilter: boolean;
  readonly persona: boolean;
}
```

All five are **required** on the interface. Each flag corresponds one-to-one to
a `SubagentStartRequest` option (`depthLimit` ↔ `maxDepth`; the other names
match). `SubagentRuntime.start()` validates the requested options against the
named provider's declared flags before delegating to `start()`, so a provider
that declares a flag the running harness does not know (or omits one it does)
can be rejected under version drift. rolebox avoids encoding the shape itself:
it advertises the capabilities its delegated host provider supports and
delegates at the provider level, forwarding the request to the host provider by
name (`{...request}`) rather than re-declaring or re-validating the host's
capability set (`src/platform/adapters/dsh/roles/agent-registrar.ts`).
A capability-shape change in a future dsh line therefore needs no rolebox
change — the host provider and the dsh service that validates it own that
contract. The `SubagentCapabilities` key set is asserted exactly by
`scripts/verify-dsh-contract.ts` (§9).

**Required durable `descriptor`.** The service resolves the request to a
`ResolvedSubagentStartRequest` whose `descriptor: SubagentDescriptorData` is
required (`source:packages/subagent/subagent/src/types.ts`); a
session-backed provider persists it inside the child's initial turn as the
model-hidden `subagent/descriptor` session event
(`source:packages/subagent/subagent/src/descriptor.ts`). rolebox's mirror
must therefore model `descriptor` on the resolved request; the drift detector
asserts the `SubagentProvider` member set (with `prepareContinuable` allowed as
a source-only member — see §4.3.x).

**`SubagentStartRequest`** (`source:packages/subagent/subagent/src/types.ts`):
`{ label?, prompt: ContentBlock[], parent: Agent, signal: AbortSignal, agentOptions?,
outputSchema?: ObjectJsonSchema, maxDepth?, toolFilter?: ToolRestriction, persona? }`.

**`SubagentRun`** (`source:packages/subagent/subagent/src/types.ts`):
`{ id: SessionId, localAgent: Agent | undefined, result: Promise<SubagentResult>,
dispose(): Promise<void> }` — `result` resolves (never rejects on child failure)
with `{ output: ContentBlock[], structured?: unknown, stopReason }` where
`stopReason ∈ { completed, aborted, error, 'max-tokens', refusal }`
(`source:packages/subagent/subagent/src/types.ts`).

Live-verified: `ctx.subagents` mounts; `registerProvider({name:'mock', capabilities:{…five keys…},
inheritsParentContext:false, start: async()=>{throw ...}})` → `getProvider('mock')` resolves;
disposer removes it.

Events: `subagent/provider-added`, `subagent/provider-removed`, `subagent/start`,
`subagent/end` (`source:packages/subagent/subagent/src/index.ts`).

#### 4.3.x Continuable children — fresh-start seeding (implemented)

The current dsh line splits a provider's participation in continuable children
out of `capabilities` and into a single optional method, `prepareContinuable`
(`source:packages/subagent/subagent/src/types.ts`). **Method presence IS
the continuable capability**: the service rejects continuable starts on a
provider without it, while a provider that has it may still serve ordinary
one-shot delegations. The method receives a `ContinuableCreateRequest`
(`source:packages/subagent/subagent/src/types.ts`) and returns a
`ContinuableCreateSpec` (`source:packages/subagent/subagent/src/types.ts`):

```ts
interface ContinuableCreateRequest {
  readonly sessionId: SessionId;   // the reserved durable child session id
  readonly parent: Agent;          // whose history a seeding provider reads
  readonly signal: AbortSignal;    // preparation-only cancellation
}
interface ContinuableCreateSpec {
  /** Completed-turn prefix of the parent's log to seed the child session with,
   *  or absent for a fresh child. Contiguous from seq 0, lossless JSON, balanced. */
  readonly seed?: readonly SessionEvent[]
}
```

The continuation manager — not the provider — owns identity reservation,
composition, Agent creation, prompt delivery, cold resume, ownership, and
disposal; the provider never sees the child's Agent, handle, turns, or teardown.
Distinct preparations may overlap; each follows its own signal
(`source:packages/subagent/subagent/src/types.ts`).

**rolebox implements continuable children with a FRESH-START seeding decision:
the child is NOT seeded with parent history.** rolebox's provider returns a
`ContinuableCreateSpec` with `seed` absent. The rationale is boundary discipline:
rolebox role children are independent department executors with their own role
prompt and context block (§4.5); seeding them with the parent's completed-turn
prefix would import a foreign agent's history into a child whose active role and
tools differ. A fresh child gets a clean `Session` (no inherited events) and the
rolebox-composed initial prompt, which is the behavior rolebox's dispatch
contract expects. The drift detector treats `prepareContinuable` as a
source-only member of `SubagentProvider` (`scripts/verify-dsh-contract.ts`,
`allowSourceOnly: ["prepareContinuable"]`) so the rolebox mirror need not model a
method it does not call for seeding.

**How dsh honors the fresh-start choice.** The `seed` field's ABSENCE is exactly
the fresh-start signal: the continuation manager reads `prepared.seed` at
`source:packages/subagent/subagent/src/continuation.ts`
(`undefined` → `inheritedEventCount` 0, `childSessionMeta(..., false)`), while a
present array is persisted through the child's `create.seed`. rolebox's
`DshAgentRegistrar.buildProvider().prepareContinuable` returns `{}` (an empty
spec) and touches none of `request`
(`src/platform/adapters/dsh/roles/agent-registrar.ts`); the erased
compile-time guard `_DshContinuableFreshStartGuard`
(`src/platform/adapters/dsh/roles/agent-registrar.ts`) fails
`npm run typecheck` if `seed` ever becomes required — which would make the
fresh-start choice inexpressible. The contract is pinned by
`tests/platform/adapters/dsh/execution/dispatch.test.ts` (continuable provider handling) and
`tests/platform/adapters/dsh/roles/agent-registrar.test.ts`.

### 4.4 Web-UI extension: host route + browser slot plugin (source)

The role-switch UI ships as two halves: a **host route** on dsh's own web server
(the `/rolebox` REST API) and a **browser slot plugin** (`dsh.client` bundle that
mounts the role-switch chip into the web app). Both surfaces are verified
against the `0.1.5-rc.1` source checkout. The monitoring surface ships through the same two
halves: two read-only endpoints added to the `/rolebox` host API (§4.4.6) and a
**session Conversation view** contributed by the same client bundle (§4.4.7), whose
settings-panel counterpart is the "Rolebox" page listing the loaded roles.
The log view is the third such surface: a read-only `GET /rolebox/logs` view
endpoint (§4.4.6, its own `/rolebox/logs` prefix registration, so the
run-console route is untouched) and a second Conversation view (§4.4.7).
Its entry wiring is MOUNTED — `src/entries/dsh.ts` registers the route under
the same `webServer` probe as the composed one, and §4.4.6 states the mounted
behavior.

#### 4.4.1 Host webserver: `ctx.webServer.register` WebRoute shape

`source:packages/host/webserver/src/index.ts`:

```ts
export type WebRouteKind = 'exact' | 'prefix';
export interface WebRoute {
  kind: WebRouteKind;
  path: string;                  // absolute pathname, no trailing slash
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
}
```

`register(route)` returns the disposer that unmounts the route
(`source:packages/host/webserver/src/index.ts`); duplicate `(kind, path)`
registrations throw (`webserver: duplicate prefix route "…"`,
`source:packages/host/webserver/src/index.ts`). rolebox consumes this surface
structurally (duck typing — never imports `@deepseek-ai/*`,
`src/platform/adapters/dsh/web/routes/web-role-switch-route.ts`) and registers one
`{ kind: 'prefix', path: '/rolebox', handler }` route
(`web-role-switch-route.ts`). The service is optional: `apply()` probes
`ctx.get("webServer")` and skips route registration when absent (headless
profiles) (`src/entries/dsh.ts`).

#### 4.4.2 `dsh.client` roster contract (node half)

`dsh-client-modules` is the node half that collects browser plugins: it scans the
enabled Loader entries for packages declaring `dsh.client`, resolves each
`exports["./client"]`, hashes the built bundle into the boot graph, and serves it
with its source map under `/plugins` (`source:packages/client/modules/README.md`).
The registry service (`ClientModuleRegistry`,
`source:packages/client/modules/src/index.ts`) recomposes on entry changes
and registers the `/plugins` bundle route plus an index tap that injects the
boot manifest (`source:packages/client/modules/src/index.ts`). The
per-package parse reads `pkg.dsh.client`, accepts only `platform: "web"`,
resolves the `./client` export, and records `inject` / `immediately`
(`source:packages/client/modules/src/index.ts`). rolebox's declaration
(`package.json`):

```json
"dsh": {
  "bundle": { "patch": "./dsh/cordis.patch.yml" },
  "client": {
    "platform": "web",
    "inject": ["@deepseek-ai/dsh-client-ui-conversation",
               "@deepseek-ai/dsh-client-ui-settings",
               "@deepseek-ai/dsh-client-locale"]
  }
}
```

**Resolution precondition (the missing link this integration tripped on).** Before
parsing `dsh.client`, the registry resolves the loader entry's **name**
(`fiber.entry.options.name`, `resolveSource` in
`source:packages/client/modules/src/index.ts`). Only a package-root specifier
(a bare name such as `@deepseek-ai/dsh-client-ui-goal`) or a path-like
specifier (relative, absolute, or `file:`) is eligible:
`exactPackageSpecifier` returns `undefined` for a package SUBPATH such as
`rolebox/dsh`, and `locatePkgJson` then returns early, caching a permanent
"not a client package" verdict — the entry silently never reaches the boot
graph. dsh's own roster rows are package roots, so they resolve naturally.
rolebox's cordis host half lives at the `./dsh` sub-path export, so the shipped
bundle patch names it with a PACKAGE-RELATIVE path instead:
`../dist/entries/dsh.js`, resolved against the patch file's own directory
(`dsh/cordis.patch.yml` → `<pkg>/dsh/`). The scan then walks to the nearest
owning manifest and derives the browser module id from its `name` field —
`rolebox`. Both halves of the contract follow from that id: the package must
export `"./client"` (package.json), and the browser half requires the bundle
envelope id to EQUAL the boot-graph row id, so the built bundle is wrapped with
`id: "rolebox"` (scripts/build-dsh-web-client.ts) — dsh's own bundles satisfy
this trivially because their row name IS their package name. Both sides are
pinned by `tests/entries/dsh/entry.test.ts` ("dsh packaging exposes the
dsh-client-modules resolution seam").

#### 4.4.3 Slot registry + `ctx.slots.inject` pattern

`source:packages/client/ui-slots/src/index.ts` documents the slot core:
`SlotCore.register(options, component)` (list/keyed/chain validation,
load-time throws, unload cascade) and the inject-bearing overload that
joins the registrant's business face into the component's composed props. The
runtime `SlotRegistry` service wraps it with cordis lifecycle — disposal through
`ctx.effect`, store-instance minting, the registrant stamp — and adds the
declaration-wait API:

```ts
// packages/client/ui-renderer/src/client/registry.ts:172
inject(key: keyof SlotMap & string, callback: () => SlotInjectionEffect): () => void;
```

`inject` installs one effect per declaration lifetime of a slot (runs
synchronously when the declaration already exists, otherwise inside the declaring
`register()` call); the controller belongs to the caller's fiber, so plugin
unload cancels pending waits and removes active contributions
(`source:packages/client/ui-renderer/src/client/registry.ts`). The
canonical registrant posture — the one rolebox's client entry mirrors
(`src/platform/adapters/dsh/web/ui/client.ts`) — is
dsh-client-ui-conversation's QueueDock entry: `ctx.slots.inject(key, () =>
ctx.slots.register({name, id, order, locale}, Component))`
(`source:packages/client/ui-conversation/src/client/queue/QueueDock.tsx`).

#### 4.4.4 Declared seats

The conversation UI declares the input-zone region seats
(`source:packages/client/ui-conversation/src/client/contract/slots.ts`):

```ts
'conversation.input.dock': {        // :166 — full-width row above the composer
    kind: 'list'; scope: 'session'; owner: InputZone;
};
'conversation.composer.dock': {     // :170 — band under the composer card
    kind: 'list'; scope: 'session';
};
'conversation.input.left' / 'conversation.input.right':  // :172 / :174 — tool row ends
```

The broader roster also declares `conversation.session.header` /
`conversation.session.header.actions` / `conversation.session.header.utilities`
(`source:packages/client/ui-conversation/src/client/contract/slots.ts`).
rolebox mounts into `conversation.input.right` (`client.ts`) — the composer tool
row, rendered by the default composer body with `{}` immediately LEFT of the
model seat (`renderSlot("conversation.input.right", {})` runs immediately before
`renderSlot("conversation.input.model", …)`,
`source:packages/client/ui-conversation/src/client/skeleton/InputBar.tsx:495-496`),
so nothing renders above the composer card. The `scope: 'session'` slot makes
the inject factory resolve the definite session id
(`(sessionId) => ({ sessionId })`, `client.ts`) even though the seat passes no
owner props. The contribution is a 28px chip naming the active role (glyph,
full display name, an `Active` marker only while a role is set, and a chevron
that becomes the shared loading indicator while the role probes hydrate) whose
role list opens UPWARD in a popover anchored to the chip
(`position: absolute; bottom: calc(100% + 8px)`), and the root carries
`data-trigger-menu` while open so the host raises the sticky composer seat
(`:has([data-trigger-menu])` in ConversationRoot.module.css).

#### 4.4.5 Client bundle format

Browser bundles are registered through the loader's global, emitted by the
shared tsdown preset (`source:packages/client/tsdown.client.ts`):

```js
// packages/client/tsdown.client.ts — emitted envelope shape
window.__ModuleLoader__.load({
    id: "@deepseek-ai/dsh-client-ui-commands",
    factory: (require) => { var module = { exports: {} }; ... return module.exports; },
});
```

The factory-form CJS model: executing the bundle only **registers** the factory;
module body side effects run at materialization (`factory(require)` → exports,
memoized in `loadCache`) — so require cycles throw and load order needs no
external sequencing (`source:packages/client/modules/README.md`). rolebox's build
(`scripts/build-dsh-web-client.ts`) bundles `web-ui/client.ts` with esbuild running on Node.js
(`format: "cjs"`, `react` / `react/jsx-runtime` / `@deepseek-ai/*` external) and
wraps the output in this exact envelope with `id: "rolebox"`.

#### 4.4.6 Monitoring endpoints: `GET /rolebox/status` / `GET /rolebox/metrics` / `GET /rolebox/events`

The monitoring surface adds two **read-only** endpoints under the existing
`/rolebox` prefix route (§4.4.1) — no existing endpoint is touched. They are
dispatched by the same structural host-route module pattern:
`DshRoleboxMonitorWebRoute` (`src/platform/adapters/dsh/web/routes/web-rolebox-monitor-route.ts`)
provides the handler and is composed with the role-switch surface into a single
`{ kind: 'prefix', path: '/rolebox', handler }` registration in `apply()` (after
the loop-coordinator block, whose live-loop census the monitor needs — see the
`Registration constraint` below) through the same `webServer` probe seam — so
headless profiles (no `webServer` service) skip registration exactly as the
role-switch route does (§4.4.1). The response composition below is the pinned
contract; every data source is rolebox's own in-process service:

**The change channel (`GET /rolebox/events`).** The console must show a LIVE
run, and the one thing this integration will not do is poll. The third endpoint
is therefore a server-sent-events channel that carries a SIGNAL, never a
payload: a frame says "the snapshot you are holding is stale" and the browser
answers by refetching the composed snapshot, so the composition stays the single
source of truth and no delta is ever modelled. `DshRoleboxMonitorWebRoute`
holds the response open (`text/event-stream`, `no-transform`,
`X-Accel-Buffering: no` so a proxy cannot buffer frames), writes
`{type:'hello', coalesceMs}` on connect, and fans `{type:'changed', at,
reason}` out to every open stream on `notifyChanged(reason)`. Frames are
coalesced to at most one per `EVENT_COALESCE_MS` (one immediate + one trailing
per burst), a comment heartbeat keeps an idle channel open between runs, and the
set shrinks on the peer's own `close` — as does the heartbeat with the last
stream. Publishing is never scheduled: the plugin's `apply()` wires three
producers to `notifyChanged` and nothing else:

  1. **the loop coordinator's `persist` hook** — the coordinator already
     persists on EVERY loop state transition, so the signal is free;
  2. **`GraphToolSet.subscribeGraphTerminal`** — the same observer registry the
     dispatch adapter uses for nested-graph liveness;
  3. **`watchRoleboxState`** (`src/platform/adapters/dsh/web/watch-rolebox-state.ts`)
     — a debounced `fs.watch` over `.rolebox/state` and its `progress` /
     `checkpoints` subdirectories, which covers what the two in-process hooks do
     not see: node-level engine writes, dispatch task files, progress and
     checkpoint files. It degrades to a no-op on a platform without `fs.watch`,
     on an unreadable directory, and on a directory that does not exist yet.

The client half opens ONE `EventSource` per mounted console, coalesces again
(`SIGNAL_REFETCH_MS`) so a chatty channel cannot become a request storm, and
degrades to `manual refresh` when the platform has no `EventSource` or the
channel drops — the console's behaviour before the channel existed. Because
updates now arrive on their own, every age on screen is measured against a
local 1-second clock rather than the last fetch, so a run that is still going
counts up while you watch it. The clock is the console's only timer: the panel
still issues exactly one request per seat per refresh.

**Live region discipline.** The freshness stamp ("13:57:52", with the mode word
`live` / `connecting` / `manual refresh`) lives in the header OUTSIDE the
`role="status"` seat, which carries the verdict alone. With signal-driven
refreshes, a timestamp inside the live region would re-announce itself every few
seconds and bury the one sentence a screen reader needs.

**Registration constraint (real host).** The host webserver rejects a
duplicate `(kind, path)` registration
(`source:packages/host/webserver/src/index.ts`): a second `prefix /rolebox`
`register()` throws `webserver: duplicate prefix route "/rolebox"`. `apply()`
therefore composes the role-switch surface and the monitor surface into a SINGLE
`{ kind: 'prefix', path: '/rolebox' }` registration (after the loop-coordinator
block): the monitor route owns `/status` + `/metrics` and delegates every other
sub-path (`/roles*`) to the role-switch handler via its optional `delegate`
option (`web-rolebox-monitor-route.ts`). Both `webRouteRegistered` and
`monitorRouteRegistered` are set from this one registration outcome, so the
monitor endpoints are reachable on a real host. The route tests cover the
composed handler serving both surfaces, and `tests/entries/dsh/entry.test.ts` includes
a duplicate-rejecting registrar double (mirroring the real host) proving exactly
one `/rolebox` registration happens.

- **`GET /rolebox/status?sessionId=<id>`** — composite runtime snapshot; the
  Conversation view supplies its session id to filter graphs and loops. Omitting
  the query preserves the workspace-wide inventory:
  - **loop summary** — `LoopCoordinator.getAllLoopStates()` (`src/loop/coordinator.ts`,
    `Map<string, LoopState>`: per-loop round state, status, termination);
  - **engine graph snapshot** — `readLiveEngineGraphs(stateDir, sessionId)` (`src/cli/commands/monitor/monitor-reader-engine.ts`,
    `EngineGraphSnapshot[]`: native persisted graph records, filtered by durable
    invocation origin when a session is supplied);
  - **sessions** — count + most recent ids from `DshSessionStoreLike.list()`;
  - **per-session active role** — `DshRoleSwitcher.getActive(sessionId)` (`src/platform/adapters/dsh/roles/role-switcher.ts`,
    the session's active role id or `null` for the base agent).
- **`GET /rolebox/metrics`** — the in-process dispatch metrics snapshot
  `metrics.snapshot()` (`src/dispatch/persistence/metrics.ts`):
  `{ counters, gauges, histograms }` keyed by metric name; each
  counter/gauge entry is `{ value }` and each histogram entry is
  `{ buckets, sum, count }` (the optional `labels` field is declared on the
  snapshot types but never populated by `snapshot()` — labels fold into the
  entry key via `makeKey`, `metrics.ts`).

**`ROLEBOX_METRICS` gating.** The module-level `metrics` registry reads the env
var at construction (`metrics.ts` — `!!process.env.ROLEBOX_METRICS`). When
the var is **unset**, the registry still tracks only the core-named metrics —
counters `dispatch_rejected_total`, `dispatch_backpressure_retry_total`; gauges
`inflight_tasks`, `concurrency_queued` (`CORE_METRIC_NAMES`, `metrics.ts`)
— and `snapshot()` returns `{ counters, gauges, histograms: {} }` containing
exactly those core metrics **that have been touched** (`metrics.ts`) —
a process that has not dispatched yet returns
`{ counters: {}, gauges: {}, histograms: {} }` (the metrics-persister test
pins this: `tests/dispatch/metrics-persister.test.ts`). With
`ROLEBOX_METRICS` set it carries the full counter/gauge/histogram snapshot.
The endpoint itself is not gated by the env var — only the payload richness
varies; whether the route is reachable at all on a real host is governed by
the registration constraint below.

**Error contract** — the same stable JSON error shape as the role-switch route
(§4.4.1, `web-role-switch-route.ts`): every non-2xx response is JSON
with `{ "ok": false, "error": string }`. The monitor handler itself emits
`400` (empty or repeated `sessionId`), `404` (unknown route under `/rolebox`), `405` (known path, wrong method), and
`500` (unexpected failure — the handler never rejects; every branch is guarded
so a failing handler yields stable JSON instead of a bare socket teardown).
Both endpoints remain read-only and never buffer a request body. The session
filter does not narrow the workspace session census or dispatch metrics.

**The log view route (`GET /rolebox/logs`).** A third read-only surface, built
on the same structural host-route pattern:
`DshRoleboxLogsWebRoute` (`src/platform/adapters/dsh/web/routes/web-rolebox-logs-route.ts`)
registers its OWN `{ kind: 'prefix', path: '/rolebox/logs' }` route. That is a
different `(kind, path)` pair from the composed `/rolebox` registration, so the
host's duplicate check does not fire and the run console's route keeps every
other `/rolebox/*` request — dsh resolves by LONGEST PREFIX
(`source:packages/host/webserver/src/index.ts`). The same handler also works as
a `delegate` of the composed registration, because a delegate receives the full
URL. `GET /rolebox/logs` answers one poll of the view:
`{ records, cursor, source, truncated, skippedLines }` — exactly the five keys
`readLogView` returns (`src/log/view.ts`), no envelope. Query parameters
(`cursor`, `limit`, `level`, `channel`, `code`, `graph`, `session`, `text`) map
onto that layer's own filters (`level` is a minimum, `channel`/`code` accept a
comma list and repetition). `limit` defaults to 1000 and is clamped to the hard
maximum 4096, with `truncated: true` when the response was capped; a
non-finite/illegible limit is `400`. Read-side log output is URL-aware redacted
(including historical on-disk records), so credential-bearing URLs do not leak
through the route. An illegible parameter is `400` with a message that
names the parameter, its accepted form and the value it got, a missing log
directory is `200` with an empty set, and every other status follows the shared
error contract above. The source is FIXED at construction (`logDir` / `logFile`
options, else the writer's own chain) and is never read from the request, so
`source` is always the location that was actually read and an HTTP caller cannot
point the reader at a directory of its choosing. The adapter is MOUNTED by the
plugin entry: `src/entries/dsh.ts` constructs `DshRoleboxLogsWebRoute`
immediately beside the composed route, under the same optional
`ctx.get('webServer')` probe, and registers its own
`{ kind: 'prefix', path: '/rolebox/logs' }` route — the boot reports the outcome
as `stats.logsRouteRegistered`. The registration sits in its OWN guard: a
failure logs `Rolebox logs route registration failed — degrading` and leaves the
composed role-switch + run-console surface running (and a failure of that one
never prevents the log route's attempt), so a web surface can never fail the
entry's boot. In a live host the request routing follows the longest-prefix rule
above: `/rolebox/logs` is served by this route, every other `/rolebox/*`
request by the composed one (see `docs/logging.md`, "The live view").
`tests/entries/dsh/entry.test.ts` asserts the registration against the registrar and
drives the mounted handler (`GET` = `200` view JSON, `POST` = `405`);
`tests/integration/dsh/cordis-e2e.test.ts` pins the two-route table on a real cordis boot.

#### 4.4.7 Client entries: Rolebox settings and session Conversation views

The client bundle now contributes **five** surfaces — the role-switch chip
(`conversation.input.right`, §4.4.4), the "Rolebox" settings page, the
monitoring tab, the log view tab, and one keyed transcript row per rolebox tool
name (`tool.call.toolview`, §4.4.7(d)) — and `apply()` returns one disposer that
tears every one of them down: the role-chip and settings declaration waits,
the two `conversation.view` declaration waits, the tool dictionaries and the
tool-row declaration waits. Only `slots` and `locale` services are required;
right-Sidebar services are not used.

**(a) The `settings.section` page — "Rolebox" (what roles are loaded)**

`src/platform/adapters/dsh/web/ui/client.ts` adds, alongside the role chip,
the canonical QueueDock registrant posture (§4.4.3):

```ts
ctx.slots.inject("settings.section", () =>
  ctx.slots.register(
    { name: "settings.section", id: "rolebox", order: 90, label: "Rolebox" },
    RoleboxRolesPanel,
  ),
);
```

The `settings.section` seat is declared by `@deepseek-ai/dsh-client-ui-settings`
(`source:packages/client/ui-settings/src/client/contract/slots.ts:54`):

```ts
'settings.section': {
    kind: 'list';
    scope: 'root';
    owner: SettingsSectionOwnerProps;   // { close: () => void } — slots.ts:123
};
```

The declaration's contract comment
(`source:packages/client/ui-settings/src/client/contract/slots.ts`): "One
settings page per list entry. Registrant options carry the nav identity: `id`
(section key, drives `only` filtering), `order` (nav position), `label`
(registrant-localized display text …). Sections render inside the panel content
column." The `SettingsSectionOwnerProps` owner share
(`source:packages/client/ui-settings/src/client/contract/slots.ts`) hands the
registrant `close: () => void` — the panel may close the settings shell; the
shell owns the open state.

- **Entry metadata** — slot key `settings.section`; list-kind entry `id`
  `rolebox`; `order` `90` (after the stock sections); `label` `Rolebox`. The
  `scope: 'root'` slot means the inject factory receives **no definite session
  id** — unlike the session-scoped `conversation.input.right` (§4.4.4, whose
  inject factory resolves `(sessionId) => ({ sessionId })`).
- **Navigation** — the default settings page points to the Rolebox view beside
  Chat and Trajectory. No Sidebar-opening callback is injected.
- **The page** (`src/platform/adapters/dsh/web/ui/rolebox-roles-panel.tsx` +
  `rolebox-roles-panel.css.ts`) fetches the loaded-role list from
  `GET /rolebox/roles` (the bare array served by the §4.4.1 prefix route)
  same-origin on mount and on manual Refresh, and renders one card per role in
  API order: display name, id, description, model and mode (or the explicit
  `default` / `primary` fallbacks), the tool policy with always-visible
  allow/deny COUNTS and capped name lists recovered through `title` (or an
  explicit "none declared"), and `maxSteps` (or "not set"). It owns the manual
  role-reload control (`POST /rolebox/reload`) — moved off the monitoring
  surface, because "which roles are loaded" is this page's question — with a
  live-region status seat (`role="status"`, wrapping no control), a first-load
  skeleton, a `role="alert"` error state with Retry when there is no data, and
  an explicit "No roles loaded" empty state.
- **Posture / graceful degradation** — mirrors the QueueDock entry exactly
  (§4.4.3): `ctx.slots.inject` waits on the declaration; `register` runs
  inside the injection callback, so the contribution tracks the declaration
  across independent activation and reload. If the `settings.section`
  declaration is absent (a profile without the settings feature), the inject
  effect never fires, the page does not mount, and the plugin stays healthy —
  the role chip and the monitoring tab are unaffected.

**(b) Session Conversation views with the original panel content**

`conversation.view` is a list slot with `scope: 'session'`. Its list entries
appear as view tabs beside Chat and Trajectory; the host supplies the standard
`sessionId`, owns view selection and handles header overflow.

```ts
ctx.slots.inject("conversation.view", () =>
  ctx.slots.register(
    { name: "conversation.view", id: "rolebox-monitor", order: 30, label: "Rolebox" },
    RoleboxMonitorPanel,
  ),
);
ctx.slots.inject("conversation.view", () =>
  ctx.slots.register(
    { name: "conversation.view", id: "rolebox-logs", order: 40, label: "Logs", locale: "rolebox.dock" },
    RoleboxLogsPanel,
  ),
);
```

Locale namespaces: `client.ts` registers the derived `rolebox.dock` namespace
(en+zh) and declares `locale: "rolebox.dock"` on the role chip
(`conversation.input.right`, id `rolebox`, replacing the previous borrowed
`conversation` namespace), the Rolebox `settings.section` page, and the
`rolebox-logs` `conversation.view`. `rolebox-monitor` intentionally declares no
locale namespace in this release: monitor conversation-view copy stays
English-only, and shell-provided navigation labels (`Rolebox`, `Logs`) remain
literal English. `rolebox.suggest` and `rolebox.tools` continue to register
their own en+zh dictionaries; other UI languages resolve per key to English.

The bodies retain the monitoring and log content, using their existing bounded
scrolling layout in the Conversation view. The monitor graph picker selects one
current-session graph while retaining the original attention, ledger, session,
loop and metrics sections. Refreshes retain a manual graph selection; changing
sessions clears the displayed snapshot and discards late responses.

- **The body** (`src/platform/adapters/dsh/web/ui/rolebox-monitor-panel.tsx` +
  `rolebox-monitor-panel.css.ts`) fetches `GET /rolebox/status?sessionId=<id>` and
  `GET /rolebox/metrics` same-origin (relative paths on the dsh web server)
  and renders the run console with loading/error/empty states. It reads those
  two payloads in the shape the route actually composes — `loops: { count,
  states }`, `sessions: { count, mostRecentId, activeRoles }`,
  `engineGraphs[].{nodes, frontier, budget, loopGroups, updatedAtMs}`, and a
  metrics snapshot whose keys may carry Prometheus-style labels. (An earlier
  revision read `loops` as a bare array or a keyed map and
  `sessions.recentIds`; against the real route that silently dropped the whole
  Loops section and reduced the roster to a count.) Top-down it renders: the
  verdict band, the selected graph (topology, identity, state, readings and node
  ledger), the workspace session roster (current session first, then the
  store's most recent, then by id), and one row per
  loop (round, round time, elapsed, mode, dispatched rounds, worker session and
  the loop's own `errorReason`), then the metric groups with label chips and
  `avg/p50/p95/n` histograms. An empty metrics snapshot states its reason
  instead of vanishing, and that reason is the TRUE one: the registry always
  reports its core dispatch seats, so an empty snapshot means "nothing beyond
  them has been recorded", which is what the `ROLEBOX_METRICS` gate governs.
  The two endpoints settle INDEPENDENTLY — metrics are env-gated and optional,
  so a metrics failure reports itself in the metrics section rather than
  blanking a console whose status seat answered — and each request is bounded
  (`FETCH_TIMEOUT_MS`), so a seat that never answers cannot leave the page-level
  loading indicator on screen behind a disabled Refresh. A failed status read
  keeps its message and its Retry control in the BODY, whether or not the
  metrics seat answered:
  partial data must never cost the user their way back. The role-reload control
  is **not** here any more (it moved to (a)). The chrome fills the available
  Conversation width with 8px horizontal padding and single-column sections.
  Headers, status text, role labels and identifier rows wrap to their actual
  available width. Session and task ids remain complete in the roster, node
  facts, loops and attention list. Graph state rows, loop progress, metric values
  and histogram buckets also fit the actual column width. The Conversation owns
  vertical scrolling; the monitor root has no independent scrollport or scroll
  containment. Wide topology figures and expanded native JSON records keep
  horizontal scrolling local while passing vertical wheel input to the
  Conversation. The browser layout regression runs with
  `ROLEBOX_DSH_WEB_LAYOUT_LIVE=1 npm test -- tests/platform/adapters/dsh/web/ui/monitor-layout.test.ts`;
  it uses the installed host's active Conversation CSS and checks full, sparse,
  loading, empty and error states, expanded lists, wheel input and keyboard
  scrolling. The body keeps its own `<h2>Rolebox</h2>`
  heading so its sections stay named in the accessibility tree under the tab
  chip.
- **Visual system: glyph lane, chip, strip** — three repeated units carry the
  whole column. (1) A GLYPH LANE: a reading is an icon, an optional short word
  and a value (`▸ 8m`, `▤ 184.3k`), in a wrapping `dl` whose `dt` still holds
  the LABEL TEXT — visually hidden when the glyph stands in for it, repeated in
  the row's `title` — so the meaning survives for a screen reader, for a
  hovering mouse, and for a reader who does not know the icon yet, while the
  lane itself stays shapes and numbers. (2) A CHIP: one shell for every
  categorical value, in two intensities — a run state (tinted by the state,
  carrying its glyph and its word) and a quiet chip (a session's role, a metric
  label). (3) A STRIP: the only "many things at once" graphic, with one cell per
  node, per round, per histogram bucket. Every section and metric group wears a
  glyph in its heading, so the column is navigable by shape.
- **State is a shape first** — the glyph vocabulary (play, check, cross, pause,
  ring, slash) carries state without colour, which is why a node row can drop
  the word "running" that a play triangle already says and keep the raw status
  in its `title`. Worded chips are reserved for OBJECT-level states — one graph,
  one loop — where there is room for both channels. The node strip is
  `aria-hidden` redundancy for the counts and the rows that state the same
  thing in words.
- **A node ledger is ordered live-work-first** (running, blocked, failed, queued,
  then finished) and capped at `NODE_ROW_LIMIT` rows behind an accessible
  disclosure, because the common case is a long graph with one hot node; the
  round bar is capped at `ROUND_CELL_LIMIT` for the same reason. The empty
  state carries an illustration, a title and a hint rather than a bare sentence,
  which reads as failure when the truth is calm.
- **Histogram percentiles read CUMULATIVE buckets** — the registry's
  `Histogram.observe` increments every boundary at or above the sample
  (Prometheus `le` style), so each bucket's count is compared against the
  threshold rather than accumulated. Summing them would count every observation
  once per boundary it satisfies and report a p95 far below the truth.
- **Attention-first posture** — the body leads with a derived verdict band
  (`Needs attention` / `All clear` / `Nothing running` / `Partly unreadable`)
  before it lists any evidence, because the page is opened under time pressure.
  The verdict states its counts as labelled fields and then NAMES every offender
  row by row; the prose sentence renders only when nothing is named (it stays in
  the live region and on the panel's `title`). Stopped and idle units are
  counted rather than forgotten (`1 stopped`, `2 idle`), because a unit the
  panel draws a row for must not be summarised as absence: `All clear` is
  reserved for units that are actually progressing or finished, and the live
  region states the same sentence, so a calm refresh announces what it SAW and
  not merely when it looked. Every raw backend phase renders
  beside a normalised state word (`Running`/`Blocked`/`Stopped`/`Queued`/
  `Done`/`Failed`/`Idle`/`Unknown`) so neither the engine phase vocabulary
  (`idle | executing | complete`), the eight-state loop machine, nor the nine
  engine node statuses have to be memorised. `cancelled`/`interrupted` are
  `Stopped`, deliberately not `Failed` — the run stopped, it did not break —
  and `pending`/`ready` nodes are `Queued`, not `Unknown`, because a node
  waiting for a dispatch slot is neither.
- **Honest verdicts** — the band claims `All clear` only when every phase was
  actually classified. A phase the classifier cannot read downgrades the band to
  `Partly unreadable`, names the offender, and is counted on the live region
  (`N state unreadable`) rather than silently dropped, because a monitoring
  surface that under-reports is worse than one that over-reports. `All clear`
  is never asserted over an empty payload either: that case says
  `Nothing running`.
- **Terminal graphs keep their own verdict** — `nodeStatusCounts` is a snapshot
  of node statuses that OUTLIVE the run (a cancelled or timed-out node stays in
  the map for the life of the session, and a graph can legitimately complete
  with one present). No node count may therefore raise the verdict once
  `phase === "complete"` — **except `blocked`**, which the engine
  deliberately leaves for the human when a graph is cancelled, and which
  therefore still raises the verdict on a terminal graph. Without that
  carve-out a finished graph would pin a permanent red band beside its own green
  `Complete` chip, and alarm fatigue is the one failure mode a monitoring
  surface cannot afford; with too broad a rule the panel would instead hide a
  pending approval gate behind the same green chip. On a LIVE graph the same
  node statuses do raise the band: `escalate` (a NodeStatus the host's own
  renderer paints as an error — a node waiting on a human) reports as
  `Blocked`, and a failed, timed-out or cancelled node reports as `Failed`.
- **Reference data is demoted, not hidden** — metric groups cap at
  `GROUP_ROW_LIMIT` rows behind an accessible "Show all N" disclosure, node
  ledgers at `NODE_ROW_LIMIT` and the session roster at `SESSION_ROW_LIMIT`,
  and the first load (a page-level load, not a list) centers one bare shared
  loading indicator with no body text while the header status seat announces
  it; a refresh keeps the existing data on screen.
- **Chip focus restoration and popover dismissal** — a successful switch or
  clear closes the popover out from under the row the user just activated, which
  would drop keyboard focus to `<body>`. The chip therefore holds a ref on the
  trigger and returns focus to it after a successful mutation; Escape (on the
  root, after the filter's own Escape has had its chance to clear a query) and a
  pointerdown outside the root close the popover the same way. Those are the
  module's only DOM interactions — two refs plus one `pointerdown` listener that
  exists only while the popover is open — and they are deliberate: no
  measurement and no scroll listeners still hold.

### 4.5 Session-level system-prompt registration (`rolebox:role` / `rolebox:context`)

The model-facing system prompt is composed EXCLUSIVELY by the mounted
`systemPrompt` service — the `@deepseek-ai/dsh-system-prompt` registry that
`ctx.tools` waits for (`static inject: ["systemPrompt"]`, §3.1; mounted in a
full profile by the `system-prompt` bundle row). Its `SystemPrompt` service is at
`source:packages/core/system-prompt/src/index.ts`; `section()`,
`context()`, and `renderPrompt()`. rolebox's session-level
role injection registers two contributions into it via `DshSystemPromptAdapter`
(`src/platform/adapters/dsh/context/system-prompt.ts`, wired by
`src/entries/dsh.ts`):

- **Section `rolebox:role` — `order: 50`** — renders the ACTIVE role's full
  `systemPrompt` for the current session (`resolveActiveRolePrompt`). The
  provider resolves PER-SESSION through the render context: `context.agent.id`
  (the model-facing agent) must be present, then the session id (dsh spelling
  `sessionID`, rolebox spelling `sessionId`, or — on the real harness assembly
  context `{ agent, scope }`, where the agent is the session — the agent's own
  `id`), then the shared per-session `ActiveRoleRef` (`activeRole.get(sessionId)`
  — the same holder the role switcher writes and the registrar reads at spawn),
  then the registrar's definition lookup. Returns `''` when no role is active;
  the registry's `renderPrompt` drops empty sections, so the base agent's prompt
  is unchanged.
- **Context entry `rolebox:context` — `order: 0`** — renders the active role's
  available-functions block (`buildAvailableFunctionsBlock`), the
  session-level analog of the registrar's spawn-time context provider
  (agent-registrar.ts, §4.3). Also `''` when nothing applies, dropped the
  same way.

Ordering mirrors the spawn-time `composePrompt` convention (context leads,
role prompt follows): the context entry (order 0) renders AHEAD of the role
section (order 50).

**Graceful degradation** — the `systemPrompt` service is OPTIONAL. `apply()`
probes it structurally (`probeSystemPrompt`, `src/entries/dsh.ts` —
`ctx.systemPrompt` property or `ctx.get("systemPrompt")`, both duck-typed)
and registers the contributions only when the service is present. Full
profiles mount it; headless profiles have no model-facing prompt assembly, so
the probe returns absent, `apply()` logs a warning ("No systemPrompt service
on ctx — role prompt injection disabled") and keeps booting — the same
degradation shape as the `webServer` seam (§4.4.1). The service is
deliberately NOT in the `inject` roster, so it can never gate plugin
activation. Each `section()` / `context()` call returns a disposer; the
adapter collects them and releases them on fiber unload (`dispose()`).


**(d) The transcript Tool rows — `tool.call.toolview` (what a rolebox call is
doing)**

Without a registration the Web client falls back to its generic row — the title
map in `ui-tool` is hardcoded per HOST tool name, so every rolebox call renders
as `工具调用 · graph_declare · {…}` (the tool name plus the first line of its
arguments). The host does NOT consume a tool's `presentCall`/`presentResult`
there (`source:docs/cookbook/adding-a-tool.md:95`: session history carries raw
events; the Client owns presentation), so the only extension point is the keyed
seat declared by `@deepseek-ai/dsh-client-ui-tool`:

```ts
ctx.slots.inject("tool.call.toolview", () =>
  ctx.slots.register(
    { name: "tool.call.toolview", key: "<wire tool name>", locale: "rolebox.tools" },
    RoleboxToolRow,
  ),
);
```

One registration per wire name (the seat has no prefix routing), all sharing one
row component; the row derives its title from the call's stage
(`preparing`/`start`/`result`) and the arguments:

```text
preparing/start:  正在声明图结构   (Declaring graph)     ← running tense + shared loader
result:           已声明图结构     (Declared graph)      ← completed tense + disclosure
                  build · 2 个节点 · 1 条边
```

The catalog lives in `src/platform/adapters/dsh/web/ui/tool-view-descriptors.ts`
(icon + verb + noun + salient-argument projection per tool), the glyphs are
inline SVG (`tool-view-icons.tsx` — the bundle imports no host UI package), and
the copy is derived from one table into `en` + `zh` dictionaries
(`tool-view-locales.ts`, registered under `rolebox.tools`). The row's `t` seat is
synthesized by the slot from that `locale` declaration, so the rows follow the
active dsh UI locale with no per-component switch; every other installed
language resolves per key to English through the locale fallback chain.

Host-owned wire names are deliberately EXCLUDED (`web_search`, `web_fetch`,
`session_search`): the host's copies shadow rolebox's, and registering a rolebox
row for them would replace the host's dedicated card for a tool rolebox did not
provide. A host without `@deepseek-ai/dsh-client-ui-tool` never declares the seat,
so the injection callback never runs and the generic row stays — the same
degradation shape as every other contribution.

### 4.6 Skill registry: `ctx.skills` — the rolebox skill-provider seam

Under dsh the role prompt's `## Available skills` block is resolved EXCLUSIVELY
through the `@deepseek-ai/dsh-skill` registry (`ctx.skills`), a layered merge of
provider catalogs. rolebox registers one LAZY skill provider into it so every
advertised skill name is resolvable by the `skill` tool. This section records the
verified `0.1.5-rc.1` source surface that the provider
(`src/platform/adapters/dsh/roles/skill-provider.ts`) is built against.

#### 4.6.1 Service shape and the registration seam

- `ctx.skills` is a `SkillRegistry` service
  (`source:packages/skill/skill/src/index.ts`), added to `Context` by module
  augmentation (`source:packages/skill/skill/src/index.ts`); the package
  default export IS `SkillRegistry`
  (`source:packages/skill/skill/src/index.ts`). The row is optional: a
  profile that does not mount it has no `ctx.skills`, and rolebox's provider is
  simply not registered (`src/entries/dsh.ts`).
- The plugin seam is a FACTORY, not a value
  (`source:packages/skill/skill/src/index.ts`):

  ```ts
  registerProvider(
    create: (control: SkillProviderControl) => SkillProvider,
  ): () => void;
  ```

  `create` is invoked once, synchronously, during the registering plugin's
  `apply()`; the returned function is the exact Cordis effect disposer that
  unregisters the provider and invalidates catalog caches
  (`source:packages/skill/skill/src/index.ts`).
- rolebox consumes only this seam, structurally (no `@deepseek-ai/*` import):
  `DshSkillRegistryLike` (`src/entries/dsh.ts`), probed at
  `src/entries/dsh.ts`, invoked at `src/entries/dsh.ts` with the
  factory from `createDshSkillProviderFactory` (`skill-provider.ts`).
  The registration control is held so a role switch can call `invalidate()`
  (`skill-provider.ts`).

**Why a provider, not `ctx.skills.register()`.** The eager path —
`register(skill: SkillRegistration): () => void`
(`source:packages/skill/skill/src/index.ts`) — requires an eager `content`
body: `SkillRegistration = Omit<SkillDefinition, 'invocation' | 'provider'> &
{ content: string }` (`source:packages/skill/skill/src/index.ts`) and
`SkillDefinition.content` is a required markdown string
(`source:packages/skill/skill/src/index.ts`). Every role's every skill body
would be read at boot. `registerProvider` is lazy — `list()` advertises metadata,
`get()` loads the body only on invocation — matching how Pi
references skill files and reads them on demand.

#### 4.6.2 Verified signatures

```ts
// packages/skill/skill/src/index.ts
export interface SkillLookupOptions {                 // :105-116
  readonly cwd?: string | undefined;                  // :109
  readonly signal?: AbortSignal | undefined;          // :113
}

export interface SkillProviderControl {               // :272-278
  readonly signal: AbortSignal;                       // :274
  readonly invalidate: () => void;                    // :276
}

export interface SkillProvider {                      // :249-270
  readonly name: string;                              // :251
  list(options: SkillLookupOptions):
    Promise<readonly SkillCandidate[] | SkillProviderObservation>;   // :261
  get(candidate: SkillCandidate, options: SkillLookupOptions):
    Promise<SkillDefinition | undefined>;             // :269
}

export interface SkillCandidate extends SkillSummary {  // :75-86
  readonly rank: number;                              // :77
  readonly locator: unknown;                          // :81
  readonly path?: string;                             // :83
  readonly metadata?: Readonly<Record<string, unknown>>; // :85
}
```

`SkillSummary` (`source:packages/skill/skill/src/index.ts`) supplies
`name`, `description`, `whenToUse?`, `invocation`, `source`, `provider`,
`resourceBase?`. `SkillInvocationPolicy` is `{modelInvocable, userInvocable}`
(`source:packages/skill/skill/src/index.ts`). `SkillSource` is an open
union of the reserved buckets plus `(string & {})`
(`source:packages/skill/skill/src/index.ts`), so rolebox's custom
`"rolebox"` source is legal (`skill-provider.ts`). `SkillViewOptions` adds
`scope?: ScopeKey` for the REGISTRY read path
(`source:packages/skill/skill/src/index.ts`).

#### 4.6.3 Name grammar and the catalog-poisoning failure mode

- The grammar is kebab-case, `/^[a-z0-9]+(?:-[a-z0-9]+)*$/`
  (`source:packages/skill/skill/src/index.ts`), exposed as `isSkillName`
 and documented on `SkillSummary.name` as "kebab-case identifier".
rolebox role ids such as `emperor--chancellor` are NOT
  grammar-valid (`skill-provider.ts`).
- `validateCandidate` (`source:packages/skill/skill/src/index.ts`) throws
  on a grammar-violating name, a non-string or EMPTY description, an
  invalid `rank`, and a `provider` field that differs from the
  registered provider name.
- **Catalog poisoning.** `validateCandidate` is called from the
  provider-collection loop (`source:packages/skill/skill/src/index.ts`) but
  is not wrapped by the per-provider `try/catch` that guards `provider.list()`:
  a throwing `list()` is caught and skipped, but a malformed RETURNED candidate
  throws out of collection entirely — one bad candidate rejects every `list()`.
  rolebox therefore pre-filters by grammar with one warning per rejected name
  (`skill-provider.ts`), dedupes by name first-wins,
  falls an empty description back to the name, and echoes its own
  provider name on every candidate.

#### 4.6.4 Rank landscape and rolebox's rank-450 choice

Duplicate names are ordered by `rank`, then provider registration order, then
local order (`source:packages/skill/skill/src/index.ts`); only after that
sort is the first entry kept.

| Bucket | Rank | Citation |
|---|---|---|
| project-dsh | 100 | `source:packages/skill/skill-filesystem/src/index.ts` |
| project-agents | 200 | `source:packages/skill/skill-filesystem/src/index.ts` |
| runtime | 250 | `source:packages/skill/skill/src/index.ts` |
| custom | 300 | `source:packages/skill/skill-filesystem/src/index.ts` |
| user-dsh | 400 | `source:packages/skill/skill-filesystem/src/index.ts` |
| user-agents | 500 | `source:packages/skill/skill-filesystem/src/index.ts` |
| **rolebox** | **450** | `skill-provider.ts` |
| bundled | 600 | `source:packages/skill/skill/src/index.ts` |

**Rationale for 450.** Lower rank wins. Placing rolebox at 450 puts a
role-declared skill ABOVE the generic `custom` (300) and `runtime` (250)
buckets — the user explicitly configured these role skills, so they should win a
collision with an unrelated custom/runtime entry — while staying BELOW `bundled`
(600), so a first-party shipped skill keeps precedence on a name it deliberately
claims. rolebox skills are user-configured role knowledge: more specific than
the generic buckets, but not first-party harness content.

#### 4.6.5 Scope layering rule

A registration files into the layer of its CALLING context's scope: host rows
and repository plugins land in the GLOBAL layer, while a plugin mounted by an
agent preset's standing composition lands in that preset's layer. A read merges
the global layer with the viewing scope's chain — the nearest layer's entry wins
a duplicate name OUTRIGHT, and rank decides duplicates only WITHIN one layer
(`source:packages/skill/skill/src/index.ts`).

#### 4.6.6 Per-workspace, NOT per-session (verified limitation)

- A provider's `list()`/`get()` receive `SkillLookupOptions` = `{cwd?, signal?}`
  only (`source:packages/skill/skill/src/index.ts`). The registry reads
  the wider `SkillViewOptions` (`scope?`), but providers receive the
  same borrowed options object and read only their `SkillLookupOptions` contract
  from it — a provider CANNOT see the calling session or agent.
- rolebox's active-role selection IS per-session: `ActiveRoleStore` persists
  `{ version, sessions: [{ sessionId, roleId, updatedAt }] }`, keyed by
  `sessionId` (`src/platform/adapters/dsh/roles/active-role-store.ts`),
  read through the `ActiveRoleRef.snapshot()` seam (`skill-provider.ts`;
  `src/platform/adapters/dsh/roles/role-switcher.ts`).
- Because it cannot receive a session id, the provider advertises the
  workspace-wide union: the skills of {roles active in ANY recorded session}
  plus {the promoted default role}, walking each role's own skills and then its
  `subagents[].skills` recursively (`skill-provider.ts`). The
  result is per-workspace, not per-session.
- **Per-session precision is unreachable through the registration rolebox
  performs.** It would require registering a provider from a context scoped to
  the specific dsh agent object, so the registry files it into that agent
  preset's layer and a read from that scope sees it
  (`source:packages/skill/skill/src/index.ts`). Only an agent preset's
  standing composition mints such a context; rolebox registers once from the
  plugin's global context (`src/entries/dsh.ts`). The limitation is
  structural, not a rolebox gap.
- Graceful degradation: an absent `ctx.skills` is a no-op, never a boot gate
  (`src/entries/dsh.ts`); the service is deliberately not in the
  `inject` roster (`src/entries/dsh.ts`).

---

## 5. Profile bundle contract for a NON-workspace package (`@deepseek-ai/dsh` + `dsh-app-boot`)

### 5.1 Layout: `$DSH_HOME` and profiles

- `DSH_HOME_ENV = 'DSH_HOME'`; default home is `join(homedir(), '.dsh')`; display
  form `~/.dsh`. (`source:packages/util/home-paths/src/index.ts`)
- `resolveDshHome(configured?, env?)` precedence: explicit configured path >
  `$DSH_HOME` (non-blank) > `~/.dsh`; blank env treated as unset.
  (`source:packages/util/home-paths/src/index.ts`)
- Profiles live under `$DSH_HOME/profiles/<name>` (`PROFILES_DIR = 'profiles'`,
  `source:packages/boot/app-boot/src/profile.ts`; `resolveProfileDir`).
- Profile directory contains: `package.json` (deps + `dsh.profile.bundles` list),
  `cordis.patch.yml` (user's own patch layer), and a pnpm workspace
  (`pnpm-workspace.yaml`: `nodeLinker: hoisted`, `autoInstallPeers: false`).
  (`source:packages/boot/app-boot/src/profile.ts`; `initProfile` writes
  manifest + patch template + workspace)

### 5.2 Bundle package contract (`dsh.bundle`)

A **bundle** is any npm package whose `package.json` declares
(`source:packages/boot/app-boot/src/profile.ts`):

```json
"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
```

- `patch` is a **relative path** (from the package root) to the bundle's patch file.
- Resolution: bundle name resolves **installation-anchor first, then the profile
  directory** (`resolveBundleDir`,
  `source:packages/boot/app-boot/src/profile.ts`). So an in-box bundle
  always comes from the same dsh installation; an out-of-tree
  (profile-installed) bundle resolves from the profile's `node_modules`
  (pnpm-managed).
- Loading (`loadProfile`, `source:packages/boot/app-boot/src/profile.ts`):
  for each name in `dsh.profile.bundles`, read the package's `dsh.bundle.patch`,
  join to the package dir, parse that patch file; a listed bundle **without**
  `dsh.bundle` fails loud ("declares no dsh.bundle in its package.json").
- **Reference bundle**: `@deepseek-ai/dsh-base` ships `cordis.patch.yml` and
  declares `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }` in its
  package.json (`source:packages/bundle/base/package.json`).

### 5.3 `cordis.patch.yml` entry shapes

Patch files are YAML arrays of loader patch entries (the `cordis-plugin-include`
`PatchOptions`, `source:vendor/include/src/index.ts`):

```yaml
- id: <row-id>                      # target an existing row (config override / disable)
  config: {...}
  disabled: true

- insert:                           # insert one or more new rows
    - id: <row-id>
      name: <module-specifier>      # package name or relative module
      config: {...}
      disabled: false
```

- `EntryOptions` (what a row becomes after patching),
  `source:vendor/loader/src/config/entry.ts`:
  `{ id: string, name: string, config?: any, group?: boolean|null, disabled?: boolean|null, inject?: Inject|null }`.
- `!!js <expression>` scalars are evaluated by the loader at activation time
  (e.g. `!!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'`,
  `!!js dshHomePath('sessions')`, `!!js process.platform === 'win32'`) — the
  entry-list YAML dialect is `entryListSchema` from
  `source:vendor/include/src/index.ts`.
- Patch semantics (`applyEntryPatches`, `source:vendor/include/src/index.ts`):
  patches apply in order over the entry list; an `id`-targeted patch replaces
  the row's config **per-key, with no deep merge** — the override object is
  assigned field-by-field onto the row, so a `config:` override replaces the
  ENTIRE config object (any bundle-provided keys not re-declared in the override
  are lost); a patch matching nothing warns and is skipped;
inserted rows can be targeted by later patches.
  Live-verified with `applyEntryPatches` directly (config replaced, insert
  appended, unknown-id warned).
- A `name` can be a **bare package name** (`@deepseek-ai/dsh-tools`), a scoped
  sub-path (`@deepseek-ai/dsh-tool-subagent-control/list-agents`), or a relative
  module (`./foo.js`) resolved against `ctx.baseUrl` (the profile directory).
  (`source:packages/bundle/base/cordis.patch.yml` rows; loader `EntryTree.import`)

### 5.4 How the tree composes (boot order)

The profile tree is composed **over an empty root** `[]` (written to
`cordis.yml` as `# ... an empty entry list ...`), in this layer order
(`source:packages/boot/app-boot/src/profile.ts` module doc; boot in
`source:packages/boot/app-boot/src/index.ts`):

1. each bundle's patch list, in `dsh.profile.bundles` order;
2. the profile's own `cordis.patch.yml`;
3. the home-level `$DSH_HOME/cordis.patch.yml` (applies to every profile);
4. `--patch <path>` overlays (argv order);
5. the telemetry switch patch (`DSH_TELEMETRY_DISABLED` → disable the
   `session-telemetry-otel` row).

Mechanics: `composeEntries(layers)` = `applyEntryPatches([], layers.flat())`
(`source:packages/boot/app-boot/src/profile.ts`); `boot()` creates a root
`Context`, sets `ctx.baseUrl` to the config dir, provides `ctx.dshHomePath`, loads
the `Loader` plugin, mounts a root include (`cordis:include` with the patch
list), and awaits the tree (`source:packages/boot/app-boot/src/index.ts`).
Live-verified end-to-end with the real CLI:

```
live: DSH_HOME=/tmp/... dsh --profile headless --dump-default-config
live: → "# == @deepseek-ai/dsh-base" ... rows; hmr disabled by @deepseek-ai/dsh-headless overlay
live: dsh plugin --profile testp add /tmp/dsh-contract/test-bundle   (local bundle declaring dsh.bundle)
live: → profile auto-initialized, pnpm install ran, dsh.profile.bundles now:
live:   ["@deepseek-ai/dsh-base", "@dsh-contract-test/test-bundle"]
live: dsh --profile testp --dump-default-config
live: → "# == @dsh-contract-test/test-bundle" with the bundle's insert rows composed
```

### 5.4.1 rolebox plugin config options

Every option is optional — the rolebox plugin activates with the dsh-home
defaults alone (`roleboxDir` / `skillsDir` resolved on top of
`dshPlatformPaths()`, see §5.1):

| Option | Type | Default | Description |
|---|---|---|---|
| `roleboxDir` | `string` | `{dsh home}/rolebox` | Directory containing `role.yaml` files |
| `skillsDir` | `string` | `{dsh home}/skills` | Global skills directory |
| `defaultRole` | `string` | — | Role id (directory name) promoted to primary mode |
| `activeRole` | `string` | — | Top-level role id activated for new sessions that have no persisted selection. Useful for headless hosts with no role picker; a persisted selection or an explicit switch wins, and a team member session keeps its assigned role |
| `enabledNamespaces` | `string[]` | all | Composable tool filter: exact tool names or namespace prefixes (e.g. `hashline`, `graph`) allow, a `!` entry (e.g. `!web`) excludes, `"*"` allows everything; absent/empty registers every assembled tool. An exclusion always beats an allow, a negatives-only list means "all except those", and entries match CANONICAL tool names — the filter runs before the collision fallback (§5.4.2). A tool name the host already registered is registered as `rb_<name>` and logged instead of failing registration |

Set them by patching the rolebox row's `config` from the profile's own
`cordis.patch.yml` (applied after every bundle layer, §5.4):

```yaml
# ~/.dsh/profiles/<name>/cordis.patch.yml
- id: rolebox
  config:
    roleboxDir: /absolute/path/to/roles
    # An allow-list registers exactly the listed namespaces:
    enabledNamespaces: ["asset", "graph", "hashline", "lsp", "loop", "memory", "reference", "session", "signal"]
    # ...or keep everything and subtract only what collides with the host
    # (see §5.4.2) — replace the line above with:
    # enabledNamespaces: ["*", "!web"]
```

Because an `id`-targeted patch replaces the row's config wholesale (§5.3), keys
the bundle layer declared are lost unless re-declared in the same patch. A fully
configured example ships at `examples/dsh/cordis.patch.yml`.

### 5.4.2 Global `web_search` / `web_fetch` collision (verified at boot)

The dsh base profile already registers a **global** `web_search` / `web_fetch`
tool (via `@deepseek-ai/dsh-tool-web`). dsh's tool registry rejects a duplicate
name WITHIN one layer, so a profile in which that row is live and global fails
the boot when rolebox registers its own `web_search` / `web_fetch` / `web_read`
on top:

```text
tool "web_search" is already registered
```

**Where the collision actually occurs.** In the **preset-based `web` profile**
it does not occur at all: the `@deepseek-ai/dsh-web-app` layer disables the
host-plane `tool-web` row (`- id: tool-web` / `disabled: true` in
`@deepseek-ai/dsh-web-app/cordis.patch.yml`), and each agent preset mounts its
own `tool-web` in ITS layer instead. A read from a session scope therefore
resolves the preset's tool and the preset's entry wins outright ("Scoped tools
shadow globals", the tool-side counterpart of §4.6.5), so rolebox's global
`web_search` is registered without error and is simply shadowed at session
level. `enabledNamespaces: ["*"]` boots clean there: the probe reads from
rolebox's own (global) scope, where that name is free, so nothing is prefixed
and nothing fails. In a **base-backed profile** (no web-app layer) the
host-plane `tool-web` row IS live in the global layer, and that is where a
rolebox `web_search` collides and the boot used to fail.

**Automatic fallback (`rb_` prefix).** rolebox no longer fails that boot. Before
registering a tool it probes the name through the registry's public lookup —
`ctx.tools.get(name, scope?)`, the same structural read §3.1 documents (the
read is OPTIONAL on the registry mirror: a host or double without it means "no
probing" and exactly the previous direct registration path). A name the host
already provides is registered by rolebox as `rb_<name>` — a shallow copy
carrying the new name, with execute and presentation untouched, because those
callbacks are keyed by the canonical name at compile time — and one warning
names both. If the prefixed name is taken too, the tool is skipped with a
warning instead of failing the boot; a probe that throws counts as "free". The
graph-worker outcome entry (`graph_submit_outcome`) is
never renamed: the worker execution guard matches it by literal, so an occupied
name is warned about and skipped rather than silently broken. In the
preset-based profile above nothing is prefixed (the read is free at rolebox's
own scope); where a base-backed row does own the name, the
`rb_` variant is what a session resolving to the global layer actually sees.

**`enabledNamespaces` remains the explicit narrowing mechanism.** It still
matches CANONICAL names and runs FIRST — before any probe — so `["*", "!web"]`
excludes rolebox's `web_*` tools whether or not they would have been prefixed,
and a renamed tool is always one the filter allowed (a tool the filter dropped
is never probed and never renamed). `["*", "!web"]` and the automatic fallback
are independent choices: the exclusion means dsh's own web tools serve instead
of rolebox's, the fallback means rolebox's serve alongside them under distinct
names. Enumerating namespaces also avoids the overlap; the boot log's
`filteredTools` field names every tool a narrowed profile actually left
unregistered (§5.4.1), so neither choice is silent.

### 5.4.3 LSP tools

The DSH entry registers all 32 canonical `lsp_*` tools through `DshToolFactory`
and the host tool runtime. They are enabled by default, participate in
`enabledNamespaces` (include `lsp` in an explicit allow-list), and use the same
`rb_` collision fallback as other non-graph tools. `lsp_servers` lists discovery
without launching a language server; a file operation starts the appropriate
server lazily. No role-level `lsp:` configuration or automatic server installer
is provided.

Language-server child processes receive only an allowlisted environment (basic
shell/locale/Windows variables plus documented non-secret toolchain paths such as
`JAVA_HOME`, Go, Rust, Python and XDG variables); API keys/tokens and other host
variables are not inherited. Auto-detection requires both the server executable
and the language's project marker in the workspace or CWD (for example
`tsconfig.json`/`package.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`,
`compile_commands.json`/`CMakeLists.txt`), except bash-language-server which has
no file patterns. Open documents are bounded to the 32 most recently used
documents and 4 MiB of UTF-8 content; LRU-evicted documents receive
`textDocument/didClose`, forget document state and drop cached diagnostics, while
the current operation's document stays synchronized.

`DshLspService` owns managers per caller workspace. Workspace resolution uses
the host working-directory service, then session directory-change events, then
the session header, falling back to the caller context or process directory for
calls without session metadata. Concurrent sessions in one directory share a
server; different directories have separate processes and document/diagnostic
state. Sessions are tracked from their first LSP call. A directory-change event
transfers that session's workspace reference, and `session/disposed` releases it.
The final reference retires the old workspace immediately; accepted calls drain
before documents and servers close. Calls without a known session retain their
workspace only while calls are in flight. Plugin disposal also awaits retired
generations. Restarting a server causes the next file call to reopen its document.
Each shutdown request has a two-second deadline before process termination,
independent of ordinary request timeouts; the SIGTERM-to-SIGKILL grace period is
another two seconds. Draining accepted tool calls can take longer.

Workers can use registered LSP tools, including the three file-writing
formatting/code-action tools. The node role's `tools` policy can deny them,
including collision aliases; there is no separate default LSP write gate. See
[Worker tools](worker-tools.md) for the policy example.

File tools initialize and synchronize before checking server capabilities.
Canonical file URIs are shared by synchronization, requests and diagnostics on
POSIX and Windows; equivalent encodings in server publications are normalized
before cache/version lookup. Diagnostics use negotiated pull support or wait for push
publication within a five-second budget. Missing results return an unavailable
status, with a 30-second retry cooldown for the same version; later publications
are visible immediately. Quickfix requests use current diagnostic context after
edits. Closing a document removes its cached diagnostics. Dynamic registration
is not advertised or silently acknowledged. Failed initialization awaits
termination, consecutive startup failures are bounded and successful
initialization resets their count. Workspace-symbol queries use already
started servers. Unsupported capabilities remain explicit tool results.
See the packaged [LSP configuration guide](../skills/rolebox-config/references/runtime.md#lsp)
for binaries, filters, position encoding and example calls.

`tests/entries/dsh/lsp.test.ts` boots real Cordis, system-prompt and tool-runtime services,
then calls all 32 tools. `lsp_servers` only inspects discovery and manager state;
the other operations exercise a deterministic stdio server. Tests assert each
tool's success content, RPC methods and file-writing effects, and record server
spawns and document opens to verify concurrent startup and restart. They also
check reference-counted cleanup and unacknowledged shutdown. The suite calls a
real TypeScript language server when that executable is installed; that case
skips on hosts without it. Coverage includes cold/concurrent startup, workspace
changes, diagnostics after edits, restart, name collisions and plugin teardown.

### 5.5 `dsh plugin add` reconcile behavior

`dsh plugin` is a **thin pnpm forwarder** (`apps/cli/src/plugin.ts`):

1. `runPlugin(profile, args)` resolves the profile dir; if no `package.json`,
   `initProfile(dir, PROFILE_TEMPLATES[profile] ?? DEFAULT_PROFILE_BUNDLES)`
   (`source:packages/boot/app-boot/src/profile.ts`). Templates: `web` →
   `[dsh-base, dsh-web-app]`, `headless` → `[dsh-base, dsh-headless]`; default →
   `[dsh-base]` (`source:packages/boot/app-boot/src/profile.ts`).
2. Forwards args verbatim to `pnpm` with cwd = profile dir
   (`spawnSync('pnpm', args, {cwd: dir})`, `apps/cli/src/plugin.ts`). Relative
   path specs (`.`, `../x`) are anchored to the invoking directory
   (`anchorPathSpec`, `apps/cli/src/plugin.ts`). `dsh plugin --profile <name>
   add <pkg>` == `pnpm add <pkg>` in the profile.
3. On pnpm exit 0: **`reconcilePlugins(before, dir)`** (`apps/cli/src/plugin.ts`):
   reads the updated manifest, and for each dependency that **now resolves to a
   package declaring `dsh.bundle.patch`**, appends it to `dsh.profile.bundles`
   (dependency order); removes names that stopped being bundles; warns once per
   newly-added bundle-less dependency. Reconciliation is by **installed state**,
   not dependency diff — so `update` activates a package that gained its bundle
   declaration in a newer version.
4. pnpm missing → exit 127 with "install pnpm to manage profile plugins"
   (`apps/cli/src/plugin.ts`).

Live-verified: `dsh plugin --profile testp add /tmp/dsh-contract/test-bundle`
created the profile, ran pnpm (link install), and appended the bundle to
`dsh.profile.bundles`.

### 5.6 CLI surface (`@deepseek-ai/dsh` bin)

`apps/cli/src/bin.ts` (commander grammar):

```
dsh --profile <name> [args...]          # boot a profile
dsh web [args...]                       # alias of --profile web
dsh plugin --profile <name> <pnpm args> # forward to pnpm + reconcile (§5.5)
dsh --profile <name> --patch <path>...  # extra patch overlays
dsh --profile <name> --dump-config      # print composed tree (with user layer)
dsh --profile <name> --dump-default-config  # print bundle layers only
```

- Launcher parses only its own flags; everything after the first unknown token is
  handed to the booted app via `ctx.cmdlineArgs` (`apps/cli/src/profile-boot.ts`,
  `provideCmdline`). App plugins inject their own flag families
  (`@deepseek-ai/dsh-cmdline`).
- Source version is `0.1.5-rc.1` (`source:package.json`); the installed
  `@deepseek-ai/dsh-*` packages rolebox resolves against are the `0.1.5-rc.1`
  line (`node_modules`; verified by package manifest).

---

## 6. Dependency pinning & migration status (completed)

The migration to the `0.1.5-rc.1` line is **complete**. rolebox's `package.json`:

- every `@deepseek-ai/dsh-*` devDependency is pinned to **`0.1.5-rc.1`**
  (`dsh-client-locale`, `dsh-client-ui-conversation`, `dsh-client-ui-settings`,
  `dsh-client-ui-slots`, `dsh-invariants`, `dsh-llm`, `dsh-scope`, `dsh-session`,
  `dsh-session-persistence`, `dsh-skill`, `dsh-system-prompt`).
- `@deepseek-ai/cordis` is pinned to **`4.0.2`**.
- `@deepseek-ai/dsh-client-runtime` has been **removed** — zero references remain
  in the repo. Its successor surfaces are `@deepseek-ai/dsh-client-ui-slots`
  (the slot registry, §4.4.3) and `@deepseek-ai/dsh-client-ui-settings` (the
  `settings.section` seat, §4.4.7); `@deepseek-ai/dsh-client-ui-conversation`
  remains the source of the composer tool-row seat (§4.4.4) and
  `@deepseek-ai/dsh-client-locale` the i18n surface.
- The old `0.1.0-rc.6` published-npm-tarball installability verdict — including
  its "restricted `latest` dist-tag" analysis — is **superseded** and has been
  removed from this contract. The source checkout is the reference of record.

The structural boundary is unchanged: rolebox never imports `@deepseek-ai/*` at
runtime — the pins exist only to run the adapter's contract tests against the
real packages. Conformance of the structural mirrors is checked by
`scripts/verify-dsh-contract.ts` (§9).

---

## 7. Risks / flags

- **`[UNVERIFIED]`** — Behavior of `ctx.agents.create()` with a real
  `AgentFactory` (requires `@deepseek-ai/dsh-agent-loop`, a heavyweight package
  not part of this contract verification). The `AgentRegistry` surface and
  `AgentFactory` interface are verified from source; the loop's concrete
  create/resume behavior is not exercised here.
- **`[PARTIALLY VERIFIED]`** — `ctx.subagents.start()` with a real provider.
  **Implemented:** rolebox's registered providers delegate real spawning to a
  host provider by name — `DshAgentRegistrar.buildProvider().start()` forwards
  the resolved request to the provider named by `spawnProviderName` (default
  `"spawn"`, registered by `@deepseek-ai/dsh-subagent-spawn-in-process`), with a
  recursion guard against an agent-id collision
  (`src/platform/adapters/dsh/roles/agent-registrar.ts`; config wiring
  `src/entries/dsh.ts`). Covered by unit tests against a fake registry
  double and by the cordis e2e harness (`tests/integration/dsh/cordis-e2e.test.ts`,
  `tests/platform/adapters/dsh/roles/agent-registrar.test.ts`). **Still unverified:** a live
  end-to-end boot against the deployed dsh profile (`~/.dsh/profiles/...`) that
  proves a real child agent spawns, runs, and returns output through the
  installed `spawn` provider — the provider packages depend on the agent loop
  and are not exercised in this repo's verification.
- **`[UNVERIFIED]`** — `dsh plugin add` against a **registry-published** (not
  local-path) bundle; the live test used a local directory spec. The reconcile
  code path is identical (installed-state based), so risk is low.
- **`[UNVERIFIED]`** — `!!js` expression evaluation details beyond the examples
  seen in `dsh-base/cordis.patch.yml` (the loader's `evaluate` uses a
  context; exact available bindings are loader-internal). Documented examples:
  `process.env.X`, `process.cwd()`, `process.platform`, `dshHomePath(...)`.
- **API stability**: `0.1.5-rc.1` is a release candidate; all signatures above
  are pinned to that version. Cross-version drift is possible and re-verification
  is required before upgrading — use `scripts/verify-dsh-contract.ts` (§9).

---

## 8. Appendix: minimal working plugin skeleton (from verified surfaces)

```ts
import { Context, Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import dshTools, { defineTool } from '@deepseek-ai/dsh-tools';
import dshSession from '@deepseek-ai/dsh-session';

export const name = 'rolebox';
export const inject = ['tools', 'sessions'];   // wait for both services
export const Config = z.object({               // schemastery fork schema
  workspace: z.string().required(),
  maxDepth: z.natural().default(3),
});

export function apply(ctx: Context, config: typeof Config) {
  // register a tool — mount dsh-tools first (this plugin's inject already
  // depends on the bundle rows; in a full profile dsh-base provides them)
  const disposeTool = ctx.tools.register(defineTool({
    name: 'rolebox_dispatch',
    description: 'dispatch a subtask to a department worker',
    parameters: {
      task: { type: 'string', description: 'the subtask', required: true },
    },
    output: {
      schema: { type: 'object', properties: {
        ok: { type: 'boolean' },
      }, additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      // exec.signal — observe cancellation; return canonical JSON value
      return { ok: true };
    },
  }));

  // append to the session log
  // (session obtained via ctx.sessions.get(id) / .create() — see §4.1)

  return () => { disposeTool(); };   // fiber disposer
}
```

The bundle packaging side (what makes this a dsh profile bundle, §5.2-5.3):

```json
// package.json
{ "name": "rolebox", "version": "0.1.0",
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } } }
```

```yaml
# cordis.patch.yml
- insert:
    - id: rolebox
      name: rolebox
      config:
        workspace: !!js process.cwd()
```

Install into a profile: `dsh plugin --profile <name> add <rolebox-package-or-path>`.

---

## 9. Drift detector: `scripts/verify-dsh-contract.ts`

`scripts/verify-dsh-contract.ts` reads TypeScript declarations from a local dsh
checkout and compares them with rolebox's structural interfaces. It reports
missing or unexpected members for each check. Runtime checks cover activation,
scoping and lifecycle behavior.

It asserts, per seam:

- tool `ToolDefinition` / `ToolSchema` / `ToolOutputDefinition` members;
- `SkillProvider` / `SkillCandidate` / `SkillDefinition` members;
- the `SubagentCapabilities` key set (`agentOptions`, `agentPreset`,
  `outputSchema`, `depthLimit`) and `SubagentProvider` members;
- `SessionStore` / `Session` methods;
- the `SessionEvent` envelope keys (`type`, `seq`, `time`, `data`);
- the cordis `Plugin.Base.Config` slot (must stay a `StandardSchemaV1`);
- the Workbench mirror of `AgentPresetRegistry.register`, `EntryTree.entries`,
  the Loader `Entry` fields it reads (`options`, `disabled`, `ctx`, `parent`),
  and the Cordis service lookup's four-argument `internal/get` waterfall;
- the `dsh.bundle.patch` row shape (every row key must be a loader
  `EntryOptions` member);
- the four client slot keys rolebox contributes into
  (`conversation.input.right`, `settings.section`, `conversation.view`,
  `tool.call.toolview`). Conversation views use list ids and labels rather than
  Sidebar tab-type registrations.

**Invocation (developer-local by design).** It is NOT wired into CI and never
vendors or clones dsh:

```sh
DSH_SOURCE_DIR=/path/to/harness-source node --import tsx scripts/verify-dsh-contract.ts
```

Add `--workbench` to run only the preset host checks. They use
`packages/preset/agent-preset-registry/src/index.ts`,
`vendor/loader/src/config/{tree,entry}.ts` and
`vendor/cordis/src/{events,reflect}.ts` from the checkout. The detector can
read a release tag without building it. The Web preset runtime test above
checks registration, disposal and same-ID handoff through the host's reload paths.

- When `DSH_SOURCE_DIR` is **unset** it prints a notice and **exits 0**, so CI
  stays green.
- When set it reads the checkout **read-only** and exits non-zero (1) with a
  per-seam diff on any drift.
- The source paths it reads are those in §0 (e.g.
  `packages/core/tools/src/index.ts`, `packages/subagent/subagent/src/types.ts`,
  `packages/core/session/src/index.ts`, `vendor/cordis/src/registry.ts`,
  `vendor/loader/src/config/entry.ts`,
  `packages/client/ui-conversation/src/client/contract/slots.ts`,
  `packages/client/ui-settings/src/client/contract/slots.ts`).

Run this gate against the checkout before/after a dsh version bump; every
citation in this document should also be re-checked at that time.
