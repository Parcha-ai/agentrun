---
packages: @parcha/agentrun-serve
kind: fix
---
With more than one server on a store, one of them takes each time a schedule or a polled trigger comes due. The others write nothing and do not poll the source for it. A poll starts from the position the store holds, whichever server kept it. An edit that leaves a trigger's schedule alone (its name, its target) no longer puts back a next time that a timer moved on while the edit was checked.
