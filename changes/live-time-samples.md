---
packages: @parcha/agentrun-serve
kind: feature
---
Live usage samples open computer and browser time every five seconds and on release. Missing or stale evidence cannot free spending room. Replacements keep prior turns and report unheld time separately. The meter records when each claim takes and releases a computer, so time spent working before the first ledger booking counts immediately. Parked time between attachments remains unheld.

A run already in progress when live metering is upgraded may lack earlier records of when a claim held a computer. Its `live_usage_v1` compute coverage stays incomplete wherever those records are missing. This does not change the standard final usage read or settlement.

Each attachment keeps its compute prices until the next attachment. Parked time on a computer created by a run still counts against its cap while the provider bills for it. Free local computers have zero cost even without size information. A missing interval or an unconfirmed custody stop keeps coverage incomplete. If a sample stalls, the runner can still commit the run’s end.

Browser sessions keep their opening rate and minimum when another runner observes them or a resource is released. A committed release waits at most one second for a time sample. A missed sample remains pending for retry.
