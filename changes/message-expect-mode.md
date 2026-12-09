---
packages: @parcha/agentrun-serve
kind: feat
---
`POST /runs/{id}/messages` takes `expect_mode` (`steer`, `answer` or `follow_up`): the message is written only as that mode. The run is read again in the same turn as the message's write; a run that would take the message otherwise (it ended, or began waiting on a person, since the caller read it) answers `412 precondition_failed` with `details.reason` `mode_not_expected` and `details.mode` the mode it would take now, and nothing is written. A `steer` is also never written as the reopening of a run that ended between that read and the steer's own write: the same 412, with `details.mode` `follow_up`. Before, a message the caller sent as a steer to a working run that completed meanwhile opened the run again as a follow-up turn, which a host that bills each turn had not admitted. A message without `expect_mode` is unchanged.
