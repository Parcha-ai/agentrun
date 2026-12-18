---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
Modal's size catalog now says the size its create gives a sandbox or a desktop with none asked: 2 CPUs and 4 GiB, its `default` (the adapter's own when a request names no CPUs or memory). A held Modal computer started with no size, a GPU computer included (its create sizes one as any other), answers `size: {via: "default", name: "default", cpus: 2, memory_gb: 4}`, as an unsized Daytona one already answered Daytona's default, and its size file and `AGENTRUN_*` env follow it, so its programs read a size whether or not one was asked. GET /v2/computers/providers shows it as an unsized pick's `size` and among Modal's sizes. A provider that declares no default (E2B, for one) still answers `size: null` and writes no file.
