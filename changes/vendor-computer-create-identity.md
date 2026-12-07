---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
New hosted run computers and phones use server-specific create requests on supported providers, so two servers sharing a vendor account can start computers independently. A phone request already recorded keeps its original identity. Hosted computers carry a server label when it fits in the vendor's metadata.
