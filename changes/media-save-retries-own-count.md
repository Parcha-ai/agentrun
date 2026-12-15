---
packages: @parcha/agentrun-serve
kind: fix
---
A media job's failed result reads and its failed saves are now counted apart. A result read that fails is made again up to five times, and a collection whose output could not be saved up to three times, so a job that used read retries keeps all three save retries. Two related fixes: ISO files of the 3GPP extended, general, streaming and progressive-download brands (`3ge`, `3gg`, `3gs`, `3gr`) are refused on collection like other 3GPP files, never saved as an `.mp4`; and a job whose run ended `output_unsaved` reads `failed` with reason `output_unsaved` in the run's media jobs, not `unknown`.
