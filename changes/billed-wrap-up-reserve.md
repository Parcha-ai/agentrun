---
packages: @parcha/agentrun-serve
kind: fix
---
A capped run can keep calling tools when a complete model bill shows that its prompt was smaller than the admission bound. The budget gate and its suggested amount count the billed input and output and new tool result text, allowing for a cold cache. The gate ignores separate values for scripts. It keeps the admitted estimate if a host tool returns images or the only report of a call is an adapter event without result text. An unpriced request preserves the last priced reserve.
