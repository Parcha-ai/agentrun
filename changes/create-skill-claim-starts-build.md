---
packages: @parcha/agentrun-serve
kind: docs
---
Agent creation says that a build can wait for verification as well as for credits, and that a claim completed on the plan card starts the waiting build by itself. The skill no longer asks the person to press **Continue building** after such a claim; that action is for funds added or verification done elsewhere. The coding-agent adapter learns of a waiting build from the build refusal, sends the person to the plan's `confirm_url`, and does not call the build route again for a plan whose agent the card already built. Release 2.4.3.
