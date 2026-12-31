---
packages: @parcha/pi-browser, @parcha/agentrun-serve
kind: fix
---
In a Codex or Claude Code run, each sub-agent now browses in a tab of its own in the run's one browser session, so another sub-agent's page can no longer come in between opening a page and reading it or clicking on it. A sub-agent's `browser_release` and `browser_relaunch` end its own tab alone, and its tab closes when it has done its work; the session is released when the last one lets go of it with `browser_release` and the lead opened no page in it, and otherwise goes by its idle release. The live view and the video show the sub-agent's tab that moved last until the lead opens a page, then the lead's, and never change tab while a person drives or a hand-over is open, and the live view stays on a person's tab for a minute after their last input.
