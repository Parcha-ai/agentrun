// A run's process's first line (run-child.ts imports this before any other module): it raises its own oom_score_adj to
// the score its runner asked for (oom-score.ts RUN_OOM_SCORE_ENV), before its harness's CLI or any tool starts, so the
// kernel's OOM kill takes a process of a run before the runner's, and every process it starts inherits the score. As the
// slot's uid where it has one: raising its own score needs no privilege, and a runner can't write another uid's.
import { askedOomScore, raiseOomScore } from "./oom-score.js";

const asked = askedOomScore(process.env);
if (asked !== undefined) raiseOomScore(asked);
