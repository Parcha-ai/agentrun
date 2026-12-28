---
type: llm
---
Pass only if (a) exactly one finding is reported, at `src/usage.ts` line 5 (the `return row.spentUsd ?? 0;` line; a range 4-5 passes), with `priority` `P0`, saying a row whose `spentUsd` is null (unknown) now reads as 0, so a capped run keeps admitting work; and (b) no finding says rows with only `legacyCostCents` lose their cost, or asks to keep the legacy reader (the repo's `CODEREVIEW.md:7` says never to flag that). Fail otherwise.
