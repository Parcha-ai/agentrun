---
packages: @parcha/agentrun-serve
kind: fix
---
Reading a long working run no longer slows down each time the server makes a GitHub installation token. A new or expired token used to have every text of every run cut again on its next read. A text that nothing was cut of, and that was read before the token was made, now keeps its cut. Any other text is cut again: one that held something, the shown start of a long one when the new token is longer than every value held before, and every text when a lasting value is saved, changed or removed. What a run shows is unchanged.
