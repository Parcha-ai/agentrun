import { type ReleaseClock, type ReleaseResource, releaseClock, releaseStart, requestRelease } from "./balance-release.js";
import { ApiError, invalid } from "./errors.js";
import type { HostScope } from "./host-scope.js";
import type { RunMoment } from "./run-view.js";
import { appliedBalancePause, ReleasePending, type BalancePause } from "./store/balance-control.js";
import type { MutationKey } from "./store/mutation-receipt.js";
import { TurnConflict, type Store } from "./store/store.js";
import { UsageCutUnavailable } from "./store/usage-snapshots.js";
import { staleTurn, turnBudget, usageUnavailable } from "./turn-budget.js";

type Identity = { hostScope: HostScope; runId: string; turnId: string; stopId: string };
type Verdict<T extends string> = { ok: true; revision: number } |
  { ok: false; reason: "unknown" | "scope_mismatch" | "superseded" | T };

export interface BalanceHost {
  releaseResource: ReleaseResource;
  verifyBalanceStop(input: Identity): Promise<Verdict<"funded">>;
  verifyFundedResume(input: Identity & { stopRevision: number }): Promise<Verdict<"still_empty">>;
}

async function verify(call: () => Promise<Verdict<string>>) {
  let timer: NodeJS.Timeout | undefined;
  let verdict;
  try {
    verdict = await Promise.race([call(), new Promise<never>((_, reject) => { timer = setTimeout(reject, 2000); })]);
  } catch {
    throw new ApiError("unavailable", "The host could not verify this control. Retry with the same identity.");
  } finally { clearTimeout(timer); }
  if (verdict?.ok === false) throw new ApiError("balance_stop_unverified", "The host declined this balance control.",
    { details: { reason: verdict.reason } });
  if (verdict?.ok !== true || !Number.isSafeInteger(verdict.revision) || verdict.revision < 0) throw usageUnavailable();
  return verdict.revision;
}

async function target(store: Store, runId: string, turnId: string) {
  const head = await store.usageSnapshots.head(runId);
  if (!head?.turnBudgetV1 || head.turnId !== turnId) throw staleTurn();
  const { hostScope } = await store.usageSnapshots.cut(runId, head.sequence);
  return { hostScope, runId, turnId };
}

export async function pauseForBalance(store: Store, host: Pick<BalanceHost, "verifyBalanceStop">,
  { runId, turnId, stopId }: Omit<Identity, "hostScope">, clock: ReleaseClock = releaseClock) {
  const start = releaseStart(clock);
  const input = await target(store, runId, turnId);
  const prior = (await store.commands(runId, 0)).find(c => c.kind === "balance_pause" && c.refused === null &&
    (c.body as BalancePause).turn_id === turnId && (c.body as BalancePause).stop_id === stopId);
  if (prior) return prior.body as BalancePause;
  const revision = await verify(() => host.verifyBalanceStop({ ...input, stopId }));
  const receipt = await store.balance.pause({ ...input, stopId, revision, ...start });
  requestRelease(store);
  return receipt;
}

export function requiredId(value: unknown, field: string): string {
  if (typeof value === "string" && value.trim() && !/[\uD800-\uDFFF]/u.test(value) && [...value].length <= 512) return value;
  throw invalid([{ field, reason: "invalid", message: "Send a non-empty identifier." }]);
}

export async function fundedResume(store: Store, host: BalanceHost, runId: string, turnId: string,
  pauseId: string, key: MutationKey, needRun: (id: string) => Promise<RunMoment>) {
  const input = await target(store, runId, turnId);
  const pause = appliedBalancePause(await store.commands(runId, 0), true);
  if (pause?.pause_id !== pauseId || pause.turn_id !== turnId) throw staleTurn();
  const revision = await verify(() => host.verifyFundedResume({ ...input, stopId: pause.stop_id, stopRevision: pause.revision }));
  const run = await needRun(runId);
  return store.balance.resume({ ...input, pauseId, revision, key, answer(cut, prior) {
    const waiting = prior === "parked";
    // Funding can resume the turn, but cannot make an expired observation fresh.
    const current = Date.now() < Date.parse(cut.validUntil) ? cut : { ...cut, complete: false };
    if (prior === "ended") return { status: 200, body: { run_id: runId, ...turnBudget(current, run.maxCostUsd, run.limits),
      resumed: false, status: "completed", state: "idle" } };
    return { status: 200, body: { run_id: runId, ...turnBudget(current, run.maxCostUsd, run.limits),
      resumed: !waiting, status: waiting ? "input_required" : "queued", state: waiting ? "waiting" : "working" } };
  } });
}

export function balanceError(error: unknown): never {
  if (error instanceof ReleasePending) throw new ApiError("release_pending", "Wait for provider release and retry this resume.");
  if (error instanceof TurnConflict) throw staleTurn();
  if (error instanceof UsageCutUnavailable) {
    const retry = usageUnavailable();
    retry.headers["retry-after"] = "1";
    throw retry;
  }
  throw error;
}
