---
packages: @parcha/agentrun-serve
kind: feature
---
The pinned OpenCode is 1.19.6: install `opencode-ai@1.19.6` beside the server.
A request OpenCode sends replaces the oldest images with a line of text once its inline images pass 25 MiB.
A provider error saying `request body too large` or `multimodal data size is too large` makes OpenCode sum up the conversation, one more model request held and booked like any other, instead of ending the turn.
