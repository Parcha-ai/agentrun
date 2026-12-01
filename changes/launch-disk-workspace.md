---
packages: @parcha/agentrun-serve
kind: breaking
---
A launch disk now belongs to the first workspace that names it: on an API-only server, a run in a workspace (`AgentRun-Workspace`) whose `archil_disk` another workspace's run named first is `422` at `archil_disk.disk_id`, in the words of a disk Archil does not have, and no run is made. A backend that gave one disk to several tenants gives each tenant its own disk. A request with no header names any disk and binds none.
