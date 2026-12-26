---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A run's Timeline rows, a failed call's partial output and the note a resumed turn starts with no longer end in half a character when their text is cut to its length. A cut that falls between the two halves of a character written as a surrogate pair (an emoji, for one) now leaves that character out whole, and the "more characters" count includes it.
