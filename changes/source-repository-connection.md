---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: feature
---
Source deployments can add optional GitHub repository access through an existing per-run connector without uploading application code or changing the imported setup. Each managed revision grants only repository contents and directory listings for one reviewed repository and immutable commit, preserves the source approval policy, and refuses unsafe paths before dispatch. Pending account selection blocks deployment; explicit removal or replacement reconciles the managed definition while retaining earlier revisions. The Console displays relative-path constraints and retains them when saving unrelated agent edits.
