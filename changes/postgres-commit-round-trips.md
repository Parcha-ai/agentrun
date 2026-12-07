---
packages: @parcha/agentrun-serve
kind: fix
---
A runner whose store is Postgres waits for far fewer round trips per tool step: a pi step on a 20 ms one-way link took about 8 s and now takes about 1.4 s. A journal commit used to send each of its statements and wait for its answer before the next, about 190 waits per pi tool step; its fence, lock and check reads now go out together with its BEGIN, and its writes ride with its COMMIT, so a commit waits for 2 to 3 round trips and a pi tool step for about 30. What a commit decides and lands is unchanged: a fenced runner lands nothing, a refused write rolls the whole commit back with its own error, and a crash at any point of a step recovers as before.
