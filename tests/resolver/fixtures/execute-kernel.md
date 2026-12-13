---
name: execute
description: Execute the approved plan with per-step verification
phase: execute
priority: 20
consumes: plan
params:
  plan: ""
requires_evidence: [lsp_diagnostics, test]
continue_max: 30
observe:
  - on: tool_after
    tool: todowrite
    sync_todos: true
  - on: activate
    inject: "If {plan} param is set, read .rolebox/plans/{plan}.md to find the resume point."
continue_until:
  all: [plan_todos_complete, evidence_met]
---

Local fixture body for the execute kernel contract.
