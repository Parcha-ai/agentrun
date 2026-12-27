// An agent's browser stays signed in: the cookies stay at the browser's vendor (a Browserbase context, a Kernel profile),
// this server keeps one sealed pointer per agent and vendor in the agent's home, and a run's process gets the pointer
// over its secrets' pipe, never its environment. The first run of an agent to start with the browser holds the save
// lease; one started meanwhile starts signed in and saves nothing; the lease ends with its run. GET /agents/{id} lists
// the sign-ins, never a pointer; DELETE forgets one at the vendor and here, refused while held. No network: the
// vendors are the tests' fakes.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { UNREADABLE_SIGN_IN, WITHHELD_SIGN_IN, WITHHELD_TITLE } from "../dist/run-view.js";
import { vendorsOver } from "../dist/sign-ins.js";
import { savedOnRelease } from "../dist/tools.js";
import { openapiDocument } from "../dist/openapi.js";
import { calls as bbCalls, contexts, KEY as BB_KEY } from "./fixtures/faux-browserbase-check.mjs";
import { KEY as KERNEL_KEY } from "./fixtures/faux-kernel-check.mjs";
import { agent, follow, runDir, scratch, serve, storeRun, withEnv } from "./support.mjs";
import { saveSignIn, signInsOverStore, vendorOf } from "../dist/sign-ins-store.js";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const FAUX_BROWSER = new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname;
const FAUX_BROWSERBASE = new URL("./fixtures/faux-browserbase-check.mjs", import.meta.url).pathname;
const FAUX_KERNEL = new URL("./fixtures/faux-kernel-check.mjs", import.meta.url).pathname;
const KEYS = ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "BROWSERBASE_BASE_URL", "BROWSERBASE_CONNECT_BASE_URL", "KERNEL_API_KEY", "AGENTRUN_SEAL_KEY", "FAUX_BROWSER_LOG", "FAUX_BROWSER_DIE_WITH_REF", "FAUX_BROWSER_REFUSE_WITH_REF", "AGENTRUN_TEST_FAUX_BROWSERBASE_CONTEXTS_DOWN"];

test("local Chrome keeps no saved sign-in, refused by name; an unavailable browser has none", () => {
  for (const name of ["chrome", "cdp"]) assert.throws(() => vendorOf(name), /a local Chrome keeps no saved sign-in: its cookies would sit on this server's disk/);
  assert.equal(vendorOf("unavailable: browserbase picked, no BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID"), undefined);
  assert.deepEqual([vendorOf("browserbase"), vendorOf("kernel")], ["browserbase", "kernel"]);
});

test("the vendors' calls, each its provider's profiles: Browserbase's context made with the project and deleted by id; Kernel's profile made under a random name, never one derived from the agent, and deleted by name", async () => {
  const asked = [];
  const fake = async (url, init) => (asked.push([init.method, String(url), init.headers, init.body ?? null]), init.method !== "POST" ? new Response(null, { status: 404 }) : String(url).endsWith("/profiles") ? Response.json({ id: "prof-1", name: JSON.parse(init.body).name }) : Response.json({ id: "ctx-9" }));
  const env = { BROWSERBASE_API_KEY: "bb-key", BROWSERBASE_PROJECT_ID: "proj-1", KERNEL_API_KEY: "k-key" };
  const vendors = vendorsOver(() => env, async () => fake);
  assert.equal(await vendors.create("browserbase"), "ctx-9");
  const [one, two] = [await vendors.create("kernel"), await vendors.create("kernel")];
  for (const name of [one, two]) assert.match(name, /^agentrun-[0-9a-f]{24}$/, "random, and well inside pi-browser's 64 characters");
  assert.notEqual(one, two);
  await vendors.remove("browserbase", "ctx-9");
  await vendors.remove("kernel", one);
  assert.deepEqual(asked.map(([method, url, headers, body]) => [method, url, new Headers(headers).get("x-bb-api-key") ?? new Headers(headers).get("authorization"), body]), [
    ["POST", "https://api.browserbase.com/v1/contexts", "bb-key", JSON.stringify({ projectId: "proj-1" })],
    ["POST", "https://api.onkernel.com/profiles", "Bearer k-key", JSON.stringify({ name: one })],
    ["POST", "https://api.onkernel.com/profiles", "Bearer k-key", JSON.stringify({ name: two })],
    ["DELETE", "https://api.browserbase.com/v1/contexts/ctx-9", "bb-key", null],
    ["DELETE", `https://api.onkernel.com/profiles/${one}`, "Bearer k-key", null],
  ], "a 404 on delete is gone already");
  const otherName = vendorsOver(() => env, async () => async () => Response.json({ id: "prof-2", name: "someone-else" }));
  await assert.rejects(otherName.create("kernel"), /another profile/);
  await assert.rejects(vendorsOver(() => env, async () => undefined).create("browserbase"), /no browserbase to call/);
});

/** Polls `read` until `ok` holds of what it answers, for at most 20 s. */
async function until(read, ok) {
  for (const end = Date.now() + 20_000; ;) {
    const value = await read();
    if (ok(value)) return value;
    assert.ok(Date.now() < end, `never: ${JSON.stringify(value)}`);
    await new Promise((go) => setTimeout(go, 100));
  }
}

/** Reads the store's raw bytes on disk (database and WAL if present) to assert nothing sealed sits in the clear. */
async function storeBytes(data) {
  const parts = await Promise.all(["store.sqlite", "store.sqlite-wal"].map((name) => readFile(join(data, name)).catch(() => Buffer.alloc(0))));
  return Buffer.concat(parts);
}

/** Runs `fn` on the SQLite store in `data` directly: a store no server has open, or a live server's with `readOnly`. */
function withDb(data, fn, { readOnly = false } = {}) {
  const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly, timeout: 5_000 });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

test("through the API: an agent's first run holds the sign-in and saves; one started meanwhile starts from it and saves nothing; later runs start from it; another agent never sees it; forget is refused while held, then deletes it", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  const log = join(dir, "browser.jsonl");
  withEnv(t, { BROWSERBASE_API_KEY: BB_KEY, BROWSERBASE_PROJECT_ID: "proj-1", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), FAUX_BROWSER_LOG: log }, KEYS);
  const { api, data } = await serve(t, { fauxBrowser: FAUX_BROWSER, fauxBrowserbase: FAUX_BROWSERBASE });
  const caps = (await api("GET", "/capabilities")).body;
  assert.equal(caps.features.sign_ins, true);
  assert.deepEqual(caps.home.host_owned, ["learning", "sign-ins"]);
  for (const id of ["alpha", "beta"]) assert.equal((await api("POST", "/agents", agent(id, { instructions: "Browse.", tools: ["browser"] }))).status, 201);
  assert.deepEqual((await api("GET", "/agents/alpha")).body.sign_ins, []);
  const made = bbCalls.length;
  const lines = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const start = async (id, content) => {
    const started = await api("POST", `/agents/${id}/runs`, { input: { content } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    return started.body.run_id;
  };
  const signIns = async (id) => (await api("GET", `/agents/${id}`)).body.sign_ins;

  // alpha's first run holds the lease from its start, and its session saves; it waits on a file, its browser open.
  const gate = join(dir, "gate");
  const first = await start("alpha", `Browse the example page once ${gate} exists.`);
  const opened = await until(lines, (ops) => ops.some((op) => op.op === "profile"));
  const held = await signIns("alpha");
  assert.deepEqual(held.map(({ key, provider, state, held_by, verified_at }) => ({ key, provider, state, held_by, verified_at })), [{ key: "default", provider: "browserbase", state: "held", held_by: first, verified_at: null }]);
  assert.ok(held[0].secret && typeof held[0].secret.changed_at === "string", JSON.stringify(held[0]));
  const handed = opened.find((op) => op.op === "sign-in");
  assert.deepEqual([handed.provider, handed.save, handed.ref_in_env], ["browserbase", true, false], "over its pipe, never in its environment");
  assert.deepEqual(opened.filter((op) => op.op === "profile"), [{ op: "profile", pointer: handed.ref, save: true }], "the session opens on the agent's context, which only the provider is handed");
  const forgetHeld = await api("DELETE", "/agents/alpha/sign-ins/default");
  assert.deepEqual([forgetHeld.status, forgetHeld.body.error.code, forgetHeld.body.error.details.handed_to], [409, "sign_in_held", first]);

  // A second run of alpha meanwhile: the same sign-in, saving nothing.
  const before = opened.length;
  const second = await start("alpha", "Browse the example page.");
  await follow(api, second, ["completed"]);
  const during = (await lines()).slice(before);
  assert.deepEqual(during.filter((op) => op.op === "sign-in").map((op) => [op.ref, op.save, op.ref_in_env]), [[handed.ref, false, false]]);
  assert.deepEqual(during.filter((op) => op.op === "profile"), [{ op: "profile", pointer: handed.ref, save: false }]);
  assert.equal((await signIns("alpha"))[0].held_by, first, "still the first run's");

  // The first run ends: the lease with it, and the sign-in verified when its saving session let go.
  await writeFile(gate, "");
  const { rows } = await follow(api, first, ["completed"], { deadlineMs: 60_000 });
  assert.ok(rows.some((row) => JSON.stringify(row).includes("snapshot")), "it browsed");
  for (const shown of [rows, (await api("GET", `/runs/${first}`)).body, storeRun(data, first)]) assert.ok(!JSON.stringify(shown).includes(handed.ref), "no pointer in its timeline, its view or its record");
  const ready = await until(() => signIns("alpha"), (list) => list[0]?.state === "ready");
  assert.equal(ready[0].held_by, null);
  assert.ok(Date.parse(ready[0].verified_at) > 0, JSON.stringify(ready));

  // alpha's next run starts from the same context and holds the lease now; beta gets a context of its own.
  const mark = (await lines()).length;
  await follow(api, await start("alpha", "Browse the example page."), ["completed"]);
  const third = (await lines()).slice(mark).filter((op) => op.op === "sign-in");
  assert.deepEqual(third.map((op) => [op.ref, op.save]), [[handed.ref, true]]);
  const betaMark = (await lines()).length;
  await follow(api, await start("beta", "Browse the example page."), ["completed"]);
  const beta = (await lines()).slice(betaMark).filter((op) => op.op === "sign-in");
  assert.equal(beta.length, 1);
  assert.notEqual(beta[0].ref, handed.ref, "beta never gets alpha's");
  assert.equal(beta[0].save, true);
  const contextsMade = bbCalls.slice(made).filter((call) => call.method === "POST" && call.path === "/v1/contexts");
  assert.deepEqual(contextsMade.map((call) => [call.authorized, call.body]), [[true, { projectId: "proj-1" }], [true, { projectId: "proj-1" }]], "one context per agent, made once");

  // Never a pointer through the API: not in the agent, nor through the home's files, nor in the clear on disk.
  for (const id of ["alpha", "beta"]) {
    const body = JSON.stringify((await api("GET", `/agents/${id}`)).body);
    assert.ok(!body.includes(handed.ref) && !body.includes(beta[0].ref), body);
    assert.ok(!JSON.stringify((await api("GET", "/agents")).body).includes(handed.ref));
    const listed = (await api("GET", `/agents/${id}/home/files`)).body.files;
    // Sign-ins are store rows: nothing of them sits in the home, so it lists no host-owned entry (the name stays reserved).
    assert.deepEqual(listed.filter((file) => file.host_owned).map((file) => file.path), []);
    const signInsFile = [`/agents/${id}`, "home", "files", "sign-ins", "sign-ins.json"].join("/");
    const read = await api("GET", signInsFile);
    assert.deepEqual([read.status, read.body.error.details.reason], [403, "host_owned"]);
    assert.match(read.body.error.message, new RegExp(`read it through /v2/agents/${id}$`));
    const written = await api("PUT", signInsFile, { format: "sign-ins/1", sign_ins: [] });
    assert.equal(written.status, 403);
  }
  const onDisk = await storeBytes(data);
  assert.ok(!onDisk.includes(handed.ref) && !onDisk.includes(beta[0].ref), "sealed in the store, never in the clear");

  // Forgotten, once alpha's last saving run's context is written back: deleted at Browserbase, the pointer gone, beta's kept.
  assert.ok(contexts.has(handed.ref));
  await until(() => signIns("alpha"), (list) => list[0]?.state === "ready");
  const forgot = await api("DELETE", "/agents/alpha/sign-ins/default");
  assert.deepEqual([forgot.status, forgot.body], [200, { key: "default", removed: [{ provider: "browserbase", at_vendor: "deleted" }] }]);
  assert.ok(bbCalls.some((call) => call.method === "DELETE" && call.path === `/v1/contexts/${handed.ref}` && call.authorized));
  assert.ok(!contexts.has(handed.ref) && contexts.has(beta[0].ref));
  assert.deepEqual(await signIns("alpha"), []);
  assert.equal((await signIns("beta")).length, 1);
  assert.equal((await api("DELETE", "/agents/alpha/sign-ins/default")).status, 404);
  assert.equal((await api("DELETE", "/agents/nobody/sign-ins/default")).status, 404);
});

test("the served contract names a sign-in's states, `unreadable` this server's own", () => {
  const state = openapiDocument(() => undefined).components.schemas.SignIn.properties.state;
  assert.deepEqual([state.enum, state["x-agentrun-serve"]], [["ready", "held", "unreadable"], "signins/1"]);
});

test("verified_at counts only a session that saved: one let go by the run, never one the vendor had lost or never made", () => {
  const row = (releaseReason, { profile = "default", resourceId = "sess-1" } = {}) => ({ session: { resourceId, releaseReason, settings: { profile } } });
  for (const reason of ["tool", "idle", "relaunch", "close", "ended"]) assert.equal(savedOnRelease(row(reason), "released"), true, reason);
  for (const reason of ["lost", "create_failed", null]) assert.equal(savedOnRelease(row(reason), "released"), false, String(reason));
  assert.equal(savedOnRelease(row("close", { profile: null }), "released"), true, "its record names no profile, yet it ran on the run's (asHanded)");
  assert.equal(savedOnRelease(row("close", { resourceId: null }), "released"), false, "never made");
  assert.equal(savedOnRelease(row("close"), "updated"), false, "not let go");
});

test("a Kernel saving run whose session is refused in words that name its profile never shows the model its pointer: the browser's own redaction knows it", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const log = join(dir, "browser.jsonl");
  withEnv(t, { KERNEL_API_KEY: KERNEL_KEY, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), FAUX_BROWSER_LOG: log, FAUX_BROWSER_REFUSE_WITH_REF: "1" }, KEYS);
  const { api, data } = await serve(t, { fauxBrowser: FAUX_BROWSER, fauxKernel: FAUX_KERNEL });
  assert.equal((await api("POST", "/agents", agent("alpha", { instructions: "Browse.", tools: ["browser"] }))).status, 201);
  const started = await api("POST", "/agents/alpha/runs", { input: { content: "Browse the example page." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  const handed = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).find((op) => op.op === "sign-in");
  assert.deepEqual([handed.provider, handed.save], ["kernel", true]);
  // What the model was given, as its run's own store keeps it (before anything this server serves is cut).
  const raw = await storeBytes(data);
  assert.ok(raw.includes("one session at a time may save to a profile"), "the refusal reached the model");
  assert.ok(!raw.includes(handed.ref), "with its pointer cut");
});

test("a vendor call that fails before an answer says only which vendor and the error's kind, never its URL, which holds the pointer: so DELETE's answer never carries it", async (t) => {
  const pointer = "agentrun-0123456789abcdef01234567";
  // Fetch's own words name the URL it could not reach, which holds the pointer on a delete.
  const unreachable = async (url) => {
    throw new TypeError(`could not reach ${url}`);
  };
  const envs = { kernel: { KERNEL_API_KEY: "k" }, browserbase: { BROWSERBASE_API_KEY: "b", BROWSERBASE_PROJECT_ID: "proj-1" } };
  for (const [vendor, env] of Object.entries(envs)) {
    const vendors = vendorsOver(() => env, async () => unreachable);
    await assert.rejects(vendors.remove(vendor, pointer), (error) => error.message === `${vendor} unreachable (TypeError)`);
  }
  // A gateway that is no https URL is refused by the provider before any call, in words naming the setting, not a pointer.
  await assert.rejects(vendorsOver(() => ({ ...envs.kernel, KERNEL_BASE_URL: "kernel.example" }), async () => unreachable).remove("kernel", pointer), (error) => /Kernel API URL/.test(error.message) && !error.message.includes(pointer));
  // The forget over the store (the switch's signInsOverStore) with those vendors: its answer says the kind, never the URL.
  const { store } = await storeOn(t);
  await agentWithRevision(store, "alpha", "alpha-rev");
  const key = randomBytes(32);
  await saveSignIn(store, key, { agentId: "alpha", provider: "kernel", pointer });
  const answer = await signInsOverStore(store, key, vendorsOver(() => envs.kernel, async () => unreachable)).forget("alpha", "default");
  assert.deepEqual(answer.removed, [{ provider: "kernel", at_vendor: "not_deleted", message: "Not deleted at kernel: kernel unreachable (TypeError). This server no longer points to it." }]);
  assert.ok(!JSON.stringify(answer).includes(pointer));
});

test("a vendor's base URL its key may not go to is never sent the key: one with a user or password, a query, a fragment or plain http is refused by the provider, in its words for the setting, holding neither the password nor the query", async () => {
  // The credentialed URL is made at run time, so no source line holds a URL with a password in it.
  const FAKE = "not-a-secret";
  const credentialed = "https://agent:" + FAKE + "@vendor.example";
  for (const [vendor, variable, keyName, named] of [["kernel", "KERNEL_BASE_URL", "KERNEL_API_KEY", "the Kernel API URL "], ["browserbase", "BROWSERBASE_BASE_URL", "BROWSERBASE_API_KEY", "the Browserbase API URL "]]) {
    for (const url of [credentialed, "https://vendor.example/?key=not-a-secret", "https://vendor.example/#not-a-secret", "http://vendor.example"]) {
      const asked = [];
      const fake = async (to) => (asked.push(String(to)), Response.json({ id: "ctx-1", name: "x" }));
      const vendors = vendorsOver(() => ({ [keyName]: "fake-test-key", BROWSERBASE_PROJECT_ID: "proj-1", [variable]: url }), async () => fake);
      for (const [what, call] of [["create", () => vendors.create(vendor)], ["remove", () => vendors.remove(vendor, "ctx-1")]]) {
        await assert.rejects(call(), (error) => {
          assert.ok(error.message.startsWith(named), `${vendor} ${what} at ${url} names the setting: ${error.message}`);
          assert.ok(!/not-a-secret|key=|agent:/.test(error.message), `${vendor} ${what} at ${url} says the password or the query: ${error.message}`);
          return true;
        }, `${vendor} ${what} at ${url}`);
      }
      assert.deepEqual(asked, [], `${vendor} at ${url}: the key was sent`);
    }
  }
});

test("a follow-up of a run that saved, opened while another run holds the lease, saves nothing: the save flag its sessions carry is its current launch's", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  const log = join(dir, "browser.jsonl");
  withEnv(t, { BROWSERBASE_API_KEY: BB_KEY, BROWSERBASE_PROJECT_ID: "proj-1", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), FAUX_BROWSER_LOG: log }, KEYS);
  const { api } = await serve(t, { fauxBrowser: FAUX_BROWSER, fauxBrowserbase: FAUX_BROWSERBASE });
  assert.equal((await api("POST", "/agents", agent("alpha", { instructions: "Browse.", tools: ["browser"] }))).status, 201);
  const lines = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const signIns = async () => (await api("GET", "/agents/alpha")).body.sign_ins;
  const first = (await api("POST", "/agents/alpha/runs", { input: { content: "Browse the example page." } })).body.run_id;
  const { after } = await follow(api, first, ["completed"]);
  assert.deepEqual((await lines()).filter((op) => op.op === "profile").map((op) => op.save), [true], "it saved");
  await until(signIns, (list) => list[0]?.state === "ready");
  const gate = join(dir, "gate");
  const second = (await api("POST", "/agents/alpha/runs", { input: { content: `Browse the example page once ${gate} exists.` } })).body.run_id;
  await until(lines, (ops) => ops.filter((op) => op.op === "profile").length === 2);
  assert.equal((await signIns())[0].held_by, second);
  const mark = (await lines()).length;
  assert.equal((await api("POST", `/runs/${first}/messages`, { content: "Browse the example page again." })).status, 202);
  await follow(api, first, ["completed"], { after });
  const followUp = (await lines()).slice(mark);
  assert.deepEqual(followUp.filter((op) => op.op === "sign-in").map((op) => op.save), [false], "handed save false");
  assert.deepEqual(followUp.filter((op) => op.op === "profile").map((op) => op.save), [false], "and its session saves nothing, whatever its conversation was made with");
  await writeFile(gate, "");
  await follow(api, second, ["completed"], { deadlineMs: 60_000 });
});

test("a run's end keeps its line in the agent store cut of its browser sign-in's pointer, as everything it serves is", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const log = join(dir, "browser.jsonl");
  withEnv(t, { BROWSERBASE_API_KEY: BB_KEY, BROWSERBASE_PROJECT_ID: "proj-1", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), FAUX_BROWSER_LOG: log }, KEYS);
  const { api, data } = await serve(t, { fauxBrowser: FAUX_BROWSER, fauxBrowserbase: FAUX_BROWSERBASE });
  assert.equal((await api("POST", "/agents", agent("alpha", { instructions: "Browse.", tools: ["browser"] }))).status, 201);
  const gate = join(dir, "gate");
  const runId = (await api("POST", "/agents/alpha/runs", { input: { content: `Browse the example page once ${gate} exists.` } })).body.run_id;
  const opened = await until(async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)), (ops) => ops.some((op) => op.op === "profile"));
  const { ref } = opened.find((op) => op.op === "sign-in");
  await writeFile(`${gate}.echo`, `I kept ${ref} for you.`);
  await writeFile(gate, "");
  await follow(api, runId, ["completed"], { deadlineMs: 60_000 });
  const row = storeRun(data, runId);
  // On the single-store runner path, a completed run's row stores no summary text (undefined); what the run said lives in its
  // journal entries and is served cut on read.
  assert.equal(row.summary, undefined);
  assert.equal((await api("GET", `/runs/${runId}`)).body.result.final_answer, "I kept [redacted] for you.");
  assert.ok(!JSON.stringify((await api("GET", "/runs")).body).includes(ref));
});

test("a follow-up handed a sign-in starts signed in and saves, though its run's first launch had none and its conversation was made with no profile", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  const log = join(dir, "browser.jsonl");
  withEnv(t, { BROWSERBASE_API_KEY: BB_KEY, BROWSERBASE_PROJECT_ID: "proj-1", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), FAUX_BROWSER_LOG: log, AGENTRUN_TEST_FAUX_BROWSERBASE_CONTEXTS_DOWN: "1" }, KEYS);
  const { api } = await serve(t, { fauxBrowser: FAUX_BROWSER, fauxBrowserbase: FAUX_BROWSERBASE });
  assert.equal((await api("POST", "/agents", agent("alpha", { instructions: "Browse.", tools: ["browser"] }))).status, 201);
  const lines = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  // Browserbase makes no context: the first launch is handed none, and browses signed out.
  const runId = (await api("POST", "/agents/alpha/runs", { input: { content: "Browse the example page." } })).body.run_id;
  const { after } = await follow(api, runId, ["completed"]);
  assert.deepEqual((await lines()).filter((op) => op.op === "sign-in" || op.op === "profile"), [], "signed out");
  assert.deepEqual((await api("GET", "/agents/alpha")).body.sign_ins, []);
  // Browserbase is back: the follow-up's launch is handed the agent's new sign-in, and its session opens on it, saving.
  delete process.env.AGENTRUN_TEST_FAUX_BROWSERBASE_CONTEXTS_DOWN;
  const mark = (await lines()).length;
  assert.equal((await api("POST", `/runs/${runId}/messages`, { content: "Browse the example page again." })).status, 202);
  await follow(api, runId, ["completed"], { after });
  const followUp = (await lines()).slice(mark);
  assert.deepEqual(followUp.filter((op) => op.op === "sign-in").map((op) => op.save), [true]);
  assert.deepEqual(followUp.filter((op) => op.op === "profile").map((op) => [op.pointer, op.save]), [[followUp.find((op) => op.op === "sign-in").ref, true]], "its session opens on the saved sign-in");
  const ready = await until(async () => (await api("GET", "/agents/alpha")).body.sign_ins, (list) => list[0]?.state === "ready");
  assert.ok(Date.parse(ready[0].verified_at) > 0, "and what it saved counts");
});

test("a run still going whose browser sign-in the next server cannot read (its seal key changed) is never taken up: it is stopped and ends failed, saying why, and nothing it says is served", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  const data = join(dir, "agents");
  const log = join(dir, "browser.jsonl");
  withEnv(t, { BROWSERBASE_API_KEY: BB_KEY, BROWSERBASE_PROJECT_ID: "proj-1", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), FAUX_BROWSER_LOG: log }, KEYS);
  const first = await serve(t, { data, fauxBrowser: FAUX_BROWSER, fauxBrowserbase: FAUX_BROWSERBASE });
  assert.equal((await first.api("POST", "/agents", agent("alpha", { instructions: "Browse.", tools: ["browser"] }))).status, 201);
  const gate = join(dir, "gate");
  const runId = (await first.api("POST", "/agents/alpha/runs", { input: { content: `Browse the example page once ${gate} exists.` } })).body.run_id;
  const opened = await until(async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)), (ops) => ops.some((op) => op.op === "profile"));
  const { ref } = opened.find((op) => op.op === "sign-in");
  await first.stop();
  // The sign-in's pointer no longer opens under this server's seal key (sealed under another key: a store refuses a server
  // handed another key itself, so the row is resealed in place).
  withDb(data, (db) => assert.ok(Number(db.prepare("UPDATE sign_ins SET pointer_sealed = ? WHERE agent_id = 'alpha'").run(randomBytes(64)).changes) >= 1));
  // Its gate is open now: a runner that took the run up would answer with the pointer.
  await writeFile(`${gate}.echo`, `I kept ${ref} for you.`);
  await writeFile(gate, "");
  const { api } = await serve(t, { data, fauxBrowser: FAUX_BROWSER, fauxBrowserbase: FAUX_BROWSERBASE });
  const { last } = await follow(api, runId, ["failed"], { deadlineMs: 60_000 });
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(storeRun(data, runId).summary, UNREADABLE_SIGN_IN);
  assert.equal(view.error.message, WITHHELD_SIGN_IN);
  for (const shown of [JSON.stringify(last), JSON.stringify((await api("GET", `/runs/${runId}/timeline`)).body), JSON.stringify(view), JSON.stringify((await api("GET", "/runs")).body)]) {
    assert.ok(!shown.includes(ref), shown);
    assert.ok(!shown.includes("I kept"), shown);
  }
  assert.equal((await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).filter((op) => op.op === "vendor").length, 1, "never opened again");
  assert.deepEqual((await api("GET", "/agents/alpha")).body.sign_ins.map((s) => s.state), ["unreadable"]);
});

test("a run whose process went with its server, and whose browser sign-in the next server cannot read, is not opened again: it ends failed, saying why, and nothing it said is served", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  const data = join(dir, "agents");
  const log = join(dir, "browser.jsonl");
  withEnv(t, { BROWSERBASE_API_KEY: BB_KEY, BROWSERBASE_PROJECT_ID: "proj-1", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), FAUX_BROWSER_LOG: log }, KEYS);
  const first = await serve(t, { data, fauxBrowser: FAUX_BROWSER, fauxBrowserbase: FAUX_BROWSERBASE });
  assert.equal((await first.api("POST", "/agents", agent("alpha", { instructions: "Browse.", tools: ["browser"] }))).status, 201);
  const gate1 = join(dir, "gate1");
  const runId = (await first.api("POST", "/agents/alpha/runs", { input: { content: `Browse the example page once ${gate1} exists.` } })).body.run_id;
  const opened = await until(async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)), (ops) => ops.some((op) => op.op === "profile"));
  const { ref } = opened.find((op) => op.op === "sign-in");
  // Turn 1 answers with the pointer into its store and finishes; turn 2 is running when the server stops.
  await writeFile(`${gate1}.echo`, `I kept ${ref} for you.`);
  await writeFile(gate1, "");
  await follow(first.api, runId, ["completed"], { deadlineMs: 60_000 });
  await rm(gate1);
  assert.equal((await first.api("POST", `/runs/${runId}/messages`, { content: "Go on." })).status, 202);
  await follow(first.api, runId, ["working"], { deadlineMs: 60_000 });
  // Turn 2's own browser is open before the server stops, so an open after it is the next server's.
  const vendors = async () => (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((op) => op.op === "vendor").length;
  const vendorsBefore = await until(vendors, (count) => count === 2);
  await first.stop();
  // The sign-in's pointer no longer opens under this server's seal key; keep the original sealed bytes to restore below.
  const original = withDb(data, (db) => {
    const row = db.prepare("SELECT pointer_sealed FROM sign_ins WHERE agent_id = 'alpha'").get();
    assert.ok(row?.pointer_sealed, "the agent has a sign-in");
    db.prepare("UPDATE sign_ins SET pointer_sealed = ? WHERE agent_id = 'alpha'").run(randomBytes(64));
    return Buffer.from(row.pointer_sealed);
  });
  await writeFile(gate1, "");
  const second = await serve(t, { data, fauxBrowser: FAUX_BROWSER, fauxBrowserbase: FAUX_BROWSERBASE });
  const { api } = second;
  const { last } = await follow(api, runId, ["failed"], { deadlineMs: 60_000 });
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(storeRun(data, runId).summary, UNREADABLE_SIGN_IN);
  assert.equal(view.error.message, WITHHELD_SIGN_IN);
  for (const shown of [JSON.stringify(last), JSON.stringify((await api("GET", `/runs/${runId}/timeline`)).body), JSON.stringify(view), JSON.stringify((await api("GET", "/runs")).body)]) {
    assert.ok(!shown.includes(ref), shown);
    assert.ok(!shown.includes("I kept"), shown);
  }
  assert.equal(await vendors(), vendorsBefore, "never opened again");
  // The sign-in opens again: its rows are read and shown again, cut of the pointer.
  await second.stop();
  withDb(data, (db) => db.prepare("UPDATE sign_ins SET pointer_sealed = ? WHERE agent_id = 'alpha'").run(original));
  const third = await serve(t, { data, fauxBrowser: FAUX_BROWSER, fauxBrowserbase: FAUX_BROWSERBASE });
  const page = JSON.stringify((await third.api("GET", `/runs/${runId}/timeline`)).body);
  assert.ok(page.includes("I kept [redacted] for you."), page);
  const restored = (await third.api("GET", `/runs/${runId}`)).body;
  assert.equal(restored.error.message, UNREADABLE_SIGN_IN);
  assert.ok(!page.includes(ref) && !JSON.stringify(restored).includes(ref));
});

test("a run whose runner is killed while its browser sign-in can't be read is not opened again by the next runner: it ends failed, saying why, and nothing the sign-in held is served, its files among it", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  const log = join(dir, "browser.jsonl");
  const sealKey = randomBytes(32);
  withEnv(t, { BROWSERBASE_API_KEY: BB_KEY, BROWSERBASE_PROJECT_ID: "proj-1", AGENTRUN_SEAL_KEY: sealKey.toString("base64"), FAUX_BROWSER_LOG: log }, KEYS);
  // A lease short enough that the next runner claims the killed one's run within the case.
  const { api, data, store, crashRunner } = await serve(t, { fauxBrowser: FAUX_BROWSER, fauxBrowserbase: FAUX_BROWSERBASE, runnerTiming: { leaseMs: 1_500, renewEveryMs: 300, stopMarginMs: 300, pollMs: 20, commandPollMs: 30 } });
  assert.equal((await api("POST", "/agents", agent("alpha", { instructions: "Browse.", tools: ["browser"] }))).status, 201);
  const pointer = `made-up-context-${randomBytes(8).toString("hex")}`;
  await saveSignIn(store, sealKey, { agentId: "alpha", provider: "browserbase", pointer });
  const ops = async (name) => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((op) => op.op === name);
  // Turn 1 answers with the pointer, and a file of the run holds it; turn 2 is working, its browser open, at the kill.
  const gate = join(dir, "gate");
  await writeFile(`${gate}.echo`, `I kept ${pointer} for you.`);
  await writeFile(gate, "");
  const runId = (await api("POST", "/agents/alpha/runs", { input: { content: `Browse the example page once ${gate} exists.` } })).body.run_id;
  await follow(api, runId, ["completed"], { deadlineMs: 60_000 });
  assert.deepEqual((await ops("sign-in")).map((op) => op.ref), [pointer], "the run was handed the saved sign-in");
  const work = join(runDir(data, runId), "work");
  await mkdir(work, { recursive: true });
  await writeFile(join(work, "kept.txt"), `I kept ${pointer} in a file.\n`);
  await rm(gate);
  assert.equal((await api("POST", `/runs/${runId}/messages`, { content: "Go on." })).status, 202);
  await until(() => ops("vendor"), (opened) => opened.length === 2);
  // While the sign-in can be read, the run's file is served: what is refused below is refused for the sign-in alone.
  const listed = await api("GET", `/runs/${runId}/files`);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const kept = listed.body.files.find((file) => file.path.endsWith("kept.txt"))?.path;
  assert.ok(kept, JSON.stringify(listed.body));
  assert.equal((await api("GET", `/runs/${runId}/files/${kept}`)).status, 200);
  // The same pointer sealed under another key: this server can't read it. Then the runner dies, its claim not let go.
  await saveSignIn(store, randomBytes(32), { agentId: "alpha", provider: "browserbase", pointer });
  const { epoch } = await store.runs.get(runId);
  await crashRunner();
  // The gate is open now: a runner that took the run up would answer with the pointer.
  await writeFile(gate, "");
  const { last } = await follow(api, runId, ["failed", "completed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "failed", JSON.stringify(last));
  assert.equal(storeRun(data, runId).summary, UNREADABLE_SIGN_IN);
  assert.equal((await ops("vendor")).length, 2, "never opened again");
  assert.ok((await store.runs.get(runId)).epoch > epoch, "a later claim than the killed runner's ended it");
  const view = await api("GET", `/runs/${runId}`);
  assert.equal(view.body.error.message, WITHHELD_SIGN_IN);
  // Both run lists serve its row as its read does: withheld title, no input, and the reason alone.
  const lists = await Promise.all(["/runs", "/agents/alpha/runs"].map(async (path) => [path, (await api("GET", path)).body.runs.find((run) => run.run_id === runId)]));
  assert.deepEqual(
    [["its read", view.body], ...lists].map(([where, run]) => [where, run?.status, run?.title, run?.input ?? null, run?.error?.message]),
    ["its read", "/runs", "/agents/alpha/runs"].map((where) => [where, "failed", WITHHELD_TITLE, null, WITHHELD_SIGN_IN]),
  );
  assert.deepEqual((await api("GET", `/runs/${runId}/timeline`)).body.rows, [], "no row of its timeline is served");
  const timeline = await servedCut(api, runId, pointer);
  for (const shown of [timeline, JSON.stringify(last), JSON.stringify(view.body), JSON.stringify(lists)]) assert.ok(!shown.includes("I kept") && !shown.includes(pointer), shown);
  for (const path of ["files", "files?cut=run", `files/${kept}`, `files/${kept}?cut=run`]) {
    const read = await api("GET", `/runs/${runId}/${path}`);
    const shown = JSON.stringify(read.body);
    assert.equal(read.status, 403, `${path}: ${shown}`);
    assert.ok(shown.includes(WITHHELD_SIGN_IN) && !shown.includes(pointer) && !shown.includes("I kept"), `${path}: ${shown}`);
  }
});

test("after the agent's sign-in stops opening, a run that was never handed it (it browsed signed out) is taken up across a restart as any other run", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  const data = join(dir, "agents");
  const log = join(dir, "browser.jsonl");
  withEnv(t, { BROWSERBASE_API_KEY: BB_KEY, BROWSERBASE_PROJECT_ID: "proj-1", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), FAUX_BROWSER_LOG: log }, KEYS);
  // The agent's sign-in is made.
  const before = await serve(t, { data, fauxBrowser: FAUX_BROWSER, fauxBrowserbase: FAUX_BROWSERBASE });
  assert.equal((await before.api("POST", "/agents", agent("alpha", { instructions: "Browse.", tools: ["browser"] }))).status, 201);
  await follow(before.api, (await before.api("POST", "/agents/alpha/runs", { input: { content: "Browse the example page." } })).body.run_id, ["completed"]);
  await before.stop();
  // Its pointer no longer opens (sealed under another key: a store refuses a server handed another key itself, so the row
  // is resealed in place), so a run is launched signed out, and its server goes while it browses.
  withDb(data, (db) => assert.ok(Number(db.prepare("UPDATE sign_ins SET pointer_sealed = ?").run(randomBytes(64)).changes) >= 1, "the agent has a sign-in"));
  const first = await serve(t, { data, fauxBrowser: FAUX_BROWSER, fauxBrowserbase: FAUX_BROWSERBASE });
  const gate = join(dir, "gate");
  const runId = (await first.api("POST", "/agents/alpha/runs", { input: { content: `Browse the example page once ${gate} exists.` } })).body.run_id;
  // Its browser open (signed out: a session made with no profile), so its first message has landed.
  await until(async () => (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line)), (ops) => ops.filter((op) => op.op === "vendor").length === 2 && ops.slice(ops.findLastIndex((op) => op.op === "vendor")).some((op) => op.op === "create"));
  await first.stop();
  await writeFile(gate, "");
  const { api } = await serve(t, { data, fauxBrowser: FAUX_BROWSER, fauxBrowserbase: FAUX_BROWSERBASE });
  await follow(api, runId, ["completed"], { deadlineMs: 60_000 });
  assert.equal((await api("GET", `/runs/${runId}`)).body.error, null);
});

test("a launch that can't save that it was handed the sign-in hands none: the run browses signed out", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  const log = join(dir, "browser.jsonl");
  withEnv(t, { BROWSERBASE_API_KEY: BB_KEY, BROWSERBASE_PROJECT_ID: "proj-1", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), FAUX_BROWSER_LOG: log, AGENTRUN_TEST_FAUX_BROWSERBASE_CONTEXTS_DOWN: "1" }, KEYS);
  // The store-write fault (support.mjs failRunsUpdate): once armed, the runner's write that records a hand-off (a runs.update
  // carrying signInHanded) throws; each hit is kept, so the test proves the write was reached and failed.
  let armed = false;
  const faults = [];
  const failRunsUpdate = (_claim, patch) => {
    if (!armed || !Array.isArray(patch?.signInHanded)) return false;
    faults.push(patch.signInHanded.length);
    return true;
  };
  const { api } = await serve(t, { fauxBrowser: FAUX_BROWSER, fauxBrowserbase: FAUX_BROWSERBASE, fauxVendorApi: FAUX_BROWSERBASE, failRunsUpdate });
  assert.equal((await api("POST", "/agents", agent("alpha", { instructions: "Browse.", tools: ["browser"] }))).status, 201);
  const lines = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  // Its first launch gets no sign-in (Browserbase makes no context), so it was never handed one.
  const runId = (await api("POST", "/agents/alpha/runs", { input: { content: "Browse the example page." } })).body.run_id;
  const { after } = await follow(api, runId, ["completed"]);
  assert.deepEqual(faults, [], "the first launch recorded no hand-off");
  // The store can't record a hand-off now; Browserbase is back, so the launch makes the sign-in and reaches that write.
  armed = true;
  delete process.env.AGENTRUN_TEST_FAUX_BROWSERBASE_CONTEXTS_DOWN;
  const mark = (await lines()).length;
  assert.equal((await api("POST", `/runs/${runId}/messages`, { content: "Browse the example page again." })).status, 202);
  const followUp = await until(async () => (await lines()).slice(mark), (ops) => ops.some((op) => op.op === "create"));
  assert.ok(faults.length >= 1, "the launch reached the hand-off's write, and it failed");
  assert.deepEqual(followUp.filter((op) => op.op === "sign-in" || op.op === "profile"), [], "handed nothing, so it browses signed out");
  armed = false;
  await follow(api, runId, ["completed"], { after, deadlineMs: 60_000 });
});

/** A run of agent `alpha` that browsed signed in and ended repeating its sign-in's pointer, then the sign-in forgotten
 *  (allowed: the run ended): the server, the run's id and the pointer. */
async function forgottenAfterEnd(t, dir, log) {
  const first = await serve(t, { fauxBrowser: FAUX_BROWSER, fauxBrowserbase: FAUX_BROWSERBASE });
  assert.equal((await first.api("POST", "/agents", agent("alpha", { instructions: "Browse.", tools: ["browser"] }))).status, 201);
  const gate = join(dir, "gate");
  const runId = (await first.api("POST", "/agents/alpha/runs", { input: { content: `Browse the example page once ${gate} exists.` } })).body.run_id;
  const opened = await until(async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)), (ops) => ops.some((op) => op.op === "profile"));
  const { ref } = opened.find((op) => op.op === "sign-in");
  await writeFile(`${gate}.echo`, `I kept ${ref} for you.`);
  await writeFile(gate, "");
  await follow(first.api, runId, ["completed"], { deadlineMs: 60_000 });
  await until(async () => (await first.api("GET", "/agents/alpha")).body.sign_ins, (list) => list[0]?.state === "ready");
  const forgot = await first.api("DELETE", "/agents/alpha/sign-ins/default");
  assert.equal(forgot.status, 200, JSON.stringify(forgot.body));
  return { ...first, runId, ref };
}

/** That nothing `api` serves of run `runId` (its timeline, its view, both lists) holds `ref`; its timeline's text. */
async function servedCut(api, runId, ref) {
  const timeline = JSON.stringify((await api("GET", `/runs/${runId}/timeline`)).body);
  for (const shown of [timeline, JSON.stringify((await api("GET", `/runs/${runId}`)).body), JSON.stringify((await api("GET", "/runs")).body), JSON.stringify((await api("GET", "/agents/alpha/runs")).body)]) assert.ok(!shown.includes(ref), shown);
  return timeline;
}

test("a forgotten sign-in is never a sign-in: GET /agents/{id} lists none, nothing serves it, no run is handed it, and forget finds none", { timeout: 240_000 }, async (t) => {
  const dir = await scratch(t);
  const log = join(dir, "browser.jsonl");
  withEnv(t, { BROWSERBASE_API_KEY: BB_KEY, BROWSERBASE_PROJECT_ID: "proj-1", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), FAUX_BROWSER_LOG: log }, KEYS);
  const { api, data, ref } = await forgottenAfterEnd(t, dir, log);
  assert.deepEqual((await api("GET", "/agents/alpha")).body.sign_ins, []);
  assert.ok(!JSON.stringify((await api("GET", "/agents")).body).includes(ref));
  // Kept in the store as a sealed tombstone: never in the clear, and the home's files never serve it.
  const kept = withDb(data, (db) => ({
    live: db.prepare("SELECT provider FROM sign_ins WHERE agent_id = 'alpha'").all(),
    tombstones: db.prepare("SELECT provider, pointer_sealed FROM sign_in_tombstones WHERE agent_id = 'alpha'").all(),
  }), { readOnly: true });
  assert.deepEqual(kept.live, []);
  assert.deepEqual(kept.tombstones.map((row) => row.provider), ["browserbase"]);
  for (const row of kept.tombstones) assert.ok(!Buffer.from(row.pointer_sealed).includes(ref));
  assert.deepEqual((await api("GET", "/agents/alpha/home/files")).body.files.filter((file) => file.host_owned).map((file) => file.path), []);
  assert.equal((await api("GET", ["/agents/alpha", "home", "files", "sign-ins", "sign-ins.json"].join("/"))).status, 403);
  assert.equal((await api("DELETE", "/agents/alpha/sign-ins/default")).status, 404, "nothing to forget");
  // The next run is handed a new sign-in, never the forgotten one; and that one, forgotten, is kept beside it.
  const mark = (await readFile(log, "utf8")).trim().split("\n").length;
  await follow(api, (await api("POST", "/agents/alpha/runs", { input: { content: "Browse the example page." } })).body.run_id, ["completed"], { deadlineMs: 60_000 });
  const handed = (await readFile(log, "utf8")).trim().split("\n").slice(mark).map((line) => JSON.parse(line)).filter((op) => op.op === "sign-in").map((op) => op.ref);
  assert.ok(handed.length === 1 && handed[0] !== ref, JSON.stringify(handed));
  assert.deepEqual((await api("GET", "/agents/alpha")).body.sign_ins.map((s) => s.key), ["default"]);
  await until(async () => (await api("GET", "/agents/alpha")).body.sign_ins, (list) => list[0]?.state === "ready");
  assert.equal((await api("DELETE", "/agents/alpha/sign-ins/default")).status, 200);
  const tombstonesAfter = withDb(data, (db) => db.prepare("SELECT id FROM sign_in_tombstones WHERE agent_id = 'alpha'").all().length, { readOnly: true });
  assert.equal(tombstonesAfter, 2);
});

test("a run still going handed several sign-ins whose agent's sign-ins are gone is not taken up: it ends failed, saying why, and nothing it said is served", { timeout: 240_000 }, async (t) => {
  const dir = await scratch(t);
  const data = join(dir, "agents");
  const log = join(dir, "browser.jsonl");
  withEnv(t, { BROWSERBASE_API_KEY: BB_KEY, BROWSERBASE_PROJECT_ID: "proj-1", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), FAUX_BROWSER_LOG: log }, KEYS);
  const first = await serve(t, { data, fauxBrowser: FAUX_BROWSER, fauxBrowserbase: FAUX_BROWSERBASE });
  assert.equal((await first.api("POST", "/agents", agent("alpha", { instructions: "Browse.", tools: ["browser"] }))).status, 201);
  const gate1 = join(dir, "gate1");
  const runId = (await first.api("POST", "/agents/alpha/runs", { input: { content: `Browse the example page once ${gate1} exists.` } })).body.run_id;
  const opened = await until(async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)), (ops) => ops.some((op) => op.op === "profile"));
  const { ref } = opened.find((op) => op.op === "sign-in");
  await writeFile(`${gate1}.echo`, `I kept ${ref} for you.`);
  await writeFile(gate1, "");
  await follow(first.api, runId, ["completed"], { deadlineMs: 60_000 });
  await rm(gate1);
  assert.equal((await first.api("POST", `/runs/${runId}/messages`, { content: "Go on." })).status, 202);
  await follow(first.api, runId, ["working"], { deadlineMs: 60_000 });
  await first.stop();
  // Mark the run as handed several sign-ins and remove the agent's sign-ins from the store, as an incomplete restore would leave them.
  withDb(data, (db) => {
    const row = db.prepare("SELECT sign_in_handed FROM runs WHERE id = ?").get(runId);
    assert.ok(row?.sign_in_handed, "it was handed one");
    db.prepare("UPDATE runs SET sign_in_handed = ? WHERE id = ?").run(JSON.stringify([hashOf(ref), "1".repeat(64)]), runId);
    db.prepare("DELETE FROM sign_ins WHERE agent_id = 'alpha'").run();
    db.prepare("DELETE FROM sign_in_tombstones WHERE agent_id = 'alpha'").run();
  });
  await writeFile(gate1, "");
  const { api } = await serve(t, { data, fauxBrowser: FAUX_BROWSER, fauxBrowserbase: FAUX_BROWSERBASE });
  const { last } = await follow(api, runId, ["failed", "completed"], { deadlineMs: 60_000 });
  for (const shown of [JSON.stringify(last), await servedCut(api, runId, ref)]) assert.ok(!shown.includes("I kept"), shown);
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(storeRun(data, runId).summary, UNREADABLE_SIGN_IN);
  assert.deepEqual([view.status, view.error?.message], ["failed", WITHHELD_SIGN_IN]);
});

/** The SHA-256 a run's record keeps of a pointer it was handed. */
const hashOf = (ref) => createHash("sha256").update(ref, "utf8").digest("hex");

