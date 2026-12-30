// The host's say on a second computer: on a server with a launch hook, each one is put to the hook's host before it is
// made (`computer_check`), signed and relayed as the hook's other asks are (learning-judge.ts). The host answers
// `{"verdict": "allow"}` or `{"verdict": "refuse", "message": "..."}`; any other answer, or none in time, is no computer. A
// yes is for the one computer it was asked about: used once, within OFFLOAD_YES_MS. The host is told once that computer is
// gone (`computer_ended`), with nothing waited for. Neither says the command or a file's name. A server with no launch hook
// asks nobody: its operator's switch is the whole say.
import { randomUUID } from "node:crypto";
import { type AskStore, asked, type ComputerCheckQuestion, hostWordsOf, openVerdict, readLearningJudge } from "./learning-judge.js";
import { LAUNCH_HOOK_TIMEOUT_MS } from "./trigger-launch-hook.js";

/** How long a yes stands. */
export const OFFLOAD_YES_MS = 60_000;
export type OffloadCheck = {
  /** The words it is refused in; undefined once the host allowed it, or where there is no host to ask. */
  ask(of: Pick<ComputerCheckQuestion, "provider" | "cpus" | "memory_mb" | "max_seconds">): Promise<string | undefined>;
  /** Tells the host that the computer is gone, and the time it is billed for where that is final, once, for one it allowed. */
  ended(provider: string, seconds?: number): void;
};

/** The check of one call of a run, by the server's row read at the ask: the server's host in this process when the runner is
 *  beside it on `data`, else through the store; its verdict taken only when the server sealed it for this ask. */
export function offloadCheckOf(settings: AskStore, sealKey: Buffer | undefined, data: string | undefined, of: Pick<ComputerCheckQuestion, "run_id" | "workspace" | "caller" | "call_id">, clock: { now?: () => number; sleep?: (ms: number) => Promise<void>; pollMs?: number } = {}): OffloadCheck {
  const now = clock.now ?? Date.now;
  const eventId = () => `computer_${randomUUID().replaceAll("-", "")}`;
  let allowed = false;
  return {
    async ask(computer) {
      const row = await readLearningJudge(settings);
      if (row === "unreadable") return "Whether a second computer may be made could not be read, so none was made. Try again.";
      if (!row?.relay) return undefined;
      const ask = { kind: "computer_check", event_id: eventId(), ...of, ...computer } as const;
      const answer = await asked(settings, data, ask, now() + LAUNCH_HOOK_TIMEOUT_MS, clock);
      const verdict = "unjudged" in answer && answer.seal === undefined ? answer : openVerdict(answer, ask, sealKey);
      if ("keep" in verdict) return void (allowed = true);
      if ("refused" in verdict) return hostWordsOf(verdict.message) ?? "This server's host refused a second computer.";
      return `This server's host could not say whether a second computer may be made (${verdict.unjudged}), so none was made. Try again.`;
    },
    ended(provider, seconds) {
      if (!allowed) return;
      allowed = false;
      void asked(settings, data, { kind: "computer_ended", event_id: eventId(), run_id: of.run_id, ...(of.workspace ? { workspace: of.workspace } : {}), ...(of.call_id ? { call_id: of.call_id } : {}), provider, ...(seconds === undefined ? {} : { seconds }) }, now() + LAUNCH_HOOK_TIMEOUT_MS, clock).catch(() => undefined);
    },
  };
}
