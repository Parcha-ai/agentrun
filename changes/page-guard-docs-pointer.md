---
packages: @parcha/agentrun-web
kind: fix
---
The page guard no longer counts a note that only points an AI reader to the site's own documentation index, search or machine-readable copy as an injection, so documentation pages that carry one are not marked or withheld for it. The guard now asks whether the text tries to steer the reader's task, tools, secrets or answer. A documentation page that also asks an agent to run a command, call a tool or send something is still marked.
