---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex
kind: fix
---
A long Codex run no longer fails with `413 Payload Too Large: the body is too large` once its conversation passes the model proxy's 32 MiB bound. Codex resends the whole conversation with every request, and each earlier reasoning item's encrypted content and each image's or file's base64 grow it without counting toward the context its compaction watches. A request over the bound is now fitted (`fitResponsesBody`, `ProviderPolicy.fit`): the reasoning items of its oldest part are dropped, and that part's images and files become a line saying they were left out. Words, calls, tool outputs and the newest eighth of the input are never touched. The part grows in whole blocks of 32 items from the conversation's start, so successive requests keep sharing their prefix. A request that still can't fit is refused 413 in words that say so. A policy without `fit` keeps the old bound.
