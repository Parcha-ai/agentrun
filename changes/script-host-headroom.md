---
packages: repo
kind: ci
---
A new test runs one JavaScript and one Python codemode script in the jailed script host under the jail's address-space limit. The limit is `defaultMemory` in `runas/jail/main.go`. The test fails if the host's peak address space leaves less room than one more Worker needs on the Node it runs on, or less than 1 GiB. Past that limit, V8 can't reserve a new Worker's code range and the host dies before it is ready, with no error a script can catch. So a Node or engine upgrade that grows the host's reservations would otherwise end every jailed Python script at its start, and no test would notice. The CI job that builds the jail runs the test through the real jail. Other jobs run it through a stand-in that sets the same limit.
The same job also runs the test on the Node the image ships (the Dockerfile's `NODE_VERSION`, 26.13.0). That run fails until the jail's limit is raised: on Node 26 the Python host's peak of 7.41 GiB leaves 0.59 GiB under 8 GiB, which is less than one Worker (0.88 GiB).
