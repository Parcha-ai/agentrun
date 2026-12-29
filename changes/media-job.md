---
packages: @parcha/agentrun-serve
kind: feature
---
The runner can checkpoint a media job between submission and collection. If a submit reply is lost, it checks the gateway for a receipt. Without a verified receipt it reports an unknown outcome and never submits that step again.
