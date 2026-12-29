---
packages: repo
kind: ci
---
The serve test of a pi call that starts late beside a parked one (`adapter-pi-park-siblings`) now starts it exactly inside the park's wait, on a signal from that wait, and checks that the call's signal was not aborted yet. Before, it started once the run read parked, which could be before the park's bound or after it. No product code changes: the park's bound cuts such a call.
