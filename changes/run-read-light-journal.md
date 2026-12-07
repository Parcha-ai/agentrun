---
packages: @parcha/agentrun-serve
kind: fix
---
`GET /runs/{id}` of a run whose tools wrote large inputs (big files through `write`, long commands) no longer reads every byte of those inputs. The run's view, its cost and a running run's spend read the journal light: each string of a call's input longer than about 279 KiB is read as its first and last 70 KiB, cut on a whole character. Each end is sized to hold the longest tool key taken (8192 characters) in its widest stored form, past the widest text the view shows, so the view cuts every key it would cut from a whole read. and nothing else is cut (messages, answers, results and decision receipts read whole). The view never shows an input whole, so its answer is unchanged. On SQLite a long record now crosses from the store's worker without a copy. A run that wrote 48 MiB through its tools answers its GET in a median of about 350 ms, down from about 780 ms, and its view and cost read 27.5 MB of journal, down from 201 MB.
