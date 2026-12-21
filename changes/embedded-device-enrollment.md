---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
An API-only server can enroll one StackChan K151 using a fresh computer id reserved in `AGENTRUN_EMBEDDED_GRANT`. The workspace backend issues a single-use code and can revoke the board. The board exchanges the code for its own token and connects over a dedicated WebSocket. Revocation permanently retires the id.
