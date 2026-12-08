---
packages: repo
kind: ci
---
The pane autoqa's `tui/first_tui_context_kept_after_join` now reads A's answer from the text after its question. The question ends "Answer with only that text, or NONE.", and the old wait matched that NONE, so it stopped about 1.5 s after the question was typed and judged a screen with no answer yet. A Claude Code pane that answered with its earlier token after the second terminal joined could still fail, and agy's long-running failure of this check was never shown to be about the context. The check now waits for an answer below the question. It passes on the earlier token and fails on NONE or when no answer comes, and its detail says which.
