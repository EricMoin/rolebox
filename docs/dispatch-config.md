# Dispatch Configuration

> Part of the rolebox documentation. See [README](../README.md) for overview.

## Dispatch block in role.yaml

Override defaults for subagent dispatch via the `dispatch:` block:

```yaml
dispatch:
  maxInputTokensPerRequest: number  # Max cumulative input tokens per request (default: unlimited / opt-in)
  maxOutputTokensPerRequest: number # Max cumulative output tokens per request (default: unlimited / opt-in)
  maxCostPerRequest: number         # Max cumulative cost (USD) per request (default: unlimited / opt-in)
  maxInputTokensPerSession: number  # Max input tokens per dispatched session (default: unlimited / opt-in)
  maxCostPerSession: number         # Max cost (USD) per dispatched session (default: unlimited / opt-in)
  budgetSampleIntervalMs: number    # Budget sampling interval in ms (default: 30000)
  backgroundStaleTimeoutMs: number  # Stale timeout for background tasks (default: 900000)
  syncPromptTimeoutMs: number       # Timeout for sync prompt (default: 600000)
```

Role-level YAML values must be finite positive numbers (`typeof number`,
`Number.isFinite`, `> 0`); booleans (`true`), quoted/numeric strings
(`"300000"`), `.nan`, `.inf`/`Infinity`, `0` and negative values are warned about
and omitted instead of being coerced. Exact `{env:VAR}` placeholders that resolve
to a numeric string remain accepted for the documented interpolation below;
arbitrary numeric strings in role YAML do not. Valid values are merged from the
selected primary role's `dispatch:` block. Environment overrides are parsed from
environment strings as finite positive numbers; non-finite (`Infinity`/`NaN`),
invalid, empty and non-positive values are ignored.
Request-level limits are cumulative across all dispatched sessions of one parent
request and are checked by launching/reopening dispatch and during sampling.
When a request limit is exceeded, the parent's running tasks are cancelled; a
per-session limit cancels only that session. Sampling records the per-session
usage delta so repeated samples do not count the same transcript twice, and an
overlapping sampling pass is skipped. Limits enforce direct dispatch only; use
graph node budgets for declared graph execution.

## Dispatch environment variables

Override dispatch configuration globally via environment variables (takes precedence over role.yaml `dispatch:` block; non-finite, invalid, empty or non-positive values are ignored):

| Variable | Description | Default |
|---|---|---|
| `ROLEBOX_DISPATCH_BG_STALE_MS` | Background stale timeout (ms) | 900000 |
| `ROLEBOX_DISPATCH_MATERIALIZE_TIMEOUT_MS` | Result fetch timeout (ms) | 10000 |
| `ROLEBOX_DISPATCH_RESULT_RETENTION_MS` | Result file retention (ms) | 3600000 |
| `ROLEBOX_DISPATCH_MAX_INPUT_TOKENS_PER_REQUEST` | Max cumulative input tokens per request | unlimited / opt-in |
| `ROLEBOX_DISPATCH_MAX_OUTPUT_TOKENS_PER_REQUEST` | Max cumulative output tokens per request | unlimited / opt-in |
| `ROLEBOX_DISPATCH_MAX_COST_PER_REQUEST` | Max cumulative cost (USD) per request | unlimited / opt-in |
| `ROLEBOX_DISPATCH_MAX_INPUT_TOKENS_PER_SESSION` | Max input tokens per dispatched session | unlimited / opt-in |
| `ROLEBOX_DISPATCH_MAX_COST_PER_SESSION` | Max cost (USD) per dispatched session | unlimited / opt-in |
| `ROLEBOX_DISPATCH_BUDGET_SAMPLE_INTERVAL_MS` | Budget sampling interval (ms) | 30000 |
| `ROLEBOX_METRICS` | Enable dispatch metrics (set to any truthy value) | unset |

`task_budget` only reports the current tool-context session's own request
budget; another session ID returns the same no-budget result as an unknown
session.

## Environment variable interpolation

Use `{env:VARIABLE_NAME}` anywhere in role.yaml. Resolved at startup.

```yaml
model: "{env:PREFERRED_MODEL}"
prompt: |
  You work for {env:COMPANY_NAME}...
```
