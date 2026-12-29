// Bash uses the run's execution limit. A missing timeout gets the default, and a request
// above the host's ceiling uses that ceiling. The result gives a diagnostic for the reduced
// timeout. When a command times out, its output up to that point stays available.
import { answerOf, type Executor } from "./hands.js";
import { BASH_DEFAULT_TIMEOUT_S } from "./limits.js";

const capWords = (asked: number, max: number, background: boolean) => `bash runs a command for at most ${max} s: this one ran with ${max} s, not the ${asked} s asked.${background ? " For longer work use bash_background." : ""}`;

/** `run`, bounded to its call's hands' `maxExecS`. */
export function boundedBash(run: Executor, background: boolean): Executor {
  return (args, call) => answerOf(call, async () => {
    const max = call.hands.maxExecS;
    const asked = (args as { timeout?: unknown } | null)?.timeout;
    const capped = typeof asked === "number" && asked > max;
    const timeout = typeof asked === "number" ? Math.min(asked, max) : Math.min(BASH_DEFAULT_TIMEOUT_S, max);
    const answer = await run({ ...(args as object), timeout }, call);
    if (!capped) return answer;
    const words = capWords(asked as number, max, background);
    if (answer.error !== undefined && /timed out/i.test(answer.error)) return { ...answer, error: `${answer.error}. ${words}` };
    return { ...answer, diagnostics: [...(answer.diagnostics ?? []), { severity: "warn" as const, code: "timeout_capped", message: words }] };
  });
}
