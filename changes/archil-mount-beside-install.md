---
packages: @parcha/agentrun-computer
kind: feature
---
A hosted computer with an Archil folder now mounts it while computerd is being staged and installed, rather than after (about 0.6 s off each create on E2B). Root-only still runs before both. The helper steps that run computerd still wait for the install: `serve` always, and the mount itself when the folder goes through an egress gateway, whose relay is computerd. An install that fails is still the create's error. Its folder is let go before the delete, whether or not the mount got that far. `archilMount` takes `installed`, the install's promise, for this.
