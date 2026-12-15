---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: feature
---
On Archil, in a region where Archil runs its serverless calls, agents with `read` get `grep` under the same permission. The server searches the run's folder with Archil's own search, without starting a sandbox or running a shell command. Give a regex in `pattern` and optionally a relative `path`, a `glob` and `maxMatches`. Results may be sampled. Searches skip large files and report when they hit the match limit or deadline. A search that includes a folder reserved for an MCP tool's filed answers is refused. A glob longer than 256 characters is refused, and a glob is matched in one pass over each path, so a glob with many `*`s no longer stalls the server. Where the region has no serverless exec, the tool list is unchanged. Other kernel hosts can opt in with `grep: true` on `hostToolDefs` and `createRegistry`.
