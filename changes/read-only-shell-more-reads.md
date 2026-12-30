---
packages: @parcha/agentrun-serve
kind: feature
---
A read-only shell (`bash: {policy: "read-only"}`) accepts more read commands: `;` after a `cd`, when every later command holds from every folder the line could be in; quoted glob patterns in git's paths after `--` and after `find -path`; and several line ranges in one `sed -n` script (`'1,4p;9p;20,$p'`).
