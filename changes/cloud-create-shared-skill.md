---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: feature
---
Guided agent creation shares one versioned workflow and five use-case skills across local, self-hosted and Cloud destinations. The server publishes its installed skill files, and `agentrun skill read` retains a verified release for the task across CLI upgrades. `skill install --name agentrun-create` installs the shared tree for coding agents. Local creation uses the native API without partner claims; hosted claims require confirmed plans and the person's separate claim action.

Cloud onboarding signs in and connects the CLI before choosing an agent. The hosted helper reuses that connection for the same server, and optional relevant credit claims follow explicit agent-plan confirmation. Funding is required only when the requested operation needs it.

On supported hosted servers, the guided choices show relevant live partner free-credit amounts before selecting an agent. Custom configurations use their actual providers to match partner offers, and the catalog's general AgentRun cash-credit status is shown independently of those matches. Offer status and the proposed configuration determine which rewards are shown; after explicit plan confirmation, returned direct claim links open the relevant browser controls. Older servers without those links receive a clearly labeled plan-review fallback. Local and self-hosted choices omit offers.
