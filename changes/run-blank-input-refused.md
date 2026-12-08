---
packages: @parcha/agentrun-serve
kind: fix
---
A run started with an input that says nothing (`input.content` empty or only whitespace, no other input field and no file) is refused `422 input_invalid` at `input.content` before anything is held or launched. Such a run had no message to work on: the Claude CLI sent the model `(no content)` for an empty one, a gateway that drops empty messages then sent its provider none, and a whitespace-only one ended with no answer. A trigger's target and a pane start still take an empty content.
