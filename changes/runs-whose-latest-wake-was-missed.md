---
packages: @parcha/agentrun-serve
kind: feature
---
`GET /v2/runs?scope=wake_missed`, and the same on an agent's runs route, lists the unarchived completed runs whose latest wake was missed (`wake_missed`), newest start first, whatever their age, without reading any failed run. It takes `agent`, `revision`, `label` and the request's workspace, and pages by `next_cursor`: a page can be short or empty while more follow.
