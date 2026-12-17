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
