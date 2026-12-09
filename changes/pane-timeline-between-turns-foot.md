---
packages: @parcha/agentrun-serve
kind: fix
---
A pane run's timeline in the console no longer shows a spinning "Working" below its steps while the session waits between turns. Now that a pane's conversation is on the timeline, the note under the last step says what the empty timeline already said: "Between turns" with no spinner while the session waits for its person, and "Working in <CLI>" while a turn runs. The note at the foot of a pane run's page now reads "This run is a session in agy" (and the same for each CLI), where it said "This run is a agy session".
