# @parcha/agentrun-wrapped

The browser-safe data contract for AgentRun Wrapped. It contains no React and no Node-only imports.

```ts
import {
  buildWrappedSharePayload,
  deriveWrappedSummary,
  validateWrappedWorkStyleCopy,
  validateWrappedSummary,
  WRAPPED_WORK_STYLE_COPY,
  type WrappedSummary,
  type WrappedSummaryCounts,
  type WrappedWorkStyle,
} from "@parcha/agentrun-wrapped";
```

`deriveWrappedSummary` turns plain counts into the versioned `wrapped-summary/1` wire shape. `validateWrappedSummary`
validates data at a surface boundary. `buildWrappedSharePayload` constructs a smaller public payload from an allowlist.
The derived work style has independent `shift` and `role` results. `WRAPPED_WORK_STYLE_COPY` gives both consoles the
same English names and taglines, and `validateWrappedWorkStyleCopy` enforces the share-card text limits.

The framework-free LED wall renderer is a separate browser entry:

```ts
import {
  adaptWrappedSummaryToStoryCards,
  planWrappedCard,
  renderWrappedCard,
  renderWrappedCardPng,
  validateWrappedPersonaFit,
  type WrappedCardDataById,
  type WrappedCardFormat,
  type WrappedCardId,
} from "@parcha/agentrun-wrapped/wall";
```

`planWrappedCard` resolves dimensions, rendered text, and a skip reason without touching the DOM. `renderWrappedCard`
draws into a caller-owned canvas. `renderWrappedCardPng` creates the canvas and returns a PNG `Blob`. The canvas uses
fixed output pixels, so the device pixel ratio does not change the file.

`adaptWrappedSummaryToStoryCards` maps the private summary to story-card inputs. It never replaces an unknown value
with zero. A skipped result names the missing field. Card 01 needs `year`. Card 02 needs `metrics.requests` and
`work_style.shift.basis.weekend_requests`. Card 07 needs both work-style IDs and the shared copy table. Card 05 needs
`metrics.requests_by_local_hour`, and card 09 needs `timeline.dailyActivity`; those two fields are not in
`WrappedSummary` yet, so the adapter skips those cards.

The share card accepts `WrappedSharePayload` only. It supports `type_led` and `stats_led` in 1080 by 1920 portrait and
1080 by 1080 square formats.
