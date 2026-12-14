---
packages: @parcha/agentrun
kind: fix
---
A read-only remote turn can no longer reach a tool that the user's own settings would have allowed. Claude runs with only its file-reading and search tools and no MCP server. Its web tools are out too, because a turn that reads files and can fetch a URL can send what it read anywhere. Codex turns web search, every MCP server and every ChatGPT app off. Its sandbox keeps the shell off the network but not its web search tool, and Codex runs MCP servers outside the sandbox, where a saved per-tool approval let one write. When `codex mcp list --json` fails, times out, prints no list or names a server that cannot be passed back, the turn is refused. pi and Copilot remote turns now run read-only instead of being refused. pi gets its prompt on stdin, because pi before 1.x rejects `--`.
