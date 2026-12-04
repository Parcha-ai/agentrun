---
packages: @parcha/agentrun-serve
kind: fix
---
A workflow run that a pause parks now books its model requests before it lets go of its claim, as a run's end does. A request that answered just before the pause was taken could still be booking when the claim closed, and was then booked by the resume's claim instead. The claim now waits for that booking (at most 2 s, as at the end), so the request is booked by the claim that sent it.
