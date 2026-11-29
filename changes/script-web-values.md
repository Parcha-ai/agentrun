---
packages: @parcha/agentrun-serve
kind: fix
---
A codemode script's `web_search` call answers the search as an object (`r.results[0].url` reads), and its `web_fetch` call answers the page, also for a page read in parts, on every harness: pi, Claude, OpenCode and Codex. Before, `web_search` answered a string, because the model's text is the search's JSON followed by a line asking for citations, and the script got only that text. `web_fetch` did the same whenever its text carried a line after the page. Both tools now hand a script their value the way the computer tools do. The text the model reads is unchanged. A tool that hands no value still answers its text, read as JSON when the whole text parses. A codemode call's timeline row now previews the tools its script calls (`tools.web_search, tools.web_fetch`), never the script's text.
