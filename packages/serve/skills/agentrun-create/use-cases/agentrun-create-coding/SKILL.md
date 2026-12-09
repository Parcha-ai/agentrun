---
name: agentrun-create-coding
description: Guide the creation of an AgentRun agent for code review, CI diagnosis, repository investigation or a custom coding workflow. Use for the coding onboarding option.
metadata:
  version: "1.1.1"
---

# Create a coding agent

Use this skill with `agentrun-create` from the same verified release. Runner and coding agents follow these same questions through their host's structured question tool. The shared skill owns configuration review, confirmation, creation and hosted-only claims; load it first if it is not already present. Keep both skills pinned for the task. Read the actual server's templates and capabilities; the examples below are candidates only when supported there. On local and self-hosted servers, skip offers and claims entirely. If no listed template fits, guide a supported custom agent without requiring hosted services.

On a supported hosted server, use the shared workflow's live-credit presentation before asking for a choice: include relevant current partner amounts in each supported option's description. Lead with the agent's result. Apply the same rule to a custom idea once its actual configuration is known; never attach every category offer to it. Reuse a known choice and show its relevant offers before the next unanswered question. This promotion does not confirm a plan or claim credits.

## Choose the result

Coding is already selected. Read the person's brief and the available template catalog. If they have not chosen a job, offer two relevant supported examples and a custom answer:

- **Review pull requests:** use the available `code-review` or `pr-first-look` example that matches the requested depth and access.
- **Explain CI failures:** use `ci-failure-explainer` when available to turn failing checks into an explanation and next steps.
- **My own agent:** describe another coding job. If they want to understand a repository, consider the catalog's `repo-investigator` example.

Do not turn a request for a lightweight review into an implementation agent, or replace a supplied harness or compute choice to advertise an offer.

## Shape the agent

Use structured choices and free text for the missing decisions:

1. **Target:** a specified repository and pull request, a CI run, or a repository question. Ask for the relevant repository, branch or URL only when absent; use current platform access checks for private repositories.
2. **Authority:** report findings, propose a patch, or carry out a specifically requested change workflow. If posting comments or opening pull requests is wanted, capture that separately from inspecting code or preparing a local patch.
3. **Evidence:** the checks, logs, test commands or review criteria that matter. Reuse project instructions and the user's existing requirements. A diagnosis should distinguish observed logs from hypotheses; a review should identify concrete locations and consequences.
4. **Trigger and delivery:** on demand, a requested repository event, or a custom cadence. An event-driven plan must name the actual supported event and required connection setup; do not promise a functioning webhook before that setup is complete.

GitHub access uses this server's supported connection flow: Composio, a configured GitHub integration or an MCP server as available. A category choice does not establish that any connection is already set up. Never request a personal access token in chat. Preserve each example’s supported access: `repo-investigator` inspects public repositories, and automatic CI events require the template’s supported repository/event setup. A private CI run may need its explicit run ID. Match compute to the chosen template's actual behavior: a source-inspection template is not evidence that it can execute the project's tests. For a custom execution workflow, establish the required environment and boundaries before selecting a sandbox.

## Return to the shared flow

Summarize the repository target, task, evidence, permitted actions, trigger and output. Retain the chosen template identity or custom requirements. Return to `agentrun-create` for a plan that exposes the actual model, harness, compute and tools, along with unresolved setup and, only on a supported hosted server, applicable offers.
