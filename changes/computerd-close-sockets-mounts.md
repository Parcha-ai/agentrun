---
packages: @parcha/agentrun-computer
kind: fix
---
computerd's start, as root before it listens, takes others' access off the world-writable unix sockets under `/run`. That walk now goes into a mount below `/run` only when the mount is a tmpfs or ramfs, where services leave their sockets (systemd's `/run/user/<uid>`, say). It tells a mount point from the kernel's mount table, so it never calls into a FUSE or network disk, or one of the kernel's views. It is also bounded at 10 s, and past that computerd refuses to start in words, rather than leave a socket it did not reach open to the computer's programs. Before this, a FUSE disk mounted under `/run` was walked whole over the network, and a disk holding a large tree held every box on it past its hello. The mount-table reader the socket probe used moved to the daemon's `mounttable` package, which both now share. Takes effect in a computer whose computerd is built from this release.
