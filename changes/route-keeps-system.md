---
packages: @parcha/agentrun-serve
kind: fix
---
On a server that reaches Claude only through OpenRouter, Claude Code runs and panes lost their system prompt; they now keep it.

Before, the translated route kept the billing header and lost the system prompt. That route covers a Claude model reached through OpenRouter, the default on a server that holds an OpenRouter key alone. Claude Code opens its system prompt with a block of its own, `x-anthropic-billing-header: cc_version=…;`, which the provider reads as attribution and drops. The translation joined every system block into one text that opened with that line, so the provider dropped the whole prompt with it: Claude Code's own instructions, the pane's working-directory line and the agent's instructions, its AGENTS.md layers included. In a `agentrun claude` pane the model didn't know its own instructions and saw only the provider's tool preamble.

The translation now leaves out a billing header line at the head of a system block and keeps everything else, in order. A block that held only the header goes. A header line heading a block with more text, or heading a system prompt sent as one string, goes alone and the rest stays. A system prompt with no header is sent as before, and a mention of the header further down the text is the prompt's own and stays. A Claude model reached on Anthropic's Messages directly, or through serve's model gateway, was never translated and is unchanged.
