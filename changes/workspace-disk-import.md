---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL: `POST /v2/workspace/disk/import` copies an agent's folder from another Archil disk onto the workspace's own disk, into the folder of the workspace's agent with a given external reference (an id is reserved for it when the agent is not made yet, and its first run takes that id). The disk read from is opened to list and read only. Only the server's own token in a workspace may call it, and only for a disk one of the agent's runs used, that only this workspace's runs used, and that is no workspace's own, no other workspace's agent's own and held by no other workspace, for an agent in no workspace or this one. The answer lists each file with its size, the source's etag, the MD5 of the bytes read, and the size, etag and MD5 the destination holds after it is read back. Archil listings now carry each object's etag.
