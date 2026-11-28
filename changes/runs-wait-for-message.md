---
packages: @parcha/agentrun
kind: feature
---
`agentrun runs message RUN_ID --content TEXT --wait` sends the message and waits for that message's own turn to end or wait on a person, then prints the run as `runs wait` does, with the same exit codes. `agentrun runs wait RUN_ID --message MESSAGE_ID` waits for the turn of a message already sent, by the `message_id` `runs message` answered. Before, `runs message` followed by `runs wait` could print the previous turn's answer at once: a server that takes a message (202) may go on answering the ended run, its old answer final, for several seconds before the message's turn starts, and `runs wait` ended on that.

- `runs message --wait` reads the timeline before it sends the message, then waits for the first person's message row after that point, and for the run's end or wait on a person after that row. `--timeout SECONDS` bounds the whole command; past it, the run is printed as it is and the command exits 1, saying how to wait again for that message.
- `runs wait --message` takes the row whose id is MESSAGE_ID, or ends `:MESSAGE_ID`, as the message's row. With no such row, it takes the first person's message after the run's end as the wait first finds it, or, when the run is already working then, the message its turn took. On a server whose rows do not carry the message's id, a turn that ended before `runs wait --message` started is not seen, and the command waits for the next message (use `--timeout`, or `runs message --wait`, which has no such gap).
- `runs wait` without `--message`, and `runs message` without `--wait`, work as before.
