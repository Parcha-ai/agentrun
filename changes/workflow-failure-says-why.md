---
packages: @parcha/agentrun-serve
kind: fix
---
A workflow run that fails at a node now says why in its error: `failed at <node>: <the failure's message>` (one line, at most 300 characters), not `failed at <node>` alone. A node whose delivery attempts were all refused names what refused the last one, for example `failed at summary: summary did not submit (its delivery attempts are spent; the last was refused: submission does not satisfy the schema: /answer: must be string)`.
