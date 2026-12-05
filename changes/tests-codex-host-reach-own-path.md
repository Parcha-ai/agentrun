---
packages: repo
kind: ci
---
The Codex code-mode host-reach test counts only connections its script could have made to its loopback trap: a request for the test's own random path, a connection that sends no request line within a second, or anything that is no HTTP request. An HTTP request for another path, which a host may send to every new loopback listener, is reported as a test note and not counted. Before, such a probe failed the test with "the loopback server took no connection".
