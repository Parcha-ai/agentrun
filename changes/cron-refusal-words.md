---
packages: @parcha/agentrun-serve
kind: fix
---
A schedule trigger whose cron line does not read is refused in the server's own words, naming the field as the request gave it and what that field takes: `cron's minute field, "61", does not read: it takes 0 to 59, a list (1,15), a range (1-5) or a step (*/15)`. Before, the 422 passed on the cron library's message, which named its class (`CronPattern:`) and counted some fields from 0 (`Invalid value for day: 31` for a 32). A stored line that does not read is the trigger's problem in the same words.
