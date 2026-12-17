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
