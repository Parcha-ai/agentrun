---
packages: @parcha/agentrun-serve
kind: feature
---
A run that has already worked rests where its computer couldn't be started, and its next message goes on in the same folder. The run's read and its webhook then say `input_required`, with `computer_unavailable`.

The webhook of a turn that broke off by itself says so, with `broke_off`.
