---
packages: @parcha/agentrun-serve
kind: feature
---
The server image runs Node.js 26.13.0, the official build, in place of Node 24.22.3, for the runner and every run process. A runner pod with 2 GB and 1 vCPU holds 20 pi loops where it held 16 on Node 24 with the same code, the runner's idle memory drops from about 170 to 134 MiB, and a run process starts about 0.4 s sooner, with the same CPU per step. `install-node.sh` still verifies both signatures of the release's `SHASUMS256.txt` and the tarball's checksum, now against the signer of the 26.13.0 release (`C82FA3AE1CBEDC6BE46B9360C43CEC45C17AB93C`). The packages' `engines` floor (`>=24.22.3`), `.nvmrc` and the CI Node are unchanged: Node 24.22.3 and later still run AgentRun from a checkout or from npm.

Node 26's binary links `libatomic`, which the Debian slim base lacks: each stage that takes the Node also takes `libatomic.so.1` into `/usr/lib/<multiarch>`, where the jailed panes can read it. The computers' own images (the box recipe, the default Docker recipe and the media image) keep Node 24.22.3: their tests no longer require the server image's version, so their recipe hashes and the relay's pin do not move.
