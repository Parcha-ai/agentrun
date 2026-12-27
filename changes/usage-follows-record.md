---
packages: @parcha/agentrun-serve
kind: fix
---
`GET /usage` reads an ended run's figures again when its record has changed since they were read, so a paid call booked or
corrected after the run's end shows in the next answer, without a restart.
