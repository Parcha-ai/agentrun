// The keys of a run that ended (run-keys-ended.ts).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { censusAfter, censusEntry, countingYet, heldSums, pathMac } from "../dist/run-census.js";
import { endKeys, keyEnded, KEYS_ENDED_MAX, keySum, sha256Of } from "../dist/run-keys-ended.js";
import { sealRunLaunch } from "../dist/store/seal.js";
import { agent, serve } from "./support.mjs";

const SEAL = randomBytes(32);
const RUN = "run-1";
const long = (name) => `not-a-secret-${name}-0123456789`;
const ORIGIN = "https://mcp.example.test";
const NONE = new Set();
const sumOf = (value, run = RUN, seal = SEAL) => keySum(seal, run, sha256Of(value));
const ended = (...values) => new Set(values.map((value) => sumOf(value)));
const keyed = (model, more = {}) => ({ model: { key: long(model), origin: ORIGIN }, ...more });
/** The census the end of a turn handed `handed` writes over `prior`; `files`: each file's bytes, as a word. */
const end = (prior, handed, files, { gone = NONE, seal = SEAL, cuts = {} } = {}) => {
  const held = heldSums(seal, RUN, sealRunLaunch(seal, RUN, handed));
  const next = { v: 1, files: Object.fromEntries(Object.entries(files).map(([path, mac]) => [pathMac(seal, path), { mac, cut: cuts[path] ?? [] }])) };
  return JSON.stringify(censusAfter(prior, next, { held, ended: gone }));
};
const entry = (census, path, gone = NONE, seal = SEAL) => censusEntry(census, path, seal, gone);

test("keys ended, 1", () => {
  const first = end(null, keyed("one"), { "a.txt": "a" }, { cuts: { "a.txt": [[0, 4]] } });
  assert.deepEqual(entry(first, "a.txt"), { mac: "a", cut: [[0, 4]] });
  const second = end(first, keyed("two"), { "a.txt": "a", "b.txt": "b" }, { cuts: { "a.txt": [[6, 8]], "b.txt": [[1, 2]] } });
  assert.deepEqual(entry(second, "a.txt"), { mac: "a", cut: [[0, 4], [6, 8]] });
  assert.equal(entry(second, "b.txt"), undefined);
  assert.equal(countingYet(second, "b.txt", SEAL), true);
  assert.equal(countingYet(second, "b.txt", SEAL, Date.now() + 3_600_000), false);
  assert.equal(entry(second, "b.txt", ended(long("two"))), undefined);
  assert.deepEqual(entry(second, "b.txt", ended(long("one"))), { mac: "b", cut: [[1, 2]] });
  const third = end(second, keyed("three"), { "b.txt": "b", "c.txt": "c" });
  assert.ok(entry(third, "b.txt", ended(long("one"))));
  assert.equal(entry(third, "c.txt", ended(long("one"))), undefined);
  assert.ok(entry(third, "c.txt", ended(long("one"), long("two"))));
  assert.ok(entry(end(first, keyed("two"), { "b.txt": "b" }, { gone: ended(long("one")) }), "b.txt"));
  assert.equal(entry(end(second, keyed("three"), { "b.txt": "b2" }), "b.txt", ended(long("one"))), undefined);
});

test("keys ended, 2", () => {
  const person = (name, model) => keyed(model, { onepassword: long(name) });
  const gone = ended(long("m1"), long("m2"), long("m3"));
  const first = end(null, person("mine", "m1"), {});
  assert.ok(entry(end(first, person("mine", "m2"), { "b.txt": "b" }), "b.txt", gone));
  const other = end(first, person("other", "m2"), { "b.txt": "b" });
  assert.equal(entry(other, "b.txt", gone), undefined);
  assert.equal(countingYet(other, "b.txt", SEAL), false);
  assert.equal(entry(end(other, person("mine", "m3"), { "b.txt": "b" }), "b.txt", gone), undefined);
  assert.equal(entry(other, "b.txt", new Set([...gone, ...ended(long("mine"))])), undefined);
  assert.equal(entry(end(first, keyed("m2", { keys: { TOOL: long("mine") } }), { "b.txt": "b" }), "b.txt", gone), undefined);
  assert.equal(entry(end(first, keyed("m2"), { "b.txt": "b" }), "b.txt", gone), undefined);
  const replaced = end(end(null, { retired: [long("old")] }, {}), { retired: [long("old")] }, { "b.txt": "b" });
  assert.equal(entry(replaced, "b.txt"), undefined);
  assert.ok(entry(replaced, "b.txt", ended(long("old"))));
});

test("keys ended, 3", () => {
  const short = "ca_fake12345";
  const app = (account, model) => keyed(model, { mcp: { app: { composio: { user_id: long("user"), connected_account_id: account }, origin: ORIGIN } } });
  const fields = (handed) => Object.fromEntries(heldSums(SEAL, RUN, sealRunLaunch(SEAL, RUN, handed)).map(({ field, sum }) => [field, sum]));
  assert.equal(fields(app(short, "m1"))["mcp_auth.app.connected_account_id"], sumOf(short));
  assert.equal(fields(app("ca_fake12", "m1"))["mcp_auth.app.connected_account_id"], undefined);
  const elsewhere = { mcp: { app: { composio: { user_id: short, connected_account_id: long("account") }, origin: ORIGIN }, web: { headers: { "X-Key": short }, origin: ORIGIN } }, keys: { TOOL: short }, onepassword: short, retired: [short], model: { key: short, origin: ORIGIN } };
  const got = fields(elsewhere);
  for (const field of ["mcp_auth.app.composio_user_id", "mcp_auth.web.x-key", "keys.TOOL", "onepassword_token", "retired", "model_key"]) assert.ok(field in got && got[field] === undefined, field);
  const first = end(null, app(short, "m1"), {});
  assert.ok(entry(end(first, app(short, "m2"), { "b.txt": "b" }), "b.txt", ended(long("m1"))));
  assert.equal(entry(end(end(null, elsewhere, {}), elsewhere, { "b.txt": "b" }), "b.txt", ended(short)), undefined);
});

test("keys ended, 4", () => {
  const token = long("bearer");
  const web = (value, more = {}) => ({ mcp: { web: { headers: { Authorization: value }, origin: ORIGIN } }, ...more });
  assert.deepEqual(heldSums(SEAL, RUN, sealRunLaunch(SEAL, RUN, web(`Bearer ${token}`))), [{ field: "mcp_auth.web.authorization", sum: sumOf(token) }]);
  const first = end(null, web(`Bearer ${long("next")}`, { retired: [`Bearer ${token}`, token] }), {});
  assert.ok(entry(end(first, web(`Bearer ${long("last")}`), { "b.txt": "b" }), "b.txt", ended(token, long("next"))));
});

test("keys ended, 5", () => {
  const first = JSON.stringify({ v: 1, files: { [pathMac(SEAL, "a.txt")]: { mac: "a", cut: [] } } });
  const second = end(first, keyed("two"), { "a.txt": "a", "b.txt": "b" });
  assert.ok(entry(second, "a.txt"));
  // What the turns before "two" were handed was never said: a file "two" wrote waits for good.
  assert.equal(entry(second, "b.txt", ended(long("two"))), undefined);
  assert.equal(entry(end(second, keyed("three"), { "b.txt": "b" }), "b.txt", ended(long("two"))), undefined);
  const other = randomBytes(32);
  const moved = end(end(null, keyed("one"), {}), keyed("one"), { "b.txt": "b" }, { seal: other });
  assert.equal(entry(moved, "b.txt", new Set([sumOf(long("one"), RUN, other)]), other), undefined);
});

test("keys ended, 6", async (t) => {
  const many = Array.from({ length: 200 }, (_, at) => long(`r${at}`));
  let census = null;
  for (let turn = 0; turn < 4; turn++) census = end(census, { retired: many.map((value) => `${value}-${turn}`) }, {});
  const held = Object.values(JSON.parse(census).held);
  assert.equal(held.length, KEYS_ENDED_MAX + 1);
  assert.ok(held.some(({ sum }) => sum === sumOf(`${many[0]}-0`)));
  const all = new Set(held.map(({ sum }) => sum));
  assert.equal(entry(end(census, keyed("last"), { "b.txt": "b" }), "b.txt", all), undefined);
  const { store } = await serve(t, { runner: false });
  const sums = Array.from({ length: KEYS_ENDED_MAX }, (_, at) => `s${at}`);
  assert.equal(await endKeys(store.settings, RUN, sums), true);
  assert.equal(await endKeys(store.settings, RUN, ["one-more"]), false);
  assert.equal(await endKeys(store.settings, RUN, ["s0"]), true);
  assert.deepEqual((await store.settings.get(`run-keys-ended:${RUN}`)).sums, sums);
});

test("keys ended, 7", async (t) => {
  const lines = [];
  const server = await serve(t, { runner: false, log: (line) => lines.push(line) });
  const { api, store, baseUrl, token } = server;
  assert.equal((await api("POST", "/agents", agent("one"))).status, 201);
  const start = async () => (await api("POST", "/agents/one/runs", { input: { content: "Go." }, })).body.run_id;
  const id = await start();
  const digest = sha256Of(long("one"));
  const say = async (body, headers = {}, run = id) => {
    const res = await fetch(`${baseUrl}/runs/${run}/keys-ended`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return [res.status, await res.text()];
  };
  const row = () => store.settings.get(`run-keys-ended:${id}`);
  const theirs = await api("POST", "/agents/one/runs", { input: { content: "Go." } }, { "agentrun-caller": "person-1" });
  assert.equal(theirs.status, 202, JSON.stringify(theirs.body));
  const own = await say({ sha256: [digest] }, { "agentrun-caller": "person-1" }, theirs.body.run_id);
  assert.equal(own[0], 403);
  assert.ok([403, 404].includes((await say({ sha256: [digest] }, { "agentrun-caller": "person-1" }))[0]));
  assert.ok([401, 403].includes((await say({ sha256: [digest] }, { authorization: "Bearer not-a-token" }))[0]));
  for (const body of [{}, { sha256: [] }, { sha256: [long("one")] }, { sha256: digest }, { sha256: [digest], field: "model_key" }]) assert.ok([400, 422].includes((await say(body))[0]), JSON.stringify(body));
  assert.equal(await row(), undefined);
  const taken = [200, JSON.stringify({ run_id: id })];
  assert.deepEqual(await say({ sha256: [digest] }), taken);
  const kept = await row();
  assert.deepEqual(await say({ sha256: [digest] }), taken);
  assert.deepEqual(await row(), kept);
  assert.equal(kept.sums.length, 1);
  assert.ok(!JSON.stringify([kept, lines]).includes(digest) && !JSON.stringify(lines).includes(kept.sums[0]));
  assert.ok(lines.some((line) => line.includes("run_keys_ended")));
  const claim = await store.claim(id, "by-hand");
  await store.runs.update(claim, { state: "ended" });
  assert.ok((await api("DELETE", `/runs/${id}`)).status < 300);
  assert.equal(await row(), undefined);
  assert.ok([404, 410].includes((await say({ sha256: [digest] }))[0]));
  assert.equal(await row(), undefined);
  await keyEnded(store, id, ["late"]);
  assert.equal(await row(), undefined);
  assert.notEqual(keySum(SEAL, "run-1", digest), keySum(SEAL, "run-2", digest));
});
