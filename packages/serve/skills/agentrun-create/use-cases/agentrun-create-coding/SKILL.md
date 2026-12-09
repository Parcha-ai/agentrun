---
name: agentrun-create-coding
description: Guide the creation of an AgentRun coding agent for code review, debugging failing CI, or a custom coding workflow. Use for the Coding onboarding category.
metadata:
  version: "2.1.0"
---

# Create a coding agent

Use this skill with `agentrun-create` from the same verified release. Runner and coding agents follow these same questions through their host's structured question tool. The shared skill owns configuration review, confirmation, creation and hosted-only claims; load it first if it is not already present. Keep both skills pinned for the task. Read the actual server's templates and capabilities; the examples below are candidates only when supported there. On local and self-hosted servers, skip offers and claims entirely. If no listed template fits, guide a supported custom agent without requiring hosted services.

## Choose the use case

Coding is already selected. Read the person's brief and the category's `use_cases` and `starter_ids` from the hosted catalog, or from the available templates on a local or self-hosted server. If they have not chosen a job, offer the listed use cases and a custom answer:

- **Code review:** review pull requests. Use `pr-first-look` for a quick summary of what changed and what deserves attention, or `code-review` for a deeper review in a Daytona sandbox.
- **Debug:** explain failing CI with `ci-failure-explainer`: turn failing checks into an explanation and next steps.
- **My own agent:** describe another coding job.

Offer only the use cases the catalog lists. Refactoring and feature implementation are not offered until the catalog lists them; if the person asks for one, say it is not available as a guided example yet and offer to plan it as their own agent, with its environment and limits established first. Do not turn a request for a lightweight review into an implementation agent, or replace a supplied harness or compute choice to advertise an offer.

## Shape the agent

Use structured choices and free text for the missing decisions:

1. **Target:** a specified repository and pull request, a CI run, or a repository question. Ask for the relevant repository, branch or URL only when absent; use current platform access checks for private repositories.
2. **Authority:** report findings, propose a patch, or carry out a specifically requested change workflow. If posting comments or opening pull requests is wanted, capture that separately from inspecting code or preparing a local patch.
3. **Evidence:** the checks, logs, test commands or review criteria that matter. Reuse project instructions and the user's existing requirements. A diagnosis should distinguish observed logs from hypotheses; a review should identify concrete locations and consequences.
4. **Trigger and delivery:** on demand, a requested repository event, or a custom cadence. An event-driven plan must name the actual supported event and required connection setup; do not promise a functioning webhook before that setup is complete.

GitHub access uses this server's supported connection flow: Composio, a configured GitHub integration or an MCP server as available. A category choice does not establish that any connection is already set up. Never request a personal access token in chat. Preserve each example’s supported access: automatic CI events require the template’s supported repository/event setup. A private CI run may need its explicit run ID. Match compute to the chosen template's actual behavior: a source-inspection template is not evidence that it can execute the project's tests. For a custom execution workflow, establish the required environment and boundaries before selecting a sandbox.

## Return to the shared flow

Summarize the repository target, task, evidence, permitted actions, trigger and output. Retain the chosen template identity or custom requirements. Return to `agentrun-create` for a plan that exposes the actual model, harness, compute and tools, along with unresolved setup and, only on a supported hosted server, applicable offers.
