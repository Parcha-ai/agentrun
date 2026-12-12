---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A Daytona GPU computer that names no image now starts on a server whose operator names a box snapshot (`AGENTRUN_DAYTONA_SNAPSHOT`). Before, the router judged such a start by the box snapshot, which Daytona's GPU computers never start from, so it skipped Daytona for every GPU ask with "a GPU computer here starts from daytona-gpu or default alone", and a run's start sent that snapshot with the GPUs, which Daytona's `check()` refused. Both now use the provider's GPU image (`gpuStartingImage`: the first of `gpu.images`, Daytona's GPU snapshot) where the image the computer would start from is not one its GPUs take, and the box snapshot is neither prepared nor sent. A GPU start that names the operator's snapshot by name is still refused in the same words. Servers with no `AGENTRUN_DAYTONA_SNAPSHOT`, and providers whose GPUs take any image (Modal), are unchanged.
