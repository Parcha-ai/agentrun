---
packages: @parcha/agentrun-serve
kind: fix
---
A message sent with `expect_mode: "steer"` is now taken by a run held live between turns, not only by a run whose turn is working. Such a run is an agentic run, not a pane, that a runner holds and that reads `working`/`idle`, as a Codex run held for its attached client does. The message becomes the run's next turn in the same run, under its cap, and an attached client sees it. If the claim is released without the run ending, the run's next claim takes it. A run no runner holds at that moment isn't held and still refuses the steer. It never reopens the run: if the run ends before the message is written, the message is refused 412 (`mode_not_expected`) and nothing runs. A run that isn't held takes a steer exactly as before. A finished run still needs `follow_up`.
