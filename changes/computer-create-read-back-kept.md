---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A sandbox's first tool call on a hosted provider (E2B, Modal, Daytona and the rest) no longer waits for a second read of the computer it just made. A hosted create now answers the run's folder as it read it back from inside the computer (`CreatedComputer.mount`), held there to the one its spec asked. A create of a request already made answers the mount its read of that computer found. serve's attach of the run's folder takes that read-back and still holds it to the run's folder, epoch and hold, refusing any other in the same words. Before, every start asked the provider's `attach` again, which opens a connection of its own and repeats the vendor's get, the daemon's report, the network probe and the mount read that create had just made (`computer.attach` was 3.6 s on Daytona on staging). A computer whose create read no mount back is still read back through `attach`.
