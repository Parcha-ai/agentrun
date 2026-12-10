---
packages: @parcha/agentrun-serve
kind: fix
---
A schedule trigger whose cron line does not read is refused in the server's own words. The refusal names the field as the request gave it, what that field takes, and a list, a range and a step that read in that field: `cron's month field, "*/15", does not read: it takes 1 to 12 or JAN to DEC, a list (1,7), a range (1-6) or a step (*/3)`. Before, the 422 passed on the cron library's message, which named its class (`CronPattern:`) and counted some fields from 0 (`Invalid value for day: 31` for a 32). A stored line that does not read is the trigger's problem in the same words. A stored line of other than five fields is refused for its count, and an empty one as missing its fields. A zone the cron library cannot use is named as the zone. Beside a field whose numbers are all in range (a reversed range, an empty list entry, `5#6`), and wherever these words name no cause, the library's message is kept as the evidence.
