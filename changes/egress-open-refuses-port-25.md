---
packages: @parcha/agentrun-computer
kind: feature
---
A computer whose network is `open` no longer reaches port 25. The egress proxy that carries an open computer's connections (computerd's on a hosted computer, the proxy container's on Docker) refuses port 25, mail between mail servers, before any lookup: 403 with `x-egress-refused: port-25` (SOCKS reply 2), in words that point to a mail provider. A program that sends mail through its provider on 465 or 587, or through the provider's HTTPS API, is unchanged, as is every other port. A host list already took ports 80 and 443 alone, and `none` has no proxy; neither changes.
