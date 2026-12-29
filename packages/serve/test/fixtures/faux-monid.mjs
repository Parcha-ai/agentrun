// Under `faux` only (startServe's `fauxMonid`): the fetch the monid tools send through, in place of monid's API (the tests'
// fake). It answers only the tests' key (KEY, or the one whose SHA-256 AGENTRUN_TEST_FAUX_MONID_ACCEPTS holds: a digest, so
// no key is in the run's environment, and a name the key rule leaves there), files one line per call
// (with the process that made it, and a digest of the key it came on) in the file AGENTRUN_TEST_FAUX_MONID_CALLS names,
// and keeps each call in `calls` for a test that calls it in its own process. It lists LISTING (GET /v1/endpoints, paged)
// and inspects only what it lists (404 otherwise). Its endpoints, by path: /person/enrich answers at once; /tweets answers 202 and completes on its second read; /slow never
// ends until stopped; /wallet is 402; /budget is BLOCKED; /broken FAILS; /late is a sync 408; /missing is the provider's
// 404; /image names a file it made on monid's storage; /huge answers more than the model reads (AGENTRUN_TEST_FAUX_MONID_HUGE_CHARS characters of output, 100,000 unless set); /person/search is priced per result and charges $1.42; /person/lookup
// is $1 a call; /limited and /limited-header are the provider's 429 naming a wait (unlisted: sent as priced by usage, at
// an estimate of $0); /gateway answers a gateway's 504 page; /stuck and /stuck-gone answer 202 and every read of them a 504
// page (/stuck-hang: every read never answered), a stop of any of them 409, and a read of /stuck or /stuck-hang after its
// stop the run as it ended; /used answers 202 and runs until stopped, its stop taken (202) and the run then read STOPPED
// with what it used, $0.001 (a metered endpoint bills what it used before a stop); /unstoppable answers 202 and runs on,
// its stop refused (409) and every read RUNNING, so nothing says what it charged; /winds-down answers 202 and runs until
// stopped, its stop taken (202) and the run then read RUNNING for AGENTRUN_TEST_FAUX_MONID_WIND_DOWN_MS after it (12,000
// unless set: past the 5 s some harnesses gave a call in flight at a stop, inside monid's 15 s read after a stop), then STOPPED with what
// it used, $0.001. A run sent with a maxCost below its estimate (from its own `limit` when priced by usage) is refused as
// monid refuses it (400 MAX_COST_EXCEEDED, naming the estimate). With AGENTRUN_TEST_FAUX_MONID_DOWN set, every call is filed and then
// fails as a fetch to a host that can't be reached does; with AGENTRUN_TEST_FAUX_MONID_STATUS, it answers that status;
// with AGENTRUN_TEST_FAUX_MONID_STALL, it is held, its signal ignored as a provider answering late, until release(), and
// stalled() gives the held call's signal once one is held; with AGENTRUN_TEST_FAUX_MONID_CHARGE, a run its maxCost lets
// through completes charged that many dollars, whatever its estimate (monid re-priced it between the read and the run);
// with AGENTRUN_TEST_FAUX_MONID_DELAY_MS, a run it lets through answers that many milliseconds later (sooner at its
// signal), as a real fetch takes a while, so a burst's calls are out at once; with AGENTRUN_TEST_FAUX_MONID_RATE, it
// answers that many calls in each second of the clock, and every other one in that second 429 with Retry-After 1, as
// monid's rate limit does (the call's line says `limited`).
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";

/** The key the tests set: plainly fake, and never shaped like a real one on a Bearer line. */
export const KEY = ["monid", "live", "not-a-secret"].join("_");
/** The signature of /image's link, of a real one's length: the run's record cuts it, and the download needs it whole. */
export const FILE_SIGNATURE = "5e".repeat(32);
export const FILE_LINK = `https://sfs.monid.ai/files/made?${new URLSearchParams({ "X-Amz-Signature": FILE_SIGNATURE })}`;
export const calls = [];
const runs = new Map();
let next = 0;
const held = [];
const waiting = [];
/** Once a call is held (AGENTRUN_TEST_FAUX_MONID_STALL): the signal it was sent with. */
export const stalled = () => new Promise((reached) => (held.length ? reached(held[0].signal) : waiting.push(reached)));
/** Every held call goes on, and is answered as any other. */
export const release = () => { for (const { go } of held.splice(0)) go(); };

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const PRICE = { type: "PER_CALL", amount: { value: 0.003, currency: "USD" } };
const done = (runId, endpoint, output) => ({ runId, provider: "faux", endpoint, status: "COMPLETED", output, providerResponse: { httpStatus: 200 }, price: PRICE, billedUnits: 1 });
/** monid's listing as the fake gives it (GET /v1/endpoints, two to a page so a wildcard's read pages): faux's endpoints
 *  at PRICE, and apollo's, /people/match at $0.026 a call, /organizations/enrich at $0.01 and /news_articles/search
 *  priced per result (by usage). */
export const LISTING = [
  ...["/person/enrich", "/tweets", "/slow", "/wallet", "/budget", "/broken", "/late", "/missing", "/huge", "/used", "/unstoppable", "/winds-down", "/image"].map((endpoint) => ({ provider: "faux", endpoint, price: PRICE })),
  { provider: "apollo", endpoint: "/people/match", price: { type: "PER_CALL", amount: { value: 0.026, currency: "USD" } } },
  { provider: "apollo", endpoint: "/organizations/enrich", price: { type: "PER_CALL", amount: { value: 0.01, currency: "USD" } } },
  { provider: "apollo", endpoint: "/news_articles/search", price: { type: "PER_RESULT", amount: { value: 0.001, currency: "USD" } } },
  // Priced by usage (per result): monid estimates one result ($0.001), and a call charges $1.42, as a real one asked for
  // 100 rows does. Nothing about the call bounds what it is charged.
  { provider: "faux", endpoint: "/person/search", price: { type: "PER_RESULT", amount: { value: 0.001, currency: "USD" } } },
  // Priced per result and per credit: a provider whose every endpoint is priced by usage.
  { provider: "metered", endpoint: "/rows", price: { type: "PER_UNIT", amount: { value: 0.002, currency: "USD" }, per: 1, unit: "credit" } },
  // A dear endpoint at a fixed price ($1 a call), charged its price: a call a small cap refuses.
  { provider: "faux", endpoint: "/person/lookup", price: { type: "PER_CALL", amount: { value: 1, currency: "USD" } } },
  // Its body's schema holds patternProperties, which Codex refuses (TAGGED_INPUT).
  { provider: "tagger", endpoint: "/tag", price: PRICE },
  // Its body's schema holds a tuple (`items` an array), which Codex refuses (TUPLE_INPUT).
  { provider: "tupler", endpoint: "/pair", price: PRICE },
  // Its body's outputSchema holds propertyNames (EXA_INPUT), as monid's exa/answer does: a keyword Codex only drops.
  { provider: "exa", endpoint: "/answer", price: PRICE },
  // Its body's outputSchema names which keys it may have (EXA_SEARCH_INPUT): a propertyNames rule that says something.
  { provider: "exa", endpoint: "/search", price: PRICE },
  // exa's other two at the pointers prod refused on codex (12-03): /contents' summary schema and /agent/runs' outputSchema.
  { provider: "exa", endpoint: "/contents", price: PRICE },
  { provider: "exa", endpoint: "/agent/runs", price: PRICE },
  // Prices of each kind, for what a call is held at (`estimate`: monid's own for any input, $ a call, and its charge):
  // a per-call price with a flat fee; a per-unit matrix and a tiered price, each listed at $0.0006 and estimated higher.
  { provider: "priced", endpoint: "/fee", price: { type: "PER_CALL", amount: { value: 0.002, currency: "USD" }, flatFee: { value: 0.001, currency: "USD" } } },
  { provider: "priced", endpoint: "/matrix", estimate: 0.002, price: { type: "PER_UNIT_MATRIX", amount: { value: 0.0006, currency: "USD" }, unit: "result", per: 20, selectors: [{ label: "Route", key: "route", in: "body" }], variants: [{ when: { route: "a" }, price: { type: "PER_CALL", amount: { value: 0.0006, currency: "USD" } } }, { when: { route: "b" }, price: { type: "PER_CALL", amount: { value: 0.0012, currency: "USD" } } }] } },
  { provider: "priced", endpoint: "/tiered", estimate: 0.0045, price: { type: "TIERED", amount: { value: 0.0006, currency: "USD" }, default: { type: "PER_CALL", amount: { value: 0.0006, currency: "USD" } }, tiers: [{ label: "Pages", selector: { label: "Pages", key: "pages", in: "output" }, price: { type: "PER_CALL", amount: { value: 0.0006, currency: "USD" } } }] } },
  { provider: "priced", endpoint: "/metered", price: { type: "METERED", amount: { value: 0.01, currency: "USD" }, per: { unit: "MINUTE", count: 1 } } },
  // A provider's 400 in each shape monid passes through (`providerResponse.error`), by the body's `shape`: a string, a
  // `detail` beside an `error`, a nested object, nothing at all, one holding a secret-shaped token, one past the cut.
  { provider: "picky", endpoint: "/search", price: PRICE },
];
/** A gateway's error page, as a load balancer in front of a service answers a 504. */
export const GATEWAY_PAGE = "<html>\r\n<head><title>504 Gateway Time-out</title></head>\r\n<body>\r\n<center><h1>504 Gateway Time-out</h1></center>\r\n</body>\r\n</html>\r\n";
/** picky /search's provider errors, by the call's body `shape` (above). */
export const PICKY_ERRORS = {
  string: "queryType must be one of Latest, Top",
  detail: { error: "Bad Request", detail: "missing required field: route" },
  nested: { error: { code: "INVALID_ARGUMENT", message: "query is empty", field: "query" } },
  none: undefined,
  secret: { message: `upstream rejected token ${["gh", "p_", "Wc3MhT8qLz5NrB1v", "Xe6KpJ4dYs9GfA2u", "Qm7T"].join("")} for this query` },
  long: "x".repeat(5_000),
  gateway: GATEWAY_PAGE,
};
/** tagger /tag's input: a body of tags by any name, as patternProperties (a shape Codex refuses, schema.ts). */
const TAGGED_INPUT = { body: { type: "object", patternProperties: { "^[a-z]+$": { type: "string" } } } };
/** tupler /pair's input: a body whose `a` is a tuple, `items` an array of schemas (a shape Codex refuses, schema.ts). */
const TUPLE_INPUT = { body: { type: "object", properties: { a: { type: "array", items: [{ type: "string" }] } } } };
/** exa /answer's input here: a query, and an outputSchema of any keys (`propertyNames` beside `additionalProperties`, the
 *  shape a JSON Schema generator writes for a record); the pointer is the one staging refused on codex. */
const EXA_INPUT = { body: { type: "object", required: ["query"], properties: { query: { type: "string", minLength: 1 }, outputSchema: { type: "object", propertyNames: { type: "string" }, additionalProperties: {} } } } };
/** exa /search's input here: monid's real one is not read from this box, so this is the same pointer with a rule that
 *  binds the keys (`propertyNames` a pattern), the one the adapter has to put into words. */
const EXA_SEARCH_INPUT = { body: { type: "object", required: ["query"], properties: { query: { type: "string", minLength: 1 }, outputSchema: { type: "object", propertyNames: { pattern: "^[a-z_]+$" }, additionalProperties: {} } } } };
/** A record of any keys, as a JSON Schema generator writes one: the shape at each exa pointer prod refused on codex. */
const RECORD = { type: "object", propertyNames: { type: "string" }, additionalProperties: {} };
/** exa /contents' input here: urls, and a summary whose `schema` is a record (prod's pointer
 *  /properties/body/properties/summary/properties/schema/propertyNames). Only that pointer is prod's; the rest is a stand-in. */
const EXA_CONTENTS_INPUT = { body: { type: "object", required: ["urls"], properties: { urls: { type: "array", items: { type: "string" } }, summary: { type: "object", properties: { query: { type: "string" }, schema: RECORD } } } } };
/** exa /agent/runs' input here: instructions, and an outputSchema that is a record (prod's pointer
 *  /properties/body/properties/outputSchema/propertyNames). Only that pointer is prod's; the rest is a stand-in. */
const EXA_AGENT_RUNS_INPUT = { body: { type: "object", required: ["instructions"], properties: { instructions: { type: "string", minLength: 1 }, outputSchema: RECORD } } };
/** Each exa endpoint's input, by endpoint. */
const EXA_INPUTS = { "/answer": EXA_INPUT, "/search": EXA_SEARCH_INPUT, "/contents": EXA_CONTENTS_INPUT, "/agent/runs": EXA_AGENT_RUNS_INPUT };
const PAGE = 2;
/** The second of the clock AGENTRUN_TEST_FAUX_MONID_RATE counts calls in, and how many it has answered. */
const rate = { second: -1, answered: 0 };
/** Whether the rate limit (AGENTRUN_TEST_FAUX_MONID_RATE) refuses a call sent now. */
const limited = () => {
  const most = Number(process.env.AGENTRUN_TEST_FAUX_MONID_RATE ?? 0);
  if (!(most > 0)) return false;
  const second = Math.floor(Date.now() / 1000);
  if (second !== rate.second) Object.assign(rate, { second, answered: 0 });
  return rate.answered >= most || (rate.answered++, false);
};

export default async function fakeMonid(url, init = {}) {
  const path = new URL(String(url)).pathname;
  const method = init.method ?? "GET";
  const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
  const bearer = new Headers(init.headers).get("authorization") ?? "";
  const given = bearer.replace(/^Bearer /, "");
  const accepts = process.env.AGENTRUN_TEST_FAUX_MONID_ACCEPTS;
  const authorized = bearer === `Bearer ${KEY}` || (Boolean(accepts) && bearer.startsWith("Bearer ") && createHash("sha256").update(given).digest("hex") === accepts);
  const key = createHash("sha256").update(bearer.replace(/^Bearer /, "")).digest("hex").slice(0, 16);
  const refused = limited();
  calls.push({ method, path, body, authorized });
  if (process.env.AGENTRUN_TEST_FAUX_MONID_CALLS) appendFileSync(process.env.AGENTRUN_TEST_FAUX_MONID_CALLS, `${JSON.stringify({ pid: process.pid, method, path, authorized, key, ...(body?.endpoint ? { endpoint: body.endpoint } : {}), ...(body?.maxCost !== undefined ? { maxCost: body.maxCost } : {}), ...(refused ? { limited: true } : {}) })}\n`);
  if (refused) return new Response(JSON.stringify({ message: "Rate limited. Retry after 1s." }), { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } });
  if (process.env.AGENTRUN_TEST_FAUX_MONID_STALL) await new Promise((go) => { held.push({ go, signal: init.signal }); for (const reached of waiting.splice(0)) reached(init.signal); });
  // A vendor that echoes the key it was sent in an error (the secrets harness's planted stored key): on the one path
  // AGENTRUN_TEST_FAUX_MONID_ECHO names, a 400 whose message holds the key whole.
  if (process.env.AGENTRUN_TEST_FAUX_MONID_ECHO && path === process.env.AGENTRUN_TEST_FAUX_MONID_ECHO) return json(400, { code: 400, message: `No such endpoint for the key ${given}` });
  if (process.env.AGENTRUN_TEST_FAUX_MONID_STATUS) return json(Number(process.env.AGENTRUN_TEST_FAUX_MONID_STATUS), { code: Number(process.env.AGENTRUN_TEST_FAUX_MONID_STATUS), message: "This key may not use this endpoint." });
  if (process.env.AGENTRUN_TEST_FAUX_MONID_DOWN) throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.monid.ai"), { code: "ENOTFOUND" }) });
  if (!authorized) return json(401, { code: 401, message: "Missing or invalid API key" });
  if (path === "/v1/endpoints") {
    const from = Number(new URL(String(url)).searchParams.get("cursor") ?? 0);
    const items = LISTING.slice(from, from + PAGE).map(({ provider, endpoint, price }) => ({ provider, endpoint, displayName: endpoint, price }));
    return json(200, { items, total: LISTING.length, ...(from + PAGE < LISTING.length ? { cursor: String(from + PAGE) } : {}) });
  }
  if (path === "/v1/inspect") {
    const listed = LISTING.find((one) => one.provider === body.provider && one.endpoint === body.endpoint);
    if (!listed) return json(404, { code: 404, message: `Endpoint '${body.endpoint}' not found for provider '${body.provider}'` });
    return json(200, { id: "insp-1", provider: body.provider, endpoint: body.endpoint, description: `${body.provider} ${body.endpoint}: enrich a person.`, input: body.provider === "tagger" ? TAGGED_INPUT : body.provider === "tupler" ? TUPLE_INPUT : body.provider === "exa" ? EXA_INPUTS[body.endpoint] : { body: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", required: ["name"], properties: { name: { type: "string" } } } }, price: listed.price, tags: ["verified"] });
  }
  const run = /^\/v1\/runs\/([^/]+)(\/stop)?$/.exec(path);
  if (run) {
    const held = runs.get(run[1]);
    if (!held) return json(404, { code: 404, message: "Run not found" });
    if (run[2] && (held.endpoint.startsWith("/stuck") || held.endpoint === "/unstoppable")) return (held.stopAsked = true, json(409, { code: 409, errorCode: "CONFLICT", message: "Run is not stoppable" }));
    if (run[2] && held.endpoint === "/used") return (held.status = "STOPPED", held.cost = { value: 0.001, currency: "USD" }, json(202, { runId: run[1], status: "STOPPING", message: "Stop requested" }));
    if (run[2] && held.endpoint === "/winds-down") return (held.stoppedAt ??= Date.now(), json(202, { runId: run[1], status: "STOPPING", message: "Stop requested" }));
    if (run[2]) return (held.status = "STOPPED", json(202, { runId: run[1], status: "STOPPING", message: "Stop requested" }));
    held.reads++;
    // /stuck: every read a gateway's 504 page until a stop is asked, then the run read as it ended; /stuck-gone: every
    // read a 504 page.
    // /stuck-hang: every read hangs, never answered, until a stop is asked; then the run read as it ended.
    if (held.endpoint === "/stuck-hang" && !held.stopAsked) return new Promise((_, refuse) => init.signal?.addEventListener("abort", () => refuse(init.signal.reason), { once: true }));
    if (held.endpoint.startsWith("/stuck") && held.endpoint !== "/stuck-gone" && held.stopAsked) return json(200, { ...done(run[1], held.endpoint, { rows: 1 }), cost: { value: 0.002, currency: "USD" } });
    if (held.endpoint.startsWith("/stuck")) return new Response(GATEWAY_PAGE, { status: 504, headers: { "content-type": "text/html" } });
    if (held.endpoint === "/tweets" && held.reads >= 2) return json(200, { ...done(run[1], held.endpoint, [{ text: "a tweet" }]), cost: { value: 0.012, currency: "USD" } });
    if (held.endpoint === "/broken" && held.reads >= 2) held.status = "FAILED";
    if (held.endpoint === "/winds-down" && held.stoppedAt !== undefined && Date.now() - held.stoppedAt >= Number(process.env.AGENTRUN_TEST_FAUX_MONID_WIND_DOWN_MS ?? 12_000)) (held.status = "STOPPED", held.cost = { value: 0.001, currency: "USD" });
    return json(200, { runId: run[1], provider: "faux", endpoint: held.endpoint, status: held.status, price: PRICE, ...(held.cost ? { cost: held.cost } : {}) });
  }
  if (path !== "/v1/run") return json(404, { code: 404, message: "Not found" });
  // monid's maxCost: a run whose estimate is above it is refused as sent (400 MAX_COST_EXCEEDED), naming the estimate,
  // never run nor charged; so a run sent with maxCost 0 reads the estimate, unless it is $0 (a free run, which runs).
  // monid estimates from the call's own arguments: a fixed price exactly; an endpoint priced per result or per unit, its
  // amount times the call's `limit` (one when it names none), which the call's charge may pass.
  const listed = LISTING.find((one) => one.provider === body.provider && one.endpoint === body.endpoint);
  const each = listed?.price.type === "PER_CALL" ? 1 : Number(body.input?.body?.limit ?? 1);
  const estimate = listed?.estimate ?? Math.round(((listed?.price.amount?.value ?? 0) * each + (listed?.price.flatFee?.value ?? 0)) * 1e6) / 1e6;
  if (typeof body.maxCost === "number" && estimate > body.maxCost) return json(400, { code: 400, errorCode: "MAX_COST_EXCEEDED", message: `Run not started: estimated cost ~$${estimate} is above maxCost $${body.maxCost}. Raise maxCost to at least ${estimate} or choose a cheaper endpoint.` });
  const runId = `run${String(++next).padStart(4, "0")}`;
  const delay = Number(process.env.AGENTRUN_TEST_FAUX_MONID_DELAY_MS ?? 0);
  if (delay > 0) await new Promise((resolve) => { const timer = setTimeout(resolve, delay); init.signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true }); });
  const charge = process.env.AGENTRUN_TEST_FAUX_MONID_CHARGE;
  if (charge) return json(200, { ...done(runId, body.endpoint, { person: body.input?.body?.name ?? null }), provider: body.provider, billing: { reportedCost: { value: Math.round(Number(charge) * 1e6), unit: "MICRO_DOLLAR", currency: "USD" } } });
  switch (body.endpoint) {
    case "/person/enrich": return json(200, { ...done(runId, body.endpoint, { full_name: body.input?.body?.name ?? null }), billing: { reportedCost: { value: 3000, unit: "MICRO_DOLLAR", currency: "USD" } } });
    case "/gateway": return new Response(GATEWAY_PAGE, { status: 504, headers: { "content-type": "text/html" } });
    case "/tweets": case "/slow": case "/broken": case "/stuck": case "/stuck-gone": case "/stuck-hang": case "/used": case "/unstoppable": case "/winds-down": return (runs.set(runId, { endpoint: body.endpoint, status: "RUNNING", reads: 0 }), json(202, { runId, provider: "faux", endpoint: body.endpoint, status: "READY", price: PRICE }));
    case "/wallet": return json(402, { code: 402, message: "Payment required: insufficient wallet balance" });
    case "/budget": return json(200, { runId, status: "BLOCKED", reason: "The workspace's monthly budget is spent.", controls: [{ type: "BUDGET" }] });
    case "/late": return json(408, { runId, status: "TIMED_OUT" });
    case "/missing": return json(404, { runId, status: "COMPLETED", output: null, providerResponse: { httpStatus: 404, error: { status: 404, message: "No match found for the given query" } }, billing: { reportedCost: { value: 0, unit: "MICRO_DOLLAR", currency: "USD" } } });
    case "/image": return json(200, done(runId, body.endpoint, { image: { download_link: FILE_LINK, content_type: "image/png" } }));
    case "/huge": return json(200, done(runId, body.endpoint, "y".repeat(Number(process.env.AGENTRUN_TEST_FAUX_MONID_HUGE_CHARS) || 100_000)));
    case "/people/match": return json(200, { ...done(runId, body.endpoint, { person: body.input?.body?.name ?? null }), provider: "apollo", billing: { reportedCost: { value: 26000, unit: "MICRO_DOLLAR", currency: "USD" } } });
    case "/person/search": return json(200, { ...done(runId, body.endpoint, [{ full_name: body.input?.body?.name ?? null }]), billing: { reportedCost: { value: 1_420_000, unit: "MICRO_DOLLAR", currency: "USD" } } });
    case "/person/lookup": return json(200, { ...done(runId, body.endpoint, { full_name: body.input?.body?.name ?? null }), billing: { reportedCost: { value: 1_000_000, unit: "MICRO_DOLLAR", currency: "USD" } } });
    case "/fee": case "/matrix": case "/tiered": case "/metered": case "/rows": return json(200, { ...done(runId, body.endpoint, { rows: [] }), provider: body.provider, billing: { reportedCost: { value: Math.round(estimate * 1e6), unit: "MICRO_DOLLAR", currency: "USD" } } });
    case "/search": if (body.provider === "picky") {
      const error = PICKY_ERRORS[body.input?.body?.shape ?? "string"];
      const code = body.input?.body?.shape === "gateway" ? 504 : 400;
      return json(code, { runId, provider: "picky", endpoint: body.endpoint, status: "COMPLETED", output: null, providerResponse: { httpStatus: code, ...(error === undefined ? {} : { error }) }, billing: { reportedCost: { value: 0, unit: "MICRO_DOLLAR", currency: "USD" } } });
    } break;
    // A provider's rate limit, as monid passes AnyAPI's through: the run COMPLETED, the provider's 429 naming its wait in
    // words, `wait` seconds (the body's, else 80881: the 22 h prod met), uncharged. /limited-header names it as a
    // Retry-After header, with words that name none.
    case "/limited": case "/limited-header": {
      const wait = body.input?.body?.wait ?? 80881;
      const words = body.endpoint === "/limited" ? `the source is rate limiting this request; resend the same request in ${wait} seconds, with the same cursor if you sent one (no charge)` : "the source is rate limiting this request (no charge)";
      return new Response(JSON.stringify({ runId, provider: "faux", endpoint: body.endpoint, status: "COMPLETED", output: null, providerResponse: { httpStatus: 429, error: { error: words, code: "provider_rate_limited" } }, billing: { reportedCost: { value: 0, unit: "MICRO_DOLLAR", currency: "USD" } } }), { status: 429, headers: { "content-type": "application/json", ...(body.endpoint === "/limited-header" ? { "retry-after": String(wait) } : {}) } });
    }
    case "/organizations/enrich": return json(200, { ...done(runId, body.endpoint, { organization: body.input?.body?.name ?? null }), provider: "apollo", billing: { reportedCost: { value: 10000, unit: "MICRO_DOLLAR", currency: "USD" } } });
    case "/news_articles/search": return json(200, { ...done(runId, body.endpoint, [{ title: "news" }]), provider: "apollo", billing: { reportedCost: { value: 4000, unit: "MICRO_DOLLAR", currency: "USD" } } });
  }
  return json(404, { code: 404, message: `No endpoint ${body.endpoint}` });
}
