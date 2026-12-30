---
packages: @parcha/agentrun-serve
kind: fix
---
A server takes one point of a person's shared place at a time: another that comes for the same run meanwhile is `429` with `Retry-After`, at once. A `PUT` after the sharing is over, a `DELETE`, and a request of somebody who does not share are answered from the sharing's own rows. Ending a sharing is never refused or held back.
