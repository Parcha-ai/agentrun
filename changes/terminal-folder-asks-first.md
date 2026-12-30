---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A terminal on a workspace disk starts only when its provider confirms that no other computer still has its folder. Of two that start at the same moment, the one made first gets it, and the other is refused in words.
