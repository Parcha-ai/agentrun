---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
MCP and OAuth requests honor the installed outbound proxy while retaining their checked destination IP, original TLS hostname and private-network guards. CONNECT carries a proxy-only logical hostname that AgentRun's egress proxy validates against its allowlist and complete DNS answer before dialing the exact requested IP. A failed local DNS lookup can request a bounded complete answer from the selected proxy without opening a destination connection; both sides check every address before pinned CONNECT. Proxy refusal, changed DNS, malformed replies and cancellation fail closed without redirects, direct fallback or credential forwarding.

Proxy resolution records one decision for each success, refusal or cancellation, including checked addresses when available. Logs omit request paths, headers and malformed target text.
