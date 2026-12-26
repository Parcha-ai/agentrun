---
packages: @parcha/agentrun-serve
kind: fix
---
A Pi run on a Claude model that takes its effort by name (Sonnet 5.5, Opus 5.6 and the like) is asked for the agent's effort. Through a model gateway Pi sent a fixed thinking budget and no effort; at Anthropic's own API it sent no thinking at all. Pi now sends the level, `low` to `max`, as Claude Code does. Such a model cannot stop thinking, so an agent that names no effort is asked for `low`. A Claude model that takes a thinking budget, like Haiku 4.5, is now sent one at Anthropic's own API too.
