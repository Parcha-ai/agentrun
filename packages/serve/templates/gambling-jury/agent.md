---
name: gambling-jury
display_name: Gambling payment jury
version: 0.1.0
description: Asks four decision models at once whether a card payment is for gambling, no agent loop. Jev and three OpenRouter decision models each give a probability; code takes the mean and the spread between the highest and the lowest. When they agree (spread within max_spread, mean at or above yes_at or below no_below) the answer is automatic; otherwise a person decides and sees all four votes. Needs OPENROUTER_API_KEY for the three OpenRouter jurors, so it names that key in its secrets and apply refuses without it; Jev runs on TYPESAFE_API_KEY, else on that same OpenRouter key.
license: Apache-2.0
author: { name: Parcha Labs }
repository: https://github.com/Parcha-ai/agentrun
category: compliance
tags: [payments, gambling, jury, jev, openrouter, decision-workflow]
workflow: jury.workflow.json
secrets: [OPENROUTER_API_KEY]
parameters:
  max_spread: { type: number, required: false, default: 0.35, minimum: 0, maximum: 1, description: "The widest gap between the highest and the lowest juror's probability that still counts as agreement." }
  yes_at: { type: number, required: false, default: 0.7, minimum: 0, maximum: 1, description: "An agreed mean probability at or above this is decided gambling without a person." }
  no_below: { type: number, required: false, default: 0.3, minimum: 0, maximum: 1, description: "An agreed mean probability below this is decided not gambling without a person." }
budget: { per_run_usd: 0.25 }
---
