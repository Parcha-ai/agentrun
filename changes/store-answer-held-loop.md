---
packages: @parcha/agentrun-serve
kind: fix
---
A Postgres store no longer reports a commit or a statement as unanswered because its own process was held: a transaction's COMMIT and a statement on its own (a read outside a transaction) count only the time the process could run, as the transaction's deadline and getting a connection already did. A server whose event loop was held for seconds (a long run's view built) failed a request with `Unanswered` ("did not answer its commit within 9997 ms", "... a statement within 12000 ms"), destroyed a healthy connection and reported a landed write's outcome as unknown, while the database had answered. A database that does not answer is still refused at the same bounds, and within a wall-clock ceiling however often the process is held: three times the bound, at least 12 s (`ANSWER_CEILING_MS`). A lease's commit, a rollback and the owner lock's asks keep their wall-clock bounds.
