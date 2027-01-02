---
packages: @parcha/agentrun-harness-codex
kind: feature
---
Codex accepts tools whose input schema contains a `not` rule: `not` is stripped from Codex's copy of the schema, described in the tool's description, and checked against the original schema before the tool runs so calls that break the rule are refused unrun.
