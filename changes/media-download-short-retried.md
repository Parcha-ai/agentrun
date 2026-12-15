---
packages: @parcha/pi-browser, @parcha/agentrun-serve
kind: fix
---
A download that fails on its way is no longer reported as a refusal. Two cases: a body that ends short of the length its host stated, and a host name that resolves to no address. `publicDownload`, `publicFetch` and `publicCheck` now throw these as a retryable `command_failed` failure (`the file ended at 6 of the 10 bytes its host stated`, `cdn.example resolved to no address`), not a `refused` one, and still dial nothing for the second. A media job's output that meets either one is collected again, as after any failed download, and the run ends `output_unsaved` only after the fourth try. A private address, a port other than 80 or 443, a body longer than stated, and bytes of a type the run's files don't take are still refused, and a media run still ends at once on those.
