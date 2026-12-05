---
packages: @parcha/agentrun-serve
kind: docs
---
The served OpenAPI document's `info.x-agentrun-serve.description` names `monid_web` and how a row is read: a monid endpoint's exact `<provider>/<endpoint>` row when there is one, else its provider's row, which covers every endpoint of that provider. A host that read the table provider first would hide `exa/contents` beside `web_search` alone. The README says which endpoints are `web_fetch`'s work and that a provider's wildcard gets one `built_in_web` warning.
