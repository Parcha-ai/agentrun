---
packages: @parcha/agentrun-computer
kind: fix
---
A hosted computer's create no longer waits for the vendor's listing to show the new computer: it answers once the computer is checked from inside, a second or more sooner on every start (the listing needed two polls at least 1 s apart). Until the listing shows the computer, `list()`, every sweep through it and a retry of its request read it by its id, and a check after create polls the listing. A computer still unlisted after `listedMs` is read by its id: one running with its labels is kept, any other is deleted, and either is said on `onNote` (create used to answer the first with a note and fail the second as `timeout`). Release, or create's signal ending, stops the check.
