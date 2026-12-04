---
packages: @parcha/agentrun-computer
kind: breaking
---
A hosted create that installs the daemon now uploads its gzip (about 42% of the binary) and unpacks it as root in the machine, so the upload over exec or a vendor's file API sends less than half the bytes; the gzip is made once per daemon file, beside the vendor's create, and the sha256 read back is the unpacked daemon's. Archil's upload, which gzipped the daemon itself, now sends that one gzip as it is. Who breaks: a hosted image that installs the daemon (every host but dial, Docker and baked starts, Orgo included) now needs `gzip` on its PATH, as it needs `sha256sum`; one without it refuses the create with "installing the daemon at /opt/agentrun/computerd failed".
