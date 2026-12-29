---
packages: @parcha/agentrun-serve
kind: fix
---
fal calls on a hosted run whose agent disk was saved before regions were recorded work again. The fal tool names its delivery folder by the run's workspace and its agent's disk id, and it now reads only that id. Before, it also resolved the disk's region, and with the default region set only in the server's environment (no stored Archil settings) every fal call failed with "The Archil disk in settings row ... has no usable region" before any job was made. The region-resolving reads used to mount and place disks are unchanged.
