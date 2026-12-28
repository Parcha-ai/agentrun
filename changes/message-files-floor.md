---
packages: @parcha/agentrun-serve
kind: fix
---
A server that takes files on a message (`AGENTRUN_MESSAGE_FILES=1`) now takes them beside runners from 0.1.0-beta.1479 on, the first release that puts them into the run. It named a later release before, so it refused such a message with 503 and showed `features.messages.files` as false beside runners that could.
