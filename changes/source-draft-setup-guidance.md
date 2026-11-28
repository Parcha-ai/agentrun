---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: fix
---
Local setup uploads with missing connections remain drafts of the same agent. CLI and setup skills direct users to the agent's existing setup to finish Connections and Deploy, while retaining optional CLI resume without re-uploading or moving an already deployed snapshot again. Application repositories remain separate from the uploaded settings and skills.
