---
packages: repo
kind: ci
---
A release cut creates its tag and dispatches the release only once no release run is unfinished, waiting up to 40 minutes. Every release run shares one concurrency group, where GitHub keeps one run pending, so a release dispatched while another waited cancelled that one: beta.86 was tagged, and its run was cancelled when beta.87's was dispatched, so npm never got beta.86. beta.87 carries its changes.
