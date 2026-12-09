---
name: agentrun-create-productivity
description: Guide the creation of an AgentRun agent for briefings, meeting preparation, team catch-ups or another recurring personal workflow. Use for the Productivity onboarding category.
metadata:
  version: "2.1.0"
---

# Create a productivity agent

Use this skill with `agentrun-create` from the same verified release. Runner and coding agents follow these same questions through their host's structured question tool. The shared skill owns configuration review, confirmation, creation and hosted-only claims; load it first if it is not already present. Keep both skills pinned for the task. Read the actual server's templates and capabilities; the examples below are candidates only when supported there. On local and self-hosted servers, skip offers and claims entirely. If no listed template fits, guide a supported custom agent without requiring hosted services.

## Choose the routine

Productivity is already selected. Read the person's routine and the category's `starter_ids` from the hosted catalog, or from the available templates on a local or self-hosted server. If its purpose is open, offer two relevant examples and a custom answer:

- **Morning brief:** each weekday, one plan for the day in Slack from the person's calendar, mail and chosen channels, with `morning-brief`.
- **Calendar brief:** the next few days of meetings posted to Slack, with overlaps and what to prepare, with `calendar-brief`.
- **Meeting prep:** a one-page brief on a person and their organization before a meeting, from public sources, with `meeting-prep`.
- **Team catch-up:** a short Slack post of decisions, unanswered requests and blockers from the team's channels, with `team-catch-up`.
- **My own agent:** describe another routine.

Offer the two closest to their brief, not all of them. Most of these read the person's calendar, mail or Slack through the platform's connection setup; name the connections the chosen one needs. `meeting-prep` uses public sources only. Describe custom workflows as custom.

## Shape the agent

Use structured choices and a free-text answer for details still missing:

1. **Input:** chosen public sources, files they supply, or an authorized connected app. For interests, ask for the actual topics; do not infer a profile.
2. **Result:** a private summary, a prepared draft or artifact, or another concrete outcome. Ask about the destination only if it has not been supplied.
3. **Timing:** on demand, a requested recurring time, or a supported event. For recurrence, resolve the user's timezone and meaningful timing constraints. For an event, establish the actual trigger and setup needed. Record the intended schedule without enabling it during planning.
4. **Action boundary:** read and summarize, prepare changes for review, or perform explicitly chosen actions within defined limits. Identify what should happen when the input is missing or the task needs a decision.

Reuse existing answers instead of repeating a schedule or permissions questionnaire. Preparing an email or calendar suggestion does not imply sending it or changing an event. Keep the requested scope in the plan and use the platform's connection and authorization controls for any action-taking workflow.

## Return to the shared flow

Summarize the input, routine, result, destination, timing/timezone, action boundary and missing-input behavior. Retain a suitable template identity or the custom brief. Return to `agentrun-create` for the exact configuration and, only on a supported hosted server, relevant offers. Agent creation, activating recurrence and the first run remain distinct choices.
