---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
MCP and OAuth requests honor the installed outbound proxy while retaining their checked destination IP, original TLS hostname and private-network guards. CONNECT carries a proxy-only logical hostname that AgentRun's egress proxy validates against its allowlist and complete DNS answer before dialing the exact requested IP. Proxy refusal, changed DNS, malformed headers and cancellation fail closed without redirects, direct fallback or credential forwarding.
