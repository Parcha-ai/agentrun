---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: feature
---
A run's file and shell tools can work on a machine's own disk, for a sandbox somebody else made. Nothing starts such a run yet. The tools take two folders on the machine: the one the agent works in, which is its owner's, and one beside it for the run's own files (skills, background logs, long outputs, what MCP servers file). So the owner's folder holds the agent's work and nothing else, and no tool can reach the run's folder on the server. Such a run has no `grep` tool: `bash` searches on the machine. Every tool of the server now states what it does in such a run (`machine` in `tool-list.ts`): it acts on the machine, runs apart from the run's files, or is not offered.
