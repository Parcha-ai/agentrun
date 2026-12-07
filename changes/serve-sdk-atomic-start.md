---
packages: @parcha/agentrun-serve
kind: fix
---
Save backend SDK runs and their evidence inboxes together. A start can recover its receipt when the commit succeeds but its reply is lost. A start that loses a race with a learning source purge leaves no run or inbox behind.
