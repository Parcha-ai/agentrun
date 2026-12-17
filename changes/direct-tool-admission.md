---
packages: @parcha/agentrun-serve, @parcha/agentrun-web
kind: feature
---
On runs with tool admission enabled, Monid and paid web calls require host coverage before dispatch. A priced Monid request follows a zero-cost probe only after the host acknowledges that the probe did not execute. The runner checks accepted Monid receipts on recovery. A missing receipt leaves the charge unresolved and never authorizes another send. Protected web calls refuse native search, unverified relays and unpriced requests on routes that cannot report a bill. If an expected bill is missing, the caller keeps the reply and the charge remains unresolved until provider evidence arrives. A host denial stops further outcome delivery for the call and preserves the original receipt.

Keyless searches and reads spend the same one-use approval as other web calls. A paused Parallel search or extract can resume with a new provider session when the approved request is unchanged.

Protected web fetches count toward the same per-host limits as other reads by the run and by its workspace or fetch group.

After a restart, a media run remembers permanent receipt rejections and finishes delivering other calls before reporting failure. If the provider already accepted the job, the runner still collects it and records its meter and credits locally. It never resubmits the job or posts later receipts for the rejected call. A temporary rejection remains eligible for retry.
