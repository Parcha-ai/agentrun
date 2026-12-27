// The wake tool's name and words, read by the tool table, the tool list and the label apart from the code that runs it.
import { WAKE_DAYS_MAX, WAKE_MIN_S, WAKES_MAX } from "./run-wakes.js";

export const WAKE_TOOL = "wake";
export const WAKE_SUMMARY = `Wake this run later, once its turn is over: { action: "set", reason, in_s | at | every_s | cron + timezone | pull_request: { repository, number }, until? } | { action: "list" } | { action: "remove", id } -> { wakes: [{ id, reason, at?, every_s?, cron?, timezone?, pull_request?, until, next_at }] }. At most ${WAKES_MAX} at once, ${WAKE_MIN_S} s or more from now, ${WAKE_DAYS_MAX} days ahead at most. Needs a spend cap on the run, and AGENTRUN_RUN_WAKES on the server.`;
export const WAKE_DESCRIPTION = `Wake me later: set a wake, then end your turn. When it comes, you get a new turn in this same conversation, with your reason read back to you. While you sleep nothing runs and nothing is spent.
Usually: { "action": "set", "reason": "Look whether the export is done.", "in_s": 3600 }.
Instead of in_s you can give at (a date-time), every_s or cron (again and again), or pull_request (your own: a review, a failed check, its merge or close; not a conflict, nor all checks having passed). action "list" shows your wakes, "remove" takes one back: remove a repeating one once its work is done.
A wake is at least ${WAKE_MIN_S} s away. To wait longer than a few minutes, set a wake; don't sleep in a command.`;
