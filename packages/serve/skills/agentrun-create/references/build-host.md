# AgentRun Build adapter

This adapter applies to the hosted AgentRun Build surface that exposes the tools below. A local or self-hosted coding agent uses the coding-agent and local-server adapters instead; the presence of a page named Build alone does not establish claims support.

The Build host supplies this guide and its immutable version/SHA when agent creation is selected. Use the supplied pin for the conversation. Do not fetch another copy or load this workflow for an unrelated task.

- Use the real `AskUserQuestion` tool for missing choices. The host renders its options and returns the person's answer.
- Call `get_build_onboarding` and require a successful authenticated response before offering claims. It supplies current agent use cases, their `starter_ids`, `skill_name`, and real partner offers. A supplied use case narrows the suggestions without requiring the person to choose it again.
- After a missing use case is answered, call `load_agent_creation_skill` with its `category` ID to load and retain that module from the conversation's pinned release. Card entry already supplies the selected module. Keep the shared confirmation workflow and the chosen module together; never fetch a newer module for an active task.
- To find a fal model the person names, call `search_fal_models` with their words (`q`), and a `category` or an earlier answer's `next_cursor` when needed. Put each chosen id in `configuration.tool_settings.fal.models` with `fal` in `configuration.tools`; the plan card lists each model as a tool of its own. While the catalogue is loading, search again after `retry_after_s` before saying a model is missing.
- Call `prepare_agent_build_plan` with the chosen configuration. To use a suggestion, retain `configuration.template_id`; the server fills its supported partner defaults. To revise a draft, include `plan_id` and `expected_revision`.
- The result renders as the shared plan review card. Stop and let the person press **Confirm and build** or change the draft. That one press confirms the plan and starts creation, so never ask for a second step such as Continue. There is no model tool that confirms or claims.
- The card is already in the conversation, so refer to it in words. Never write a plan, workspace or console link yourself: an ID copied by hand can name the wrong workspace and strand the person.
- A confirmed card offers the existing browser claim/verification controls. The person decides whether to claim.
- Continue to creation only when the host supplies the confirmed plan from the person's **Confirm and build** press, or from **Continue building** on a plan confirmed earlier. That turn builds the supplied plan: the server checks it again and creates the agent from it, so do not ask the person to confirm again. Preserve the whole supplied configuration. Do not run the agent automatically.

These are host transports for the shared workflow, not additional confirmation or eligibility rules. A tool refusal or missing connection must be reported as such.
