---
packages: @parcha/agentrun-serve
kind: breaking
---
A launch disk now belongs to the first workspace that names it: on an API-only server, once a run in a workspace (`AgentRun-Workspace`) names an `archil_disk`, every other caller naming it, a run of another workspace or a request with no header, gets `422` at `archil_disk.disk_id`, in the words of a disk Archil does not have, and no run is made. A backend that gave one disk to several tenants gives each tenant its own disk. A request with no header still names a disk no workspace has bound, and binds none.
