---
packages: @parcha/agentrun-serve, @parcha/agentrun-workflow-ui
kind: feature
---
The console's three words now cover every state of a run. One that hasn't begun reads Working, and says whether it waits for a free place or starts where the server tells the two apart. A cancelled one reads Resting. A workflow somebody paused reads Needs you, and Mission Control lists it, for no step of it starts until somebody resumes it. Agent Factory sorts its cards by the same words. A workflow run that hasn't begun and has spent nothing says no cost, in its header and in its graph's bar. The API's statuses are unchanged.
