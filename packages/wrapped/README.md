# @parcha/agentrun-wrapped

The browser-safe data contract for AgentRun Wrapped. It contains no React and no Node-only imports.

```ts
import {
  buildWrappedSharePayload,
  deriveWrappedSummary,
  validateWrappedSummary,
  type WrappedSummary,
  type WrappedSummaryCounts,
} from "@parcha/agentrun-wrapped";
```

`deriveWrappedSummary` turns plain counts into the versioned `wrapped-summary/1` wire shape. `validateWrappedSummary`
validates data at a surface boundary. `buildWrappedSharePayload` constructs a smaller public payload from an allowlist.
