---
packages: @parcha/agentrun-serve
kind: fix
---
A run with `web_search` on keeps dataforseo's `serp/google-organic` when it is granted. That endpoint gives Google's ranking for a location, which `web_search` does not return, so it is no longer in the table of monid endpoints that do a built-in web tool's work (`info.x-agentrun-serve.monid_web`), and a save that grants it beside `web_search` gets no `built_in_web` warning. Every other endpoint in that table is still left out beside the built-in tool that does its work. A run with `web_search` on is also told, in its `# Web` section: "A tool you were given for data web_search does not return, such as a search engine's rankings for a place, is still the one to use for that data."
