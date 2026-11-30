---
packages: repo
kind: docs
---
The Deploy on Railway button now deploys the republished template, `agentrun-2`, which sets `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` to 45 itself. A project made from it needs no variable set by hand after the deploy: a redeploy waits out the runner's stop and a ChatGPT renewal. A project made earlier from `agentrun-1` keeps its own variables; set `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` to `45` in its Variables and redeploy.
