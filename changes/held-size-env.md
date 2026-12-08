---
packages: @parcha/agentrun-serve
kind: feature
---
A sized held computer now tells its programs the size it got. When POST /v2/computers/held or `computers_start` answers a sized sandbox or desktop up, its size (the answer's `size`, as JSON) is written to `/etc/agentrun/size` on it, and the answer's new `size_file` says where (null for no known size, or when the computer refused the write; the computer stays up either way). Commands started with POST /v2/computers/held/{id}/exec or `computers_exec` get `AGENTRUN_CPUS`, `AGENTRUN_MEMORY_MB`, `AGENTRUN_DISK_GB` and `AGENTRUN_SIZE`, each where the size says it, beside their own env, which wins a name both set. Read these rather than `nproc` or `free`: inside a Modal sandbox `nproc` counts physical cores and `free` shows a smaller request than the limit its programs get.
