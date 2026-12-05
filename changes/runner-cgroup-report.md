---
packages: @parcha/agentrun-serve
kind: feature
---
A runner says at its start what its cgroup allows, on one `event=runner_cgroup` line: the cgroup version, its own cgroup directory, whether that directory and its `cgroup.subtree_control` are writable, the controllers there (on v1, those its membership names), and `delegable`, true when each run could have a cgroup of its own (cgroup v2, both writable, the memory controller there). It only reads: `/proc/self/cgroup`, `cgroup.controllers` and access(2) checks, nothing made or written.
