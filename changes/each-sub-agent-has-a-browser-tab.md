---
packages: @parcha/pi-browser, @parcha/agentrun-serve
kind: fix
---
In a Codex or Claude Code run, each sub-agent now browses in a tab of its own in the run's one browser session, so another sub-agent's page can no longer come in between opening a page and reading it or clicking on it. A sub-agent's `browser_release` and `browser_relaunch` end its own tab alone, its tab closes when it has done its work, and the live view shows the lead's tab unless a sub-agent asks for a person.
