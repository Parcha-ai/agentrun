# AgentRun Build adapter

This adapter applies to the hosted AgentRun Build surface that exposes the tools below. A local or self-hosted coding agent uses the coding-agent and local-server adapters instead; the presence of a page named Build alone does not establish claims support.

The Build host supplies this guide and its immutable version/SHA when agent creation is selected. Use the supplied pin for the conversation. Do not fetch another copy or load this workflow for an unrelated task.

- Use the real `AskUserQuestion` tool for missing choices. The host renders its options and returns the person's answer.
- Call `get_build_onboarding` and require a successful authenticated response before promoting free credits or offering claims. It supplies current agent use cases, their `starter_ids`, `skill_name`, and real partner offers. A supplied use case narrows the suggestions without requiring the person to choose it again.
- Before `AskUserQuestion` presents categories or examples, render the shared workflow's relevant live free-credit lines in the option descriptions or immediately above the question. Use the returned offer associations, amounts and account status, and the examples' actual proposed configuration. A successful catalog read kept only in tool output does not show the offers to the person. Keep custom ideas and already-selected examples in the same flow; do not wait for the confirmation card to first mention available credits.
- After a missing use case is answered, call `load_agent_creation_skill` with its `category` ID to load and retain that module from the conversation's pinned release. Card entry already supplies the selected module. Keep the shared confirmation workflow and the chosen module together; never fetch a newer module for an active task.
- Call `prepare_agent_build_plan` with the chosen configuration. To use a suggestion, retain `configuration.template_id`; the server fills its supported partner defaults. To revise a draft, include `plan_id` and `expected_revision`.
- The result renders as the shared plan review card. Stop and let the person use **Confirm this plan** or change the draft. There is no model tool that confirms or claims.
- After the host reports the exact plan confirmed, call `get_build_onboarding` again for live offer status. Show matching offers' returned `claim_url` values with their providers and amounts, or the confirmed plan's returned combined `claim_url`, following the shared claims rules. The confirmed card also offers the browser claim/verification controls. If no direct URL is returned, use only the shared older-server review fallback. The person decides whether to claim and when to continue.
- Continue to creation only when the host supplies the confirmed plan from the person's **Continue in Build** action. Preserve the whole supplied configuration. Do not run the agent automatically.

These are host transports for the shared workflow, not additional confirmation or eligibility rules. A tool refusal or missing connection must be reported as such.
