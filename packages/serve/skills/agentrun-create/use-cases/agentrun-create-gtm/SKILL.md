---
name: agentrun-create-gtm
description: Guide the creation of an AgentRun go-to-market agent for enrichment, market research, company briefs or a custom sales and marketing workflow. Use for the GTM onboarding category.
metadata:
  version: "2.2.0"
---

# Create a GTM agent

Use this skill with `agentrun-create` from the same verified release. Runner and coding agents follow these same questions through their host's structured question tool. The shared skill owns configuration review, confirmation, creation and hosted-only claims; load it first if it is not already present. Keep both skills pinned for the task. Read the actual server's templates and capabilities; the examples below are candidates only when supported there. On local and self-hosted servers, skip offers and claims entirely. If no listed template fits, guide a supported custom agent without requiring hosted services.

## Choose the use case

GTM is already selected. Read the person's brief and the category's `use_cases` and `starter_ids` from the hosted catalog, or from the available templates on a local or self-hosted server. If the outcome is open, offer the listed use cases and a custom answer:

- **Enrichment:** add sourced facts to companies or people. Use `sheet-row-enricher` to fill the blank columns of each new company row in a Google Sheet the person connects, with a source for each value, or `lead-list-builder` to build a sourced company shortlist with people’s names and job titles. Neither provides email addresses or phone numbers.
- **Market research:** use `market-sizing` to estimate a market, `market-entry` to assess entering a market, or `audience-research` to understand who buys and why.
- **Company brief:** research one company and return a sourced brief with `company-brief`.
- **My own agent:** describe another sales or marketing result.

Skip this choice when the person already specified the work. A supplied target market, company or domain is an answer, not a reason to ask it again.

## Shape the agent

Ask only about details that change the result, using concrete choices and a custom answer:

- **Enrichment:** for a sheet, establish which sheet and which columns to fill, and what each new column means. For a prospect list, establish the ideal customer profile from missing industry, company size, region and buyer-role criteria. Then ask whether the result should be a company shortlist, named buyer roles, or a custom deliverable, and what makes a match useful. Retain requested fields and volume, but disclose the selected template’s limits rather than promising unsupported enrichment.
- **Market research:** ask for the market, region and the decision the research should inform. Reuse supplied competitors and segments; ask about them only if they change the result.
- **Company brief:** ask for the company and what the brief is for (a sales call, a partnership, an investment), since that changes what it emphasizes.
- **Social research:** when the person's own agent watches or researches social networks, ask which networks, which accounts, topics or keywords, how often it runs, and what it returns (a digest, a sheet of posts, or an alert past a threshold).
- **Custom workflow:** establish the input source, the decision it should help make and the expected report, file or draft. Do not ask the person to publish private data to fit an example.

Clarify the action boundary when missing: research and recommendations, prepared drafts for review, or a specifically authorized action workflow. Creating a list or writing a draft does not imply sending outreach, enrolling people in a campaign or modifying CRM records. If those actions are wanted, include their exact scope and connections in the plan.

Where Monid is available, its examples use the catalog's actual Apollo endpoints. On a server without those endpoints, choose other available sources or capture the missing setup; do not promise hosted Monid access. Preserve those endpoint identities and their separate consent requirements.

For work on social networks (posts, profiles, comments, transcripts), find the tools by category: on a hosted server, read its tool catalog with `category=social` (`GET /v2/tools/catalog?category=social`, or the `tools_catalog` MCP tool with `category: "social"`). Prefer the `contextforge` source's entries, and the person's own `custom` Connections where they fit, each granted by the exact `grant` it lists. Do not suggest Monid endpoints for social networks, even where the catalog lists them. An entry listed unavailable says why: report that reason rather than granting it. On a local or self-hosted server, or where the catalog lists no social tool, say so, then use the available web tools or capture the missing setup; do not promise hosted social access.

Connected-account workflows use the platform's connection setup; do not ask for credentials in the conversation. Require factual contact or business fields to come from the selected sources, preserve masked names, and retain missing data as missing.

## Return to the shared flow

Summarize the target market or website, inputs, selection criteria, deliverable, evidence needs and action boundary. Retain the selected template identity or clearly describe the custom agent. Return the brief to `agentrun-create` to choose the actual configuration and review it; offers apply only on a supported hosted server and the GTM label itself unlocks nothing.
