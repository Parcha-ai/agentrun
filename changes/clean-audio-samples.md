---
packages: @parcha/agentrun-serve
kind: fix
---
VEED Clean Audio quotes now round played time to the nearest second before counting started minutes. For example, 60.25 seconds counts as one minute. The server image can measure single-track AAC in M4A files up to 180 seconds. Longer M4A files and uncertain measurements keep the estimated maximum.
