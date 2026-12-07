---
name: merchant-risk
display_name: Merchant category and risk
version: 0.1.0
description: Sets a merchant's category code and risk tier from its home page with decision models, no agent loop. web_fetch reads the page; Jev picks the category code that fits what it sells (one of 24, or none) and says whether the page offers prohibited goods (replicas, drugs) or restricted ones (CBD, vapes); Parallel then checks public sources with that code in hand. Code sets the tier, and the route approves low risk, sends medium risk to a person for enhanced due diligence, and declines high risk. A page that cannot be read goes to a person. The page is read by the run's web_fetch tool, which sends its engine the URL.
license: Apache-2.0
author: { name: Parcha Labs }
repository: https://github.com/Parcha-ai/agentrun
category: compliance
tags: [merchant, mcc, risk, jev, parallel, decision-workflow]
workflow: merchant.workflow.json
budget: { per_run_usd: 1.00 }
---
