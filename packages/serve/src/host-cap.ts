// A host may keep its runs' budgets in dollars of its own. The run's cap here is then the host's arithmetic, not the sum
// a person named. `host_cap` (RunCreate, PATCH /runs/{run_id}) says that sum, and what one of this server's dollars counts
// as in the host's. The team tool and cap refusal words use it. Admission, bookings and pause figures keep their units.
import type { InputIssue } from "./errors.js";
import type { RunLimits } from "./run-limits.js";
import { isObject, type Json } from "./validate.js";
import { followUpOf, hostRefusal, type RefusalFigures, type RefusalMoney } from "@parcha/agentrun-kernel/kernel/cap";

/** The cap as the run's person named it, `none` when they named none; and the host's dollars one of this server's is. */
export type HostCap = { readonly usd: number | "none"; readonly rate: number };

const above = (value: unknown, least: number): value is number => typeof value === "number" && Number.isFinite(value) && value >= least;

export function hostCapOf(value: unknown): HostCap | undefined {
  if (!isObject(value) || Object.keys(value).some((key) => key !== "usd" && key !== "rate")) return undefined;
  const { usd, rate } = value;
  return (usd === "none" || (above(usd, 0) && usd > 0)) && above(rate, 1) ? { usd, rate } : undefined;
}

/** What is wrong with a body's `host_cap`, beside the cap the body leaves the run at and the run's budgets. No message
 *  repeats what was sent. */
export function hostCapIssues(value: unknown, capUsd: number | undefined, limits: unknown): InputIssue[] {
  if (value === undefined) return [];
  const cap = hostCapOf(value);
  if (!cap) return [{ field: "host_cap", reason: "wrong_type", message: "host_cap is { usd, rate }: usd a number above 0 or \"none\", rate a number of at least 1." }];
  if (cap.usd !== "none" && capUsd === undefined) return [{ field: "host_cap", reason: "not_allowed", message: "host_cap names a cap beside the run's own: send max_cost_usd or limits too." }];
  // One of the two says what a dollar here counts as, never both.
  if (isObject(limits) && limits.rates !== undefined) return [{ field: "host_cap", reason: "not_allowed", message: "A run whose limits have rates takes no host_cap: its cap is the host's dollars already." }];
  return [];
}

/** What a run may spend and how its spending is counted, in the dollars its person reads. `most`: none without a cap.
 *  `rate`: what one dollar of booked cost counts as. `host`: its host said so (host_cap). `may`: once a raise came without
 *  host_cap, what the run's cap here lets it spend, counted so; more than `most` where that was not raised with it. */
export type RunMoney = RefusalMoney;

/** A run's money as it stands: its launch's, then each raise and each lower cap a message set, in the order written. A
 *  raise without host_cap leaves the host's last one standing, and the rate never falls, so what was spent before a
 *  change never counts for less after it. */
export function moneyOf(
  launch: { readonly maxCostUsd?: number; readonly limits?: RunLimits; readonly hostCap?: HostCap } | undefined,
  commands: readonly { readonly kind: string; readonly body?: unknown; readonly refused?: unknown }[],
): RunMoney {
  let cap = launch?.maxCostUsd;
  let host = launch?.hostCap;
  let rate = host?.rate ?? 1;
  let lowered: number | undefined;
  let unsaid = false;
  for (const { kind, body: given, refused } of commands) {
    const body = (given ?? {}) as Json;
    if (kind === "raise" && !refused && typeof body.capUsd === "number") {
      cap = body.capUsd;
      lowered = undefined;
      const said = hostCapOf(body.host_cap);
      unsaid = said === undefined;
      host = said ?? host;
      rate = Math.max(rate, host?.rate ?? 1);
    } else if (kind === "steer" && body.cap_fence === true && typeof body.max_cost_usd === "number") cap = lowered = body.max_cost_usd;
  }
  if (host) return { ...(host.usd === "none" ? {} : { most: lowered === undefined ? host.usd : Math.min(host.usd, lowered * rate) }), rate, host: true, ...(unsaid && cap !== undefined ? { may: cap * rate } : {}) };
  // Under limits.rates the cap is the host's dollars, so what was spent is counted in them too, at the highest rate.
  const rates = Object.values(launch?.limits?.rates ?? {});
  return { ...(cap === undefined ? {} : { most: cap }), rate: rates.length ? Math.max(...rates) : 1 };
}

/** Read the launch and command history only when wording a refusal. A raise can be the first to send host_cap. */
export const refusalMoney = (launch: Parameters<typeof moneyOf>[0], store: Pick<import("./store/store.js").Store, "commands">, runId: string) =>
  async (): Promise<RunMoney> => {
    let commands;
    try {
      commands = await store.commands(runId, 0);
    } catch {
      // A raise may have introduced host dollars. Keep the refusal and its figures, but quote no amounts.
      return { host: true, rate: 1, unavailable: true };
    }
    return moneyOf(launch, commands);
  };

/** A paid refusal made outside the kernel's runCap, including a pause restated after other calls settled. */
export function saidInMoney(refusal: { text: string; figures: RefusalFigures }, view?: RunMoney): { text: string; figures: RefusalFigures; unraised?: string } {
  return view?.host ? { ...hostRefusal(refusal.figures, view), figures: refusal.figures } : refusal;
}

/** To whole cents, a sum that is a cent but for its last binary digits read as that cent. */
export const centsUp = (usd: number): number => Math.ceil(usd * 100 - 1e-6) / 100;
export const centsDown = (usd: number): number => Math.floor(usd * 100 + 1e-6) / 100;

/** The server's words a raised run goes on with: no sum where the host's cap is another one than this server's, said at the
 *  run's start or by a raise since (`commands`, read as the words are made). */
export const raisedWords = (launch: { readonly hostCap?: HostCap }, commands: () => Promise<Parameters<typeof moneyOf>[1]>) => async (usd: number): Promise<{ readonly text: string }> =>
  moneyOf(launch, await commands()).host ? { text: "The cap was raised; continue the task." } : followUpOf(usd);
