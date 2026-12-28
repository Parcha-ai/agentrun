---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
Every timeline row the server writes for a run's model now says what it is in `phase`, so a client can say it to a person in words of its own, or leave it out, without reading the row. New values: `computer_kept`, `computer_replaced`, `computer_replaced_folder_kept` and `computer_held` on the rows of a run's computer; `computer_replaced_note`, `cap_near`, `free_limit_near`, `browsers_released`, `browsers_unreleased` and `folder_sync_failed` on the server's notes; `cap_raised`, `approval`, `approval_declined`, `handed_back`, `output_retry`, `continue`, `output_continue` and `background_ended` on the messages it writes to the agent. The rows' words, places and order are unchanged, and a client that knows none of these values shows the rows as before. The notes and messages of runs recorded before this release show their value too; the computer's rows do not.
