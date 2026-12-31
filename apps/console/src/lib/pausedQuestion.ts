import type { Run } from "./v2";

/** `run` as the pages show it. One its host paused at its question (`pending` kind `stopped` with `pause` `question`) asks
 *  its person, as while its turn was open, and a message answers it the same way. Without the question's words it is one
 *  whose question can't be read. */
export function asAsking<T extends Pick<Run, "state" | "pending">>(run: T): T {
  const { pending } = run;
  if (pending?.kind !== "stopped" || pending.pause !== "question") return run;
  const { kind: _kind, pause: _pause, question, asked_at, ...rest } = pending;
  return { ...run, state: "waiting", pending: question === undefined || asked_at === undefined ? null : { ...rest, kind: "question", question, asked_at } };
}

/** A page of runs, each as the pages show it. */
export const allAsAsking = <T extends { runs: Pick<Run, "state" | "pending">[] }>(page: T): T => ({ ...page, runs: page.runs.map(asAsking) });
