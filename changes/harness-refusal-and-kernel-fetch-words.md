---
packages: @parcha/agentrun-serve
kind: fix
---
A harness the server knows but does not offer is still refused 409 `harness_not_allowed`. Its words now say where the harnesses it offers are listed: `Harness goose is not offered on this server: GET /capabilities lists the harnesses it offers.` They still name no setting and no list of their own. A harness the server does not know at all is a different refusal: 422 on `definition.harness` with the ids a definition may name, as before. The provider field of the web_fetch and browser tool settings, in an agent's `definition.tool_settings` and in the server's `/settings/tools`, now says what `kernel` is for that tool. On web_fetch it is AgentRun's own guarded direct fetch (a fetch's result says `via: direct`), not Kernel's hosted browser and no `KERNEL_API_KEY`. On browser it is Kernel's hosted browser.
