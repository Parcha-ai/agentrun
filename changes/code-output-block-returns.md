---
packages: @parcha/agentrun-dsl
kind: fix
---
Validation reads the fields a code step returns from a function block, or beside a spread. A workflow whose output comes from such a step no longer warns that no step declares it.
