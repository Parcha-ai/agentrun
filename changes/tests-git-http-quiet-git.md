---
packages: repo
kind: ci
---
The serve tests' Git server fixture (`test/fixtures/git-http.mjs`) no longer runs Git's automatic maintenance after a fixture commit. Newer Git runs it detached by default, so it could still be packing the work repository's loose objects while `pullRepo`'s local clone copied them, and the clone failed with "failed to copy file to '…/objects/…': No such file or directory" (`pr-checkout`, in a pull request's CI on Git 2.55). It is the same fix `source-snapshot`'s fixtures got.
