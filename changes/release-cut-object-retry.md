---
packages: repo
kind: ci
---
**A release cut tries again when GitHub can't find an object it just made.** The cut makes its blobs, a tree of them, then the commit. GitHub sometimes answers that it can't find the blob or the tree made a moment before, or asks for the request again, and the cut failed there. It now makes up to three attempts, 10 seconds apart, as it does for a 5xx. Any other refusal still stops the cut at once.
