---
name: agentrun-create-gtm
description: Guide the creation of an AgentRun go-to-market agent for prospect research, SEO analysis or a custom sales and marketing workflow. Use for the GTM onboarding option.
metadata:
  version: "1.1.1"
---

# Create a GTM agent

Use this skill with `agentrun-create` from the same verified release. Runner and coding agents follow these same questions through their host's structured question tool. The shared skill owns configuration review, confirmation, creation and hosted-only claims; load it first if it is not already present. Keep both skills pinned for the task. Read the actual server's templates and capabilities; the examples below are candidates only when supported there. On local and self-hosted servers, skip offers and claims entirely. If no listed template fits, guide a supported custom agent without requiring hosted services.

On a supported hosted server, use the shared workflow's live-credit presentation before asking for a choice: include relevant current partner amounts in each supported option's description. Lead with the agent's result. Apply the same rule to a custom idea once its actual configuration is known; never attach every category offer to it. Reuse a known choice and show its relevant offers before the next unanswered question. This promotion does not confirm a plan or claim credits.

## Choose the result

GTM is already selected. Read the person's brief and the available template catalog. If the outcome is open, offer two supported examples and a custom answer:

- **Prospect research:** build a sourced company shortlist with people’s names and job titles using `lead-list-builder` when available. This example does not provide email addresses or phone numbers.
- **SEO audit:** inspect a website and return prioritized search improvements with `seo-audit` when available.
- **My own agent:** describe another sales or marketing result, such as analyzing a pipeline export or preparing outreach drafts.

Skip this choice when the person already specified the work. A supplied target market or domain is an answer, not a reason to ask it again.

## Shape the agent

Ask only about details that change the result, using concrete choices and a custom answer:

- **Prospect research:** establish the ideal customer profile from missing industry, company size, region and buyer-role criteria. Then ask whether the result should be a company shortlist, named buyer roles, or a custom deliverable, and what makes a match useful. Retain requested fields and volume, but disclose the selected template’s limits rather than promising unsupported enrichment.
- **SEO:** ask for the domain and desired emphasis: technical issues, search/content opportunities, or a custom audit. Reuse supplied markets and competitors. Ask about them only if they materially change the requested audit.
- **Pipeline or custom workflow:** establish the input source, the decision it should help make and the expected report, file or draft. The `csv-analyst` example accepts a direct public HTTPS CSV URL; private pipeline exports need a separately supported custom input workflow. Do not ask the person to publish private data to fit the example.

Clarify the action boundary when missing: research and recommendations, prepared drafts for review, or a specifically authorized action workflow. Creating a list or writing a draft does not imply sending outreach, enrolling people in a campaign or modifying CRM records. If those actions are wanted, include their exact scope and connections in the plan.

Where Monid is available, its examples use the catalog's actual Apollo or DataForSEO endpoints. On a server without those endpoints, choose other available sources or capture the missing setup; do not promise hosted Monid access. Preserve those endpoint identities and their separate consent requirements. Connected-account workflows use the platform's connection setup; do not ask for credentials in the conversation. Require factual contact or business fields to come from the selected sources, preserve masked names, and retain missing data as missing.

## Return to the shared flow

Summarize the target market or website, inputs, selection criteria, deliverable, evidence needs and action boundary. Retain the selected template identity or clearly describe the custom agent. Return the brief to `agentrun-create` to choose the actual configuration and review the configuration; offers apply only on a supported hosted server and the GTM label itself unlocks nothing.
