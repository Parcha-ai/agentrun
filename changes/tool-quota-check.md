---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A tool quota takes `check: true` (RunCreate `tool_quotas[i].check`, `capabilities.features.tool_quota_check`, toolquotacheck/1): each call it covers is put to the launch hook's host once it would run, signed as the hook's firings are, with `kind: "tool_check"`, the run's `agent_id`, `run_id` and `labels`, the `tool` as its settings key asks it, and the call's `arguments`. The call runs only on the host's `{"verdict": "allow"}`.
- `{"verdict": "refuse", "message"}` refuses the call in the host's words (one line, at most 500 characters). Any other answer, or none within 10 s, refuses it as unchecked, in words that say it may be retried. A refused call is never sent, and frees its slot under `most`.
- The host is asked after `most` and after `ask` and the person's approval, so it never hears of a call that does not run. Calls made at once are checked at once. A string the tool's input schema marks as encoded bytes (`contentEncoding`, or a `format` of byte, binary, base64 or data-url) is decoded and sent as the text it holds: a whole MIME message as its headers and each part's text, text as text. Only binary (an attached PDF, an image) is sent as a note of its size, its name and type beside it as they are; arguments still over 256 KiB as JSON are refused unchecked.
- A server with no launch hook refuses `check` (422 under `tool_quotas[i].check`) and says `tool_quota_check: false`. A server with a hook now keeps the hook's relay and in-process answer whether or not it is API-only.
- A workflow run's node can't wait on the host: its call of a checked tool is refused, as for any quota.
