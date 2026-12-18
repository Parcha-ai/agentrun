// A provider the host absorbs on a run with a turn budget: what it spends and holds counts against the turn's guard
// (gross: the guard stops a loop, whoever pays for it) and never against the run's cap (billable only). The server's
// cut says which of its figures are billable (TurnBudget.billable) and which providers it absorbed (TurnBudget.absorbed);
// a runner's own set never widens the server's. No key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION, CapRefused } from "../dist/kernel/cap/index.js";

const MODEL = { id: "m", api: "openai", price: { input: 1, output: 0 }, outputCeiling: 100, chargedBy: "openai" };
const step = (id, holdUsd, chargedBy) => ({ id, name: id, holdUsd, basis: "quoted", call: "c1", chargedBy });
const refusal = (promise) => promise.then(() => undefined, (error) => error);
const zero = { spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 };
/** The server's reading: `gross` its guard's figures, `billable` its cap's, `absorbed` the providers it left out of the cap. */
const reading = (gross, billable, absorbed = ["openai"]) => ({ guardUsd: 1000, ...zero, ...gross, billable: { ...zero, ...billable }, absorbed });
/** The server's proof that the paid-tools session's first `through` bookings are in its figures: `rated` gross, `billable` the cap's part. */
const proved = (through, rated, billable) => ({ journalThrough: { [TOOL_SESSION]: { through, rated: rated * 1e6, billableRated: billable * 1e6 } } });

function capped(capUsd, turn, absorbs = (provider) => provider === "openai") {
  const sessions = memorySessionStore();
  const run = runCap({ sessions, capUsd: () => capUsd, modelOf: (id) => (id === MODEL.id ? MODEL : undefined), absorbs, turnBudget: async () => turn() });
  return { run, tools: async () => run.tools(await sessions.open(TOOL_SESSION)) };
}

test("an absorbed step on a guard-only run is asked of the guard: a loop of absorbed steps stops at it", async () => {
  let turn = reading({}, {});
  const { tools } = capped(undefined, () => turn);
  const paid = await tools();
  for (const n of [1, 2]) {
    await paid.admit(step(`absorbed-${n}`, 400, "openai"));
    await paid.settle(`absorbed-${n}`, 400);
  }
  turn = { ...reading({ spentUsd: 800 }, {}), ...proved(2, 800, 0) };
  const third = await refusal(paid.admit(step("absorbed-3", 400, "openai")));
  assert.ok(third instanceof CapRefused, `the third $400 absorbed step passes the $1,000 guard: ${third ?? "admitted"}`);
  assert.equal(third.figures.spentUsd, 800, "the guard counts the absorbed $800");
});

test("an absorbed model request on a guard-only run is asked of the guard", async () => {
  const { run } = capped(undefined, () => reading({ spentUsd: 999.99 }, {}));
  const answer = await run.before({ key: "main", turn: 1, model: "m", inputTokensMax: 100_000, outputTokensAsked: 10 });
  assert.ok(answer && "refuse" in answer, `a $0.10 absorbed request passes a guard with $0.01 left: ${JSON.stringify(answer)}`);
});

test("under a cap, absorbed spend near the guard leaves the cap's room whole, and the guard still counts it", async () => {
  let turn = reading({}, {});
  const { tools } = capped(5, () => turn);
  const paid = await tools();
  for (const n of [1, 2]) {
    await paid.admit(step(`absorbed-${n}`, 495, "openai"));
    await paid.settle(`absorbed-${n}`, 495);
  }
  turn = { ...reading({ spentUsd: 990 }, {}), ...proved(2, 990, 0) };
  await paid.admit(step("billable-3", 3, "parallel"));
  await paid.settle("billable-3", 3);
  turn = { ...reading({ spentUsd: 993 }, { spentUsd: 3 }), ...proved(3, 993, 3) };
  const over = await refusal(paid.admit(step("billable-4", 2.5, "parallel")));
  assert.ok(over instanceof CapRefused, `$2.50 more passes the $5 cap: ${over ?? "admitted"}`);
  assert.equal(over.figures.spentUsd, 3, "the cap's figure is the billable $3, never the absorbed $990");
  assert.match(over.message, /\$5 cap/);
});

test("under a cap, a billable step that fits the cap but not the guard is refused by the guard", async () => {
  let turn = reading({}, {});
  const { tools } = capped(5, () => turn);
  const paid = await tools();
  for (const n of [1, 2]) {
    await paid.admit(step(`absorbed-${n}`, 499, "openai"));
    await paid.settle(`absorbed-${n}`, 499);
  }
  turn = { ...reading({ spentUsd: 998 }, {}), ...proved(2, 998, 0) };
  const over = await refusal(paid.admit(step("billable-3", 3, "parallel")));
  assert.ok(over instanceof CapRefused, `$3 billable passes the guard beside $998 absorbed: ${over ?? "admitted"}`);
  assert.match(over.message, /\$1000/, "refused in the guard's figures");
});

test("a runner's own absorbed set never widens the server's: a provider the server does not absorb is the cap's", async () => {
  const { tools } = capped(5, () => reading({}, {}, []));
  const over = await refusal((await tools()).admit(step("absorbed-1", 400, "openai")));
  assert.ok(over instanceof CapRefused, `a $400 step the server bills passes the $5 cap: ${over ?? "admitted"}`);
});

test("a server that names no absorbed set (an older one) leaves the runner's as today", async () => {
  const { tools } = capped(5, () => ({ guardUsd: 1000, ...zero }));
  await (await tools()).admit(step("absorbed-1", 4, "openai"));
});

test("a server that absorbs and proves no billable prefix (no billableRated) earns the cap no prefix credit: what was billed stays spent", async () => {
  // The server absorbs parallel and openai; this runner only openai. Its $1 parallel booking is in the server's gross
  // figure and prefix, never in its billable one, so the runner's own record of it is the only count the cap has.
  let turn = reading({}, {}, ["openai", "parallel"]);
  const { tools } = capped(5, () => turn);
  const paid = await tools();
  await paid.admit(step("billable-1", 1, "parallel"));
  await paid.settle("billable-1", 1);
  turn = { ...reading({ spentUsd: 1 }, {}, ["openai", "parallel"]), journalThrough: { [TOOL_SESSION]: { through: 1, rated: 1_000_000 } } };
  const over = await refusal(paid.admit(step("billable-2", 4.5, "parallel")));
  assert.ok(over instanceof CapRefused, `$4.50 beside the $1 billed passes the $5 cap: ${over ?? "admitted"}`);
  assert.equal(over.figures.spentUsd, 1);
});

test("an absorbed request in flight holds the guard's room, never the cap's", async () => {
  const sessions = memorySessionStore();
  let turn = reading({}, {});
  const run = runCap({ sessions, capUsd: () => 5, modelOf: (id) => (id === MODEL.id ? MODEL : undefined), absorbs: (provider) => provider === "openai", turnBudget: async () => turn });
  const model = await run.before({ key: "main", turn: 1, model: "m", inputTokensMax: 3_000_000, outputTokensAsked: 10 });
  assert.ok(!(model && "refuse" in model), JSON.stringify(model));
  // The gateway's reservation for that request is in the server's gross held figure, not its billable one.
  turn = { ...reading({ heldUsd: 3 }, {}), heldByFlight: { [JSON.stringify(["main", 1])]: 3 } };
  const tools = await run.tools(await sessions.open(TOOL_SESSION));
  await tools.admit(step("billable-1", 3, "parallel"));
  // The guard still counts it: beside $999.50 spent (absorbed), $1 more does not fit even once both flights settle.
  turn = { ...reading({ spentUsd: 999.5, heldUsd: 3 }, { spentUsd: 0 }), heldByFlight: { [JSON.stringify(["main", 1])]: 3 } };
  const over = await refusal(tools.admit(step("billable-2", 1, "parallel")));
  assert.ok(over instanceof CapRefused, `$1 passes the guard beside $999.50 spent: ${over ?? "admitted"}`);
  assert.match(over.message, /\$1000/, "refused by the guard; the cap had room");
});

test("a line the server absorbed under another provider's name than the runner's earns the cap no credit past what the server proved billable", async () => {
  // The server absorbs azure and marked the line by its fallback provider; the runner booked the same request as openai,
  // which it does not absorb. The server's billable figure never held it (billableRated 0), so the runner's own count stands.
  let turn = reading({}, {}, ["azure"]);
  const { tools } = capped(5, () => turn, (provider) => provider === "azure");
  const paid = await tools();
  await paid.admit(step("billed-1", 1, "openai"));
  await paid.settle("billed-1", 1);
  turn = { ...reading({ spentUsd: 1 }, {}, ["azure"]), ...proved(1, 1, 0) };
  const over = await refusal(paid.admit(step("billed-2", 4.5, "openai")));
  assert.ok(over instanceof CapRefused, `$4.50 beside the $1 billed passes the $5 cap: ${over ?? "admitted"}`);
  assert.equal(over.figures.spentUsd, 1, "the cap's figure keeps the $1");
});

test("a server whose absorbed set empties between samples: the runner's prefix credit never passes the billable lines", async () => {
  // Booked while the server absorbed openai; its next sample absorbs nothing, so every line is billable and its proof gross.
  let turn = reading({}, {}, ["openai"]);
  const { tools } = capped(405, () => turn);
  const paid = await tools();
  await paid.admit(step("absorbed-1", 400, "openai"));
  await paid.settle("absorbed-1", 400);
  await paid.admit(step("billed-1", 3, "parallel"));
  await paid.settle("billed-1", 3);
  turn = { ...reading({ spentUsd: 403 }, { spentUsd: 403 }, []), journalThrough: { [TOOL_SESSION]: { through: 2, rated: 403e6 } } };
  const over = await refusal(paid.admit(step("billed-2", 2.5, "parallel")));
  assert.ok(over instanceof CapRefused, `$2.50 beside $403 passes the $405 cap: ${over ?? "admitted"}`);
  assert.equal(over.figures.spentUsd, 403, "every line once: the server's $403, none of the runner's own on top");
  assert.equal(await refusal(paid.admit(step("billed-3", 1.5, "parallel"))), undefined, "$1.50 fits beside $403");
});

// A step refused for room while flights hold it is judged again as if they had settled (run-cap.ts roomOf). Under a cap
// the cap's view reads the server's billable held figure, so a settling billable flight frees room in it as in the guard's.
async function besideFlight(capUsd, server, flightBy = "parallel") {
  const sessions = memorySessionStore();
  let turn = reading({}, {});
  const judged = Promise.withResolvers();
  let reads = 0;
  const run = runCap({ sessions, capUsd: () => capUsd, modelOf: (id) => (id === MODEL.id ? MODEL : undefined), absorbs: (provider) => provider === "openai",
    turnBudget: async () => { if (++reads === 2) judged.resolve(); return turn; } });
  const tools = await run.tools(await sessions.open(TOOL_SESSION));
  await tools.admit(step("first", 3, flightBy));
  const request = (await sessions.read(TOOL_SESSION)).find((record) => record.kind === "runner.request");
  turn = { ...server, heldByFlight: { [JSON.stringify([TOOL_SESSION, request.data.turn])]: 3 } };
  let answer;
  const second = tools.admit(step("billable-2", 3, "parallel")).then(() => { answer = "admitted"; }, (error) => { answer = error; });
  await judged.promise;
  await new Promise((resolve) => setImmediate(resolve));
  return { tools, second, answer: () => answer, settle: (next) => { turn = next; return tools.settle("first", 0); } };
}

test("under a cap, a billable request beside a billable flight that would fit once it settles waits for it", async () => {
  const flight = await besideFlight(5, reading({ heldUsd: 3 }, { heldUsd: 3 }));
  assert.equal(flight.answer(), undefined, `a $3 request beside a $3 billable flight under a $5 cap is answered before the flight settles: ${flight.answer()}`);
  await flight.settle(reading({}, {}));
  await flight.second;
  assert.equal(flight.answer(), "admitted", `once the flight settles, $3 fits the $5 cap: ${flight.answer()}`);
});

test("under a cap, two billable steps that exceed it even once the flight settles are refused, never kept waiting", async () => {
  const flight = await besideFlight(5, reading({ spentUsd: 2.5, heldUsd: 3 }, { spentUsd: 2.5, heldUsd: 3 }));
  await flight.second;
  assert.ok(flight.answer() instanceof CapRefused, `$3 beside $2.50 spent and a $3 flight passes the $5 cap: ${flight.answer()}`);
});

test("under a cap, a flight the server absorbs frees no cap room when it settles: a billable hold beside it still refuses", async () => {
  // The server holds openai's $3 flight in its gross figure only, beside $3 billable another process holds.
  const flight = await besideFlight(5, reading({ heldUsd: 6 }, { heldUsd: 3 }), "openai");
  await Promise.race([flight.second, new Promise((resolve) => setTimeout(resolve, 2000))]);
  const answer = flight.answer();
  await flight.settle(reading({ heldUsd: 3 }, { heldUsd: 3 }));
  assert.ok(answer instanceof CapRefused, `$3 beside $3 held billable passes the $5 cap once openai's flight settles: ${answer ?? "kept waiting"}`);
});

// A model request its gateway routes is charged by the deployment that answers it, known only then (runCap's servedBy).
// Until it is known, its charger is the cap's, whatever its model's provider: an unknown charger never reads as absorbed.
const AZURE = "acct.openai.azure.com";
const servedBy = (host) => (host === "api.openai.com" ? "openai" : host.endsWith(".openai.azure.com") ? "azure" : undefined);
function routed(capUsd, turn, stopped, more = {}) {
  const sessions = memorySessionStore();
  const run = runCap({ sessions, capUsd: () => capUsd, modelOf: (id) => (id === MODEL.id ? MODEL : undefined), absorbs: (provider) => provider === "openai",
    servedBy, turnBudget: async () => turn(), stopped, ...more });
  return { sessions, run, tools: async () => run.tools(await sessions.open(TOOL_SESSION)) };
}
// What an unknown charger's reservation names as `absorbedAs`: the providers absorbed on its turn (the server's set, as the
// runner absorbs it), whatever its model's provider; none when the server names no set, so its answer is billable.
const lists = [
  ["the server's set as the runner absorbs it", ["openai", "azure"], (by) => by === "openai" || by === "azure", ["openai", "azure"]],
  ["only what the runner absorbs of the server's set", ["openai", "azure"], (by) => by === "openai", ["openai"]],
  ["its model's provider absorbed by the runner, never by the server", ["azure"], (by) => by === "azure" || by === "openai", ["azure"]],
  ["none when the server names no set", undefined, (by) => by === "openai", undefined],
];
for (const [name, set, absorbs, expected] of lists) test(`behind a gateway, a model request's absorbedAs: ${name}`, async (t) => {
  const stop = new AbortController();
  t.after(() => stop.abort());
  const asks = [];
  const turn = { ...reading({}, {}, set ?? []), ...(set === undefined && { absorbed: undefined }), reserve: async (ask) => { asks.push(ask); return undefined; } };
  const { run } = routed(5, () => turn, stop.signal, { absorbs });
  const first = await run.before({ key: "a", turn: 1, model: "m", inputTokensMax: 1_000_000, outputTokensAsked: 10 });
  assert.ok(first && !("refuse" in first), JSON.stringify(first));
  assert.equal(asks.length, 1);
  assert.deepEqual(asks[0].absorbedAs, expected);
  assert.equal(asks[0].absorbed, undefined, "never absorbed before it answers");
});

/** What `promise` answers within `ms`: "admitted", the refusal, or "waiting". */
const within = (promise, ms = 1500) => Promise.race([promise.then((answer) => (answer && "refuse" in answer ? answer : "admitted"), (error) => error),
  new Promise((resolve) => setTimeout(() => resolve("waiting"), ms))]);

// Before the server's next sample (`sampled` false) the kernel's own view of the flight alone holds it on the cap.
for (const sampled of [true, false]) for (const second of ["openai's model", "a billable paid call"]) test(`a routed $4 request of an absorbed provider's model holds the cap until it answers: a second $4 step (${second}) waits under a $5 cap, ${sampled ? "the server's sample holding it" : "before the server's sample"}`, async (t) => {
  const stop = new AbortController();
  t.after(() => stop.abort());
  let turn = reading({}, {});
  const { run, tools } = routed(5, () => turn, stop.signal);
  const first = await run.before({ key: "a", turn: 1, model: "m", inputTokensMax: 4_000_000, outputTokensAsked: 10 });
  assert.ok(!(first && "refuse" in first), JSON.stringify(first));
  // The gateway's hold for it, as the server reads a pending model request: the cap's as well as the guard's.
  if (sampled) turn = { ...reading({ heldUsd: 4 }, { heldUsd: 4 }), heldByFlight: { [JSON.stringify(["a", 1])]: 4 } };
  const next = second === "a billable paid call" ? (await tools()).admit(step("billable", 4, "parallel"))
    : run.before({ key: "b", turn: 1, model: "m", inputTokensMax: 4_000_000, outputTokensAsked: 10 });
  const answer = await within(next);
  assert.equal(answer, "waiting", `$4 beside a routed $4 in flight under a $5 cap is answered: ${answer?.message ?? JSON.stringify(answer)}`);
});

test("a paid call of an absorbed provider names its charger: it stays the guard's alone, routed or not", async (t) => {
  const stop = new AbortController();
  t.after(() => stop.abort());
  const { tools } = routed(5, () => reading({}, {}), stop.signal);
  const paid = await tools();
  await paid.admit(step("absorbed-1", 400, "openai"));
  assert.equal(await within(paid.admit(step("billable-1", 4, "parallel"))), "admitted", "$4 billable beside a $400 absorbed call fits the $5 cap");
});

for (const [host, by] of [[undefined, "none"], [AZURE, "azure"], ["api.openai.com", "openai"]]) test(`an answered routed request whose answer names ${by === "none" ? "no deployment" : `${by}'s deployment`}: the kernel's own count, before the server's next sample, ${by === "openai" ? "leaves it out of" : "keeps it on"} the cap`, async (t) => {
  const stop = new AbortController();
  t.after(() => stop.abort());
  const { sessions, tools } = routed(5, () => reading({}, {}), stop.signal);
  const writer = await sessions.open("main");
  await writer.append([{ kind: "runner.request", data: { turn: 1, model: "m", charged_by: "openai", heldUsd: 4 } },
    { kind: "runner.turn", data: { turn: 1, usd: 4, bookedUsd: 4, ...(host && { servedHost: host }) } }]);
  const answer = await within((await tools()).admit(step("billable-1", 2, "parallel")));
  if (by === "openai") assert.equal(answer, "admitted", `$2 beside $4 openai's own deployment served (absorbed) is refused: ${answer?.message}`);
  else assert.ok(answer instanceof CapRefused, `$2 beside $4 ${by === "none" ? "no named deployment" : "azure's deployment"} served passes the $5 cap: ${answer?.message ?? answer}`);
});

test("on a run with rates and allowances, the absorbed check's own reading leaves what allowances and rates read as it was", async (t) => {
  const stop = new AbortController();
  t.after(() => stop.abort());
  const asked = [];
  const { sessions, tools } = routed(200, () => reading({}, {}), stop.signal, {
    rateOf: (provider) => (provider === "azure" ? 2 : 1), allowances: () => [{ provider: "openai", usd: 50 }, { provider: "azure", usd: 50 }],
    judged: (request) => asked.push(request) });
  const writer = await sessions.open("main");
  await writer.append([1, 2, 3].flatMap((turn) => [{ kind: "runner.request", data: { turn, model: "m", charged_by: "openai", heldUsd: 1 } },
    { kind: "runner.turn", data: { turn, usd: 1, bookedUsd: 1, ...(turn === 1 ? {} : { servedHost: turn === 2 ? AZURE : "api.openai.com" }) } }]));
  await (await tools()).admit(step("billable-1", 1, "parallel"));
  const request = asked.at(-1);
  // Allowances and rates: each answer by chargersOf's reading (its served deployment, else its charged_by), azure at its rate.
  assert.deepEqual(request.spentByUsd, { openai: 2, azure: 2 });
  assert.equal(request.spentUsd, 4);
  // The absorbed check: the answer that named no deployment is nobody's known charge.
  assert.deepEqual(request.absorbableSpentByUsd, { "": 1, azure: 2, openai: 1 });
});

// Turn rates that are not positive and finite refuse a routed model step for good (main's words), an absorbed
// provider's as any other's: it was returned early before it was rated, and now it is never reserved, so never held.
for (const rate of [0, Number.NaN]) test(`a routed model step under a turn rate of ${rate}: refused for good and never reserved, an absorbed provider's as any other's`, async (t) => {
  const stop = new AbortController();
  t.after(() => stop.abort());
  let reserved = 0;
  const turn = { ...reading({}, {}), routedRate: () => rate, reserve: async () => { reserved += 1; return undefined; } };
  for (const absorbs of [(provider) => provider === "openai", () => false]) {
    const { run } = routed(5, () => turn, stop.signal, { absorbs });
    const answer = await run.before({ key: "a", turn: 1, model: "m", inputTokensMax: 1_000_000, outputTokensAsked: 10 });
    assert.equal(answer?.refuse, "Not sent. This run needs positive, finite turn rates. Start a new run.", JSON.stringify(answer));
    assert.equal(answer.forGood, true);
  }
  assert.equal(reserved, 0, "nothing reserved, so nothing held");
});

// A routed model request is priced as its own model at the routed rate: $1 of input is $3 on the cap at a rate of 3,
// and held as $1 of its provider's dollars.
test("a routed model request keeps its model's price at the routed rate", async (t) => {
  const stop = new AbortController();
  t.after(() => stop.abort());
  const turn = { ...reading({}, {}), routedRate: () => 3 };
  const { run } = routed(5, () => turn, stop.signal);
  const fits = await run.before({ key: "a", turn: 1, model: "m", inputTokensMax: 1_000_000, outputTokensAsked: 10 });
  assert.ok(fits && !("refuse" in fits), JSON.stringify(fits));
  assert.equal(fits.holdUsd, 1, "held in its provider's dollars: $1 of input at $1 a million");
  assert.equal(fits.chargedBy, "openai", "booked with its model's provider");
  const over = await within(run.before({ key: "b", turn: 1, model: "m", inputTokensMax: 2_000_000, outputTokensAsked: 10 }));
  assert.ok(over && typeof over === "object" && "refuse" in over, `$2 of input at a rate of 3 ($6) fits the $5 cap: ${over?.message ?? JSON.stringify(over)}`);
});

// On a direct route the server knows who charges for a model request with no deployment named (its chargerKnown): the
// provider it sent it to. Such a request of an absorbed provider is the guard's alone, before and after it answers, as
// the server reads it; another provider's beside it is billable at its price. Behind a gateway (no chargerKnown) the
// same request is the cap's until its answer names the deployment.
const direct = (model) => model === "m" || model === "other";
for (const known of [true, false]) test(`${known ? "a direct route" : "behind a gateway"}: a $4 request of an absorbed provider's model is ${known ? "reserved on the guard alone" : "held on the cap until it answers"}`, async (t) => {
  const stop = new AbortController();
  t.after(() => stop.abort());
  const asks = [];
  const turn = { ...reading({}, {}), reserve: async (ask) => { asks.push(ask); return undefined; } };
  const { run } = routed(5, () => turn, stop.signal, known ? { chargerKnown: direct } : {});
  const first = await run.before({ key: "a", turn: 1, model: "m", inputTokensMax: 4_000_000, outputTokensAsked: 10 });
  assert.ok(first && !("refuse" in first), JSON.stringify(first));
  assert.deepEqual(asks.map(({ absorbed, absorbedAs, routed: r }) => ({ absorbed, absorbedAs, routed: r })),
    [known ? { absorbed: true, absorbedAs: undefined, routed: true } : { absorbed: undefined, absorbedAs: ["openai"], routed: true }],
    "the kernel decides once; main's `routed` (its hold rate) is asked as ever");
  const second = await within(run.before({ key: "b", turn: 1, model: "m", inputTokensMax: 4_000_000, outputTokensAsked: 10 }));
  assert.equal(second === "admitted", known, `a second $4 beside the first in flight under a $5 cap: ${second?.message ?? JSON.stringify(second)}`);
});

test("one run on a direct route: an absorbed provider's answer with no deployment named is left out of the cap, another provider's beside it counts at its price", async (t) => {
  const stop = new AbortController();
  t.after(() => stop.abort());
  for (const known of [direct, undefined]) {
    const { sessions, tools } = routed(5, () => reading({}, {}), stop.signal, known ? { chargerKnown: known } : {});
    const writer = await sessions.open("main");
    await writer.append([
      { kind: "runner.request", data: { turn: 1, model: "m", charged_by: "openai", heldUsd: 4 } }, { kind: "runner.turn", data: { turn: 1, usd: 4, bookedUsd: 4 } },
      { kind: "runner.request", data: { turn: 2, model: "other", charged_by: "anthropic", heldUsd: 1 } }, { kind: "runner.turn", data: { turn: 2, usd: 1, bookedUsd: 1 } }]);
    const paid = await tools();
    const fits = await within(paid.admit(step("billable-1", 3.5, "parallel")));
    if (known) {
      assert.equal(fits, "admitted", `$3.50 beside $1 billable (openai's $4 absorbed) is refused under the $5 cap: ${fits?.message}`);
      await paid.settle("billable-1", 3.5);
      const over = await within(paid.admit(step("billable-2", 1, "parallel")));
      assert.ok(over instanceof CapRefused, `$1 more beside $4.50 billable passes the $5 cap: ${over?.message ?? over}`);
    } else assert.ok(fits instanceof CapRefused, `behind a gateway, $3.50 beside $5 of answers no deployment named passes the $5 cap: ${fits?.message ?? fits}`);
  }
});
