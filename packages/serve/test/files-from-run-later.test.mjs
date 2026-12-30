// The later files of a run started with an earlier run's files (files_from_run).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { earlierRuns } from "../dist/earlier-run.js";
import { endedFor, newTally, runCensus } from "../dist/run-census.js";
import { runCutValues } from "../dist/run-cut.js";
import { checkedFile } from "../dist/run-file-checked.js";
import { COMPARED_MAX, KEYS_ENDED_MAX, keyEnded, keySum, mayCompare, sha256Of } from "../dist/run-keys-ended.js";
import { launchBody } from "../dist/run-launch.js";
import { RUN_FILE_CUT_MAX } from "../dist/run-files.js";
import { runLaunchSecrets } from "../dist/routes/run-launch-secrets.js";
import { openRunLaunch, sealRunLaunch } from "../dist/store/seal.js";
import { runFolder } from "../dist/workspace/paths.js";
import { serverRunWorkspace } from "../dist/workspace/server-run-workspace.js";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const long = (name) => `not-a-secret-${name}-0123456789`;
const SAID = "Zq7Kx9Lm2Np4Rt6V";
const SAID_TOO = "Hb3Wd8Yc5Jf1Gs9T";
const ORIGIN = "https://mcp.example.test";
const keyed = (name, more = {}) => ({ model: { key: long(name), origin: ORIGIN }, ...more });
const CHECKING = "unavailable";
const WITHHELD = "forbidden";

/** Runs of one agent, each ended by hand with the census its runner makes; a run `from` another starts with its files. */
async function world(t) {
  const { store, dir } = await storeOn(t);
  await agentWithRevision(store);
  const sealKey = randomBytes(32);
  const options = { data: dir, sealKey, env: {}, log: () => {} };
  const census = runCensus(store, options);
  const earlier = earlierRuns({ store, sealKey, outOfScope: async () => false });
  const folder = (id) => runFolder(dir, "agent-1", id);
  const write = async (id, files) => {
    await mkdir(folder(id), { recursive: true });
    for (const [path, text] of Object.entries(files)) await writeFile(join(folder(id), path), text);
  };
  const all = {};
  const end = async (id, files) => {
    await (await working(id, files))(await census(id));
  };
  /** Run `id` claimed, with `files` written; the answer ends it with a census. */
  const working = async (id, files) => {
    const claim = await store.claim(id, "by-hand", { leaseMs: 60_000 });
    Object.assign(all[id], files);
    await write(id, all[id]);
    for (const command of await store.commands(id, 0)) await store.take(claim, command.id);
    return (made) => store.runs.update(claim, { state: "ended", ...(made ? { census: made } : {}) });
  };
  /** Run `id`, handed `handed`, begun with run `from`'s files. */
  const begin = async (id, handed, { from, content = "Go on." } = {}) => {
    const sealed = sealRunLaunch(sealKey, id, handed);
    const taken = from && { run: from, epoch: (await store.runs.get(from)).epoch };
    const carried = taken ? await earlier.carried(id, taken, sealed) : {};
    await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content }, place: { mode: "runner" }, ...(taken ? { filesFromRun: taken } : {}) }), sealed, ...carried });
    all[id] = { ...(from ? all[from] : {}) };
  };
  /** The same, and it writes `files` and ends. */
  const run = async (id, handed, files, more) => {
    await begin(id, handed, more);
    await end(id, files);
  };
  /** Another turn of run `id`. */
  const again = async (id, launchSealed, files) => {
    await store.runs.reopen(id, { kind: "steer", body: { text: "Go on." } }, { launchSealed });
    await end(id, files);
  };
  const cutValues = (id) => runCutValues({ serverSecrets: () => [], sealKey }, store, id);
  /** File `path` of run `id` as it is sent, or why it isn't. */
  const read = async (id, path) => {
    try {
      return Buffer.from(await (await checkedFile(store, id, await serverRunWorkspace(store, id, options), path, { sealKey, cutValues })).read(path)).toString();
    } catch (error) {
      return error.code;
    }
  };
  const gone = (id, ...values) => keyEnded(store, id, values.map((value) => keySum(sealKey, id, sha256Of(value))));
  const text = async (id) => (await store.runs.launchWithCensus(id)).census;
  const remove = async (id) => {
    await store.runs.purge(id);
    await store.settings.remove(`run-keys-ended:${id}`);
    await rm(folder(id), { recursive: true, force: true });
  };
  return { store, sealKey, options, census, write, earlier, begin, working, run, again, read, gone, text, remove };
}

test("files from an earlier run, later turns, 1", async (t) => {
  const { sealKey, run, read, gone, text } = await world(t);
  await run("r1", keyed("one"), { "a.txt": `a ${long("one")}`, "plain.txt": "plain" });
  await run("r2", keyed("two"), { "b.txt": `b ${long("two")}`, "plain.txt": "plain, changed" }, { from: "r1" });
  assert.equal(await read("r2", "a.txt"), "a [redacted]");
  for (const path of ["b.txt", "plain.txt"]) assert.equal(await read("r2", path), CHECKING, path);
  await run("r3", keyed("three"), { "c.txt": "c" }, { from: "r2" });
  assert.equal(await read("r3", "a.txt"), "a [redacted]");
  for (const path of ["b.txt", "c.txt"]) assert.equal(await read("r3", path), CHECKING, path);
  await gone("r2", long("one"));
  assert.equal(await read("r2", "b.txt"), CHECKING);
  await gone("r1", long("one"));
  assert.equal(await read("r2", "b.txt"), "b [redacted]");
  assert.equal(await read("r2", "plain.txt"), "plain, changed");
  assert.equal(await read("r3", "b.txt"), "b [redacted]");
  assert.equal(await read("r3", "c.txt"), CHECKING);
  await gone("r2", long("two"));
  assert.equal(await read("r3", "c.txt"), "c");
  for (const [id, others] of [["r2", ["r1"]], ["r3", ["r1", "r2"]]]) {
    const census = await text(id);
    for (const other of others) for (const value of ["one", "two", "three"].map(long)) for (const by of [other, id]) {
      const sum = keySum(sealKey, by, sha256Of(value));
      assert.equal(census.includes(sum), by === id && value === long(id === "r2" ? "two" : "three"), `${id} ${by}`);
    }
  }
});

test("files from an earlier run, later turns, 2", async (t) => {
  const { store, run, read, gone, text } = await world(t);
  await run("r1", keyed("one"), { "a.txt": "a" });
  const { held, ...old } = JSON.parse(await text("r1"));
  assert.ok(held);
  old.files = {};
  assert.equal(await store.runs.recensus("r1", JSON.stringify(old), { json: await text("r1") }), "written");
  await run("r2", keyed("two"), { "b.txt": "b" }, { from: "r1" });
  await gone("r1", long("one"));
  for (const path of ["a.txt", "b.txt"]) assert.equal(await read("r2", path), WITHHELD, path);
});

test("files from an earlier run, later turns, 3", async (t) => {
  const { run, read, gone, remove } = await world(t);
  await run("r1", keyed("one"), { "a.txt": `a ${long("one")}` });
  await run("r2", keyed("two"), { "b.txt": "b" }, { from: "r1" });
  await run("r3", keyed("three"), { "c.txt": "c" }, { from: "r2" });
  await gone("r1", long("one"));
  await gone("r2", long("two"));
  assert.equal(await read("r3", "c.txt"), "c");
  await remove("r1");
  await gone("r1", long("one"));
  for (const [id, path] of [["r2", "b.txt"], ["r3", "b.txt"], ["r3", "c.txt"]]) assert.ok([CHECKING, WITHHELD].includes(await read(id, path)), `${id} ${path}`);
  assert.equal(await read("r3", "a.txt"), "a [redacted]");
  await run("r4", keyed("four"), { "d.txt": "d" }, { from: "r3" });
  await gone("r3", long("three"));
  assert.notEqual(await read("r4", "d.txt"), "d");
});

const person = (name, model) => keyed(model, { onepassword: long(name) });

test("files from an earlier run, later turns, 4", async (t) => {
  const { sealKey, run, again, read, gone } = await world(t);
  await run("r1", person("mine", "one"), { "a.txt": `a ${long("mine")}` });
  await gone("r1", long("one"));
  await run("r2", person("mine", "two"), { "b.txt": `b ${long("mine")}` }, { from: "r1" });
  assert.equal(await read("r2", "b.txt"), "b [redacted]");
  await run("r3", person("theirs", "three"), { "c.txt": "c" }, { from: "r1" });
  assert.equal(await read("r3", "c.txt"), WITHHELD);
  await again("r3", sealRunLaunch(sealKey, "r3", { onepassword: long("mine") }), { "c.txt": "c, again" });
  await gone("r3", long("three"));
  assert.equal(await read("r3", "c.txt"), WITHHELD);
  await again("r1", sealRunLaunch(sealKey, "r1", { onepassword: long("mine") }), { "d.txt": `d ${long("mine")}` });
  assert.equal(await read("r1", "d.txt"), "d [redacted]");
  await run("r4", person("mine", "four"), { "e.txt": `e ${long("mine")}` }, { from: "r1" });
  assert.equal(await read("r4", "e.txt"), "e [redacted]");
});

test("files from an earlier run, later turns, 5", async (t) => {
  const { store, sealKey, run, again, read, gone } = await world(t);
  const keys = (name) => ({ keys: { TOOL_KEY: long(name) } });
  await run("r1", keys("mine"), { "a.txt": "a" });
  await run("r2", keys("theirs"), { "b.txt": "b" }, { from: "r1" });
  await gone("r2", long("theirs"));
  await again("r2", sealRunLaunch(sealKey, "r2", keys("mine")), { "c.txt": "c" });
  for (const path of ["b.txt", "c.txt"]) assert.equal(await read("r2", path), CHECKING, path);
  await gone("r1", long("mine"));
  for (const path of ["b.txt", "c.txt"]) assert.equal(await read("r2", path), path[0], path);
  await run("s1", person("mine", "s1"), { "a.txt": "a" });
  await gone("s1", long("s1"));
  await run("s2", person("mine", "s2"), { "b.txt": "b" }, { from: "s1" });
  assert.equal(await read("s2", "b.txt"), "b");
  await run("s3", person("other", "s3"), { "b.txt": "b" }, { from: "s1" });
  const { compared } = await store.settings.get("run-keys-ended:s1");
  await again("s3", sealRunLaunch(sealKey, "s3", { onepassword: long("mine") }), { "c.txt": "c" });
  await again("s3", sealRunLaunch(sealKey, "s3", { onepassword: long("third") }), { "d.txt": "d" });
  for (const path of ["b.txt", "c.txt", "d.txt"]) assert.equal(await read("s3", path), WITHHELD, path);
  assert.deepEqual((await store.settings.get("run-keys-ended:s1")).compared, compared);
  await run("o1", person("mine", "o1"), { "a.txt": "a" });
  await gone("o1", long("o1"));
  for (const [name, path] of [["mine", "b.txt"], ["other", "c.txt"], ["mine", "d.txt"]]) await again("o1", sealRunLaunch(sealKey, "o1", { onepassword: long(name) }), { [path]: path[0] });
  assert.equal(await read("o1", "b.txt"), "b");
  for (const path of ["c.txt", "d.txt"]) assert.equal(await read("o1", path), WITHHELD, path);
});

test("files from an earlier run, later turns, 6", async (t) => {
  const { store, sealKey, run, again, read, gone } = await world(t);
  await run("r1", person("mine", "one"), { "a.txt": "a" });
  await gone("r1", long("one"));
  const sums = (...names) => names.map((name) => keySum(sealKey, "r1", sha256Of(long(name))));
  const compared = async () => (await store.settings.get("run-keys-ended:r1")).compared;
  await run("m1", person("mine", "m1"), { "b.txt": "b" }, { from: "r1" });
  assert.equal(await read("m1", "b.txt"), "b");
  const others = Array.from({ length: COMPARED_MAX }, (_, at) => `other${at}`);
  for (const [at, name] of [others[0], ...others].entries()) await run(`o${at}`, person(name, `o${at}`), { "b.txt": "b" }, { from: "r1" });
  const full = { [sums("mine")[0]]: sums("mine", ...others.slice(0, -1)) };
  assert.deepEqual(await compared(), full);
  await again("r1", sealRunLaunch(sealKey, "r1", { onepassword: long("mine") }), { "c.txt": "c" });
  assert.equal(await read("r1", "c.txt"), "c");
  await run("m2", person("mine", "m2"), { "b.txt": "b" }, { from: "r1" });
  assert.equal(await read("m2", "b.txt"), "b");
  assert.deepEqual(await compared(), full);
  await run("s1", person("mine", "s1"), { "a.txt": "a" });
  await gone("s1", long("s1"));
  for (const [at, name] of others.entries()) await run(`p${at}`, person(name, `p${at}`), {}, { from: "s1" });
  await run("m3", person("mine", "m3"), { "b.txt": "b" }, { from: "s1" });
  assert.equal(await read("m3", "b.txt"), WITHHELD);
});

test("files from an earlier run, later turns, 7", async (t) => {
  const { store, sealKey, options, begin, working, run, read, gone } = await world(t);
  await run("r1", person("mine", "one"), { "a.txt": "a" });
  await gone("r1", long("one"));
  const ids = Array.from({ length: 20 }, (_, at) => `t${at}`);
  const ends = {};
  for (const id of ids) {
    await begin(id, person(id === "t19" ? "mine" : id, id), { from: "r1" });
    ends[id] = await working(id, { "b.txt": "b" });
  }
  let reads = 0;
  let allRead;
  const together = new Promise((resolve) => { allRead = resolve; });
  const written = [];
  const settings = (id, others) => new Proxy(store.settings, {
    get: (target, name) => {
      if (name === "get") return async (key) => {
        const row = await target.get(key);
        if (key === "run-keys-ended:r1" && ++reads >= ids.length) allRead();
        if (key === "run-keys-ended:r1") await together;
        return row;
      };
      if (name === "replaceIf") return async (...args) => {
        if (id === "t19") await Promise.all(others);
        return target.replaceIf(...args);
      };
      const own = target[name];
      return typeof own === "function" ? own.bind(target) : own;
    },
  });
  const over = (id) => new Proxy(store, { get: (target, name) => (name === "settings" ? settings(id, written) : typeof target[name] === "function" ? target[name].bind(target) : target[name]) });
  for (const id of ids) written.push(id === "t19" ? undefined : runCensus(over(id), options)(id));
  const last = runCensus(over("t19"), options)("t19");
  const made = [...await Promise.all(written), await last];
  for (const [at, id] of ids.entries()) await ends[id](at === ids.length - 1 ? made.at(-1) : made[at]);
  const [list] = Object.values((await store.settings.get("run-keys-ended:r1")).compared);
  assert.equal(list.length, COMPARED_MAX);
  assert.ok(!list.includes(keySum(sealKey, "r1", sha256Of(long("mine")))));
  for (const id of ids) assert.equal(await read(id, "b.txt"), WITHHELD, id);
});

test("files from an earlier run, later turns, 8", async (t) => {
  const { store, run } = await world(t);
  await run("r1", person("mine", "one"), { "a.txt": "a" });
  assert.deepEqual(await mayCompare(store, "r1", [["ours", "sum"]]), { ours: ["sum"] });
  await store.runs.purge("r1");
  assert.equal(await mayCompare(store, "r1", [["ours", "sum"]]), undefined);
  assert.equal(await store.settings.get("run-keys-ended:r1") ?? undefined, undefined);
  const down = { runs: store.runs, settings: { get: async () => ({ sums: [] }), putIfAbsent: async () => ({ sums: [] }), replaceIf: async () => { throw new Error("down"); } } };
  await assert.rejects(mayCompare(down, "r1", [["ours", "sum"]]), /down/);
});

test("files from an earlier run, later turns, 9", async (t) => {
  const { run, again, read, gone } = await world(t);
  const app = { mcp: { crm: { composio: { composio_user_id: long("user"), connected_account_id: long("account") }, origin: ORIGIN } } };
  for (const [first, kept] of [["a", { onepassword: long("mine") }], ["m", app]]) {
    const [a, b, c] = [1, 2, 3].map((at) => `${first}${at}`);
    await run(a, keyed("one", kept), { "a.txt": "a", "b.txt": "b" });
    await again(a, null, { "b.txt": `b ${long("one")}` });
    assert.equal(await read(a, "b.txt"), WITHHELD);
    await run(b, {}, {}, { from: a });
    await run(c, {}, {}, { from: b });
    await gone(a, long("one"), long("mine"), long("user"), long("account"));
    for (const id of [b, c]) assert.deepEqual([await read(id, "a.txt"), await read(id, "b.txt")], ["a", WITHHELD], id);
  }
});

test("files from an earlier run, later turns, 10", async (t) => {
  const { run, again, read, gone } = await world(t);
  await run("r1", keyed("one"), { "b.txt": "b" }, { content: `password=${SAID} for later.` });
  await again("r1", null, { "b.txt": `b ${SAID}` });
  assert.equal(await read("r1", "b.txt"), WITHHELD);
  await run("r2", {}, {}, { from: "r1" });
  await run("r3", {}, {}, { from: "r2" });
  for (const id of ["r2", "r3"]) assert.equal(await read(id, "b.txt"), CHECKING, id);
  await gone("r1", long("one"));
  for (const id of ["r2", "r3"]) assert.equal(await read(id, "b.txt"), "b [redacted]", id);
});

test("files from an earlier run, later turns, 11", async (t) => {
  const { store, options, begin, working, run, again, read, gone } = await world(t);
  const big = `${"b ".repeat(RUN_FILE_CUT_MAX)}${SAID}`;
  await run("r1", keyed("one"), {}, { content: `password=${SAID} for later.` });
  await again("r1", null, { "big.txt": big, "b.txt": `b ${SAID}`, "b.bin": "b\0", "word.bin": `b\0${SAID}` });
  await run("r2", {}, {}, { from: "r1" });
  await run("r3", {}, {}, { from: "r2" });
  const others = { failed: async () => { throw new Error("gone"); }, slow: () => new Promise(() => {}), whole: undefined };
  for (const [id, search] of Object.entries(others)) {
    await begin(id, {}, { from: "r1" });
    await store.settings.put(`run-folder:${id}`, { by: "computer" });
    const finish = await working(id, {});
    const watch = newTally();
    await finish(await runCensus(store, { ...options, ...(search ? { others: search } : {}) })(id, watch));
    const { over } = await runCensus(store, options).resume(id, watch.keep);
    const found = await watch.more(newTally(), id === "slow" ? 50 : 10_000);
    if (found) await store.runs.recensus(id, found.made.json, { ...over, follows: true });
    await run(`${id}-next`, {}, {}, { from: id });
  }
  await gone("r1", long("one"));
  const refused = async (id, path) => assert.ok([CHECKING, WITHHELD].includes(await read(id, path)), `${id} ${path}`);
  for (const id of ["r2", "r3"]) {
    assert.equal(await read(id, "b.txt"), "b [redacted]", id);
    for (const path of ["big.txt", "b.bin", "word.bin"]) await refused(id, path);
  }
  for (const id of ["failed", "slow"]) for (const run of [id, `${id}-next`]) for (const path of ["big.txt", "b.bin", "word.bin"]) await refused(run, path);
  assert.equal(await read("whole", "b.bin"), "b\0");
  for (const path of ["big.txt", "word.bin"]) await refused("whole", path);
});

test("files from an earlier run, later turns, 12", async (t) => {
  const { run, again, read, gone, remove } = await world(t);
  await run("r1", keyed("one"), {}, { content: `password=${SAID} for later.` });
  await again("r1", null, { "a.txt": `a ${SAID}` });
  for (const [first, handed] of [["m", {}], ["k", keyed("two")]]) {
    await run(`${first}2`, handed, { "b.txt": `b ${SAID}` }, { from: "r1" });
    await run(`${first}3`, handed, { "c.txt": `c ${SAID}` }, { from: `${first}2` });
  }
  const paths = ["a.txt", "b.txt", "c.txt"];
  for (const id of ["m3", "k3"]) for (const path of paths) assert.equal(await read(id, path), CHECKING, `${id} ${path}`);
  await gone("r1", long("one"));
  await gone("k2", long("two"));
  for (const id of ["m3", "k3"]) for (const path of paths) assert.equal(await read(id, path), `${path[0]} [redacted]`, `${id} ${path}`);
  await remove("r1");
  await run("m4", {}, { "d.txt": `d ${SAID}` }, { from: "m3" });
  for (const path of ["a.txt", "b.txt", "c.txt", "d.txt"]) assert.ok(!(await read("m4", path)).includes(SAID), path);
});

test("files from an earlier run, later turns, 13", async (t) => {
  const { begin, working, run, read, gone, text } = await world(t);
  await begin("r1", keyed("one"));
  await (await working("r1", { "a.txt": `a ${long("one")}` }))(undefined);
  assert.equal(await text("r1"), JSON.stringify("unscanned"));
  await run("r2", {}, {}, { from: "r1" });
  await run("r3", {}, { "c.txt": "c" }, { from: "r2" });
  await run("s2", keyed("two"), { "b.txt": "b" }, { from: "r1" });
  await run("s3", {}, {}, { from: "s2" });
  await gone("r1", long("one"));
  await gone("s2", long("two"));
  for (const id of ["r1", "r2", "r3", "s2", "s3"]) assert.equal(await read(id, "a.txt"), WITHHELD, id);
});

test("files from an earlier run, later turns, 14", async (t) => {
  const { store, sealKey, earlier, run, again, read, gone, text, remove } = await world(t);
  const content = `password=${SAID} for later.`;
  await run("r1", keyed("one"), { "a.txt": `a ${SAID} ${long("one")}` }, { content });
  await run("r2", keyed("two"), { "b.txt": `b ${SAID}` }, { from: "r1", content: `password=${SAID_TOO} for later.` });
  await gone("r1", long("one"));
  assert.equal(await read("r2", "b.txt"), "b [redacted]");
  await run("r3", keyed("three"), { "c.txt": `c ${SAID} ${SAID_TOO}` }, { from: "r2" });
  await gone("r2", long("two"));
  assert.equal(await read("r3", "c.txt"), "c [redacted] [redacted]");
  assert.ok(![await text("r2"), await text("r3")].some((census) => [SAID, SAID_TOO].some((word) => census.includes(word) || census.includes(sha256Of(word)))));
  const { messageSeal } = runLaunchSecrets({ store, mcpStore: store, mcpServers: {}, options: {}, stopping: { signal: new AbortController().signal }, sealKey, getEnv: () => ({ AGENT_MODEL_BASE_URL: ORIGIN }), saidFor: earlier.saidFor });
  const seal = () => messageSeal({ id: "r3", kind: "agentic" }, { keys: undefined, onepassword: long("person") });
  const sealed = (await seal())(null);
  const both = { r1: [SAID], r2: [SAID_TOO] };
  assert.deepEqual(openRunLaunch(sealKey, "r3", sealed).said, both);
  await again("r3", sealed, { "d.txt": `d ${SAID} ${SAID_TOO}` });
  await gone("r3", long("three"));
  assert.equal(await read("r3", "d.txt"), "d [redacted] [redacted]");
  await remove("r1");
  assert.deepEqual(openRunLaunch(sealKey, "r3", (await seal())(sealed)).said, both);
  assert.deepEqual(openRunLaunch(sealKey, "r3", (await seal())(null)).said, { r2: [SAID_TOO] });
  await run("r4", keyed("four"), { "e.txt": `e ${SAID}` }, { from: "r2" });
  assert.equal(await read("r4", "e.txt"), WITHHELD);
});

test("files from an earlier run, later turns, 15", async (t) => {
  const { store, sealKey, earlier, run, again, read, gone, text } = await world(t);
  await run("r1", keyed("one"), { "a.txt": "a" }, { content: `password=${SAID} for later.` });
  await run("r2", keyed("two"), { "b.txt": "b" }, { from: "r1" });
  const { messageSeal } = runLaunchSecrets({ store, mcpStore: store, mcpServers: {}, options: {}, stopping: { signal: new AbortController().signal }, sealKey, getEnv: () => ({ AGENT_MODEL_BASE_URL: ORIGIN, AGENT_MODEL_API_KEY: long("server") }), saidFor: earlier.saidFor });
  const seal = (id) => messageSeal({ id, kind: "agentic" }, {});
  assert.equal(await seal("r1"), undefined);
  const sealed = (await seal("r2"))(null);
  assert.deepEqual(openRunLaunch(sealKey, "r2", sealed), { retired: [SAID], said: { r1: [SAID] } });
  const live = openRunLaunch(sealKey, "r2", (await seal("r2"))(sealRunLaunch(sealKey, "r2", person("mine", "two"))));
  assert.deepEqual(live, { ...person("mine", "two"), retired: [SAID], said: { r1: [SAID] } });
  const unread = sealRunLaunch(sealKey, "r1", keyed("one"));
  assert.equal((await seal("r2"))(unread), unread);
  await again("r2", sealed, { "c.txt": `c ${SAID}` });
  assert.equal((await store.runs.launchWithCensus("r2")).sealed, null);
  assert.ok(!(await text("r2")).includes(SAID));
  await gone("r1", long("one"));
  assert.equal(await read("r2", "c.txt"), CHECKING);
  await gone("r2", long("two"));
  assert.equal(await read("r2", "c.txt"), "c [redacted]");
});

test("files from an earlier run, later turns, 16", async (t) => {
  const { run, read, gone, text } = await world(t);
  const many = (name) => Array.from({ length: 250 }, (_, at) => long(`${name}${at}`));
  const handed = {};
  for (const [at, id] of ["r1", "r2", "r3"].entries()) {
    handed[id] = many(id);
    await run(id, { retired: handed[id] }, { [`${id}.txt`]: at ? id : `${id} ${handed[id][0]}` }, at ? { from: `r${at}` } : {});
  }
  const held = Object.values(JSON.parse(await text("r3")).held);
  assert.equal(held.length, KEYS_ENDED_MAX + 1);
  assert.equal(held.filter(({ run }) => run === "r1").length, 250);
  for (const id of ["r1", "r2", "r3"]) await gone(id, ...handed[id]);
  assert.equal(await read("r3", "r3.txt"), "r3");
  await run("r4", keyed("four"), { "d.txt": "d" }, { from: "r3" });
  assert.equal(await read("r4", "d.txt"), WITHHELD);
});

test("files from an earlier run, later turns, 17", async (t) => {
  const { run, read, gone, text } = await world(t);
  await run("r1", keyed("one"), { "a.txt": `a ${long("one")}` });
  await run("r2", keyed("two"), { "b.txt": "b" }, { from: "r1" });
  const second = JSON.parse(await text("r2"));
  assert.ok(second.waits.length && second.partial);
  await run("r3", {}, {}, { from: "r2" });
  assert.deepEqual(JSON.parse(await text("r3")).waits, second.waits);
  assert.equal(await read("r3", "b.txt"), CHECKING);
  await gone("r1", long("one"));
  assert.equal(await read("r3", "b.txt"), "b");
});

test("files from an earlier run, later turns, 18", async (t) => {
  const { store, run, again, read, gone, text } = await world(t);
  await run("r1", keyed("one"), { "a.txt": `a ${long("one")}` });
  await run("r2", {}, { "b.txt": "b" }, { from: "r1" });
  await again("r2", null, { "c.txt": "c" });
  assert.equal(await read("r2", "a.txt"), "a [redacted]");
  for (const path of ["b.txt", "c.txt"]) assert.equal(await read("r2", path), CHECKING, path);
  await gone("r1", long("one"));
  for (const path of ["b.txt", "c.txt"]) assert.equal(await read("r2", path), path[0], path);
  await again("r2", null, { "d.txt": "d" });
  await again("r2", null, { "e.txt": "e" });
  for (const path of ["d.txt", "e.txt"]) assert.equal(await read("r2", path), path[0]);
  assert.equal((await store.runs.launchWithCensus("r2")).sealed, null);
  await run("s1", {}, { "a.txt": "a" });
  await run("s2", {}, { "b.txt": "b" }, { from: "s1" });
  assert.deepEqual([await text("s1"), await text("s2")], [null, null]);
  for (const path of ["a.txt", "b.txt"]) assert.equal(await read("s2", path), path[0], path);
});

test("files from an earlier run, later turns, 19", async (t) => {
  const { store, options, census, write, run, read, gone, text } = await world(t);
  await run("r1", keyed("one"), { "a.txt": "a" });
  await run("r2", {}, {}, { from: "r1" });
  await store.settings.put("run-folder:r2", { by: "computer" });
  await store.runs.reopen("r2", { kind: "steer", body: { text: "Go on." } }, {});
  const claim = await store.claim("r2", "by-hand", { leaseMs: 60_000 });
  for (const command of await store.commands("r2", 0)) await store.take(claim, command.id);
  await write("r2", { "b.bin": "b\0" });
  const watch = newTally();
  const made = await census("r2", watch);
  assert.deepEqual([watch.keep.sealed, watch.keep.files.length], ["", 1]);
  const { resume } = runCensus(store, options);
  assert.equal(await resume("r2", watch.keep), "waiting");
  await store.runs.update(claim, { state: "ended", census: made });
  const { over, more } = await resume("r2", watch.keep);
  const { made: later } = await more(newTally(), 10_000);
  assert.equal(await store.runs.recensus("r2", later.json, { ...over, follows: true }), "written");
  assert.equal(await text("r2"), later.json);
  assert.equal(await read("r2", "b.bin"), CHECKING);
  await gone("r1", long("one"));
  assert.equal(await read("r2", "b.bin"), "b\0");
});

test("files from an earlier run, later turns, 20", async (t) => {
  const { store, sealKey, run, text } = await world(t);
  await run("r1", keyed("one"), { "a.txt": "a" });
  await run("r2", {}, {}, { from: "r1" });
  const before = await text("r2");
  const [MADE, LATER] = ["made", "later"].map((name) => JSON.stringify({ name }));
  const count = (json, more = {}) => ({ json, sealed: null, before, ...more });
  assert.equal(await store.runs.recensus("r2", LATER, { ...count(MADE), follows: true }), "waiting");
  assert.equal(await store.runs.recensus("r2", LATER, { ...count(MADE, { before: "another" }), follows: true }), "moved");
  const end = async (launchSealed, census) => {
    await store.runs.reopen("r2", { kind: "steer", body: { text: "Go on." } }, { launchSealed });
    const claim = await store.claim("r2", "by-hand", { leaseMs: 60_000 });
    for (const command of await store.commands("r2", 0)) await store.take(claim, command.id);
    await store.runs.update(claim, { state: "ended", census });
    return text("r2");
  };
  assert.equal(await end(null, count(MADE, { before: "another" })), before);
  assert.equal(await end(null, count(MADE)), MADE);
  assert.equal(await store.runs.recensus("r2", LATER, { ...count(MADE), follows: true }), "written");
  assert.equal(await end(sealRunLaunch(sealKey, "r2", keyed("two")), count(MADE, { before: LATER })), JSON.stringify("unscanned"));
});

test("files from an earlier run, later turns, 21", async (t) => {
  const { run, again, read } = await world(t);
  await run("r1", keyed("one"), { "a.txt": "a", "b.txt": "b" });
  await again("r1", null, { "b.txt": `b ${long("one")}` });
  await run("r2", {}, {}, { from: "r1" });
  await run("r3", {}, {}, { from: "r2" });
  for (const id of ["r1", "r2", "r3"]) {
    assert.equal(await read(id, "a.txt"), "a", id);
    assert.equal(await read(id, "b.txt"), id === "r1" ? WITHHELD : CHECKING, id);
  }
});

test("files from an earlier run, later turns, 22", async () => {
  const held = { ours: { field: "model_key", run: "r1" } };
  const now = JSON.stringify({ v: 1, files: {}, partial: true, held, waits: [{ for: ["ours"], files: {} }] });
  const theirs = JSON.stringify({ v: 1, files: {}, held: { ours: { field: "model_key", sum: "s" } } });
  const store = (row) => ({ settings: { get: async (key) => (key === "run-keys-ended:r1" ? { sums: ["s"] } : undefined) }, runs: { launchWithCensus: async () => ({ census: theirs }), get: async () => row } });
  assert.deepEqual([...await endedFor(store({ purgedAt: null }), "r2", now)], ["r1/ours"]);
  assert.deepEqual([...await endedFor(store({ purgedAt: 1 }), "r2", now)], []);
  assert.deepEqual([...await endedFor(store(undefined), "r2", now)], []);
});
