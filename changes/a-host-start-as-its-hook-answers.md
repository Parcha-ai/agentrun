---
packages: @parcha/agentrun-serve
kind: fix
---
A host behind the launch hook can start a firing's run at the moment it answers the hook. The firing being started no longer counts against its own start; another firing the host took, or a run at work, still does.
