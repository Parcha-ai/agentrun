// A provider's rate limit that names a wait past what a run waits for (15 minutes, the web search breaker's rule) turns
// that monid endpoint off for the rest of the run (runner/monid-run.ts monidCaller): the call that met it says so
// plainly, and every later call of the endpoint, whatever its input, is refused unsent, nothing held, so the model is
// never led to send it again under another input into a hang. A shorter wait leaves the endpoint on, and the run's other
// endpoints answer as before. Faux monid (fixtures/faux-monid.mjs /limited, /limited-header), the run's ledger a stub.
import assert from "node:assert/strict";
import { test } from "node:test";
import { calls, KEY } from "./fixtures/faux-monid.mjs";

const { FAUX_ENV } = await import("../dist/model.js");
const { FAUX_MONID_ENV } = await import("../dist/monid.js");
const { monidForClaim } = await import("../dist/runner/monid-run.js");
const { bookedIn } = await import("../dist/paid-calls.js");

const FAUX_MONID = new URL("./fixtures/faux-monid.mjs", import.meta.url).pathname;
const LIMITED = "monid:faux/limited";
const HEADER = "monid:faux/limited-header";
const ENRICH = "monid:faux/person/enrich";
const ANY = { type: "object" };
/** /limited and /limited-header priced by usage, as monid's anyapi searches are; /person/enrich at its fixed price. */
const PIN = {
  [LIMITED]: { description: "faux /limited.", input: ANY, usd: null },
  [HEADER]: { description: "faux /limited-header.", input: ANY, usd: null },
  [ENRICH]: { description: "faux /person/enrich.", input: ANY, usd: 0.003 },
};
const ENV = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: FAUX_MONID, MONID_API_KEY: KEY };

/** The run's monid tools on a stub ledger: `call(name, args)` answers the tool's result; `admits`, each hold asked. */
function run(runId) {
  const tools = monidForClaim(PIN, ENV, () => ({ write: async () => {} }), runId);
  const admits = [];
  const paid = { admit: async (request) => (admits.push(request.name), {}), settle: async () => {} };
  let n = 0;
  const call = (name, args) => {
    const tool = tools.tools.find((one) => tools.catalogOf(one.name) === name);
    const id = `c${++n}`;
    return bookedIn({ call: id, paid }, () => tool.call(args, { callId: id, signal: new AbortController().signal }));
  };
  return { call, admits, tools };
}
/** How many runs of `endpoint` monid has been sent so far. */
const sent = (endpoint) => calls.filter((one) => one.path === "/v1/run" && one.body?.endpoint === endpoint).length;

test("a provider's 429 naming a wait past what a run waits turns the endpoint off for the run: that call says so plainly, and every later call of it is refused unsent, nothing held", async () => {
  const { call, admits } = run("run-off");
  const before = sent("/limited");
  const first = await call(LIMITED, { body: { query: "agents", route: "giraffe" } });
  assert.equal(first.isError, true);
  assert.match(first.text, /monid:faux\/limited is unavailable for the rest of this run/);
  assert.match(first.text, /rate-limiting it for 22 h/, "the wait it named, in words");
  assert.match(first.text, /resend the same request in 80881 seconds/, "the provider's own words kept");
  assert.equal(sent("/limited") - before, 1);
  const held = admits.length;

  // Another input of the same endpoint (another route, as the prod run tried next): not sent, not held.
  for (const route of ["bison", "axolotl", undefined]) {
    const again = await call(LIMITED, { body: { query: "agents", ...(route ? { route } : {}) } });
    assert.equal(again.isError, true);
    assert.match(again.text, /monid:faux\/limited is unavailable for the rest of this run/);
    assert.match(again.text, /nothing was sent/);
  }
  assert.equal(sent("/limited") - before, 1, "never sent again");
  assert.equal(admits.length, held, "nothing held for a call refused unsent");

  // The run's other endpoints are not touched.
  const other = await call(ENRICH, { body: { name: "Ada" } });
  assert.equal(other.isError, undefined, other.text);
});

test("an endpoint off for a long wait is one the gate refuses before it asks anyone: the run's tools say why until the wait ends, and name when (unavailable_until)", async () => {
  const { call, tools } = run("run-gate");
  assert.equal(tools.refusalOf(LIMITED), undefined, "on before any limit");
  const first = JSON.parse((await call(LIMITED, { body: {} })).text);
  const until = Date.parse(first.unavailable_until);
  assert.ok(Math.abs(until - (Date.now() + 80881_000)) < 5_000, first.unavailable_until);
  assert.match(tools.refusalOf(LIMITED), /^monid:faux\/limited is unavailable for the rest of this run: .*; nothing was sent\.$/);
  assert.equal(tools.refusalOf(ENRICH), undefined, "another endpoint stays on");
  // A short wait sets nothing.
  const short = run("run-gate-short");
  await short.call(LIMITED, { body: { wait: 30 } });
  assert.equal(short.tools.refusalOf(LIMITED), undefined);
});

test("a wait named as a Retry-After header turns the endpoint off too", async () => {
  const { call } = run("run-header");
  const before = sent("/limited-header");
  const first = await call(HEADER, { body: { wait: 3600 } });
  assert.match(first.text, /monid:faux\/limited-header is unavailable for the rest of this run/);
  assert.match(first.text, /for 1 h/);
  const again = await call(HEADER, { body: {} });
  assert.match(again.text, /nothing was sent/);
  assert.equal(sent("/limited-header") - before, 1);
});

test("a wait too long for any date (a Retry-After of 10^13 s) still turns the endpoint off, in words", async () => {
  const { call } = run("run-forever");
  const first = await call(HEADER, { body: { wait: 1e13 } });
  assert.match(first.text, /monid:faux\/limited-header is unavailable for the rest of this run/);
  assert.match((await call(HEADER, { body: {} })).text, /nothing was sent/);
});

test("a 429 naming a wait a run can sit out leaves the endpoint on: the provider's words alone, and the next call is sent", async () => {
  const { call } = run("run-short");
  const before = sent("/limited");
  const first = await call(LIMITED, { body: { wait: 30 } });
  assert.equal(first.isError, true);
  assert.match(first.text, /resend the same request in 30 seconds/);
  assert.doesNotMatch(first.text, /unavailable/);
  await call(LIMITED, { body: { wait: 30 } });
  assert.equal(sent("/limited") - before, 2, "sent again");
});

test("the endpoint is off for the run that met the limit alone: another run's calls of it are sent", async () => {
  const one = run("run-a");
  await one.call(LIMITED, { body: {} });
  const before = sent("/limited");
  const other = run("run-b");
  const answer = await other.call(LIMITED, { body: {} });
  assert.equal(sent("/limited") - before, 1, "the other run's call was sent");
  assert.doesNotMatch(answer.text, /nothing was sent/);
});
