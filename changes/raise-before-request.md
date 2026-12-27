---
packages: @parcha/agentrun-serve
kind: fix
---
A raised limit is taken before the next request is judged. A raise that reached a run just as its next request was refused at the old limit could leave the run waiting at that limit, or idle with the message unanswered; the request is now judged again under the raised limit. A run left idle that way answers its message once at the next raise, where it used to end as failed.
