---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
A run's computer can mount its workspace's whole disk and start in its agent's folder (off by default). A start with `one_file_system: "workspace"` is taken where the run's folder is on an Archil disk laid out for it and its computer mounts a shared disk, and `capabilities.features.whole_disk` says whether this server can give one. While somebody outside can reach such a run, its turn's computer mounts the agent's folder alone, at the same path. While a computer that mounted the disk does not answer, no run of its agent begins or goes on at another, and it is ended once it is read again; a shared mount that goes away ends its computer. A run deleted by itself saves what its computer holds before its folder goes. Box images have to be built again: the mount helper gained an option.
