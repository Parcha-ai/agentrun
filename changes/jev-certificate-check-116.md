---
packages: @parcha/agentrun-serve
kind: fix
---
The bundled `certificate-check` template uses the TypeSafe default, Jev 1.16.0, for both inspection and the second look. A certificate type score of at least 0.60 and a consistent name score of at least 0.65 pass those checks. All six checks must still pass for automatic acceptance. The rejection thresholds and the second look for uncertain cases stay the same.
