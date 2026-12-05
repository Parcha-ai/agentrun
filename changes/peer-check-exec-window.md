---
packages: @parcha/agentrun-kernel
kind: fix
---
The model proxy's peer check no longer refuses the session's own process when a scan lands while a child it just started is in the middle of its exec. The kernel gives the child its new program before it closes the child's close-on-exec descriptors, so for that moment the child looks exec'd and still holds a copy of the connection. The check now looks again, as it does for a child between fork and exec, while such a child shows only that state: its command line not laid out yet (`/proc/<pid>/cmdline` reads empty), every copy of the socket it holds close-on-exec, and the proxy's own user namespace. A child that has exec'd and kept the socket is still refused at once, even one that marks its copy close-on-exec again.
