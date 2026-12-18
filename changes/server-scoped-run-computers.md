---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: breaking
---
Run computers and browser sessions use the originating server and run start as part of their identity. After upgrading, an in-flight run creates a new computer when it resumes. The previous computer ends at its vendor lifetime or through janitor cleanup, which allows 15 minutes for clock skew. The Docker janitor removes legacy proxies and volumes after that allowance once their computer is gone. Custom providers should preserve the server and run-start labels when listing and attaching resources. Pass the same scope to claim cleanup. An agent's persistent computer is matched to its agent and server.

During a rolling upgrade, holds for the same run ID still use the claim epoch when either side lacks a run start.
