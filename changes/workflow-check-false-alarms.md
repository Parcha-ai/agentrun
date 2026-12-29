---
packages: @parcha/agentrun-dsl, @parcha/agentrun-workflow-ui
kind: fix
---
Validation reads the fields a code step returns from a function block, or beside a spread, so a workflow whose output comes from such a step no longer warns that no step declares it. In the step form, a problem found in Advanced opens that section without moving the focus out of the field being edited.
