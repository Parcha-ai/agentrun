---
packages: @parcha/agentrun-serve
kind: fix
---

When a run parks for an approval, a reply or a budget raise, it withdraws model requests that have not cleared admission. A withdrawn request never reaches the provider and releases its hold at zero cost.

Previously a background context summary could be requested after the run began parking and could appear in the next turn's context. A withdrawn summary may instead be requested again when the run resumes.
