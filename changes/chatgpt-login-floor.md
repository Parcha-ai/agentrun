---
packages: @parcha/agentrun-serve
kind: fix
---
Runs on a ChatGPT login (`model_access` provider `chatgpt`) now wait until every live runner is 0.1.0-beta.1537 or later, the first release that runs them and can hold Codex's network. The floor was 0.1.0-beta.1800, a placeholder no release had reached, so `chatgpt` was refused while any released runner was live. While an earlier runner is live, `features.model_login_providers` leaves `chatgpt` out and a start with it is refused with 503 `unavailable`; upgrade the runners to clear it. A Claude login's runs are not affected.
