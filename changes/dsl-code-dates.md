---
packages: @parcha/agentrun-dsl
kind: feature
---
Code nodes can use `dates`, pure calendar arithmetic on YYYY-MM-DD strings: `daysBetween(a, b)`, `addDays(date, n)`, `compare(a, b)`, `weekday(date)` (ISO, 1 Monday to 7 Sunday) and `isDate(value)`. It reads no clock (`Date` stays unavailable, so a run is still a function of its input), is frozen, and throws on anything that is not a calendar date or a whole number of days. `CODE_HELPERS_SOURCE` is its source, for a host whose `runCode` executor runs code nodes elsewhere and must declare the same binding. A code body that names `dates` as a free variable used to throw a ReferenceError; it now gets the helpers. A dry run now synthesizes a string with `format: "date"` as a fixed calendar date instead of standing down, so a workflow using `dates` runs in a dry run. Every other `format` still stands it down, and so does a date beside a `$ref`, an `anyOf` or a `oneOf`, since synthesis follows the reference or the branch.
