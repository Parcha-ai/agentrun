// A run's budgets: how its cap (`max_cost_usd`) is split between computer and browser time (`time_usd`), everything else
// (`other_usd`), and what each provider's own allowance pays (`allowances`, one per provider). A run body, a trigger's
// target and a raise (PATCH /runs/{run_id}) carry them as `limits`; the run's launch keeps them beside its cap
// (run-launch.ts), and its reads show them as given. This server enforces the cap and each allowance: a charge draws the
// allowance of the provider that charges it first, then the run's pool (the cap minus every allowance, `time_usd` plus
// `other_usd`), and one provider's allowance never pays another's. The pool's split between time and other is kept and
// shown, never enforced (capabilities `budgets.allowances` true, `budgets.limits` false). A run's start may give `rates`,
// the host's multiplier for each provider's charges (capabilities `budgets.rates`): its cap and allowances are then the
// host's dollars, and each charge draws them at its provider's rate (rateOfLimits). They are fixed at the start: a raise
// keeps them and never changes them.
import type { InputIssue } from "./errors.js";
import { CAP_TOLERANCE, money } from "./cap.js";
import { isObject, type Json } from "./validate.js";
import { servedProviderOn } from "./model-charger.js";

/** One provider's allowance: the dollars only that provider's charges draw. */
export type Allowance = { readonly provider: string; readonly usd: number };

/** A run's budgets in memory. `allowances` is empty when none was given; a provider is in it at most once. `rates`: the
 *  host's dollars one of each provider's dollars counts at against them (`limits.rates`), absent when none was given. */
export type RunLimits = { readonly timeUsd: number; readonly otherUsd: number; readonly allowances: readonly Allowance[]; readonly rates?: Readonly<Record<string, number>> };

/** The providers an allowance may name: those whose charges this server prices, each as its charges name it (a step's
 *  `chargedBy`), so that an allowance pays the steps it names (prices.ts budgetProviders). Read only when an allowance
 *  names a provider. */
export type KnownProviders = () => ReadonlySet<string>;

/** The keys `limits` takes, and those of one allowance. */
const LIMITS_KEYS = ["time_usd", "other_usd", "allowances", "rates"] as const;
const ALLOWANCE_KEYS = ["provider", "usd"] as const;

/** The dollars `limits` add up to: the cap they split. */
export const limitsSumUsd = (limits: RunLimits): number => limits.allowances.reduce((sum, one) => sum + one.usd, limits.timeUsd + limits.otherUsd);

/** `limits` as the API answers them and a launch keeps them: snake_case, `allowances` always a list, `rates` only when
 *  given. */
export const limitsBody = (limits: RunLimits): Json => ({ time_usd: limits.timeUsd, other_usd: limits.otherUsd, allowances: limits.allowances.map((one) => ({ provider: one.provider, usd: one.usd })), ...(limits.rates ? { rates: { ...limits.rates } } : {}) });

/** What one of a charge's provider's dollars counts at against a run's cap and allowances under `limits` (the kernel
 *  cap's rateOf): its provider's rate, and the highest rate given for a provider the rates leave out or a charge naming
 *  none, so the cap is never counted short. Undefined for budgets without rates: every charge at its provider's dollars. */
export function rateOfLimits(limits: RunLimits | undefined): ((provider: string | undefined) => number) | undefined {
  const rates = limits?.rates;
  if (!rates) return undefined;
  const highest = Math.max(...Object.values(rates));
  return (provider) => (provider !== undefined && Object.hasOwn(rates, provider) ? rates[provider]! : highest);
}

/** Budgets read back from a body `limitsIssues` passed, or from a launch or raise that kept them (limitsBody); undefined
 *  for anything else, so a kept value that is not one reads as none. */
export function runLimitsOf(value: unknown): RunLimits | undefined {
  if (!isObject(value) || !figure(value.time_usd, true) || !figure(value.other_usd, true)) return undefined;
  const given = value.allowances === undefined ? [] : value.allowances;
  if (!Array.isArray(given)) return undefined;
  const allowances: Allowance[] = [];
  for (const one of given) {
    if (!isObject(one) || typeof one.provider !== "string" || one.provider === "" || !figure(one.usd, false)) return undefined;
    allowances.push({ provider: one.provider, usd: one.usd as number });
  }
  if (new Set(allowances.map((one) => one.provider)).size !== allowances.length) return undefined;
  if (value.rates === undefined) return { timeUsd: value.time_usd as number, otherUsd: value.other_usd as number, allowances };
  if (!isObject(value.rates)) return undefined;
  const rates = Object.entries(value.rates);
  if (rates.length === 0 || rates.some(([provider, rate]) => provider === "" || !figure(rate, false))) return undefined;
  return { timeUsd: value.time_usd as number, otherUsd: value.other_usd as number, allowances, rates: Object.fromEntries(rates) as Record<string, number> };
}

/** A budget figure: a finite number, at least 0 where `zero` allows it, else above 0. */
const figure = (value: unknown, zero: boolean): value is number => typeof value === "number" && Number.isFinite(value) && (zero ? value >= 0 : value > 0);

/** The issue of an allowance naming `provider`, at `field`, when it is not one of `known`: matched letter for letter,
 *  since a step's charge names its provider one way, and an allowance under another name would pay none of it. */
function providerIssue(provider: string, field: string, known: KnownProviders): InputIssue | undefined {
  const names = known();
  if (names.has(provider)) return undefined;
  const meant = [...names].find((name) => name.toLowerCase() === provider.toLowerCase());
  return {
    field,
    reason: "not_an_option",
    message: `${provider} is not a provider this server prices: an allowance or a rate names one as its charges name it, one of ${[...names].sort().join(", ")}`,
    fix: meant ? `Send "${meant}": a provider is named letter for letter.` : "Name a provider GET /v2/settings/prices lists, or a model provider whose key this server takes.",
  };
}

/** Each issue of `value`'s figures, at `at` (`limits`, `target.limits`). `partial`: a raise's, whose figures may each be
 *  left out (kept as they stand). `known`: the providers an allowance may name. */
function shapeIssues(value: unknown, at: string, partial: boolean, known: KnownProviders): InputIssue[] {
  if (!isObject(value)) return [{ field: at, reason: "wrong_type", message: `${at} is an object: { time_usd, other_usd, allowances?: [{ provider, usd }]${partial ? "" : ", rates?: { <provider>: <rate> }"} }` }];
  const issues: InputIssue[] = Object.keys(value).filter((key) => !(LIMITS_KEYS as readonly string[]).includes(key)).map((key) => ({ field: `${at}.${key}`, reason: "not_allowed", message: `${at} keeps no field ${key}: it takes ${partial ? "time_usd, other_usd and allowances" : "time_usd, other_usd, allowances and rates"}.` }));
  if (value.rates !== undefined) issues.push(...(partial ? [{ field: `${at}.rates`, reason: "not_allowed" as const, message: "A run's rates are fixed at its start: a raise keeps them and never changes them.", fix: `Leave ${at}.rates out.` }] : ratesIssues(value.rates, `${at}.rates`, known)));
  for (const key of ["time_usd", "other_usd"] as const) {
    const given = value[key];
    if (given === undefined) {
      if (!partial) issues.push({ field: `${at}.${key}`, reason: "missing", message: `${at}.${key} is a number of dollars, 0 or more` });
    } else if (typeof given !== "number") issues.push({ field: `${at}.${key}`, reason: "wrong_type", message: `${at}.${key} is a number of dollars, 0 or more` });
    else if (!figure(given, true)) issues.push({ field: `${at}.${key}`, reason: "invalid", message: `${at}.${key} is a finite number of dollars, 0 or more` });
  }
  if (value.allowances === undefined) return issues;
  if (!Array.isArray(value.allowances)) return [...issues, { field: `${at}.allowances`, reason: "wrong_type", message: `${at}.allowances is a list of { provider, usd }` }];
  const seen = new Set<string>();
  value.allowances.forEach((one: unknown, index: number) => {
    const here = `${at}.allowances[${index}]`;
    if (!isObject(one)) return void issues.push({ field: here, reason: "wrong_type", message: `${here} is an object: { provider, usd }` });
    issues.push(...Object.keys(one).filter((key) => !(ALLOWANCE_KEYS as readonly string[]).includes(key)).map((key) => ({ field: `${here}.${key}`, reason: "not_allowed", message: `An allowance keeps no field ${key}: it takes provider and usd.` })));
    if (one.provider === undefined) issues.push({ field: `${here}.provider`, reason: "missing", message: `${here}.provider is the name of the provider whose charges it pays` });
    else if (typeof one.provider !== "string") issues.push({ field: `${here}.provider`, reason: "wrong_type", message: `${here}.provider is the name of the provider whose charges it pays` });
    else if (one.provider === "") issues.push({ field: `${here}.provider`, reason: "invalid", message: `${here}.provider is a provider's name, not empty` });
    else {
      const unknown = providerIssue(one.provider, `${here}.provider`, known);
      if (unknown) issues.push(unknown);
      else if (seen.has(one.provider)) issues.push({ field: `${here}.provider`, reason: "duplicate", message: `${at}.allowances names ${one.provider} twice: one allowance per provider`, fix: `Give ${one.provider} one allowance of the two figures together.` });
      else seen.add(one.provider);
    }
    if (one.usd === undefined) issues.push({ field: `${here}.usd`, reason: "missing", message: `${here}.usd is a number of dollars above 0` });
    else if (typeof one.usd !== "number") issues.push({ field: `${here}.usd`, reason: "wrong_type", message: `${here}.usd is a number of dollars above 0` });
    else if (!figure(one.usd, false)) issues.push({ field: `${here}.usd`, reason: "invalid", message: `${here}.usd is a finite number of dollars above 0`, ...(one.usd === 0 ? { fix: `Leave ${typeof one.provider === "string" ? one.provider : "the provider"} out of ${at}.allowances.` } : {}) });
  });
  return issues;
}

/** Each issue of a start's `rates` (at `at`): an object naming at least one provider this server prices (`known`, letter
 *  for letter, as an allowance names one), each at a finite multiplier above 0. */
function ratesIssues(rates: unknown, at: string, known: KnownProviders): InputIssue[] {
  if (!isObject(rates)) return [{ field: at, reason: "wrong_type", message: `${at} is an object: { <provider>: <rate> }, the host's dollars one of that provider's dollars counts at` }];
  const entries = Object.entries(rates);
  if (entries.length === 0) return [{ field: at, reason: "invalid", message: `${at} names no provider: give one rate or more, or leave ${at} out for none` }];
  const issues: InputIssue[] = [];
  for (const [provider, rate] of entries) {
    const here = `${at}.${provider}`;
    const unknown = provider === "" ? { field: here, reason: "invalid" as const, message: `${at} names a provider by its name, not empty` } : providerIssue(provider, here, known);
    if (unknown) issues.push(unknown);
    if (typeof rate !== "number") issues.push({ field: here, reason: "wrong_type", message: `${here} is a number above 0: the host's dollars one of ${provider}'s dollars counts at` });
    else if (!figure(rate, false)) issues.push({ field: here, reason: "invalid", message: `${here} is a finite number above 0: the host's dollars one of ${provider}'s dollars counts at` });
  }
  return issues;
}

/** Each issue of a run body's `limits` (a run create's, or a trigger target's, at `at`): its shape, each allowance's
 *  provider against `known`, and its sum against the body's `max_cost_usd` when it names one (within CAP_TOLERANCE).
 *  None when the body has no `limits`. */
export function limitsIssues(body: { readonly limits?: unknown; readonly max_cost_usd?: unknown }, known: KnownProviders, at = "limits"): InputIssue[] {
  if (body.limits === undefined) return [];
  const issues = shapeIssues(body.limits, at, false, known);
  if (issues.length) return issues;
  const limits = runLimitsOf(body.limits)!;
  const sum = limitsSumUsd(limits);
  if (!(sum > 0)) return [{ field: at, reason: "invalid", message: `${at} adds up to $0: a run's budgets add up to its cap, above 0` }];
  if (!Number.isFinite(sum)) return [beyondIssue(at)];
  const cap = body.max_cost_usd;
  // A cap that is no cap is refused at its own field, never here as well.
  if (typeof cap === "number" && cap > 0 && Number.isFinite(cap) && Math.abs(cap - sum) > CAP_TOLERANCE) {
    return [{ field: at, reason: "invalid", message: `${at} adds up to ${money(sum)} (time_usd + other_usd + each allowance), and max_cost_usd is ${money(cap)}: the budgets split the cap, so the two are equal`, fix: `Send max_cost_usd ${sum}, or leave it out: the cap is then what ${at} adds up to.` }];
  }
  return [];
}

/** Each issue of a body's `ceiling_usd` (a run create's, or a raise's, PATCH /runs/{run_id}), against `capUsd`, the cap
 *  the body leaves the run at (a start's max_cost_usd or what its limits add up to; a raise's raised cap): a number above
 *  0, beside a cap, and at or above it. Allow for rounding in a run's budgets. A pane has a single, explicit cap,
 *  so it takes no tolerance against its hard ceiling. */
export function ceilingIssues(body: { readonly ceiling_usd?: unknown }, capUsd: number | undefined, tolerance = CAP_TOLERANCE): InputIssue[] {
  const ceiling = body.ceiling_usd;
  if (ceiling === undefined) return [];
  if (!(typeof ceiling === "number" && Number.isFinite(ceiling) && ceiling > 0)) return [{ field: "ceiling_usd", reason: "wrong_type", message: "ceiling_usd is a number above 0: how far the run's host may raise its cap" }];
  if (capUsd === undefined) return [{ field: "ceiling_usd", reason: "not_allowed", message: "ceiling_usd is how far a run's cap may be raised: it is named beside a cap (max_cost_usd or limits).", fix: "Send max_cost_usd too, or remove ceiling_usd." }];
  if (ceiling < capUsd - tolerance) {
    const message = tolerance === 0
      ? `The pane's ceiling_usd of $${ceiling} is below its max_cost_usd of $${capUsd}.`
      : `ceiling_usd is how far the run's cap may be raised, so it is at or above the cap: ${money(ceiling)} is below ${money(capUsd)}.`;
    return [{ field: "ceiling_usd", reason: "invalid", message, fix: `Send ${capUsd} or more, or leave ceiling_usd out.` }];
  }
  return [];
}

/** A pane's ceiling bounds both the next cap and any new ceiling. Check it before queuing the raise and again in
 *  the runner, where a command can arrive independently of HTTP. The kernel still checks that the cap goes up. */
export function paneRaiseIssue(boundUsd: number, capUsd: number, ceilingUsd: unknown): InputIssue | undefined {
  if (capUsd > boundUsd) {
    return { field: "max_cost_usd", reason: "invalid", message: `The requested cap exceeds this pane's ceiling of $${boundUsd}.`, fix: `Raise max_cost_usd to at most ${boundUsd}.` };
  }
  const [issue] = ceilingIssues({ ceiling_usd: ceilingUsd }, capUsd, 0);
  if (issue) return issue;
  if (typeof ceilingUsd === "number" && ceilingUsd > boundUsd) {
    return { field: "ceiling_usd", reason: "invalid", message: `A raise cannot increase this pane's ceiling of $${boundUsd}.`, fix: "Leave ceiling_usd out to keep the current ceiling." };
  }
}

/** The issue of budgets each finite whose sum is not: kept, that cap would read back as none. */
const beyondIssue = (at: string): InputIssue => ({ field: at, reason: "invalid", message: `${at} adds up to more than a number holds: a run's budgets add up to its cap, a finite number of dollars`, fix: "Send smaller figures." });

/** The cap a run body names: its `max_cost_usd`, else what its `limits` add up to, else none (the caller's default). */
export function capOfBody(body: { readonly limits?: unknown; readonly max_cost_usd?: unknown }): number | undefined {
  if (typeof body.max_cost_usd === "number") return body.max_cost_usd;
  const limits = runLimitsOf(body.limits);
  return limits ? limitsSumUsd(limits) : undefined;
}

/** A raise of a run's budgets (PATCH /runs/{run_id} `limits`), against `from`, the budgets it stands under: each figure
 *  given replaces its own and none falls; a figure left out, an allowance among them, keeps its own; a new provider's
 *  allowance is added. The raised cap is their new sum, which a `max_cost_usd` sent beside it equals. Either the raised
 *  budgets and their cap, or each issue. */
export function raisedLimits(from: RunLimits, body: { readonly limits?: unknown; readonly max_cost_usd?: unknown }, known: KnownProviders): { limits: RunLimits; capUsd: number } | { issues: InputIssue[] } {
  const issues = shapeIssues(body.limits, "limits", true, known);
  if (issues.length) return { issues };
  const given = body.limits as Json;
  const lower = (field: string, was: number, now: number): InputIssue => ({ field, reason: "invalid", message: `A budget is only raised: ${field} is ${money(was)}, and ${money(now)} is less.`, fix: `Send ${was} or more, or leave ${field} out to keep it.` });
  const figureOf = (key: "time_usd" | "other_usd", was: number): number => {
    const now = given[key];
    if (typeof now !== "number") return was;
    if (now < was - CAP_TOLERANCE) issues.push(lower(`limits.${key}`, was, now));
    return now;
  };
  const timeUsd = figureOf("time_usd", from.timeUsd);
  const otherUsd = figureOf("other_usd", from.otherUsd);
  const allowances = from.allowances.map((one) => ({ ...one }));
  ((given.allowances ?? []) as { provider: string; usd: number }[]).forEach((one, index) => {
    const kept = allowances.find((was) => was.provider === one.provider);
    if (!kept) return void allowances.push({ provider: one.provider, usd: one.usd });
    if (one.usd < kept.usd - CAP_TOLERANCE) issues.push(lower(`limits.allowances[${index}].usd`, kept.usd, one.usd));
    kept.usd = one.usd;
  });
  if (issues.length) return { issues };
  // Its rates are its start's: a raise keeps them (shapeIssues refuses a raise's own).
  const limits: RunLimits = { timeUsd, otherUsd, allowances, ...(from.rates ? { rates: from.rates } : {}) };
  const capUsd = limitsSumUsd(limits);
  if (!Number.isFinite(capUsd)) return { issues: [beyondIssue("limits")] };
  const cap = body.max_cost_usd;
  if (cap !== undefined && !(typeof cap === "number" && Math.abs(cap - capUsd) <= CAP_TOLERANCE)) {
    return { issues: [{ field: "max_cost_usd", reason: "invalid", message: `The raised budgets add up to ${money(capUsd)}, and max_cost_usd is ${typeof cap === "number" ? money(cap) : "not a number"}: a run's cap is what its budgets add up to.`, fix: `Send max_cost_usd ${capUsd}, or leave it out.` }] };
  }
  return { limits, capUsd };
}

/** A host's move of part of an allowance to the shared budget (`other_usd`), its `id` the host's own. */
export interface BudgetMove { readonly id: string; readonly from: string; readonly usd: number }

/** A move as its command row or a raise entry keeps it, or undefined for what is not one. */
export function budgetMoveOf(value: unknown): BudgetMove | undefined {
  const { id, from, usd } = (value ?? {}) as { id?: unknown; from?: unknown; usd?: unknown };
  return typeof id === "string" && id !== "" && typeof from === "string" && from !== "" && figure(usd, false) ? { id, from, usd } : undefined;
}

/** `usd` without the tail adding dollars and cents as floats leaves (0.3 - 0.1): a moved figure reads as its digits do. */
export const dollars = (usd: number): number => Number(usd.toFixed(12));
const movedUsd = (moves: readonly BudgetMove[], from: string): number => moves.reduce((sum, move) => (move.from === from ? sum + move.usd : sum), 0);

/** `allowances` once `moves` are out of them. One moved whole stays, at $0, so the list a runner keeps never reads as none
 *  (the launch's would hold again). */
export const allowancesAfterMoves = (allowances: readonly Allowance[], moves: readonly BudgetMove[]): readonly Allowance[] =>
  moves.length === 0 ? allowances : allowances.map((one) => ({ provider: one.provider, usd: Math.max(0, dollars(one.usd - movedUsd(moves, one.provider))) }));

/** `limits` once `moves` are taken: each allowance less what left it, `otherUsd` more by all of it, the sum the same. An
 *  allowance moved whole is left out. */
export function limitsAfterMoves(limits: RunLimits, moves: readonly BudgetMove[]): RunLimits {
  if (moves.length === 0) return limits;
  return { ...limits, otherUsd: dollars(moves.reduce((sum, move) => sum + move.usd, limits.otherUsd)), allowances: allowancesAfterMoves(limits.allowances, moves).filter((one) => one.usd > 0) };
}

/** `limits` before `moves`, which limitsAfterMoves gives back: what a raise's row keeps. A raise and a move then land in
 *  either order with nothing lost: the row's figures are the raises' alone, and every move taken comes off them. */
function limitsBeforeMoves(limits: RunLimits, moves: readonly BudgetMove[]): RunLimits {
  if (moves.length === 0) return limits;
  const named = new Set(limits.allowances.map((one) => one.provider));
  const emptied = [...new Set(moves.map((move) => move.from))].filter((from) => !named.has(from));
  return {
    ...limits,
    otherUsd: dollars(moves.reduce((sum, move) => sum - move.usd, limits.otherUsd)),
    allowances: [...limits.allowances, ...emptied.map((provider) => ({ provider, usd: 0 }))].map((one) => ({ provider: one.provider, usd: dollars(one.usd + movedUsd(moves, one.provider)) })),
  };
}

/** The moves among `commands` the run's runner took. */
const movesTaken = (commands: readonly RaiseRow[]): readonly BudgetMove[] =>
  commands.flatMap((command) => (command.kind === "move" && command.takenAt !== null && !command.refused ? (budgetMoveOf(command.body) ?? []) : []));

/** A raise row's `limits` for raised budgets `limits`, built over `commands` (limitsBeforeMoves). */
export const raiseRowLimits = (limits: RunLimits, commands: readonly RaiseRow[]): RunLimits => limitsBeforeMoves(limits, movesTaken(commands));

/** The budgets a run stands under now: those of its newest raise its runner took (a raise row's `limits`), else its
 *  launch's, less the moves its runner took (limitsAfterMoves); none for a run launched without them. Read beside capNowOf
 *  (runner/journal-kinds.ts), which reads the cap the same raise set. */
export function limitsNowOf(launched: RunLimits | undefined, commands: readonly RaiseRow[]): RunLimits | undefined {
  const raised = newestRaised(launched, commands, true);
  return raised && limitsAfterMoves(raised, movesTaken(commands));
}

/** The budgets a raise starts from (raisedLimits' `from`): those of the newest raise written, taken or not, less the moves
 *  taken, else `now`, the run's own. A raise its runner has not taken yet is still the run's next budgets, so the raise
 *  after it builds on it, never on what it raised from; a refused raise is none. A move not taken yet may still be refused,
 *  so none is counted. */
export function limitsAfterRaisesOf(now: RunLimits, commands: readonly RaiseRow[]): RunLimits {
  const raised = newestRaised(undefined, commands, false);
  return raised ? limitsAfterMoves(raised, movesTaken(commands)) : now;
}

/** A launch's allowances as the run's cap reads them (the kernel runCap's `allowances`), spread into its config: none for
 *  a run launched without any, whose cap is then the cap alone. A raise's are the adapter loop's (raisedAllowancesOf).
 *  With them, `servedBy`: on a run with allowances, a model request is booked to the provider of the deployment its
 *  gateway's answer named (model-charger.ts servedProviderOn), though it was held against its model's primary; one
 *  admitted against a provider the server absorbs stays that provider's. */
export const launchAllowancesOf = (launch: { readonly limits?: RunLimits }, offKey?: ReadonlySet<string>, holdsOwnKey?: () => boolean): { allowances?: () => readonly Allowance[]; servedBy: (host: string, admitted?: string) => string | undefined; modelKeyUsd?: () => number | undefined; offModelKey?: (provider: string) => boolean; keyOf?: (limits: RunLimits) => number; rateOf?: (provider: string | undefined) => number } => {
  const allowances = launch.limits?.allowances;
  // Its launch's rates (rateOfLimits), which a raise never changes: the cap, its allowances and its model key (all from
  // these limits) are the host's dollars, and each charge counts at its provider's rate.
  const rateOf = rateOfLimits(launch.limits);
  const keyUsd = offKey && holdsOwnKey && launch.limits ? modelKeyUsdOf(launch.limits, offKey) : undefined;
  // The key's budget leaves out the allowances of providers billed off it, so its spend leaves out their charges too.
  // `keyOf`: what the key holds under raised budgets, by the same rule, for a raise whose host grew the key with it (one
  // that names a ceiling, adapter-loop.ts raisedKeyUsd).
  return { servedBy: servedProviderOn(process.env), ...(rateOf ? { rateOf } : {}), ...(allowances?.length ? { allowances: () => allowances } : {}), ...(keyUsd === undefined ? {} : { modelKeyUsd: () => (holdsOwnKey!() ? keyUsd : undefined), offModelKey: (provider: string) => offKey!.has(provider), keyOf: (limits: RunLimits) => modelKeyUsdOf(limits, offKey!) }) };
};

/** What a run launched with `limits` may spend on model requests: everything but its time budget and the allowances of
 *  the providers whose charges never reach its model key (`offKey`, prices.ts offKeyProviders: computer and browser time,
 *  and monid, whose calls go out on the server's monid key). A gateway that
 *  hands a run its own key (model_key) budgets that key so (other_usd and the model allowances), so a run on its own key
 *  has its cap judge every model request against this too (the kernel's modelKeyUsd), and size a shared one to it. The
 *  key is minted once, at launch, and a raise moves the cap, never the key, so the launch's figure holds for the run;
 *  except where a raise names a ceiling (ceiling/1), which says its host raised the key with it, and the key then holds
 *  what the raised budgets give it by this rule (launchAllowancesOf keyOf, adapter-loop.ts raisedKeyUsd).
 *  A run on the server's own keys has no such budget: launchAllowancesOf reads `holdsOwnKey` at each request (whether
 *  the run still holds the key of its launch, claim-secrets.ts onClaimKey), so a run on the server's keys, or on a key a
 *  message handed it later (that turn's, budgeted apart, none of the earlier spend on it), is judged on the cap alone. */
export const modelKeyUsdOf = (limits: RunLimits, offKey: ReadonlySet<string>): number => limits.allowances.reduce((sum, one) => (offKey.has(one.provider) ? sum : sum + one.usd), limits.otherUsd);

/** The allowances a raise row's body carries (its `limits`, limitsBody), when it names any: what a raise entry keeps
 *  (RaiseData.allowances), so the run's cap draws them at their new figures. */
export const raisedAllowancesOf = (body: unknown): readonly Allowance[] | undefined => {
  const allowances = runLimitsOf((body as { limits?: unknown } | null)?.limits)?.allowances;
  return allowances?.length ? allowances.map((one) => ({ provider: one.provider, usd: one.usd })) : undefined;
};

/** A command row as the raise reads read it. */
type RaiseRow = { readonly kind: string; readonly body: unknown; readonly takenAt: number | null; readonly refused?: string | null };

/** The budgets of the newest raise among `commands` (only those taken, with `taken`) that was not refused, else
 *  `launched`. */
function newestRaised(launched: RunLimits | undefined, commands: readonly RaiseRow[], taken: boolean): RunLimits | undefined {
  if (launched === undefined && taken) return undefined;
  const raised = commands.findLast((command) => command.kind === "raise" && (!taken || command.takenAt !== null) && !command.refused && runLimitsOf((command.body as { limits?: unknown } | null)?.limits) !== undefined);
  return raised ? runLimitsOf((raised.body as { limits: unknown }).limits) : launched;
}
