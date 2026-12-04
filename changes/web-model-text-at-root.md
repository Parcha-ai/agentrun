---
packages: @parcha/agentrun-web
kind: feature
---
- `searchText(answer)` and `webFetchText(answer)`, the text a model reads for each tool's answer, are exported from the package's entry. They stay there: neither moves to `@parcha/agentrun-web/server`.
