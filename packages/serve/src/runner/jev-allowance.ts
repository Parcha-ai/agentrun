// One operator account allowance per run. Only the claim holder can change it. A reservation is already
// spend: losing the runner, the answer or the settle leaves it counted, including after a reclaim.
import { randomUUID } from "node:crypto";
import type { Claim } from "./loop-contract.js";
import type { Store } from "../store/store.js";

const micros = (usd: number) => Math.ceil(usd * 1e6);
const limitOf = (value = "") => {
  const n = micros(Number(value));
  return /^(?:\d+\.?\d*|\.\d+)$/.test(value) && Number.isSafeInteger(n) && n > 0 ? n : 500_000;
};

type Row = { write: string; epoch: number; spent: number; reported?: true };

export function jevAllowance(store: Pick<Store, "settings">, claim: Claim, env: NodeJS.ProcessEnv, log: (line: string) => void) {
  const key = `runner-jev.${claim.runId}`;
  const limit = limitOf(env.AGENTRUN_JEV_OPERATOR_RUN_USD);
  let queue = Promise.resolve();
  const change = (delta: number, reserve: boolean) => {
    const turn = queue.then(async () => {
      const prior = await store.settings.get(key) as Row | undefined;
      if (prior !== undefined && (!Number.isSafeInteger(prior.spent) || prior.spent < 0 || !(prior.epoch <= claim.epoch))) {
        throw new Error("Operator Jev spend is unavailable");
      }
      const spent = prior?.spent ?? 0;
      const refused = reserve && spent + delta > limit;
      const next: Row = { write: randomUUID(), epoch: claim.epoch, spent: refused ? spent : spent + delta };
      if (refused || prior?.reported) next.reported = true;
      if (!Number.isSafeInteger(next.spent) || next.spent < 0) throw new Error("Invalid operator Jev spend");
      const written = prior === undefined
        ? (await store.settings.putIfAbsent(key, next, undefined, claim) as Row).write === next.write
        : await store.settings.replaceIf(key, prior, next, claim);
      if (!written) throw new Error("The operator Jev booking lost its claim");
      if (refused) {
        if (!prior?.reported) log(`event=operator_jev_ceiling run_id=${claim.runId} spent_usd=${spent / 1e6}`);
        throw Object.assign(new Error("The operator Jev spending ceiling for this run has been reached."), { code: "operator_jev_ceiling", retryable: false, unsent: true });
      }
    });
    queue = turn.catch(() => {});
    return turn;
  };
  return async (usd: number) => {
    const hold = micros(usd);
    if (!Number.isSafeInteger(hold) || hold <= 0) throw new Error("Invalid operator Jev hold");
    await change(hold, true);
    return async (actual: number | null) => {
      if (actual !== null && Number.isFinite(actual) && actual >= 0) await change(micros(actual) - hold, false);
    };
  };
}
