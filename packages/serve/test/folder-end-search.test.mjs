// The search of an ended run's mounted folder (workspace/folder-end-search.ts), over a real store, the Archil disk fake
// and the control plane's fake. The values are fake canaries; no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { saveArchilSettings, storeAgentDisk } from "../dist/archil-settings.js";
import { putSealedKey } from "../dist/server-keys.js";
import { startJanitor } from "../dist/workspace/computer-janitor.js";
import { fileChecks } from "../dist/workspace/checked-files.js";
import { linksReadBy } from "../dist/workspace/links-read.js";
import { searchEndedFolders } from "../dist/workspace/folder-end-search.js";
import { FOLDER_VALUES_MS, folderValues, readClean } from "../dist/workspace/folder-values.js";
import { ARCHIL_API_KEY_ROW, runKey, serverRunWorkspace } from "../dist/workspace/index.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { memoryIntervals } from "./memory-intervals.mjs";
import { queued, storeOn } from "./store-helpers.mjs";

const DISK = "dsk-0000000000000fa0";
const CANARY = "fake-canary-in-a-computer";
const ROOT = runKey("agent-1", "run-1");
const ROW = "folder_search:run-1";

/** Run-1 ended, its one computer gone, its folder on the disk with `files`; each part can be put back by a test. */
async function ended(t, files = { "notes.md": "clean", "bad.md": `see ${CANARY}` }) {
  const { store: db, dir } = await storeOn(t);
  await queued(db, "run-1");
  await saveArchilSettings(db, { region: "aws-us-east-1", s3Url: "https://s3.archil.example" });
  await storeAgentDisk(db, "agent-1", { diskId: DISK });
  const sealKey = randomBytes(32);
  await putSealedKey(db, sealKey, ARCHIL_API_KEY_ROW, "fake-archil-account-key");
  const disk = new FakeArchilDisk();
  disk.dirs.add(ROOT);
  for (const [path, text] of Object.entries(files)) disk.files.set(`${ROOT}/${path}`, Buffer.from(text));
  const clock = { ahead: 0 };
  const sealedKeys = { get: (...a) => db.sealedKeys.get(...a), clock: async () => (await db.sealedKeys.clock()) + clock.ahead };
  const intervals = memoryIntervals();
  const store = new Proxy(db, { get: (on, key) => {
    if (key === "sealedKeys") return sealedKeys;
    if (key === "computerIntervals") return intervals;
    const value = Reflect.get(on, key, on);
    return typeof value === "function" ? value.bind(on) : value;
  } });
  const claim = await db.claim("run-1", "runner-a");
  const at = { runId: "run-1", agentId: "agent-1", disk: DISK };
  const values = folderValues(db.settings, sealKey, sealedKeys.clock);
  await values.add(at, [CANARY], "m-1");
  await values.mounted(at, "m-1", "box-1");
  await intervals.opened({ provider: "e2b", providerId: "box-1", runId: "run-1", kind: "sandbox", startedAt: 1 });
  const control = archilControlFetch({ existing: [{ identifier: "u-1", type: "token", nickname: `agentrun:run-1:${claim.epoch}`, token: "fake-token", disk: DISK }, { identifier: "u-2", type: "token", nickname: "agentrun:run-2:1", token: "fake-token-2", disk: DISK }] });
  const log = [];
  const deps = { store, sealKey, env: {}, makeDisk: () => disk, mountControl: { fetch: control.fetch }, log: (line) => log.push(line) };
  const said = new Map();
  const reads = [];
  const stream = disk.getRangeStream.bind(disk);
  disk.getRangeStream = (key, ...rest) => (key.startsWith(ROOT) && reads.push(key.slice(ROOT.length + 1)), stream(key, ...rest));
  const shown = async (path) => Buffer.from(await (await serverRunWorkspace(store, "run-1", { data: dir, sealKey, env: {}, makeDisk: () => disk, checks: fileChecks() })).read(path)).toString();
  return {
    db, store, disk, clock, intervals, control, log, deps, values, at, reads, shown, claim,
    end: () => db.runs.update(claim, { state: "ended", costUsd: 0 }),
    gone: () => intervals.ended("e2b", "box-1", 2),
    pass: (more = {}) => searchEndedFolders({ ...deps, ...more }, new AbortController().signal, said),
    state: async () => (await values.read(at)).state,
  };
}

test("an ended run's folder is searched once its computer is gone, its credential removed first, and its values erased", async (t) => {
  const run = await ended(t);
  await run.pass();
  assert.deepEqual([run.reads, run.control.requests.length], [[], 0], "a run that goes on is left");
  await run.end();
  await run.pass();
  assert.deepEqual([run.reads, run.control.requests.length], [[], 0], "its computer is not proved gone");
  assert.ok((await run.db.settings.get(ROW)).until > 0, "its last day is set all the same");
  await run.gone();
  const list = run.disk.listPage.bind(run.disk);
  let standing;
  run.disk.listPage = (...a) => (standing ??= run.control.users.has("u-1"), list(...a));
  await run.pass();
  assert.equal(standing, false, "its mount credential ended before the first look at the folder");
  assert.ok(run.control.users.has("u-2"), "another run's stays");
  assert.equal(await run.state(), "through");
  assert.equal((await run.db.settings.get(ROW)).sealed, null);
  assert.equal(await run.shown("notes.md"), "clean");
  await assert.rejects(run.shown("bad.md"), /holds a key/);
  const n = run.reads.length;
  await run.pass();
  assert.equal(run.reads.length, n, "searched once");
  assert.ok(!run.log.join().includes(CANARY));
});

test("nothing is searched while a kept computer, an unproved one or a credential may still reach the folder", async (t) => {
  const run = await ended(t);
  await run.end();
  await run.gone();
  const waits = async (why, more) => {
    await run.pass(more);
    assert.deepEqual([run.reads, await run.state()], [[], "holding"], why);
  };
  await waits("no record of any computer", { store: new Proxy(run.store, { get: (on, key) => (key === "computerIntervals" ? memoryIntervals() : on[key]) }) });
  await run.intervals.opened({ provider: "e2b", providerId: "box-2", runId: "run-1", kind: "sandbox", startedAt: 3 });
  await waits("one of two is not gone");
  await run.intervals.ended("e2b", "box-2", 4);
  await run.db.settings.put("computer_kept:run-1", { not: "readable" });
  await waits("a kept row that doesn't read");
  await run.db.settings.remove("computer_kept:run-1");
  await waits("Archil refuses the credential's removal", { mountControl: { fetch: async () => new Response("{}", { status: 503 }) } });
  assert.match(run.log.join("\n"), /run run-1's folder: its mount credential could not be removed/);
  await run.pass();
  assert.equal(await run.state(), "through");
});

test("a turn that begins during the search keeps the values and what it adds is searched for at the next end", async (t) => {
  const run = await ended(t);
  await run.end();
  await run.gone();
  const list = run.disk.listPage.bind(run.disk);
  run.disk.listPage = async (...a) => {
    run.disk.listPage = list;
    await run.values.add(run.at, []);
    return list(...a);
  };
  await run.pass();
  const now = await run.values.read(run.at);
  assert.deepEqual([now.state, now.values], ["holding", [CANARY]]);
  assert.equal((await run.db.settings.get(ROW)).until, undefined);
});

test("a search cut short keeps what it found clean, and a later pass goes on from there", async (t) => {
  const run = await ended(t, { "a.md": "clean a", "b.md": "clean b" });
  await run.end();
  await run.gone();
  const stream = run.disk.getRangeStream;
  let fails = true;
  run.disk.getRangeStream = (key, ...rest) => {
    if (fails && key.endsWith("b.md")) throw new Error(`no ${key}`);
    return stream(key, ...rest);
  };
  await run.pass();
  assert.equal(await run.state(), "holding");
  assert.ok(run.log.every((line) => !line.includes("b.md")) && /not every file/.test(run.log.join()));
  fails = false;
  await run.pass();
  assert.equal(await run.state(), "holding", "the search is still the first pass's");
  run.clock.ahead = 10 * 60_000; // What the first pass found clean is still known.
  run.disk.getRangeStream = (key, ...rest) => {
    if (key.endsWith("a.md")) throw new Error(`no ${key}`);
    return stream(key, ...rest);
  };
  await run.pass();
  const { mac } = await run.values.read(run.at);
  assert.equal((await readClean(run.disk, run.deps.sealKey, run.at, mac)).sums.size, 2);
  run.disk.getRangeStream = stream;
  run.clock.ahead = 20 * 60_000;
  await run.pass();
  assert.equal(await run.state(), "holding", "the second pass is waited after twice as long");
  run.clock.ahead = 30 * 60_000;
  await run.pass();
  assert.equal(await run.state(), "through");
  assert.equal(await run.shown("b.md"), "clean b");
});

test("a run a claim holds is left, and equal bytes under a name that holds a value keep the other file shown", async (t) => {
  const run = await ended(t, { "a.md": "same bytes", [`${CANARY}.md`]: "same bytes" });
  await run.end();
  await run.gone();
  const runs = new Proxy(run.db.runs, { get: (on, key) => (key === "heldAt" ? async () => 7 : typeof on[key] === "function" ? on[key].bind(on) : on[key]) });
  await run.pass({ store: new Proxy(run.store, { get: (on, key) => (key === "runs" ? runs : on[key]) }) });
  assert.equal(await run.state(), "holding");
  await run.pass();
  assert.equal(await run.state(), "through");
  assert.equal(await run.shown("a.md"), "same bytes");
});

test("what one turn refused stays refused in every later one, a line added to it too", async (t) => {
  const run = await ended(t, { "notes.md": "clean", "bad.md": `see ${CANARY}`, "more.md": `see ${CANARY} too` });
  await run.end();
  await run.gone();
  await run.pass();
  run.disk.files.set(`${ROOT}/more.md`, Buffer.from(`see ${CANARY} too\nand a line`));
  run.disk.files.set(`${ROOT}/${CANARY}.md`, Buffer.from("clean"));
  for (const values of [["another-fake-canary"], [], []]) {
    await run.values.add(run.at, values);
    for (const state of ["holding", "through"]) {
      assert.equal(await run.state(), state);
      assert.equal(await run.shown("notes.md"), "clean");
      await assert.rejects(run.shown("bad.md"), /holds a key/);
      await assert.rejects(run.shown("more.md"), /could not be checked/);
      await assert.rejects(run.shown(`${CANARY}.md`), /no such file/);
      await run.pass();
    }
  }
});

test("a file of a later turn is shown where the folder held no value, though no computer was made in it", async (t) => {
  const run = await ended(t, { "a.md": "clean" });
  await run.end();
  await run.gone();
  await run.pass();
  await run.values.add(run.at, []);
  run.disk.files.set(`${ROOT}/b.md`, Buffer.from("written by the server"));
  assert.equal(await run.shown("b.md"), "written by the server");
  await run.pass();
  assert.deepEqual([await run.state(), await run.shown("b.md")], ["through", "written by the server"]);
});

test("a link alone doesn't keep the values: it is counted, and never handed on", async (t) => {
  const run = await ended(t);
  run.disk.links.set(`${ROOT}/out`, "../../elsewhere");
  await run.end();
  await run.gone();
  await run.pass();
  assert.deepEqual([await run.state(), (await run.db.settings.get(ROW)).links], ["through", 1]);
  await assert.rejects(run.shown("out"));
});

/** The run's computer let its folder go: `texts` of its links read, or not. */
const letGo = async (run, texts) => {
  const provider = vendorOf(run, () => texts);
  await provider.attach({ id: "box-1" });
  await provider.release({ id: "box-1" }, "delete");
};
/** What a claim keeps of the run's links (archil-claim.ts). */
const linksIn = ({ values, at }) => ({
  mounting: async () => {
    const mount = `m-${Math.random()}`;
    await values.add(at, [], mount);
    return (computer) => values.mounted(at, mount, computer);
  },
  linksOf: (computer) => values.linksOf(at, computer),
});
/** One provider object of a claim, each of whose deletes reads the links `texts` answers. */
const vendorOf = (run, texts) => {
  const provider = {
    create: async () => ({ ok: true, value: { id: `box-${Math.random()}` } }),
    attach: async ({ id }) => ({ ok: true, value: { id } }),
    release: async (_ref, _how, context) => (context?.links?.(texts()?.map((text) => Buffer.from(text))), { ok: true }),
  };
  return linksReadBy(provider, linksIn(run));
};

test("a key only in a link's text, copied into a file by a later turn, is not shown; a folder of clean links shows its new files", async (t) => {
  for (const [why, texts, shows] of [
    ["clean", ["../lib/a.js", "../lib/b.js"], true],
    ["a key", ["../lib/a.js", `x/${CANARY}`], false],
    ["not read", undefined, false],
    ["one link more than was read", ["../lib/a.js"], false],
  ]) {
    const run = await ended(t, { "a.md": "clean" });
    run.disk.links.set(`${ROOT}/node_modules/.bin/a`, "../lib/a.js");
    run.disk.links.set(`${ROOT}/node_modules/.bin/b`, "../lib/b.js");
    await letGo(run, texts);
    await run.end();
    await run.gone();
    await run.pass();
    assert.equal(await run.state(), "through", why);
    assert.ok(!JSON.stringify(await run.db.settings.get(ROW)).includes(CANARY));
    // The later turn's computer has other values: only what this one left can say that the key is one.
    await run.values.add(run.at, ["another-fake-canary"]);
    run.disk.files.set(`${ROOT}/b.md`, Buffer.from(`see ${CANARY}`));
    run.disk.files.set(`${ROOT}/c.md`, Buffer.from("new"));
    assert.equal(await run.shown("a.md"), "clean", why);
    if (shows) assert.equal(await run.shown("c.md"), "new", why);
    else for (const name of ["b.md", "c.md"]) await assert.rejects(run.shown(name), /no such file|could not be checked/, why);
  }
});

test("links read before the folder was mounted once more say nothing of it", async (t) => {
  const run = await ended(t, { "a.md": "clean" });
  run.disk.links.set(`${ROOT}/l`, "a.md");
  await letGo(run, ["a.md"]);
  assert.deepEqual((await run.values.read(run.at)).read, { links: 1, found: false });
  await letGo(run, undefined);
  assert.equal((await run.values.read(run.at)).read, undefined, "a later computer's were not read");
  // A computer that is slow to go: the run's next claim has mounted the folder before its links are written down.
  const late = await run.values.linksOf(run.at, "box-1");
  await linksIn(run).mounting();
  await late([Buffer.from("a.md")]);
  assert.equal((await run.values.read(run.at)).read, undefined);
  assert.equal(await run.values.linksOf(run.at, "box-1"), undefined, "nor does a delete begun after it count");
  // Two mounts begun, the older one's computer known last: it doesn't take the newer one's place.
  const older = await linksIn(run).mounting();
  await (await linksIn(run).mounting())("box-3");
  await older("box-2");
  assert.equal(await run.values.linksOf(run.at, "box-2"), undefined);
  assert.ok(await run.values.linksOf(run.at, "box-3"));
  await run.end();
  await run.gone();
  await run.pass();
  assert.equal((await run.db.settings.get(ROW)).found, true);
});

test("only the links of the computer that mounted the folder last count, as it was let go", async (t) => {
  const NAME = `${ROOT}/l`;
  const mount = { mount: { kind: "archil" } };
  const later = async (run) => {
    await run.end();
    await run.gone();
    await run.pass();
    await run.values.add(run.at, ["another-fake-canary"]);
    run.disk.files.set(`${ROOT}/b.md`, Buffer.from(`see ${CANARY}`));
  };
  const texts = (run) => () => [run.disk.links.get(NAME)];
  const read = async (run) => (await run.values.read(run.at)).read;

  for (const [why, before] of [
    // The next claim writes its row, lets the old computer go, and mounts the folder in its own.
    ["an earlier claim's computer", async (run, provider) => void (await provider.release({ id: "box-1" }, "delete"))],
    // A claim's own first computer, let go for a second one made from the same spec.
    ["the same claim's earlier one", async (run, provider) => {
      const { value } = await provider.create(mount, {});
      await provider.release(value, "delete");
      assert.deepEqual(await read(run), { links: 1, found: false });
    }],
    // A claim takes the kept computer on, gives it up, and makes its next one with another provider object.
    ["one attached before", async (run, provider) => {
      await provider.attach({ id: "box-1" });
      return () => provider.release({ id: "box-1" }, "delete");
    }],
  ]) {
    const run = await ended(t, { "a.md": "clean" });
    run.disk.links.set(NAME, "a.md");
    await run.values.add(run.at, []);
    const provider = vendorOf(run, texts(run));
    const slow = await before(run, provider);
    if (why.startsWith("an earlier")) assert.equal(await read(run), undefined, why);
    await vendorOf(run, texts(run)).create(mount, {});
    // The old one's delete begins only now.
    await slow?.();
    assert.equal(await read(run), undefined, why);
    // Its program changes one link's text, and it is killed: nothing of it is read.
    run.disk.links.set(NAME, `x/${CANARY}`);
    assert.equal(await read(run), undefined, why);
    await later(run);
    await assert.rejects(run.shown("b.md"), /no such file|could not be checked/, why);
  }

  // One that is slow to go: the next one mounts the folder before its links are written down.
  const run = await ended(t, { "a.md": "clean" });
  run.disk.links.set(NAME, "a.md");
  let began;
  let go;
  const slow = { create: async () => ({ ok: true, value: { id: `n-${Math.random()}` } }), release: (_ref, _how, { links }) => (links([Buffer.from("a.md")]), new Promise((done) => { go = () => done({ ok: true }); began?.(); })) };
  const provider = linksReadBy(slow, linksIn(run));
  const { value } = await provider.create(mount, {});
  const begun = new Promise((done) => { began = done; });
  const going = provider.release(value, "delete");
  await begun;
  await provider.create(mount, {});
  go();
  await going;
  assert.equal(await read(run), undefined);
});

test("each pass that is not through makes the next one wait twice as long", async (t) => {
  const run = await ended(t, { "a.md": "clean" });
  await run.end();
  await run.gone();
  const stream = run.disk.getRangeStream;
  run.disk.getRangeStream = (key, ...rest) => {
    if (key.startsWith(`${ROOT}/`)) throw new Error("no answer");
    return stream(key, ...rest);
  };
  let passes = 0;
  const list = run.disk.listPage.bind(run.disk);
  run.disk.listPage = (...a) => (passes++, list(...a));
  for (let minutes = 0; minutes < 24 * 60 - 10; minutes += 10) {
    run.clock.ahead = minutes * 60_000;
    await run.pass();
  }
  assert.ok(passes >= 7 && passes <= 9, `${passes} passes in a day`);
});

test("values not searched by their last day are erased, the folder stays shut, and a purged run's row goes", async (t) => {
  const run = await ended(t);
  await run.end();
  await run.pass({ makeDisk: () => { throw new Error("no key"); } });
  assert.ok((await run.db.settings.get(ROW)).until > 0, "its last day runs though its disk can't be reached");
  run.clock.ahead = FOLDER_VALUES_MS + 60_000;
  await run.gone();
  await run.pass();
  assert.equal(await run.state(), "lost");
  await assert.rejects(run.shown("notes.md"), /could not be checked/);
  const other = await ended(t);
  await other.end();
  await other.db.runs.purge("run-1", { meters: null, spend: { usd: 0 }, learning: null });
  await other.pass();
  assert.equal(await other.db.settings.get(ROW), undefined);
});

test("the janitor searches after its sweep, and its close waits for the search it cut", async (t) => {
  const run = await ended(t);
  await run.end();
  await run.gone();
  const { promise: started, resolve: began } = Promise.withResolvers();
  const list = run.disk.listPage.bind(run.disk);
  let over = false;
  run.disk.listPage = async (...a) => {
    began();
    await new Promise((resolve) => setTimeout(resolve, 100));
    over = true;
    return list(...a);
  };
  const janitor = startJanitor({ ...run.deps, computers: { kinds: { PROVIDERS: [] }, providers: {}, keyOf: async () => undefined } });
  await started;
  await janitor.close();
  assert.equal(over, true);
  assert.equal(await run.state(), "holding");
});
