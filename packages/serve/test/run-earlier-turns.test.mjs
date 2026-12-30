// What a run's host says of its earlier turns with a message (`cover`, `earlier_turns`), and a file read while a turn works.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { earlierRuns } from "../dist/earlier-run.js";
import { censusAfter, runCensus } from "../dist/run-census.js";
import { runCutValues } from "../dist/run-cut.js";
import { checkedFile } from "../dist/run-file-checked.js";
import { RUN_FILE_CUT_MAX } from "../dist/run-files.js";
import { keyEnded, keySum, sha256Of } from "../dist/run-keys-ended.js";
import { launchBody } from "../dist/run-launch.js";
import { openRunOnePassword } from "../dist/onepassword/run-token.js";
import { openRunKeys, openRunModelKey } from "../dist/runner/claim-secrets.js";
import { launchSecrets } from "../dist/runner/store-secrets.js";
import { openRunLaunch, openRunMcpAuth, sealHandedLaunch, sealRunLaunch } from "../dist/store/seal.js";
import { folderMarks, runFolderMounted } from "../dist/workspace/folder-mounted.js";
import { runFolder } from "../dist/workspace/paths.js";
import { serverRunWorkspace } from "../dist/workspace/server-run-workspace.js";
import { agent, serve, withEnv } from "./support.mjs";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

const long = (name) => `not-a-secret-${name}-0123456789`;
const ORIGIN = "https://mcp.example.test";
const BIG = "x".repeat(RUN_FILE_CUT_MAX + 1);
const header = (name, server = "files") => ({ mcp: { [server]: { headers: { Authorization: `Bearer ${long(name)}` }, origin: ORIGIN } } });

/** A run whose first turn was handed `first`; each later turn is worked and ended by hand. */
async function world(t, first) {
  const { store, dir, file } = await storeOn(t);
  await agentWithRevision(store);
  const sealKey = randomBytes(32);
  const options = { data: dir, sealKey, env: {}, log: () => {} };
  const census = runCensus(store, options);
  const seal = (handed) => handed && sealRunLaunch(sealKey, "r", handed);
  await store.settings.put("run-folder:r", { by: "computer" });
  await store.runs.create({ id: "r", agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Go." }, place: { mode: "runner" } }), sealed: seal(first) });
  const work = async (files) => {
    const claim = await store.claim("r", "by-hand", { leaseMs: 60_000 });
    for (const command of await store.commands("r", 0)) await store.take(claim, command.id);
    await mkdir(runFolder(dir, "agent-1", "r"), { recursive: true });
    for (const [path, text] of Object.entries(files)) await writeFile(join(runFolder(dir, "agent-1", "r"), path), text);
    /** Ends the turn; `resumed`: the files its end left are counted by another runner, from what was kept of the count. */
    return async ({ resumed = false } = {}) => {
      const watch = { files: 0, bytes: 0, capped: false };
      const made = await census("r", watch);
      await store.runs.update(claim, { state: "ended", ...(made ? { census: made } : {}) });
      const taken = resumed ? await census.resume("r", watch.keep) : undefined;
      for (let over = taken?.over ?? made, more = resumed ? taken.more : watch.more; more; ) {
        const next = await more(watch, 10_000);
        assert.equal(await store.runs.recensus("r", next.made.json, { ...over, follows: true }), "written");
        [over, more] = [next.made, next.more];
      }
    };
  };
  const again = async (handed, files) => {
    await store.runs.reopen("r", { kind: "steer", body: { text: "Go on." } }, { launchSealed: seal(handed) });
    return work(files);
  };
  const cutValues = (id) => runCutValues({ serverSecrets: () => [], sealKey }, store, id);
  const read = async (path) => {
    try {
      return Buffer.from(await (await checkedFile(store, "r", await serverRunWorkspace(store, "r", options), path, { sealKey, cutValues })).read(path)).toString().slice(0, 40);
    } catch (error) {
      return error.code;
    }
  };
  return { store, file, sealKey, work, again, read };
}

test("earlier turns, 1", async (t) => {
  const { work, again, read } = await world(t, { onepassword: long("token"), ...header("app") });
  await (await work({ "a.txt": "a" }))();
  // Both by their values alone: another server's name, and no scheme before it.
  await (await again({ cover: [long("token"), long("app")] }, { "b.txt": "b", "big.txt": BIG, "holds.txt": `h ${long("token")}`, "holds-big.txt": `${BIG}${long("app")}` }))();
  assert.deepEqual(await Promise.all(["a.txt", "b.txt", "big.txt", "holds.txt", "holds-big.txt"].map(read)), ["a", "b", BIG.slice(0, 40), "h [redacted]", "forbidden"]);
  // It was not handed them: a turn that brings neither waits for them still, and one that brings one waits for the other.
  await (await again({ cover: [long("app")] }, { "c.txt": "c" }))();
  await (await again(undefined, { "d.txt": "d" }))();
  for (const path of ["c.txt", "d.txt"]) assert.equal(await read(path), "forbidden", path);
  assert.equal(await read("b.txt"), "b");
  // One that brings both opens what waited, once it counted it.
  await (await again({ cover: [long("app"), long("token")] }, {}))();
  assert.deepEqual(await Promise.all(["c.txt", "d.txt"].map(read)), ["c", "d"]);
});

test("earlier turns, 2", async (t) => {
  const { work, again, read } = await world(t, { onepassword: long("token") });
  await (await work({ "a.txt": "a" }))();
  // While a turn works, a file it wrote opens where nothing before it is left to wait for.
  let end = await again({ cover: [long("token")] }, { "b.txt": "b", "big.txt": BIG, "holds.txt": `h ${long("token")}` });
  assert.deepEqual(await Promise.all(["a.txt", "b.txt", "big.txt", "holds.txt"].map(read)), ["a", "b", BIG.slice(0, 40), "h [redacted]"]);
  await end();
  end = await again(undefined, { "c.txt": "c", "big-c.txt": `${BIG}c` });
  for (const path of ["c.txt", "big-c.txt"]) assert.equal(await read(path), "unavailable", path);
  assert.equal(await read("b.txt"), "b");
  await end();
  for (const path of ["c.txt", "big-c.txt"]) assert.equal(await read(path), "forbidden", path);
});

test("earlier turns, 3", async (t) => {
  const { store, file, work, again, read } = await world(t, header("app"));
  await (await work({ "a.txt": "a" }))();
  const db = await raw(file);
  t.after(() => db.close());
  const { held: _held, waits: _waits, soon: _soon, ...without } = JSON.parse((await store.runs.launchWithCensus("r")).census);
  await db.run("UPDATE run_launch SET census = ? WHERE run_id = ?", JSON.stringify(without), "r");
  await (await again(header("next"), { "b.txt": "b" }))();
  assert.equal(await read("b.txt"), "forbidden");
  await (await again({ ...header("last"), earlierGone: true }, { "c.txt": "c", "holds.txt": `h ${long("last")}` }))();
  assert.equal(await read("a.txt"), "a");
  // What the turn between was handed is known, and is waited for as ever.
  assert.equal(await read("c.txt"), "unavailable");
  await (await again({ cover: [long("next"), long("last")], earlierGone: true }, {}))();
  assert.deepEqual(await Promise.all(["b.txt", "c.txt", "holds.txt"].map(read)), ["b", "c", "h [redacted]"]);
});

test("earlier turns, 4", { timeout: 120_000 }, async (t) => {
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_SEAL_KEY: sealKey.toString("base64") }, []);
  const { api, store } = await serve(t, { runner: false });
  const { features } = (await api("GET", "/capabilities")).body;
  for (const name of ["earlier_turns_header", "cover_values", "earlier_turns", "same_conversation"]) assert.equal(features[name], true, name);
  assert.equal((await api("POST", "/agents", agent("one"))).status, 201);
  const id = (await api("POST", "/agents/one/runs", { input: { content: "Go." } })).body.run_id;
  const say = (body, headers = {}) => api("POST", `/runs/${id}/messages`, { content: "Go on.", ...body }, headers);
  const entry = { onepassword_token: long("token"), mcp_auth: { "account-1": { headers: { Authorization: `Bearer ${long("app")}` } } } };
  for (const [body, field] of [[{ cover: entry }, "cover"], [{ cover: Array(17).fill(entry) }, "cover"], [{ cover: [{ ...entry, model_key: long("model") }] }, "cover[0].model_key"], [{ cover: [entry, "no"] }, "cover[1]"], [{ earlier_turns: "all" }, "earlier_turns"]]) {
    const refused = await say(body);
    assert.deepEqual([refused.status, refused.body.error?.fields?.[0]?.field], [422, field], JSON.stringify(refused.body));
    for (const name of ["token", "app", "model"]) assert.ok(!JSON.stringify(refused.body).includes(long(name)));
  }
  const alone = await api("POST", "/agents/one/runs", { input: { content: "Go." }, same_conversation: true });
  assert.deepEqual([alone.status, alone.body.error?.fields?.[0]?.field], [422, "same_conversation"], JSON.stringify(alone.body));
  assert.equal((await say({ cover: [] }, { "idempotency-key": "earlier-0" })).status, 202);
  // A repeat under one key is one message, whatever it brings.
  const key = { "idempotency-key": "earlier-1" };
  const first = await say({ cover: [entry], earlier_turns: "none_valid" }, key);
  assert.equal(first.status, 202, JSON.stringify(first.body));
  assert.equal((await say({ cover: [{ onepassword_token: long("other") }] }, key)).body.message_id, first.body.message_id);
  assert.deepEqual(openRunLaunch(sealKey, id, (await store.runs.launch(id)).sealed), { cover: [long("token"), `Bearer ${long("app")}`], earlierGone: true });
  // A later message in the same turn leaves it, whether it hands the run something or not.
  assert.equal((await say({})).status, 202);
  assert.equal((await say({ onepassword_token: long("mine"), cover: [{ onepassword_token: long("third") }] })).status, 202);
  assert.deepEqual(openRunLaunch(sealKey, id, (await store.runs.launch(id)).sealed), { onepassword: long("mine"), cover: [long("token"), `Bearer ${long("app")}`, long("third")], earlierGone: true });
  assert.ok(!(JSON.stringify([(await store.runs.launch(id)).body, (await api("GET", `/runs/${id}`)).body, first.body])).includes(long("token")));
});

test("earlier turns, 5", async (t) => {
  const key = (name) => ({ model: { key: long(name), origin: ORIGIN } });
  const { store, sealKey, work, again, read } = await world(t, key("one"));
  await (await work({ "a.txt": "a" }))();
  await (await again(key("two"), { "b.txt": "b", "big.txt": BIG }))({ resumed: true });
  for (const path of ["b.txt", "big.txt"]) assert.equal(await read(path), "unavailable", path);
  await keyEnded(store, "r", [keySum(sealKey, "r", sha256Of(long("one")))]);
  assert.deepEqual(await Promise.all(["a.txt", "b.txt", "big.txt"].map(read)), ["a", "b", BIG.slice(0, 40)]);
});

test("earlier turns, 11", async (t) => {
  const { work, again, read } = await world(t, { onepassword: long("token") });
  const other = `y${BIG}`;
  await (await work({ "big.txt": BIG, "b.txt": "b" }))();
  // Changed by the turn that works: large or small, as one it wrote.
  let end = await again({ cover: [long("token")] }, { "big.txt": other, "b.txt": "b2" });
  assert.deepEqual(await Promise.all(["big.txt", "b.txt"].map(read)), [other.slice(0, 40), "b2"]);
  await end();
  end = await again(undefined, { "big.txt": `z${BIG}`, "b.txt": "b3" });
  assert.deepEqual(await Promise.all(["big.txt", "b.txt"].map(read)), ["unavailable", "unavailable"]);
  await end();
  assert.deepEqual(await Promise.all(["big.txt", "b.txt"].map(read)), ["forbidden", "forbidden"]);
});

test("earlier turns, 10", async (t) => {
  const key = (name) => ({ model: { key: long(name), origin: ORIGIN } });
  const { store, sealKey, work, again, read } = await world(t, { onepassword: long("one") });
  await (await work({ "a.txt": "a" }))();
  // Written by the second turn, and waits for the first's; the second's own sits in it.
  await (await again(key("two"), { "b.txt": `b ${long("two")}`, "big.txt": `${BIG}${long("two")}`, "c.txt": "c", "big-c.txt": BIG }))();
  await keyEnded(store, "r", [keySum(sealKey, "r", sha256Of(long("two")))]);
  // The third names the first's, so nothing is open; what the second's end cut is not sent while it works.
  const end = await again({ cover: [long("one")] }, {});
  assert.deepEqual(await Promise.all(["b.txt", "big.txt", "c.txt", "big-c.txt"].map(read)), ["unavailable", "unavailable", "c", BIG.slice(0, 40)]);
  await end();
  assert.deepEqual(await Promise.all(["b.txt", "big.txt", "c.txt"].map(read)), ["b [redacted]", "forbidden", "c"]);
});

test("earlier turns, 6", async (t) => {
  const { store, sealKey, work } = await world(t, header("app"));
  await (await work({ "a.txt": "a" }))();
  const earlier = earlierRuns({ store, sealKey, outOfScope: async () => false });
  const named = (sameConversation) => earlier.named("agent-1", "r", { sameConversation });
  assert.equal((await named(true)).before, undefined);
  for (const mark of [{ by: "computer", before: true }, { by: "exec", before: true }]) {
    await store.settings.put("run-folder:r", mark);
    assert.equal((await named(true)).before, true);
    assert.equal((await named(false)).before, undefined);
  }
  // The run that goes on is read as the one it goes on from, whichever mounts it; another one is not.
  for (const [id, goesOn, by] of [["n1", true, "computer"], ["n2", true, "exec"], ["n3", false, "computer"]]) {
    const marks = folderMarks(store.settings, id, 1, Date.now, undefined, goesOn);
    await marks.opened();
    await marks[by]();
    assert.equal(await runFolderMounted(store, id), goesOn ? "continued" : true, id);
  }
});

test("earlier turns, 7", async (t) => {
  const { file, work, again, read } = await world(t, { onepassword: long("token") });
  await (await work({ "a.txt": "a" }))();
  const db = await raw(file);
  t.after(() => db.close());
  // The runner is lost in the turn: the claim that ends it counts with what the message brought.
  await again({ cover: [long("token")] }, { "b.txt": "b" });
  await db.run("UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = ?", "r");
  await (await work({ "c.txt": "c", "holds.txt": `h ${long("token")}` }))();
  assert.deepEqual(await Promise.all(["b.txt", "c.txt", "holds.txt"].map(read)), ["b", "c", "h [redacted]"]);
});

test("earlier turns, 8", async (t) => {
  // What `cover` holds is cut from what the run writes, and handed to nothing the run works with.
  const { store, sealKey } = await world(t, { cover: [long("token"), `Bearer ${long("app")}`] });
  const deps = { store, runs: store.runs, sealKey, env: {} };
  assert.equal(await openRunOnePassword(deps, "r"), undefined);
  assert.equal(await openRunKeys(deps, "r"), undefined);
  assert.equal(await openRunModelKey(deps, "r"), undefined);
  const { sealed } = await store.runs.launch("r");
  assert.deepEqual(openRunMcpAuth(sealKey, "r", sealed), {});
  assert.equal(sealHandedLaunch(sealKey, "r", sealed, "child", true), undefined);
  assert.deepEqual(launchSecrets(JSON.stringify(openRunLaunch(sealKey, "r", sealed))).sort(), [long("app"), long("token"), long("token"), `Bearer ${long("app")}`].sort());
});

test("earlier turns, 9", () => {
  // The entry that stands for all a full list had no room for goes with the word that none of it is valid; a named one stays.
  const file = { mac: "m", cut: [] };
  const prior = JSON.stringify({ v: 1, files: {}, held: { rest: { field: "?" }, named: { field: "keys.A", sum: "s" } } });
  const next = { v: 1, files: { "a.txt": file } };
  const turn = { held: [], ended: new Set() };
  const waitsFor = (more) => (censusAfter(prior, next, { ...turn, ...more }).waits ?? []).flatMap((one) => one.for).sort();
  assert.deepEqual(waitsFor({}), ["named", "rest"]);
  assert.deepEqual(waitsFor({ earlierGone: true }), ["named"]);
  assert.deepEqual(waitsFor({ earlierGone: true, cover: new Set(["s"]) }), []);
});
