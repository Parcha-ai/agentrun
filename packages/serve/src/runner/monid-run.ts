// A claimed run's monid endpoints on the runner: one host tool per endpoint its revision's pin holds (revisions.monid_pin,
// made at the save), under its wire name (catalog.ts wireName), with the pinned description and input. A spec builder
// joins them to the claim's MCP (mcp-run.ts ClaimMcp, withMonid), the loop's one seam for a catalog's tools: the loop
// hands them to every harness as it hands every host tool, asks the gate about a call by its catalog name
// (`monid:<provider>/<endpoint>`, catalogOf), and shows its price on its card (priceOf): its pinned price, or for an
// endpoint priced by usage "priced by usage". A card reads nothing from monid: monid's estimate is read only once the call
// may run (after the person's allow, or at once when it needs none), since that read can run the call (below).
// A call is a paid step on the run's one ledger (paid-calls.ts paidStep, the ledger the loop's bookedIn sets around it),
// named by its catalog name, held before it is sent. A fixed-price endpoint is held at its pinned price, the cap asked
// before monid is; once the cap lets it go its price is read again (an inspect, which monid does not charge: fixedSend)
// and it is sent with monid's price now as maxCost, never above its pin: one monid now prices above its pin is refused
// unsent. One priced by usage, at the save or since (monid moved it to usage pricing, or an older save pinned a matrix
// or tiered price as fixed: its pin's hold given back unsent), is held at monid's estimate for its input (usageHeld,
// estimated: the call sent with maxCost 0, which monid refuses unrun and uncharged, naming the estimate) and sent with
// that estimate as maxCost. monid refuses a call unrun when it estimates it above its maxCost. A call is refused unsent
// when its hold does not fit the cap, and settled at what monid says it charged. maxCost checks only monid's estimate:
// a charge above the hold (a call priced by usage that used more, or one monid re-priced between the read and the run)
// is booked as charged and logged; the run's cap is the one rule for it, as for any paid call's (adapter-loop.ts
// paidUnder): the run goes on while its charges stay within the cap, and stops at once in the cap's words when they
// pass it. With no run's ledger to book it on, it is never sent. Its key is the claim's
// (claim-secrets.ts: a claim that grants a monid endpoint, and no other, reads MONID_API_KEY), read at the call and sent
// to monid alone: never in the tool's input, its answer, or the run's computer. A run in a process of its own is never
// handed it (run-child-host.ts): its runner makes each call for it (monidCaller, over held.ts monidCall) on the runner's
// own read of the pin, and the run's process files the answer (monidWhereHeld).
import type { McpGatewayOptions } from "../mcp-gateway.js";
import { checkedArguments } from "../tool-quotas.js";
import { guardBeforeCall, type SetUpGuard } from "./result-guard-setup.js";
import { guardResult, RESULT_CHECK_MS, type ResultGuardMode } from "../result-guard.js";
import { errLine } from "../line-out.js";
import { logLine } from "../print.js";
import { Fenced } from "../store/index.js";
import type { HostTool, JsonValue } from "@parcha/agentrun-kernel";
import { wireName } from "../catalog.js";
import { fauxFetch } from "../decisions.js";
import { chargeOf, CLIP, estimateOf, FAUX_MONID_ENV, fixedUsd, MONID_KEY_ENV, type MonidAnswer, monidClient, monidReceipt, monidText, rateWaitOf, readFailedWords, uncharged } from "../monid.js";
import { money } from "../cap.js";
import { GIVEN_BACK, type PaidBooking, paidLedger, paidStep, stopRun, unbookedRefusal } from "../paid-calls.js";
import { MONID_PROVIDER, monidNameOf, monidWebOf } from "../tool-names.js";
import type { MonidPinBody } from "../store/index.js";
import type { Json } from "../validate.js";
import type { Workspace } from "../workspace/index.js";
import type { ClaimMcp } from "./mcp-run.js";
import { held } from "./held.js";
import { type MonidFile, type MonidSave, withMonidFiles } from "./monid-files.js";
import { answersCutOf, cutDeep, type Redact } from "./redact.js";
import { permissionKeys } from "../tool-gate.js";
import { withUnshapedInput } from "./unshaped-input.js";

/** The run's monid endpoints, as the loop's catalog seam reads them. */
export type ClaimMonid = Pick<ClaimMcp, "tools" | "catalogOf" | "priceOf" | "schemaOf" | "refusalOf">;
/** The longest answer, as JSON, a script reads whole as its value (monidTools): a nested call's value is recorded with
 *  its call, so a longer one reaches the script as its text, cut and filed as the model reads it. */
export const SCRIPT_VALUE_MAX = 1_000_000;
/** A template eval case's monid fake (template-eval.ts, `monid:` in its case.yaml): `unavailable`, monid unreachable. */
export type MonidFake = "unavailable";

/** The fetch of a monid that can't be reached: it fails as undici's fetch does when the host refuses the connection, so
 *  monidClient says it in its own words (monid.ts failure). Nothing is sent. */
const UNREACHABLE: typeof fetch = async () => {
  throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
};

/** The built-in web tools on for a run: each of web_search and web_fetch `granted` that the run's resolved plane does not
 *  leave unavailable (tool-plane.ts Resolution: turned off in settings, no key for the provider picked) and its permission
 *  does not deny (`policy`, the run gate's: the plane resolves a denied tool as an ask, but the gate refuses each call). A
 *  run whose web_search is the harness's own search still has one. */
export function builtInWebOn(granted: readonly string[], plane: Readonly<Record<string, string | undefined>> | undefined, policy?: (tool: string) => string): ("web_search" | "web_fetch")[] {
  return (["web_search", "web_fetch"] as const).filter((tool) => granted.includes(tool) && !(plane?.[tool] ?? "").startsWith("unavailable") && policy?.(tool) !== "deny");
}

/** The run's pin without the monid endpoints a built-in web tool that is `on` does the work of (tool-names.ts
 *  MONID_WEB), so a run is never handed two searches or two page reads and left to
 *  pick the one it pays a third party for. Every other endpoint is kept; with none of those tools on, `pin` as it is. */
export function besideBuiltInWeb(pin: MonidPinBody | undefined, on: readonly string[]): MonidPinBody | undefined {
  if (!pin || !on.length) return pin;
  const kept = Object.entries(pin).filter(([name]) => {
    const at = monidNameOf(name);
    const row = at && monidWebOf(at.provider, at.endpoint);
    return !(row && on.includes(row.tool));
  });
  return kept.length === Object.keys(pin).length ? pin : Object.fromEntries(kept);
}

/** `pin` less each endpoint a grant its run's start left out offers (`leftOut`, its launch's tools_left_out: a monid
 *  grant with no key here, runnable.ts), so the run has none of them; the same pin where it left none out. */
export function pinLessLeftOut(pin: MonidPinBody | undefined, leftOut: readonly { readonly tool: string }[] | undefined): MonidPinBody | undefined {
  const out = new Set(leftOut?.map((one) => one.tool));
  if (!pin || !out.size) return pin;
  const kept = Object.entries(pin).filter(([endpoint]) => !permissionKeys(endpoint).some((key) => out.has(key)));
  return kept.length === Object.keys(pin).length ? pin : Object.fromEntries(kept);
}

/** One host tool per endpoint of `pin`, on the claim's environment `env` (its key, and the tests' fake under faux), an
 *  answer too long for the model filed in `work()`; undefined when the pin holds none. `runId` names the run in the log;
 *  `capped`, whether the run has a spend cap now (its launch's, read at each call). `fake`: a template eval case's monid
 *  fake (AdapterSpecDeps.evalFakes), `unavailable`: each call goes as it does with monid unreachable, its price read
 *  first and failing, so it is never sent, and nothing is held or booked. `save`: the files an answer names are saved
 *  into `work()` (monid-files.ts); without it, only their links are answered. */
export function monidForClaim(pin: MonidPinBody | undefined, env: NodeJS.ProcessEnv, work: () => Workspace, runId?: string, capped: () => boolean = () => false, fake?: MonidFake, check?: MonidCheck, save?: MonidSave): ClaimMonid | undefined {
  const call = monidCaller(pin, env, runId, capped, fake, check);
  return call && monidTools(pin, work, false, call, save, check?.redact);
}

/** One call of a pinned endpoint, by its catalog name, with the tool's input, inside the tool call `context` names (its
 *  ledger is the current one: paid-calls.ts paidLedger): monid's answer, or `{ error }` saying why it was not sent. */
/** `sending`: run once, right before the first request that may run the call leaves (its estimate's read, which monid
 *  runs at an estimate of $0, or the call itself), after it is held; a text it answers keeps the call from leaving, and
 *  is the call's error (the runner's: a person's approval, spent only then). */
/** `unsent`: told when `sending` ran but the call is known not to have run (its estimate's read refused unrun, then the
 *  call refused for room): what `sending` spent may be given back. */
export type MonidCall = (name: string, input: unknown, context: { readonly signal?: AbortSignal; readonly callId?: string; readonly sending?: () => Promise<string | undefined>; readonly unsent?: () => Promise<void> }) => Promise<MonidAnswer>;

/** The claim's monid tools in the run's own process (run-child.ts): each call made by its runner, which holds the monid
 *  key and its own read of the pin (held.ts monidCall), and its answer filed here, in the run's own files, as
 *  monidForClaim files it. With a seal key (a runner, a test's in-process runner) or no runner seam, monidForClaim. */
export function monidWhereHeld(pin: MonidPinBody | undefined, env: NodeJS.ProcessEnv, work: () => Workspace, options: { readonly sealKey: Buffer | undefined; readonly runId?: string; readonly capped?: () => boolean; readonly fake?: MonidFake; readonly check?: MonidCheck; readonly save?: MonidSave }): ClaimMonid | undefined {
  const seam = options.sealKey ? undefined : held();
  if (!seam) return monidForClaim(pin, env, work, options.runId, options.capped, options.fake, options.check, options.save);
  // Its shapeless fields go to the runner as the model wrote them, read back there after its approval check.
  return monidTools(pin, work, true, async (name, input, context) => {
    const given = await seam.monidCall(name, input, { ...(context.signal ? { signal: context.signal } : {}), ...(context.callId ? { callId: context.callId } : {}) });
    if ("json" in given) return JSON.parse(given.json) as MonidAnswer;
    // A long answer, in its pieces, in order (held.ts MONID_PART_CHARS).
    let text = "";
    for (let index = 0; index < given.parts; index++) text += await given.part(index);
    return JSON.parse(text) as MonidAnswer;
  }, options.save);
}

/** The tool results of withheld answers: nothing is added to them, since advice to call again would be to pay again. */
const WITHHELD = new WeakSet<object>();
/** As much of a call's arguments as a result check is sent (result-guard.ts questionOf). */
const ARGUMENTS_VIEW = 4_000;

/** One host tool per endpoint of `pin`, each call made by `call` and its answer read as monidText reads it (an answer
 *  too long for the model filed in `work()`); undefined when the pin holds none. `redact`: the run's redactor, where
 *  `call`'s answers have not passed it. */
function monidTools(pin: MonidPinBody | undefined, work: () => Workspace, held: boolean, call: MonidCall, save?: MonidSave, redact?: Redact): ClaimMonid | undefined {
  const names = Object.keys(pin ?? {});
  if (!pin || !names.length) return undefined;
  const catalog = new Map<string, string>();
  // Each endpoint its answers said is off until a time (offPastLongWait's `unavailable_until`), by catalog name: until
  // then the gate refuses its calls before it asks anyone (refusalOf).
  const off = new Map<string, number>();
  const tools: HostTool[] = names.flatMap((name) => {
    const at = monidNameOf(name);
    if (!at) return [];
    const pinned = pin[name]!;
    const wire = wireName(name);
    catalog.set(wire, name);
    // Its shapeless fields (an Apify actor's list with no items) offered as their value or JSON text (unshaped-input.ts).
    return [withUnshapedInput({
      name: wire,
      description: pinned.description,
      inputSchema: pinned.input as Record<string, unknown>,
      // Never sent twice: a call a crash cut off is answered interrupted, never run again.
      replay: "never" as const,
      call: async (args, context) => {
        const got = await call(name, args ?? {}, { signal: context.signal, callId: context.callId });
        // The mark of a withheld answer (checkedAnswers), which crosses to a run's own process with it.
        const { result_withheld: mark, ...unmarked } = got;
        const withheld = mark === true && got.error !== undefined;
        const { files_to_save: named, ...plain } = got;
        // The files the runner named for this process to save (monid-files.ts handedMonid), which no model reads.
        const handed = held && named !== undefined ? (named as unknown as readonly MonidFile[]) : undefined;
        const said: MonidAnswer = withheld ? unmarked : handed ? plain : got;
        // The files a checked, paid answer names, kept before their links expire.
        const kept = save && said.error === undefined ? await withMonidFiles(said, work, save, context.signal, undefined, handed) : said;
        // An answer too long for the model is filed, and its head cut, here: no value the runner holds goes in either.
        const answer = redact && JSON.stringify(kept).length > CLIP ? cutDeep(kept, answersCutOf(redact)) : kept;
        const until = typeof answer.unavailable_until === "string" ? Date.parse(answer.unavailable_until) : NaN;
        if (until > Date.now()) off.set(name, until);
        // The run's files are read only for an answer too long for the model (monidText), never for a refusal.
        const whole = JSON.stringify(answer);
        const text = whole.length <= CLIP ? whole : await monidText(answer, work(), at.provider);
        if (answer.error !== undefined) {
          const result = { text, isError: true };
          if (withheld) WITHHELD.add(result);
          return result;
        }
        // A script's call (codemode, tools_call) reads the answer's value (meta-tools.ts scriptValue), never its text: a
        // cut text ends in a "[cut at ...]" note, parses as no JSON, and would reach the script as a string, so the same
        // call answered an object or a string by its length. Held to SCRIPT_VALUE_MAX, since the value is recorded.
        return { text, ...(whole.length <= SCRIPT_VALUE_MAX ? { structured: answer as JsonValue } : {}) };
      },
    } satisfies HostTool, { asGiven: held, asIs: (result) => WITHHELD.has(result) })];
  });
  return {
    tools,
    catalogOf: (tool) => catalog.get(tool),
    // Its card shows its pinned price (the most monid may estimate it at and still run it), or for one priced by usage
    // "priced by usage": its estimate is never read for the card, since that read can run the call before the person
    // answers.
    priceOf: (name) => {
      if (!Object.hasOwn(pin, name)) return undefined;
      const usd = pin[name]!.usd;
      return usd === null ? "priced by usage" : usd;
    },
    schemaOf: (name) => monidSchemaOf(pin, name),
    refusalOf: (name) => {
      const until = off.get(name);
      return until !== undefined && Date.now() < until ? `${unavailableWords(name, until)}; nothing was sent.` : undefined;
    },
  };
}

/** An endpoint's input schema as `pin` holds it, by its catalog name, as an MCP tool's is read (ClaimMcp.schemaOf): what a
 *  checked call's encoded bytes are found by (tool-quotas.ts checkedArguments). Undefined for a name the pin does not
 *  hold. */
export function monidSchemaOf(pin: MonidPinBody | undefined, name: string): unknown {
  return pin && Object.hasOwn(pin, name) ? pin[name]!.input : undefined;
}

/** The calls of `pin`'s endpoints on the claim's environment `env` (its key, and the tests' fake under faux), each a paid
 *  step on the run's one ledger (above); undefined when the pin holds none. A name `pin` does not hold is refused unsent. */
export function monidCaller(pin: MonidPinBody | undefined, env: NodeJS.ProcessEnv, runId?: string, capped: () => boolean = () => false, fake?: MonidFake, check?: MonidCheck): MonidCall | undefined {
  if (!pin || !Object.keys(pin).length) return undefined;
  const clientOf = async () => {
    if (fake === "unavailable") return monidClient({ key: "", fetch: UNREACHABLE });
    const faux = await fauxFetch(env, FAUX_MONID_ENV);
    return monidClient({ key: env[MONID_KEY_ENV] ?? "", ...(faux ? { fetch: faux } : {}) });
  };
  /** Log only the final status and request categories, never the endpoint, run id or response text. */
  const unknownCost = (request: "estimate" | "call", answer: MonidAnswer, status: number, asks: number, receipt: "not-asked" | "not-ended" | "ended-without-cost" = "not-asked") => {
    const loggedStatus = status >= 500 && status < 600 ? status : status ? `${Math.floor(status / 100)}xx` : "none";
    const id = typeof answer.runId === "string" && answer.runId ? "yes" : "no";
    console.error(`[runner] monid unknown cost request=${request} status=${loggedStatus} runId=${id} receipt=${receipt} asks=${asks}`);
  };
  /** A paid call, sent once even if its price is zero. */
  const run = async (args: Parameters<ReturnType<typeof monidClient>["run"]>[0], signal: AbortSignal): Promise<MonidAnswer> => {
    let status = 0;
    const answer = noted(await (await clientOf()).run(args, signal, { replied: code => { status = code; } }));
    if (chargeOf(answer) === null) unknownCost("call", answer, status, 1);
    return answer;
  };
  /** Logs a charge monid made for `name`'s call above the `heldUsd` it was held at: maxCost checks only monid's estimate,
   *  so such a charge is booked as charged (by its paid step), and the run's cap decides whether the run goes on
   *  (adapter-loop.ts paidUnder: it stops once its charges pass the cap). */
  const overHold = (name: string, charged: number | null | undefined, heldUsd: number): void => {
    if (typeof charged !== "number" || micro(charged) <= micro(heldUsd)) return;
    console.error(`[runner] run ${runId ?? "(unnamed)"}: ${name}: monid charged ${money(charged)}, more than the ${money(heldUsd)} held`);
  };
  // monid's estimate for the call `callId` priced by usage, read once the call may run, on the run's ledger `ledger`:
  // the call sent with maxCost 0, which monid refuses unrun and uncharged, naming the estimate, or runs when it estimates
  // the call at $0 (a free run). So the read is a paid step of the call, marked at $0 before it is sent (a crash while
  // monid holds it leaves its possible charge on record, unknown), given back when monid refused it unrun, else settled
  // at what monid charged. After a retry a positive charge stops a capped run. An unknown charge (no answer, FAILED with no
  // cost) stops a capped run too: its $0 hold bounds nothing, so the cap can't be kept. One its call's signal cut off is
  // left as a crash leaves it: the run is stopping or its claim is going.
  const estimated = async (ledger: PaidBooking, callId: string | undefined, name: string, at: Endpoint, input: Json, signal: AbortSignal, going: () => Promise<string | undefined>): Promise<Estimated> => {
    const client = await clientOf();
    let asks = 0, status = 0;
    // A later refusal clears only its own attempt. Only a quote or a reported cost settles the earlier uncertainty.
    const laterRefusal = () => asks > 1 && status >= 400 && status < 500;
    const charge = (answer: MonidAnswer) => {
      if (asks <= 1) return chargeOf(answer);
      if (estimateOf(answer) !== undefined) return undefined;
      return laterRefusal() ? null : chargeOf(answer) ?? null;
    };
    const step = await paidStep<MonidAnswer>(ledger, callId, { name, holdUsd: 0, basis: READ_BASIS, by: MONID_PROVIDER, reported: true }, async () => {
      if (signal.aborted) return uncharged({ error: "stopped by the caller" });
      const refused = await going();
      if (refused !== undefined) return uncharged({ error: refused });
      if (signal.aborted) return uncharged({ error: "stopped by the caller" });
      const answer = noted(await client.run({ provider: at.provider, endpoint: `/${at.endpoint}`, input, maxCost: 0 }, signal, {
        retryEstimate: capped(),
        replied: (code, count) => { status = code; asks = count; },
      }));
      if (estimateOf(answer) !== undefined || charge(answer) !== null) return answer;
      if (!laterRefusal() && !signal.aborted && capped() && chargeOf(answer) === null && typeof answer.runId === "string" && answer.runId) {
        const { cost, ended } = await client.receiptCost(answer.runId, signal);
        if (cost) return noted({ ...answer, cost });
        unknownCost("estimate", answer, status, asks, ended ? "ended-without-cost" : "not-ended");
      } else unknownCost("estimate", answer, status, asks);
      return answer;
    }, (outcome) => {
      if (!("result" in outcome)) return null;
      const usd = charge(outcome.result);
      return usd === undefined ? GIVEN_BACK : usd;
    });
    if ("refused" in step) return { answer: uncharged({ error: step.refused }) };
    const usd = estimateOf(step.result);
    if (usd !== undefined) return { usd };
    const charged = charge(step.result);
    if (charged === null && !signal.aborted && capped()) {
      const words = `monid may have charged for ${name} and did not say how much, so this run's cap can't be kept; the run stopped`;
      await stopRun(words);
    } else if (asks > 1 && typeof charged === "number" && charged > 0 && !signal.aborted && capped()) {
      await stopRun(`monid charged for ${name} while estimating its price, so the run stopped`);
    }
    overHold(name, charged, 0);
    return { answer: step.result };
  };
  /** monid's price now for the endpoint `at` (`name`) (an inspect, which monid does not charge and which never runs the
   *  call): `usd`, its fixed price (fixedUsd), null when monid prices it by usage; or the call's answer when the price
   *  could not be read, so the call is not sent. That answer is in words of our own (readFailedWords). */
  const priceNow = async (name: string, at: Endpoint, signal: AbortSignal): Promise<{ usd: number | null } | { answer: MonidAnswer }> => {
    const now = await (await clientOf()).inspect({ provider: at.provider, endpoint: `/${at.endpoint}` }, signal);
    if (now.error !== undefined) return { answer: uncharged({ error: `${name} was not sent: monid's price for it could not be read before the call (${readFailedWords(now)}).` }) };
    return { usd: fixedUsd(now.price) ?? null };
  };
  /** A call of the endpoint `at` (`name`) pinned at the fixed price `pin` with `input`, once its hold (the pin) is
   *  kept: its price read again, then sent with monid's price now as maxCost, so monid refuses it unrun when it
   *  estimates it higher. Not sent when its price can't be read, when monid now prices it above its pin (the price a
   *  person approving the call was shown), or when monid now prices it by usage (REPRICED: its hold is given back, and the call goes as
   *  one priced by usage does). `going` runs right before it is sent: a call refused before then never spends it. */
  const fixedSend = async (name: string, at: Endpoint, input: Json, pin: number, signal: AbortSignal, going: () => Promise<string | undefined>): Promise<MonidAnswer> => {
    const now = await priceNow(name, at, signal);
    if ("answer" in now) return now.answer;
    if (now.usd === null) return Object.assign(uncharged({ error: `${name} is priced by usage now` }), { [REPRICED]: true });
    if (micro(now.usd) > micro(pin)) return uncharged({ error: abovePinWords(name, now.usd, pin) });
    const refused = await going();
    if (refused !== undefined) return uncharged({ error: refused });
    return run({ provider: at.provider, endpoint: `/${at.endpoint}`, input, maxCost: now.usd }, signal);
  };
  /** What the call `callId` of the endpoint `at` (`name`) priced by usage with `input` is held at, and why: monid's
   *  estimate for its input. Or the call's answer when it is not sent again: its estimate could not be read, monid refused
   *  its estimate's read unrun (its input, the key, the wallet), or monid ran it at that read (an estimate of $0, a free
   *  run, which maxCost 0 lets through), booked there (estimated). */
  const usageHeld = async (ledger: PaidBooking, name: string, at: Endpoint, input: Json, callId: string | undefined, signal: AbortSignal, going: () => Promise<string | undefined>): Promise<Held | { answer: MonidAnswer }> => {
    const read = await estimated(ledger, callId, name, at, input, signal, going);
    if ("usd" in read) return { usd: read.usd, basis: "monid's estimate for this call's input (priced by usage: its charge can pass it)" };
    return { answer: read.answer };
  };
  /** One paid step for the call `callId` of `name` on the run's ledger `ledger`: held at `held.usd`, `send` run, settled at
   *  what monid says it charged; a charge above the hold is logged (overHold) and left to the run's cap. */
  const paidCall = async (ledger: PaidBooking, callId: string | undefined, name: string, held: Held, send: () => Promise<MonidAnswer>) => {
    // A run monid gave no charge for keeps its run's id as its receipt (monidReceipt), beside its unknown figure.
    const paid = await paidStep<MonidAnswer>(ledger, callId, { name, holdUsd: held.usd, basis: held.basis, by: MONID_PROVIDER, reported: true, awaitingCharge: monidReceipt }, send, (outcome) => {
      if (!("result" in outcome)) return null;
      if (repriced(outcome.result)) return GIVEN_BACK;
      const usd = chargeOf(outcome.result);
      return usd === undefined ? 0 : usd;
    });
    if ("refused" in paid) return paid;
    overHold(name, chargeOf(paid.result), held.usd);
    return paid;
  };
  const call = offPastLongWait(runId, async (name, args, context) => {
    const at = Object.hasOwn(pin, name) ? monidNameOf(name) : undefined;
    if (!at) return uncharged({ error: `${name} is not a monid endpoint this run was granted; nothing was sent.` });
    const pinned = pin[name]!;
    const signal = context.signal ?? new AbortController().signal;
    const callId = context.callId;
    const ledger = paidLedger();
    if (!ledger) return { error: unbookedRefusal(name) };
    const input = (args ?? {}) as Json;
    // The caller's `sending`, run once, before the first request that may run the call.
    let went: Promise<string | undefined> | undefined;
    const going = () => (went ??= context.sending ? context.sending() : Promise.resolve(undefined));
    // monid unreachable (a template eval's fake): its price is read first, which fails, so the call is never sent; with
    // nothing sent, nothing is held or booked.
    if (fake === "unavailable") {
      const now = await priceNow(name, at, signal);
      return "answer" in now ? now.answer : uncharged({ error: `${name} was not sent: monid can't be reached in this eval.` });
    }
    // A fixed price is held at its pin, the cap asked before monid is: the pin bounds what the call may be sent at. Its
    // price is read again once the cap lets it go (fixedSend) and the call sent at monid's price now, never above the
    // pin. One monid now prices by usage (or a matrix or tiered price an older save pinned as fixed) gives its hold back
    // unsent and goes as one priced by usage: held at monid's estimate for its input.
    if (pinned.usd !== null) {
      const pin = pinned.usd;
      const paid = await paidCall(ledger, callId, name, { usd: pin, basis: FIXED_BASIS }, () => fixedSend(name, at, input, pin, signal, going));
      if ("refused" in paid) return { error: paid.refused };
      if (!repriced(paid.result)) return paid.result;
    }
    const hold = await usageHeld(ledger, name, at, input, callId, signal, going);
    if ("answer" in hold) return hold.answer;
    // Sent with its estimate as maxCost: monid refuses it unrun when it estimates it higher. `going` ran at its
    // estimate's read already (it runs once), so this answers that.
    const send = async () => {
      const refused = await going();
      if (refused !== undefined) return uncharged({ error: refused });
      return run({ provider: at.provider, endpoint: `/${at.endpoint}`, input, maxCost: hold.usd }, signal);
    };
    const paid = await paidCall(ledger, callId, name, hold, send);
    if ("refused" in paid) {
      // Refused unsent after its estimate's read, which monid refused unrun (it named an estimate): the call never ran,
      // so what `sending` spent for it is given back.
      if (went !== undefined && (await went) === undefined) await context.unsent?.();
      return { error: paid.refused };
    }
    return paid.result;
  });
  return check ? checkedAnswers(call, check, runId, pin) : call;
}

/** The answers to runs sent to monid, the only kind that carries a provider's words: a refusal of ours, never sent, has
 *  none. Kept beside the answer, never on it, since a script reads the answer's value. */
const SENT = new WeakSet<MonidAnswer>();
const noted = (answer: MonidAnswer): MonidAnswer => (SENT.add(answer), answer);

/** What a claim's monid answers are checked with, as its MCP results are: `guard` the claim's result moderation
 *  (mcp-run.ts resultGuardForClaim; undefined when off), `mode` its mode, known before it is set up, `redact` the run's
 *  redactor, so the check reads no held value. */
export type MonidCheck = { readonly mode: ResultGuardMode; readonly guard: () => Promise<SetUpGuard | undefined>; readonly redact: (text: string) => string };

/** `call`, with each sent answer, an error too, through result moderation before anything reads or files it. A withheld
 *  one is answered as an error holding the notice alone. The call is paid and never sent twice: with no verdict the held
 *  answer is checked once more (unless the first check waited its whole time), and a notice then says not to call again. A
 *  refusal is final, one marked retryable too. A delivered answer is left whole, so the part past what the check reads is
 *  filed as any long answer is. The check reads the arguments' encoded bytes as a quota check does, by the endpoint's
 *  schema in `pin`. */
function checkedAnswers(call: MonidCall, check: MonidCheck, runId: string | undefined, pin: MonidPinBody): MonidCall {
  const setUp = guardBeforeCall(check.mode, check.guard, runId);
  return async (name, args, context) => {
    // Before the call, so in gate a check that can't be set up sends and charges nothing.
    const guard = await setUp(MONID_PROVIDER, name);
    const answer = await call(name, args, context);
    if (!guard || !SENT.has(answer)) return answer;
    // Shaped first, so bytes a field encodes are redacted as the text they hold.
    const shaped = checkedArguments(args ?? {}, monidSchemaOf(pin, name), ARGUMENTS_VIEW);
    const json = JSON.stringify(shaped);
    const redacted = check.redact(json);
    const ask = { surface: "mcp" as const, server: MONID_PROVIDER, tool: name, arguments: redacted === json ? shaped : redacted, text: check.redact(JSON.stringify(answer)), runId: guard.runId, agentId: guard.agentId, labels: guard.labels, ...(context.callId ? { callId: context.callId } : {}) };
    const deps = { ...guard, ...(guard.mode === "gate" && context.signal ? { signal: context.signal } : {}) };
    const started = Date.now();
    let checked = await guardResult(ask, deps);
    const noVerdict = () => checked.action === "withhold" && checked.retryable && checked.harm?.verdict !== "refuse";
    // A check that waited its whole time (a full pool, a host that does not answer) is not waited for twice.
    if (noVerdict() && Date.now() - started < RESULT_CHECK_MS - 5_000) checked = await guardResult(ask, deps);
    // Shadow answers "deliver" at once, so it never gets further.
    if (checked.action !== "withhold") return answer;
    const charge = chargeOf(answer);
    const paid = charge === undefined ? "already ran" : charge === null ? "already ran and may have been charged" : "already ran and was charged";
    const final = `The call itself ${paid}. It is not retryable: do not call it again for this result ${name}`;
    const error = noVerdict()
      ? `this tool result was withheld: result moderation gave no verdict on it. ${final}`
      // A refusal marked retryable is worded by the host, or by guardResult, as one to try again: not said of a paid call.
      : checked.retryable ? `this tool result was withheld by result moderation. ${final}` : checked.text;
    // Written again from the date it names, so no other text of the answer's passes in it.
    const until = typeof answer.unavailable_until === "string" ? Date.parse(answer.unavailable_until) : NaN;
    return { error, result_withheld: true, ...(Number.isNaN(until) ? {} : { unavailable_until: isoSecond(until) }) };
  };
}

/** The longest wait a 429 (monid's, or a provider's it passes through: monid.ts rateWaitOf) may name and leave its
 *  endpoint on for the run: 15 minutes, as the built-in web search holds a rate limit (agentrun-web search.ts
 *  MAX_WAIT_MS). A run has no clock of its own to measure a wait against, and a provider naming a longer one (AnyAPI's
 *  "resend the same request in 80881 seconds") has spent a count the run will not see reset. */
const MONID_LONGEST_WAIT_S = 15 * 60;

/** `call`, with each endpoint whose 429 names a wait past MONID_LONGEST_WAIT_S off for the rest of the run (`runId` names
 *  it in the log), until that wait ends: the call that met it says so plainly, and every later call of the endpoint,
 *  whatever its input, is refused unsent, before it is held, so the model is not led to send it again under another
 *  input (another of its routes) into the same limit or a hang. Each such answer names when the endpoint is on again
 *  (`unavailable_until`), which the run's tools read (monidTools) so the gate refuses the endpoint's next call before
 *  it asks a person about it. The run's other endpoints are untouched. It holds for the caller's life, one claim of the
 *  run (monidCaller). */
function offPastLongWait(runId: string | undefined, call: MonidCall): MonidCall {
  const off = new Map<string, number>();
  return async (name, args, context) => {
    const until = off.get(name);
    if (until !== undefined && Date.now() < until) return uncharged({ error: `${unavailableWords(name, until)}; nothing was sent.`, unavailable_until: isoSecond(until) });
    const answer = await call(name, args, context);
    const seconds = rateWaitOf(answer);
    if (answer.error === undefined || seconds === undefined || seconds <= MONID_LONGEST_WAIT_S) return answer;
    // Held to a year, so any wait named is a date.
    const turned = Date.now() + Math.min(seconds, 365 * 86_400) * 1000;
    off.set(name, turned);
    console.error(`[runner] run ${runId ?? "(unnamed)"}: ${name}: a 429 named a wait of ${seconds} s; off for the rest of the run`);
    return Object.assign(answer, { error: `${unavailableWords(name, turned)}; it is not sent again in this run. ${answer.error}`, unavailable_until: isoSecond(turned) });
  };
}
/** Why `name` is not sent until `until` (ms), in the model's words: the endpoint unavailable for the rest of the run, the
 *  wait left (hours, else minutes, rounded) and its end. */
const unavailableWords = (name: string, until: number) => {
  const seconds = Math.max(0, Math.round((until - Date.now()) / 1000));
  const left = seconds >= 3600 ? `${Math.round(seconds / 3600)} h` : `${Math.round(seconds / 60)} min`;
  return `${name} is unavailable for the rest of this run: its provider is rate-limiting it for ${left} (until ${isoSecond(until)}), longer than a run waits; answer from what you have, or use another tool`;
};
/** `ms` as a UTC time to the second. */
const isoSecond = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

type Endpoint = { provider: string; endpoint: string };
/** monid's estimate for a call priced by usage, in USD; or its answer when monid gave none (refused unrun, or ran it,
 *  booked by the read). */
type Estimated = { usd: number } | { answer: MonidAnswer };
/** The cap's basis for the read of a call's estimate: sent with maxCost 0, which monid runs only at an estimate of $0. */
const READ_BASIS = "monid's estimate for this call's input, read with maxCost 0: monid runs it only if it estimates it at $0";
/** What a call is held at, and why (the cap's basis). */
type Held = { usd: number; basis: string };
/** The cap's basis for a fixed-price call's hold. */
const FIXED_BASIS = "the price monid listed for it when the agent was saved";
/** On the answer of a call pinned at a fixed price that monid now prices by usage (fixedSend): nothing was sent, its
 *  hold is given back, and the call goes as one priced by usage. A symbol, so the model never reads it. */
const REPRICED = Symbol("monid.repriced");
const repriced = (answer: MonidAnswer): boolean => (answer as { [REPRICED]?: true })[REPRICED] === true;
/** A USD figure in whole micro-dollars, as monid's maxCost takes it. */
const micro = (usd: number) => Math.round(usd * 1e6);
/** Why a call of `name` is not sent: monid now prices it at `now`, above the `pinned` price its agent was saved with. */
const abovePinWords = (name: string, now: number, pinned: number) =>
  `${name} was not sent: monid now prices it at ${money(now)} a call, above the ${money(pinned)} it was pinned at when the agent was saved. A call is never sent above its pin.`;

/** The claim's MCP with the run's monid endpoints beside it: the one catalog seam the loop reads (AdapterRunSpec.mcp).
 *  Its credentials' hooks are MCP's alone, and so is the closure of a pinned tool's arguments (argumentsOf: the gate's
 *  settings pins are on MCP tools; a monid endpoint's input is held to its pinned schema by the harness), and so is each
 *  tool's effect (effectOf: Allow reads and the destructive confirm read an MCP tool's annotations; an endpoint has none).
 *  A tool's input schema is either's (schemaOf), each by its own catalog names. */
export function withMonid(mcp: ClaimMcp | undefined, monid: ClaimMonid | undefined): ClaimMcp | undefined {
  if (!monid) return mcp;
  return {
    tools: [...(mcp?.tools ?? []), ...monid.tools],
    ...(mcp?.recoverCuts && { recoverCuts: mcp.recoverCuts }),
    unconnected: mcp?.unconnected ?? [],
    ...(mcp?.leftOut ? { leftOut: mcp.leftOut } : {}),
    ...(mcp?.leftOutTools ? { leftOutTools: mcp.leftOutTools } : {}),
    catalogOf: (tool) => mcp?.catalogOf(tool) ?? monid.catalogOf(tool),
    argumentsOf: (name) => mcp?.argumentsOf(name),
    schemaOf: (name) => mcp?.schemaOf?.(name) ?? monid.schemaOf?.(name),
    effectOf: (name) => mcp?.effectOf(name),
    annotationsOf: (name) => mcp?.annotationsOf?.(name),
    priceOf: (name) => mcp?.priceOf(name) ?? monid.priceOf(name),
    refusalOf: (name) => mcp?.refusalOf?.(name) ?? monid.refusalOf?.(name),
    fresh: async () => (await mcp?.fresh()) ?? [],
    settleOpen: async () => mcp?.settleOpen(),
    release: () => mcp?.release(),
  };
}
