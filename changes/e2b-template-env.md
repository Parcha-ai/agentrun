---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: feature
---
`AGENTRUN_E2B_TEMPLATE` names the E2B template every E2B computer starts from, in place of the published box template. Build it from the box template, so it keeps Archil's client and the desktop. A provider's `imageEnv` now wins over its `prepareImage()` as well as over its `defaultImage`: where the operator names the image, nothing is prepared. A blank value is unset.
