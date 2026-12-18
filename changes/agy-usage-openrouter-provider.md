---
packages: @parcha/agentrun-serve
kind: fix
---
An agy run on an OpenRouter Gemini model (`openrouter/google/gemini-...`) now names its provider on `GET /runs/{id}/usage`: its `tokens` line reads `provider: "openrouter"` and `charged_by: "openrouter"`. Before, both were null, because agy's requests are booked under the bare id Gemini's API takes (`gemini-4-neon`) and the usage read matched only the launch's own `google/gemini-4-neon`. A host that splits a run's model spend by `charged_by` counted these requests under no provider. Only the read changes: the cap already held these requests against OpenRouter's allowance before sending them, and what the run costs is unchanged. A bare id is matched to the launch only where the launch's model is sent as that id (provider.ts `routedGeminiId`, the one rule agy's route uses), so another model or another provider's model with the same last segment still names none.
