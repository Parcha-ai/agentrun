import type { Run } from "./v2";

/** `run` as the pages show it. One its host paused at its question (`pending` kind `stopped` with `pause` `question`) asks
 *  its person, as while its turn was open, and a message answers it the same way. Without the question's words it is one
 *  whose question can't be read, marked for `questionUnread`: nothing else of it says it is stopped. */
export function asAsking<T extends Pick<Run, "state" | "pending">>(run: T): T {
  const { pending } = run;
  if (pending?.kind !== "stopped" || pending.pause !== "question") return run;
  const { kind: _kind, pause: _pause, question, asked_at, ...rest } = pending;
  if (question === undefined || asked_at === undefined) return { ...run, state: "waiting", pending: null, question_unread: true };
  return { ...run, state: "waiting", pending: { ...rest, kind: "question", question, asked_at } };
}

/** Whether `run`, as `asAsking` shows it, was paused at a question that can't be read. */
export const questionUnread = (run: object) => "question_unread" in run;

/** A page of runs, each as the pages show it. */
export const allAsAsking = <T extends { runs: Pick<Run, "state" | "pending">[] }>(page: T): T => ({ ...page, runs: page.runs.map(asAsking) });
