// A pane (runner/pane-loop.ts): a run that is a person's Codex session, its loop on the runner, its commands in a
// sandbox made when needed. Its threads outlive each claim in the journal; it parks when nothing uses it and an attach
// wakes it; a stop ends it. Here: the session itself, its claims (what a woken one is told among them), its sandbox, the
// bridge to it and a raise of its cap. What it calls and spends is pane-loop-tools.test.mjs's; how the instruction
// layers it is told are read and kept, pane-loop-layers.test.mjs's.
//
// The integration tests run a pane as pane-loop-support.mjs sets one up.
import { folderSyncFailedOf } from "../dist/run-view.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { createServer } from "node:http";
import { EventEmitter, once } from "node:events";
import { appendFileSync, chmodSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { fileURLToPath } from "node:url";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { NO_SUM_REFUSAL } from "@parcha/agentrun-kernel/kernel/cap";
import { dropSchema, freshSchema, onPostgres, PG_URL } from "./store-target.mjs";
import { workStarted, APP_SERVER, FAKE_JAIL, EXEC_SERVER, SEAL_KEY, RUN, scratch, until, test, storeTest, paneRun, openLayersPane } from "./pane-loop-support.mjs";

const { openSqliteStore, openStore } = await import("../dist/store/index.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { mirrorThreads, ownGrowth, paneBoxLedger, paneModel, pushThroughBox, restoreThreads, ROLLOUT } = await import("../dist/runner/pane-loop.js");
const { bridgeConnection, codexOnRunner, sharedBox, startCodexAttach } = await import("../dist/runner/codex-attach.js");
const { activityClock } = await import("../dist/runner/activity-clock.js");
const { CODEX_TUI_FLAG, paneIssues, paneOf } = await import("../dist/attach-clis.js");
const { paneAttach, readAgentAttach } = await import("../dist/agent-attach.js");
const { KINDS, PANE_LAYERS, PANE_TURN } = await import("../dist/runner/journal-kinds.js");
const { momentOverStore, viewOverStore } = await import("../dist/store-view.js");
const { raiseCap } = await import("../dist/runs-over-store.js");
const { agentDirName, runFolder, scratchFolder } = await import("../dist/workspace/paths.js");
const { intervalWrites } = await import("../dist/workspace/computer-intervals.js");
const { runUsageOverStore } = await import("../dist/run-usage.js");
const { keepPaneDisk, runDiskKey, saveArchilSettings } = await import("../dist/archil-settings.js");
const { ARCHIL_API_KEY_ROW } = await import("../dist/workspace/index.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");
const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");
const { archilControlFetch } = await import("./archil-control-fake.mjs");

const REFUSING_JAIL = fileURLToPath(new URL("./fixtures/refusing-pane-jail.sh", import.meta.url));
const DEFAULT_ARCHIL_KEY = "fake-default-key";

test("pane: on only with the server's flag, a CLI a pane runs, no hold, and an agent whose computer is a sandbox", () => {
  const on = { [CODEX_TUI_FLAG]: "1" };
  assert.deepEqual(paneIssues({}, {}), [], "no pane asked");
  assert.deepEqual(paneIssues({ pane: "codex" }, {}).map((i) => [i.field, i.reason]), [["pane", "not_allowed"]]);
  assert.deepEqual(paneIssues({ pane: "codex" }, on), []);
  assert.deepEqual(paneIssues({ pane: "cursor" }, on).map((i) => [i.field, i.reason]), [["pane", "not_an_option"]]);
  assert.deepEqual(paneIssues({ pane: "codex", hold: true }, on).map((i) => [i.field, i.reason]), [["pane", "not_an_option"]]);
  // A pane's loop never learns: a learning start is refused, capped or held to its turn's guard with no cap.
  for (const body of [{ max_cost_usd: 5 }, { host_scope: {}, turn_rates: { "*": 1 } }]) {
    assert.deepEqual(paneIssues({ pane: "codex", learning: { settings: {} }, model_key: "k", ...body }, on).map((i) => [i.field, i.reason]), [["learning", "not_an_option"]]);
    assert.deepEqual(paneIssues({ pane: "codex", learning: { settings: {} }, model_key: "k", ...body }, {}).map((i) => [i.field, i.reason]), [["pane", "not_allowed"]], "experiment off: as before");
  }
  assert.equal(paneOf({ pane: "codex" }, "sandbox"), "codex");
  assert.equal(paneOf({ pane: "codex" }, "desktop").field, "pane");
  assert.equal(paneOf({}, "sandbox"), undefined);
});

// A pane's session works in the agent's workspace, and its one budget is its cap, which every model request is judged by:
// what its loop never applies is refused at the start in words, never taken and ignored.
test("a pane start takes a ceiling beside its cap and still refuses uploads, split budgets and expected pricing", () => {
  const on = { [CODEX_TUI_FLAG]: "1" };
  const refused = (body) => paneIssues({ pane: "codex", max_cost_usd: 5, ...body }, on).map((i) => [i.field, i.reason]);
  assert.deepEqual(refused({ file_ids: ["file_1"] }), [["file_ids", "not_an_option"]], "an upload is never put in the agent's workspace");
  assert.deepEqual(refused({ file_ids: [] }), [], "no file asked");
  assert.deepEqual(refused({ limits: { time_usd: 1, other_usd: 2, allowances: [{ provider: "openrouter", usd: 2 }] } }), [["limits", "not_an_option"]], "allowances");
  assert.deepEqual(refused({ limits: { time_usd: 4, other_usd: 1, rates: { openrouter: 1.5 } } }), [["limits", "not_an_option"]], "rates");
  assert.deepEqual(refused({ cap_pricing: "expected" }), [["cap_pricing", "not_an_option"]]);
  assert.deepEqual(refused({ ceiling_usd: 10 }), [], "the ceiling bounds raises of the cap");
  assert.deepEqual(refused({}), [], "the cap alone");
  for (const issue of paneIssues({ pane: "codex", file_ids: ["file_1"], limits: {}, cap_pricing: "expected" }, on)) assert.ok(issue.fix, `${issue.field} says what to do`);
  assert.deepEqual(paneIssues({ file_ids: ["file_1"], limits: {}, cap_pricing: "expected" }, on), [], "a run that is no pane is not judged here");
});

test("a pane's model goes where a Codex run's goes: on OpenRouter's key alone, OpenRouter's own Responses API, priced by its catalog entry", async () => {
  const asked = [];
  const price = () => 0.5;
  const model = await paneModel({ provider: "openrouter", modelId: "openai/gpt-6.1-sol" }, undefined, { OPENROUTER_API_KEY: "or-test" }, async (named) => (asked.push(named), { price }));
  assert.equal(new URL(model.origin).hostname, "openrouter.ai", "sent to OpenRouter itself, never through a translation");
  assert.equal(model.model, "openai/gpt-6.1-sol");
  assert.equal(await model.credential(), "or-test");
  assert.equal(model.fetch, undefined, "no route translation in between");
  assert.deepEqual(asked, ["openrouter/openai/gpt-6.1-sol"]);
  assert.equal(model.price, price);
  await assert.rejects(paneModel({ provider: "anthropic", modelId: "claude-sonnet-5-5" }, undefined, { OPENROUTER_API_KEY: "or-test" }, async () => ({ price })), /OpenAI models/, "a model Codex does not run is refused in providerFor's words");
});

test("a Codex pane on a host that reaches OpenAI only through OpenRouter runs an OpenAI model there, priced at OpenRouter's catalog price, with no OpenAI key asked for", async (t) => {
  const { routeOf } = await import("../dist/runner/model-route.js");
  const { PI_WIRES } = await import("../dist/runner/adapter-run-spec.js");
  const env = { OPENROUTER_API_KEY: "or-test", AGENTRUN_HOME: scratch(t, "pane-model-or") };
  const asked = [];
  const route = async (named) => (asked.push(named), routeOf(named, env, "default", PI_WIRES));
  for (const ref of ["openai/gpt-6.1-terra", undefined]) {
    asked.length = 0;
    const model = await paneModel(undefined, ref, env, route);
    assert.equal(new URL(model.origin).hostname, "openrouter.ai");
    assert.equal(model.model, "openai/gpt-6.1-terra");
    assert.equal(await model.credential(), "or-test");
    assert.deepEqual(asked, ["openrouter/openai/gpt-6.1-terra"], "priced as the model OpenRouter runs");
    assert.equal(typeof model.price, "function");
    assert.ok(model.price("openai/gpt-6.1-terra", { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 }) > 0, "a priced model, never $0");
  }
});

test("threads: what was mirrored is restored as it was; a partial last line waits for its end; a path that leaves sessions/ is never read or written", async (t) => {
  const a = scratch(t, "pane-threads-a");
  const files = join(a, "sessions", "2026", "11", "30");
  mkdirSync(files, { recursive: true });
  writeFileSync(join(files, "rollout-1.jsonl"), '{"n":1}\n{"n":2}\n{"par');
  const pieces = [];
  const sizes = new Map();
  const put = async (path, text) => void pieces.push({ kind: ROLLOUT, data: { path, text } });
  await mirrorThreads(a, sizes, put);
  assert.deepEqual(pieces.map((p) => p.data), [{ path: "2026/11/30/rollout-1.jsonl", text: '{"n":1}\n{"n":2}\n' }]);
  await mirrorThreads(a, sizes, put);
  assert.equal(pieces.length, 1, "nothing new: nothing mirrored");
  appendFileSync(join(files, "rollout-1.jsonl"), 'tial":3}\n');
  await mirrorThreads(a, sizes, put);
  assert.deepEqual(pieces.map((p) => p.data.text), ['{"n":1}\n{"n":2}\n', '{"partial":3}\n']);

  const b = scratch(t, "pane-threads-b");
  const restored = await restoreThreads(b, [...pieces, { kind: ROLLOUT, data: { path: "../escape.jsonl", text: "x\n" } }, { kind: "other", data: { path: "o.jsonl", text: "o\n" } }]);
  assert.equal(readFileSync(join(b, "sessions", "2026", "11", "30", "rollout-1.jsonl"), "utf8"), '{"n":1}\n{"n":2}\n{"partial":3}\n');
  assert.deepEqual([...restored], [["2026/11/30/rollout-1.jsonl", 30]]);
  assert.throws(() => readFileSync(join(b, "escape.jsonl")), "a path out of sessions/ is never written");
  // A restored home mirrors only what grows past what it was given.
  const again = [];
  await mirrorThreads(b, restored, async (path, text) => void again.push(text));
  assert.deepEqual(again, []);
});

test("threads: a mirror journals the files that grew oldest-written first, so the journal's last piece is the conversation written last, whatever the names", async (t) => {
  const home = scratch(t, "pane-threads-order");
  const files = join(home, "sessions");
  mkdirSync(files, { recursive: true });
  // Both grow between two mirrors; a.jsonl, first by name, is the one written last.
  writeFileSync(join(files, "z.jsonl"), '{"z":1}\n');
  writeFileSync(join(files, "a.jsonl"), '{"a":1}\n');
  const now = Date.now() / 1000;
  utimesSync(join(files, "z.jsonl"), now - 20, now - 20);
  utimesSync(join(files, "a.jsonl"), now - 10, now - 10);
  const order = [];
  const sizes = new Map();
  await mirrorThreads(home, sizes, async (path) => void order.push(path));
  assert.deepEqual(order, ["z.jsonl", "a.jsonl"], "the one written last, last");
  appendFileSync(join(files, "a.jsonl"), '{"a":2}\n');
  appendFileSync(join(files, "z.jsonl"), '{"z":2}\n');
  utimesSync(join(files, "a.jsonl"), now - 5, now - 5);
  utimesSync(join(files, "z.jsonl"), now, now);
  await mirrorThreads(home, sizes, async (path) => void order.push(path));
  assert.deepEqual(order.slice(2), ["a.jsonl", "z.jsonl"], "z written last this time: z last");
});

test("threads: the mirror reads, as the runner, only regular files beneath Codex's own sessions/: a link the CLI makes there (sessions/ itself moved aside for one, a file, a folder, a hard link) mirrors nothing it names", async (t) => {
  // The CLI writes its home (pane-jail.ts) and the runner mirrors what it finds there: whatever the CLI links in would
  // go to the journal and come back where the CLI reads it at the next claim.
  const outside = scratch(t, "pane-threads-runner");
  writeFileSync(join(outside, "rollout-secret.jsonl"), '{"runner":"secret"}\n');
  mkdirSync(join(outside, "keys"));
  writeFileSync(join(outside, "keys", "k.jsonl"), '{"runner":"key"}\n');
  const home = scratch(t, "pane-threads-links");
  const sessions = join(home, "sessions");
  mkdirSync(join(sessions, "2026"), { recursive: true });
  writeFileSync(join(sessions, "2026", "own.jsonl"), '{"own":1}\n');
  const mirrored = async () => {
    const out = [];
    await mirrorThreads(home, new Map(), async (path, text) => void out.push({ path, text }));
    return out;
  };
  assert.deepEqual(await mirrored(), [{ path: "2026/own.jsonl", text: '{"own":1}\n' }], "its own thread, mirrored");
  symlinkSync(join(outside, "rollout-secret.jsonl"), join(sessions, "2026", "file-link.jsonl"));
  symlinkSync(join(outside, "keys"), join(sessions, "dir-link"));
  linkSync(join(outside, "rollout-secret.jsonl"), join(sessions, "2026", "hard.jsonl"));
  assert.deepEqual((await mirrored()).map((m) => m.path), ["2026/own.jsonl"], "a linked file, a linked folder and a hard link: none read");
  // A folder on the way that is a link (what a folder swapped mid-walk is): the handle's path is not the one looked up.
  const via = join(scratch(t, "pane-threads-via"), "home-link");
  symlinkSync(home, via);
  const through = [];
  await mirrorThreads(via, new Map(), async (path) => void through.push(path));
  assert.deepEqual(through, [], "a file reached through a link on the way: none read");
  renameSync(sessions, join(home, "moved"));
  symlinkSync(outside, sessions);
  assert.deepEqual(await mirrored(), [], "sessions/ itself a link: nothing read");
});

test("threads: on a host with no /proc/self/fd (macOS) a thread file is still read, and still only the one at its own path", async (t) => {
  const outside = scratch(t, "pane-own-runner");
  writeFileSync(join(outside, "secret.jsonl"), '{"runner":"secret"}\n');
  // Its real path: a Mac's TMPDIR is under /var, a link to /private/var.
  const home = realpathSync(scratch(t, "pane-own-home"));
  writeFileSync(join(home, "own.jsonl"), '{"own":1}\n');
  const noProc = (at) => ownGrowth(at, 0, false);
  assert.equal((await noProc(join(home, "own.jsonl")))?.toString("utf8"), '{"own":1}\n', "its own thread, read without /proc");
  symlinkSync(join(outside, "secret.jsonl"), join(home, "file-link.jsonl"));
  assert.equal(await noProc(join(home, "file-link.jsonl")), undefined, "a link: not read");
  linkSync(join(outside, "secret.jsonl"), join(home, "hard.jsonl"));
  assert.equal(await noProc(join(home, "hard.jsonl")), undefined, "a hard link: not read");
  const via = join(scratch(t, "pane-own-via"), "home-link");
  symlinkSync(home, via);
  assert.equal(await noProc(join(via, "own.jsonl")), undefined, "a file reached through a link on the way: not read");
});

test("threads: a draining mirror (after the session stopped) reads a file to its last whole line, however far past one read it grew; a tick reads once", async (t) => {
  const home = scratch(t, "pane-threads-drain");
  mkdirSync(join(home, "sessions"), { recursive: true });
  // 40 lines of 512 KiB: 20 MiB, past one read's 16 MiB; then half a line, which waits for its end.
  const line = (n) => `{"n":${String(n).padStart(4, "0")},"pad":"${"y".repeat(512 * 1024 - 22)}"}\n`;
  const whole = Array.from({ length: 40 }, (_, n) => line(n)).join("");
  writeFileSync(join(home, "sessions", "rollout-drain.jsonl"), `${whole}{"half":`);
  const tick = [];
  await mirrorThreads(home, new Map(), async (path, text) => void tick.push(text));
  assert.equal(tick.length, 1, "a tick reads once");
  assert.ok(tick[0].length <= 16 * 1024 * 1024 && whole.startsWith(tick[0]), "a tick takes one read's whole lines, the rest left for the next");
  const out = [];
  await mirrorThreads(home, new Map(), async (path, text) => void out.push(text), { drain: true });
  assert.equal(out.join(""), whole, "every whole line in one draining mirror, the half line left");
});

test("threads: a tick mirror reads each file once, so a live CLI that keeps a line's end just past it holds no tick", async (t) => {
  const home = scratch(t, "pane-threads-tick");
  mkdirSync(join(home, "sessions"), { recursive: true });
  // 20 MiB with no line's end but its first byte: every read is a full one whose last line's end is its first byte.
  const file = join(home, "sessions", "rollout-live.jsonl");
  writeFileSync(file, `\n${"a".repeat(20 * 1024 * 1024)}`);
  const fd = openSync(file, "r+");
  t.after(() => closeSync(fd));
  let puts = 0;
  // The CLI, live: each time the mirror takes a line, one more line's end just past it, in place.
  const put = async () => {
    puts += 1;
    if (puts > 3) throw new Error("a tick mirror is still reading what a live CLI keeps writing");
    writeSync(fd, "\n", puts);
  };
  await mirrorThreads(home, new Map(), put);
  assert.equal(puts, 1, "one read of the file, one line mirrored; the rest waits for the next tick");
});

test("threads: a line longer than one mirror's read goes whole, in one piece, once its end is written; the lines after it are mirrored too", async (t) => {
  const home = scratch(t, "pane-threads-long-whole");
  mkdirSync(join(home, "sessions"), { recursive: true });
  const file = join(home, "sessions", "rollout-long.jsonl");
  // Past one read's 16 MiB, its end not yet written: the mirror waits for it rather than send half a line.
  const head = `{"a":"${"x".repeat(17 * 1024 * 1024)}`;
  writeFileSync(file, head);
  const sizes = new Map();
  const pieces = [];
  const put = async (path, text) => void pieces.push({ kind: ROLLOUT, data: { path, text } });
  await mirrorThreads(home, sizes, put);
  assert.equal(pieces.length, 0, "half a line is not sent");
  appendFileSync(file, '"}\n{"after":1}\n');
  for (let pass = 0; pass < 2; pass++) await mirrorThreads(home, sizes, put);
  assert.deepEqual(pieces.map((p) => p.data.text), [`${head}"}\n{"after":1}\n`], "the long line whole, with the line after it, in one piece");
});

test("threads: a line longer than a mirror reads whole (32 MiB) is mirrored in pieces, each cut at a character's start, and restored whole; the lines after it are mirrored too", async (t) => {
  const home = scratch(t, "pane-threads-long");
  mkdirSync(join(home, "sessions"), { recursive: true });
  // Past 32 MiB, its last bytes 'é' (two bytes each) so a cut at a byte count would split one.
  const long = `{"a":"${"x".repeat(32 * 1024 * 1024 - 7)}${"é".repeat(8)}"}\n`;
  const file = join(home, "sessions", "rollout-long.jsonl");
  writeFileSync(file, long);
  const sizes = new Map();
  const pieces = [];
  const put = async (path, text) => void pieces.push({ kind: ROLLOUT, data: { path, text } });
  for (let pass = 0; pass < 3; pass++) await mirrorThreads(home, sizes, put);
  appendFileSync(file, '{"after":1}\n');
  for (let pass = 0; pass < 2; pass++) await mirrorThreads(home, sizes, put);
  assert.ok(pieces.length >= 2, "the long line went in more than one piece");
  assert.ok(pieces.every((p) => !p.data.text.includes("\uFFFD")), "no piece cut inside a character");
  assert.equal(pieces.map((p) => p.data.text).join(""), `${long}{"after":1}\n`, "every byte, in order, the line after it too");
  const back = scratch(t, "pane-threads-long-back");
  await restoreThreads(back, pieces);
  assert.ok(readFileSync(join(back, "sessions", "rollout-long.jsonl")).equals(readFileSync(file)), "restored byte for byte");
});

test("the shared sandbox: made once for every need, let go only once nothing has worked on the clock for its idle time, each user told; a failed make is made again at the next need", async () => {
  const clock = activityClock();
  let makes = 0;
  const released = [];
  let fail = false;
  const box = sharedBox(async () => {
    makes += 1;
    if (fail) throw new Error("no box");
    const n = makes;
    return { client: { n }, codex: "/c", release: async () => void released.push(n) };
  }, 60, clock);
  const told = [];
  const [one, two] = await Promise.all([box.get(() => told.push("a")), box.get(() => told.push("b"))]);
  assert.equal(one, two);
  assert.equal(makes, 1);
  clock.work.start();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual(released, [], "kept while a request is in flight");
  clock.work.end(Date.now());
  await until(() => released.length === 1, "let go once idle", 2_000);
  assert.deepEqual(told.sort(), ["a", "b"]);
  fail = true;
  await assert.rejects(box.get(() => {}), /no box/);
  fail = false;
  const three = await box.get(() => {});
  assert.equal(three.client.n, 3, "the failed make was not kept: the next need made one");
  await box.drop("test");
  assert.deepEqual(released, [1, 3]);
});

test("the shared sandbox: a need that comes while the last one is still being let go waits for its release before a new one is made, so the claim never has two at once", async () => {
  // A pane's sandboxes are one claim's, at one epoch: a create while the last still holds the folder finds it held by a
  // computer of its own epoch, which a create never forces off, and is refused.
  const events = [];
  let finish;
  let makes = 0;
  const box = sharedBox(async () => {
    makes += 1;
    const n = makes;
    events.push(`make ${n}`);
    return {
      client: { n },
      codex: "/c",
      release: () => (events.push(`release ${n} begins`), n === 1 ? new Promise((resolve) => { finish = () => (events.push("release 1 ends"), resolve()); }) : Promise.resolve()),
    };
  }, 60_000, activityClock());
  await box.get(() => {});
  const dropping = box.drop("idle");
  await until(() => finish !== undefined, "the first release began", 2_000);
  const next = box.get(() => {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(events, ["make 1", "release 1 begins"], "no sandbox is made while the last is being let go");
  finish();
  const two = await next;
  await dropping;
  assert.equal(two.client.n, 2);
  assert.deepEqual(events, ["make 1", "release 1 begins", "release 1 ends", "make 2"]);
  await box.drop("test");
});

test("the shared sandbox: a drop for one sandbox (`only`) lets it go while it is the current one, and the next need makes a new one; for one already let go it drops nothing", async () => {
  let makes = 0;
  const released = [];
  const box = sharedBox(async () => {
    makes += 1;
    const n = makes;
    return { client: { n }, codex: "/c", release: async () => void released.push(n) };
  }, 60_000, activityClock());
  const told = [];
  const first = await box.get(() => told.push("gone"));
  await box.drop("lost", first);
  assert.deepEqual(released, [1], "the lost one let go");
  assert.deepEqual(told, ["gone"], "its user told");
  const second = await box.get(() => {});
  assert.equal(second.client.n, 2, "the next need made a new one");
  await box.drop("lost again", first);
  assert.deepEqual(released, [1], "a loss of the one already let go drops nothing");
  assert.equal(await box.get(() => {}), second, "the new one serves on");
  await box.drop("test");
  assert.deepEqual(released, [1, 2]);
});

test("a push through the session's sandbox is work on its clock from before it picks where to read until it ends: the sandbox's idle time passing under a slow copy lets nothing go; once the push ends, it goes at its idle time", async () => {
  const clock = activityClock();
  const released = [];
  let live;
  const box = sharedBox(async () => {
    live = "box 1";
    return { client: {}, codex: "/c", release: async () => void (live = undefined, released.push(1)) };
  }, 40, clock);
  await box.get(() => {});
  let copied;
  const read = async (held) => (await new Promise((resolve) => (copied = resolve)), { workspace: held, where: "copy" });
  const pushFrom = pushThroughBox(() => clock, () => live, () => undefined, read);
  const pushing = pushFrom(async (from) => (await new Promise((resolve) => setTimeout(resolve, 150)), { from, releasedBeforeItEnded: [...released] }));
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(released, [], "kept while the push copies the workspace through it, past its idle time");
  copied();
  assert.deepEqual(await pushing, { from: { workspace: "box 1", where: "copy" }, releasedBeforeItEnded: [] }, "read through the live sandbox, kept until the push ended");
  assert.equal(clock.busy(), false, "the push's work ended with it");
  await until(() => released.length === 1, "let go at its idle time once the push ended", 2_000);
  await assert.rejects(pushThroughBox(() => clock, () => undefined, () => undefined, read)(async () => { throw new Error("no push"); }), /no push/);
  assert.equal(clock.busy(), false, "a push that threw ended its work too");
  await box.drop("test");
});

test("a push while the last sandbox is still being let go waits for that release before it picks where to read: the disk, once its mount is gone, never a push queued behind the mount", async () => {
  const events = [];
  let finish;
  const going = new Promise((resolve) => (finish = () => (events.push("release ends"), resolve())));
  const pushFrom = pushThroughBox(() => activityClock(), () => undefined, () => going, async () => assert.fail("no sandbox is live"));
  const pushing = pushFrom(async (from) => (events.push(`push from ${from === undefined ? "the disk" : "a sandbox"}`), "pushed"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(events, [], "nothing is pushed while the release runs");
  finish();
  assert.equal(await pushing, "pushed");
  assert.deepEqual(events, ["release ends", "push from the disk"]);
});

/** A WebSocket's stand-in for the bridge: frames in by emit, out into `sent`. */
const fakeSocket = () => Object.assign(new EventEmitter(), { readyState: 1, OPEN: 1, CONNECTING: 0, sent: [], send(frame) { this.sent.push(frame); }, close() { this.readyState = 3; this.emit("close"); } });

test("the bridge: Codex's resume of an exec-server that went with its sandbox is closed with no sandbox made", async () => {
  let asked = 0;
  const box = { get: async () => (asked += 1, assert.fail("no sandbox for a resume")), drop: async () => {} };
  const ws = fakeSocket();
  bridgeConnection(ws, box, new Set(), { underClaim: (operation) => operation(), clock: activityClock() });
  ws.emit("message", Buffer.from(JSON.stringify({ id: 1, method: "initialize", params: { clientName: "c", resumeSessionId: "s-1" } })));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ws.readyState, 3, "closed");
  assert.equal(asked, 0);
});

test("the bridge rechecks a claim that expired while its sandbox was being made", async () => {
  let held = true;
  let starts = 0;
  const box = {
    async get() {
      held = false;
      return { client: { call: async () => { starts++; return { ok: false }; } }, codex: "/fake/codex" };
    },
  };
  const ws = fakeSocket();
  const closed = once(ws, "close");
  const clock = activityClock();
  bridgeConnection(ws, box, new Set(), { clock, underClaim: async (operation) => { if (!held) throw new Error("expired"); await operation(); } });
  ws.emit("message", Buffer.from(JSON.stringify({ id: 1, method: "initialize" })));
  await closed;
  assert.equal(held, false);
  assert.equal(starts, 0, "no process started on a stale claim");
  assert.equal(clock.busy(), false);
});

test("the bridge sends the frames that came while a write was on its way in one write, in their order, work on the clock until each request is answered", async () => {
  // Each process.write is a round trip to the sandbox (over E2B an HTTP request to envd).
  const writes = [];
  let release;
  const answered = new Promise((resolve) => (release = resolve));
  const client = {
    async call(method, params) {
      if (method === "process.start") return { ok: true, value: { id: "p1" } };
      if (method === "process.write") {
        writes.push(Buffer.from(params.data, "base64").toString("utf8"));
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { ok: true, value: {} };
      }
      if (method === "process.read") return answered.then(() => ({ ok: true, value: { data: Buffer.from('{"id":1,"result":{}}\n').toString("base64"), nextOffset: 21, exited: true } }));
      return { ok: true, value: {} };
    },
  };
  const counts = { busy: 0, idle: 0 };
  const box = { get: async () => ({ client, codex: "/opt/codex" }), drop: async () => {} };
  const clock = { work: { start: () => void (counts.busy += 1), end: () => void (counts.idle += 1) }, attach: { start() {}, end() {} } };
  const ws = fakeSocket();
  bridgeConnection(ws, box, new Set(), { underClaim: (operation) => operation(), clock });
  for (const frame of ['{"id":1,"method":"initialize","params":{}}', "b2", "c3", "d4"]) ws.emit("message", Buffer.from(frame));
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(writes.join(""), '{"id":1,"method":"initialize","params":{}}\nb2\nc3\nd4\n', "every frame, once, in order");
  assert.ok(writes.length <= 2, `${writes.length} writes for 4 frames sent at once`);
  assert.deepEqual(counts, { busy: 1, idle: 0 }, "busy while its request waits");
  release();
  await until(() => ws.sent.length === 1, "the answer relayed", 2_000);
  assert.deepEqual(counts, { busy: 1, idle: 1 });
});

test("a pane whose agent's workspace folder is a link ends the run at its claim, nothing made or changed where it points", { timeout: 120_000 }, async (t) => {
  const { agentWorkspaceFolder } = await import("../dist/workspace/paths.js");
  const target = scratch(t, "pane-link");
  writeFileSync(join(target, "kept"), "kept\n");
  chmodSync(target, 0o751);
  let link;
  const { server, requests, dir } = await paneRun(t, {
    setup: (_server, data) => {
      link = agentWorkspaceFolder(data, "agent-1");
      mkdirSync(join(link, ".."), { recursive: true });
      symlinkSync(target, link);
    },
  });
  await until(async () => ["completed", "failed"].includes((await server.runs.get(RUN)).state), "the run ended");
  const run = await server.runs.get(RUN);
  assert.equal(run.state, "failed", JSON.stringify(run));
  assert.ok(JSON.stringify(run).includes(`${link.slice(dir.length + 1)} is a symbolic link, and a run's folder is never made through one`), JSON.stringify(run));
  assert.ok(!JSON.stringify(run).includes(target), "the words name the link, not where it points");
  assert.deepEqual(readdirSync(target), ["kept"], "nothing made where the link points");
  assert.equal(statSync(target).mode & 0o7777, 0o751, "no mode changed where the link points");
  assert.equal(readFileSync(join(target, "kept"), "utf8"), "kept\n");
  assert.equal(requests.length, 0);
  assert.equal((await server.runAttempts.forRun(RUN)).length, 1, "claimed once");
  assert.ok(!(await server.claim(RUN, "runner-after")), "final: no claim takes it again");
});

/** Every entry under `dir`, and `dir` itself, with its mode and a file's content. */
function heldTree(dir) {
  const stat = statSync(dir);
  const own = [dir, stat.mode & 0o7777, stat.isFile() ? readFileSync(dir, "utf8") : null];
  return stat.isDirectory() ? [own, ...readdirSync(dir).sort().flatMap((name) => heldTree(join(dir, name)))] : [own];
}

for (const [what, at, file] of [
  ["the agent's scratch folder", (data) => dirname(scratchFolder(data, "agent-1", RUN)), join(RUN, "pane", "1", "kept")],
  ["the run's scratch folder", (data) => scratchFolder(data, "agent-1", RUN), join("pane", "1", "kept")],
]) {
  test(`a pane with no slot and a link at ${what} is refused at its start, what is behind the link unchanged after its end too`, { timeout: 120_000 }, async (t) => {
    const target = scratch(t, "pane-link");
    mkdirSync(dirname(join(target, file)), { recursive: true });
    writeFileSync(join(target, file), "kept\n");
    chmodSync(target, 0o751);
    const before = heldTree(target);
    let link;
    const { server, requests, runner, dir } = await paneRun(t, {
      idleMs: 1_500,
      turnSettleMs: 100,
      setup: (_server, data) => {
        link = at(data);
        mkdirSync(dirname(link), { recursive: true });
        symlinkSync(target, link);
      },
    });
    await until(async () => ["parked", "completed", "failed"].includes((await server.runs.get(RUN)).state), "the run ended");
    // Closed: the claim's end is over.
    await runner.close();
    const run = await server.runs.get(RUN);
    assert.equal(run.state, "failed", JSON.stringify(run));
    assert.ok(JSON.stringify(run).includes(`${link.slice(dir.length + 1)} is a symbolic link, and a run's folder is never made through one`), JSON.stringify(run));
    assert.ok(!JSON.stringify(run).includes(target), "the words name the link, not where it points");
    assert.deepEqual(heldTree(target), before, "where the link points holds what it held, its modes unchanged");
    assert.equal(requests.length, 0);
    assert.equal((await server.runAttempts.forRun(RUN)).length, 1, "claimed once");
  });
}

test("a pane with no slot and no link runs as before: its turn, then parked, its scratch home removed", { timeout: 120_000 }, async (t) => {
  const { server, requests, runner, dir } = await paneRun(t, { idleMs: 1_500, turnSettleMs: 100 });
  await until(async () => ["parked", "failed"].includes((await server.runs.get(RUN)).state), "the pane parked");
  await runner.close();
  const run = await server.runs.get(RUN);
  assert.equal(run.state, "parked", JSON.stringify(run));
  assert.equal(requests.length, 1);
  assert.equal(existsSync(join(scratchFolder(dir, "agent-1", RUN), "pane", "1")), false, "removed at its claim's end");
});

test("a guarded pane measures input without an explicit cap", { timeout: 120_000 }, async t => {
  const { requests, entries } = await paneRun(t, {
    launched: { host_scope: { source: "sample", kind: "session", id: "example", version: "1" }, turn_rates: { "*": 1 }, features: { turn_budget_v1: true } },
    storeOpen: async options => {
      const store = await openSqliteStore(options);
      store.runs.turnBudget = async () => ({ turnId: "first", baselineSequence: 0, guardUsd: 1000, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 });
      return store;
    },
  });
  await until(async () => (await entries()).some(e => e.kind === ROLLOUT && e.data.text.includes('"mcp"')), "request finished");
  assert.equal(requests.length, 1);
});

for (const [problem, rates] of [["missing", {}], ["invalid", { turn_rates: { "*": 0 } }]]) {
  test(`a protected pane reopened with ${problem} turn rates explains why it cannot start before any model request`, async t => {
    const { server, requests, logged } = await paneRun(t, { launched: {
      host_scope: { source: "sample", kind: "session", id: "example", version: "1" }, features: { turn_budget_v1: true }, ...rates,
    } });
    await until(async () => (await server.runs.get(RUN)).state === "failed", "the pane reports unusable turn rates");
    const view = await viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [], sealKey: SEAL_KEY });
    const message = "This run was started without valid turn rates, so it can't run under a turn budget. Start a new run to continue.";
    assert.equal(view.error?.message, message);
    assert.equal((await server.runs.get(RUN)).summary, message);
    assert.ok(logged.some(line => line.includes(message)));
    assert.equal(requests.length, 0);
  });
}

/** The proxy's refusal line for a protected pane whose turn spent `spentUsd` of its guard, launched with `launched` more,
 *  once its first model request is refused, and how many requests reached the model. */
async function guardedRefusal(t, spentUsd, launched = {}) {
  const { requests, logged } = await paneRun(t, {
    launched: { host_scope: { source: "sample", kind: "session", id: "example", version: "1" }, turn_rates: { "*": 1 }, features: { turn_budget_v1: true }, ...launched },
    storeOpen: async options => {
      const store = await openSqliteStore(options);
      store.runs.turnBudget = async () => ({ guardUsd: 1000, spentUsd, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 });
      return store;
    },
  });
  const refusal = () => logged.find(line => line.includes("model proxy") && line.includes("spend_cap_reached"));
  await until(refusal, "the pane's model request refused");
  return { line: refusal(), sent: requests.length };
}

test("a guarded pane at its turn's guard sends nothing and refuses in the guard's words, naming no raise", { timeout: 120_000 }, async t => {
  const { line, sent } = await guardedRefusal(t, 1000);
  assert.equal(sent, 0, "nothing reached the model");
  assert.match(line, /spend_cap_reached \(out of budget\): This step exceeds the available budget\./);
  assert.doesNotMatch(line, /Raise the cap|\$1000 cap/, "the guard is no cap and offers no raise");
});

test("a protected pane with a cap of its own, out of room, is still refused in its cap's words, with the raise", { timeout: 120_000 }, async t => {
  const { line, sent } = await guardedRefusal(t, 5, { max_cost_usd: 5 });
  assert.equal(sent, 0, "nothing reached the model");
  assert.match(line, /spend_cap_reached \(out of budget\): Not sent: .*\$5 cap.* Raise the cap to at least/);
  assert.doesNotMatch(line, /This step exceeds the available budget/);
});

test("a pane: claimed, its session handed over and its first thread mirrored into the run's journal; idle, it parks; an attach wakes it, its thread restored; a stop ends it for good", { timeout: 120_000 }, async (t) => {
  const keys = { ids: ["keys"], sections: async (ctx) => [{ id: "keys", title: "Keys", body: `granted for ${ctx.agentId} in ${ctx.cli}: A, B` }] };
  const { server, sandbox, logged, requests, entries, dir } = await paneRun(t, { idleMs: 1_500, turnSettleMs: 100, launched: { operator_system: "Use headings." }, hosted: { instructionSections: [keys] } });
  const said = () => logged.join("\n");
  const rollouts = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data);
  // The thread's lines as mirrored, in order, whatever the mirror's batches: the stand-in's count of what it found at
  // start, then the agentrun MCP server's tools it listed.
  const lines = async () => (await rollouts()).map((r) => r.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  // A pane has no messages of its own (they are its session's): its status is its session's, live or parked.
  const view = () => viewOverStore(server, RUN, { origin: "", serverSecrets: () => [], sealKey: SEAL_KEY });
  const status = async () => {
    const now = await view();
    return `${now.status}/${now.state}`;
  };
  assert.ok(await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), "the session handed over"));
  // Its session's first model request is its turn; once it settles, the pane is between turns, waiting on its person.
  await until(async () => (await status()) === "working/idle", `a live pane reads between turns once its turn ends: ${await status()}`);
  await until(async () => (await lines()).length === 2, `its first thread lines mirrored: ${said()}`);
  assert.deepEqual((await rollouts()).map((r) => r.path), (await rollouts()).map(() => "2026/11/30/rollout-pane.jsonl"));
  assert.deepEqual((await lines()).map((line) => line.seen ?? line.mcp), [0, ["web_fetch", "web_search"]], "a pane with no repository is given the agentrun MCP server for its web tools alone");
  assert.match((await lines())[1].instructions, /^Use headings\.\n\nCode\.\n\n.*names no repository/s, "the operator section comes before the agent and repository instructions");
  assert.match((await lines())[1].instructions, /names no repository.*\n\n## Keys \(generated by AgentRun\)\n\ngranted for agent-1 in codex: A, B$/s, "a generated section comes last, written for this claim");
  await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks when nothing uses it: ${said()}`);
  assert.equal(await readAgentAttach(server, SEAL_KEY, RUN, "codex"), undefined, "a parked pane hands over no session");
  assert.equal(sandbox.made.count, 1, "the session's eager environment connection made one sandbox");
  assert.deepEqual(sandbox.made.startNow, [true], "the pane's sandbox is started when it is asked for, never left to a tool call of the run's");
  assert.deepEqual(sandbox.made.workspaces, [join(dir, "disk", "agents", agentDirName("agent-1"), "workspace")], "the pane mounts its agent's workspace, not its run's folder");
  assert.notEqual(sandbox.made.workspaces[0], runFolder(dir, "agent-1", RUN));
  assert.equal(sandbox.made.released, 1, "the park let it go");
  assert.equal(requests.length, 1, `its model request reached the run's model: ${requests.join(" | ")} ${said()}`);
  const parked = await server.runs.get(RUN);
  assert.ok(parked.costUsd > 0, `the session's model request was booked: ${JSON.stringify((await entries()).filter((e) => e.kind.startsWith("runner.")).map((e) => e.data))} ${said()}`);
  const kinds = (await entries()).map((e) => e.kind);
  assert.deepEqual(kinds.filter((k) => k.startsWith("runner.")), ["runner.request", "runner.turn"]);
  assert.equal(await status(), "input_required/idle", "a parked pane waits for its person to attach");
  // Its cost is its booking (it has no usage row of its own: its turns are its session's), as its end's will be.
  assert.equal((await view()).cost.usd, parked.costUsd, "a parked pane reads the cost it booked");

  // An attach wakes it: a new claim, its home restored from the journal (the stand-in counts the lines it found).
  const woken = await paneAttach(server, SEAL_KEY, RUN, "codex", { waitMs: 30_000 });
  assert.ok(woken, `the attach found the woken session's hand-over: ${said()}`);
  await until(async () => (await lines()).length === 4, `the woken session's lines mirrored: ${said()}`);
  assert.deepEqual((await lines()).slice(2).map((line) => line.seen ?? line.mcp), [2, ["web_fetch", "web_search"]], "the woken session found its thread as it was");
  await sendCommand(server, RUN, { kind: "stop" });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state === "stopped" && now.runner === null && now;
  }, `the stop ends the pane: ${said()}`);
  assert.deepEqual([row.outcome, row.summary], ["cancelled", "stopped by a person"], "a pane takes no message that could reopen it: its stop ends it for good");
  assert.equal(await status(), "cancelled/idle", "a stopped pane reads as a stopped run does");
  assert.ok(row.costUsd > parked.costUsd, "the woken claim's request booked on the same run");
  assert.equal(sandbox.made.released, sandbox.made.count, "every sandbox let go");
  const stop = (await server.commands(RUN, 0)).find((one) => one.kind === "stop");
  assert.ok(stop.takenAt !== null && stop.refused === null, `the stop's row is taken by the end: ${JSON.stringify(stop)}`);
});

// The helper here only records the runner's calls. The real helper changes users in the image.
test("a Codex pane uses one runner slot through the final mirror and takes a fresh home on wake", { timeout: 60_000, skip: process.platform !== "linux" }, async (t) => {
  const dir = scratch(t, "pane-helper");
  const helper = join(dir, "runas");
  const events = join(dir, "events");
  writeFileSync(helper, `#!/bin/sh
set -eu
printf '%s %s %s\\n' "$1" "$2" "$3" >> "${events}"
if [ "$1" = run ]; then
  shift 3
  exec "$@"
fi
`, { mode: 0o755 });
  const calls = () => readFileSync(events, "utf8").trim().split("\n").map((line) => line.split(" "));
  const homes = () => calls().filter(([op]) => op === "own").map(([, , path]) => path);
  t.after(() => {
    if (!existsSync(events)) return;
    for (const home of homes()) {
      assert.match(home, /^\/tmp\/agentrun-pane-[a-zA-Z0-9]+$/);
      rmSync(home, { recursive: true, force: true });
    }
  });
  const isolation = { kind: "uid", helper, first: 7, slots: 1 };
  const { server, entries, logged } = await paneRun(t, { isolation, idleMs: 1_500, turnSettleMs: 100 });
  const seen = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).seen).filter((n) => n !== undefined);
  await until(async () => (await server.runs.get(RUN)).state === "parked", "the pane parks");
  assert.deepEqual(await seen(), [0]);
  assert.ok(await paneAttach(server, SEAL_KEY, RUN, "codex", { waitMs: 15_000 }));
  await until(async () => (await seen()).length === 2, "the restored thread grows again");
  assert.deepEqual(await seen(), [0, 2]);
  assert.equal(new Set(homes()).size, 2);
  assert.equal(JSON.parse(readFileSync(join(homes()[1], "private", "jail-args.json"), "utf8")).uid, 1008);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).runner === null, "the stopped claim releases its account");
  assert.ok(logged.some((line) => line.includes("pane_isolation: A")));
  const claim = ["reap", "own", "run", "run", "reap"];
  assert.deepEqual(calls().map(([op]) => op), [...claim, ...claim]);
  assert.ok(calls().every(([, slot]) => slot === "7"));
});

for (const [where, serverFacts] of [["shared", () => ({ host: "127.0.0.1", apiKeys: 1 })], ["unknown", undefined]]) {
  test(`Codex needs filesystem isolation before handover when the server is ${where}`, { timeout: 60_000 }, async (t) => {
    const paneCodex = { binary: APP_SERVER, boxBinary: "/fake/codex", jail: REFUSING_JAIL };
    const { server } = await paneRun(t, { hosted: { serverFacts, paneCodex } });
    await until(async () => (await server.runs.get(RUN)).state === "failed" || await readAgentAttach(server, SEAL_KEY, RUN, "codex"), "the startup decision");
    const row = await server.runs.get(RUN);
    assert.equal(row.state, "failed");
    assert.match(row.summary, /filesystem isolation/);
    assert.equal(await readAgentAttach(server, SEAL_KEY, RUN, "codex"), undefined);
  });
}

test("an owner-only pane on a host where the jail can't hold (neither tier) runs its CLI without it, logging pane_isolation: none and the jail's words; a jail that fails otherwise fails the pane; where it holds, pane_isolation: its tier", { timeout: 60_000 }, async (t) => {
  const { server, logged } = await paneRun(t, { hosted: { paneCodex: { binary: APP_SERVER, boxBinary: "/fake/codex", jail: REFUSING_JAIL } } });
  const said = () => logged.join("\n");
  await until(async () => (await readAgentAttach(server, SEAL_KEY, RUN, "codex")) !== undefined, `the pane is handed over: ${said()}`);
  assert.match(said(), /codex-attach: pane_isolation: none \(gate: a pane's CLI must signal its own processes and no other.*nothing ran\)/, said());
  assert.notEqual((await server.runs.get(RUN)).state, "failed");

  // A jail that fails for anything else (here a layer, on a host that has the tiers) fails the pane: it never runs bare.
  const broken = join(scratch(t, "pane-broken-jail"), "jail");
  writeFileSync(broken, `#!/bin/sh\necho "agentrun-jail: files: landlock_add_rule /opt: permission denied; nothing ran" >&2\nexit 126\n`, { mode: 0o755 });
  const failing = await paneRun(t, { hosted: { paneCodex: { binary: APP_SERVER, boxBinary: "/fake/codex", jail: broken } } });
  await until(async () => (await failing.server.runs.get(RUN)).state === "failed", `the pane fails: ${failing.logged.join("\n")}`);
  assert.match((await failing.server.runs.get(RUN)).summary, /the pane's jail .* failed its probe, so the pane doesn't run: files: landlock_add_rule/);
  // Said in the runner's log too, with why, not only on the run's row.
  assert.match(failing.logged.join("\n"), new RegExp(`pane ${RUN}: Codex failed: the pane's jail .* failed its probe, so the pane doesn't run: files: landlock_add_rule`), failing.logged.join("\n"));
  assert.equal(await readAgentAttach(failing.server, SEAL_KEY, RUN, "codex"), undefined, "nothing handed over");
  // Its class, on the end the run's error is served from: its start failed before its session, so no model was called.
  // The run's setup failed (the computer's jail), never its CLI's or its model's error, and no model named.
  const failedView = await viewOverStore(failing.server, RUN, { origin: "https://run.test", serverSecrets: () => [], sealKey: SEAL_KEY });
  assert.deepEqual(failedView.error?.details, { reason: "setup" }, JSON.stringify(failedView.error));
  assert.doesNotMatch(failedView.error?.message ?? "", /model/i, JSON.stringify(failedView.error));
  const ends = (await failing.entries()).filter((e) => e.kind === KINDS.end);
  assert.deepEqual(ends.map((e) => [e.data.state, e.data.cause]), [["failed", "setup"]], JSON.stringify(ends));
  assert.doesNotMatch(ends[0].data.error, /model/i, JSON.stringify(ends));

  const jailed = await paneRun(t, { hosted: { serverFacts: () => ({ runner: { placement: "separate" } }) } });
  await until(async () => (await readAgentAttach(jailed.server, SEAL_KEY, RUN, "codex")) !== undefined, `the jailed pane is handed over: ${jailed.logged.join("\n")}`);
  assert.match(jailed.logged.join("\n"), /codex-attach: pane_isolation: B\b/);
});

test("a mirror whose journal write failed is tried again at the next tick: the thread's lines land once, none lost or doubled", { timeout: 120_000 }, async (t) => {
  let failed = 0;
  // The first write of a thread's lines refused, as a store's blip would; every other write goes through.
  const journalOf = (real) => new Proxy(real, {
    get(target, key) {
      if (key === "commit") {
        return async (batches, ...rest) => {
          if (failed === 0 && batches.flat().some((w) => w.type === "entry" && w.value.kind === ROLLOUT)) {
            failed += 1;
            throw new Error("the store refused the write");
          }
          return target.commit(batches, ...rest);
        };
      }
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const { server, entries, logged } = await paneRun(t, { journalOf });
  const said = () => logged.join("\n");
  const lines = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  await until(async () => (await lines()).length === 2, `the thread's lines mirrored after the failed write: ${said()}`);
  assert.equal(failed, 1, "one write was refused");
  assert.match(said(), /its session files could not be mirrored: the store refused the write/);
  assert.deepEqual((await lines()).map((line) => line.seen ?? line.mcp), [0, ["web_fetch", "web_search"]], "each line once, in order");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("a pane's sandbox found lost is let go, so the session's next need makes a new one rather than every command answering the loss; a loss told again for the one let go drops nothing", { timeout: 120_000 }, async (t) => {
  const { server, sandbox, logged } = await paneRun(t);
  const said = () => logged.join("\n");
  assert.ok(await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`));
  await until(() => sandbox.made.started.length === 1, "the sandbox started its first process");
  assert.equal(sandbox.made.count, 1);
  assert.equal(typeof sandbox.made.lost[0], "function", "the pane's claim is told of a loss");
  sandbox.made.lost[0]("the sandbox was lost");
  await until(() => sandbox.made.released === 1, `the lost sandbox let go: ${said()}`);
  assert.match(said(), /the sandbox goes \(it was lost: the sandbox was lost\)/);
  sandbox.made.lost[0]("the sandbox was lost");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(sandbox.made.released, 1, "a loss told again for the one already let go drops nothing");
  assert.equal((await server.runs.get(RUN)).state, "running", "the pane goes on");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("a person's stop ends a pane's run without waiting on its sandbox's release (Archil's takes about 30 s): the run reads stopped while the release runs on; the release ends once, with the claim's holds still held, and ends the sandbox's interval once, after the run's end", { timeout: 120_000 }, async (t) => {
  let finish;
  const releaseWaits = new Promise((resolve) => (finish = resolve));
  t.after(() => finish());
  const { server, sandbox, logged } = await paneRun(t, { releaseWaits, intervals: true });
  const said = () => logged.join("\n");
  const intervals = () => server.computerIntervals.forRun(RUN);
  assert.ok(await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`));
  await until(() => sandbox.made.count === 1, `the session's sandbox made: ${said()}`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(() => sandbox.made.releasing === 1, `the stop lets the sandbox go: ${said()}`);
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state === "stopped" && now;
  }, `the run reads stopped while its sandbox's release still runs: ${said()}`, 10_000);
  assert.deepEqual([row.outcome, row.summary], ["cancelled", "stopped by a person"]);
  assert.equal(sandbox.made.released, 0, "the release is still running");
  assert.deepEqual((await intervals()).map((one) => [one.providerId, one.endedAt]), [["box-1", null]], "the sandbox's time runs on, open, until its delete answers");
  finish();
  await until(() => sandbox.made.released === 1, `the release ends: ${said()}`);
  assert.equal(sandbox.made.heldAtRelease, true, "the claim's holds (its Archil keys, its signal) were still held when the release ended");
  const [ended] = await intervals();
  assert.ok(ended.endedAt !== null && ended.endedAt >= row.endedAt, `the interval ends at the delete's answer, after the run's end: ${JSON.stringify(ended)}`);
  // The run's end sweep or the janitor deleting it again later finds it gone: an interval ends once.
  await intervalWrites(server).ended("archil", "box-1");
  assert.deepEqual((await intervals()).map((one) => [one.providerId, one.endedAt]), [["box-1", ended.endedAt]], "a later end changes nothing");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual([sandbox.made.releasing, sandbox.made.released, sandbox.made.count], [1, 1, 1], "one sandbox, let go once");
  assert.doesNotMatch(said(), /release failed/);
});

const LOST_WORDS = "The run's final sync did not finish within 45 s, so files written in its computer since the last sync may be missing from the run's folder.";

// The real order: a person's stop writes the run's end first, and the copy is given up after it, under a claim that is over.
// What the run costs, how it ended and when its computer's time ends read the same with the note, with none and with one
// the store could not write.
for (const [how, lostFirst] of [["while its session's sandbox goes", false], ["while a sandbox found lost before the stop still goes", true]]) test(`a pane's sandbox release that gives up the last copy of its folder after a person's stop wrote the run's end still says so on the run, and changes no figure of it (${how})`, { timeout: 120_000 }, async (t) => {
  const ends = {};
  for (const note of ["written", "none", "failing"]) await t.test(note, async (t) => {
    let give;
    const late = new Promise((resolve) => (give = resolve));
    t.after(() => give());
    const { server, store, sandbox, logged, entries } = await paneRun(t, { intervals: true, metered: true, ...(note === "none" ? { releaseWaits: late } : { copyLost: { waitedMs: 45_000, held: 30_000, until: late } }) });
    const said = () => logged.join("\n");
    if (note === "failing") store.runs.copyLostAfterEnd = async () => { throw new Error("the store is away"); };
    assert.ok(await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`));
    await until(() => sandbox.made.started.length === 1, `the session's sandbox made: ${said()}`);
    if (lostFirst) {
      sandbox.made.lost[0]("the sandbox was lost");
      await until(() => sandbox.made.releasing === 1, `the lost sandbox goes: ${said()}`);
    }
    await sendCommand(server, RUN, { kind: "stop" });
    const ended = await until(async () => {
      const row = await server.runs.get(RUN);
      return row.state === "stopped" && row;
    }, `the run reads stopped while the copy is still waited for: ${said()}`, 10_000);
    assert.equal(sandbox.made.released, 0, "the release runs on past the end");
    assert.equal(sandbox.made.last.at(-1), true, "its last copy tries the files not saved once more");
    assert.equal((await entries()).at(-1).kind, KINDS.end, "the end is written, and no note before it");
    give();
    await until(() => sandbox.made.released === sandbox.made.count, `the sandbox goes: ${said()}`);
    assert.equal(sandbox.made.noteFailed?.message, note === "failing" ? "the store is away" : undefined);
    const failed = folderSyncFailedOf(await entries());
    assert.deepEqual([failed?.reason, failed?.message], note === "written" ? ["timeout", LOST_WORDS] : [undefined, undefined]);
    assert.deepEqual(await server.runs.get(RUN), ended, "the run's row (its state, end, cost and metrics) is as its end wrote it");
    const view = await viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [], sealKey: SEAL_KEY });
    assert.equal(view.folder_sync_failed?.message, note === "written" ? LOST_WORDS : undefined, "the run's view says it");
    assert.equal(view.cost.usd, ended.costUsd, "the run's view reads the cost its end wrote");
    const intervals = await server.computerIntervals.forRun(RUN);
    assert.ok(intervals.length > 0 && intervals.every((one) => one.endedAt !== null), "its computer's time has ended");
    ends[note] = [ended.state, ended.outcome, ended.summary, view.status, view.cost.usd === null, intervals.length];
  });
  assert.deepEqual([ends.none, ends.failing], [ends.written, ends.written], "the same with no note and with one that failed");
});

test("a pane parked by its idle time waits for its sandbox's release, whose note of a last copy given up is on the run before it reads parked, and still after its session is woken", { timeout: 120_000 }, async (t) => {
  let give;
  const late = new Promise((resolve) => (give = resolve));
  t.after(() => give());
  const { server, sandbox, logged, entries } = await paneRun(t, { idleMs: 300, copyLost: { waitedMs: 45_000, held: 30_000, until: late } });
  const said = () => logged.join("\n");
  await until(() => sandbox.made.releasing === 1, `its idle time lets the sandbox go: ${said()}`);
  assert.equal((await server.runs.get(RUN)).state, "running", "not parked while the copy is waited for");
  give();
  await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks: ${said()}`);
  assert.equal(sandbox.made.noteFailed, undefined);
  assert.equal(folderSyncFailedOf(await entries())?.message, LOST_WORDS);
  assert.ok(await paneAttach(server, SEAL_KEY, RUN, "codex", { waitMs: 30_000 }), `an attach wakes it: ${said()}`);
  assert.equal(folderSyncFailedOf(await entries())?.message, LOST_WORDS, "the woken run still says it");
});

for (const [where, ownProcesses] of [["in its runner", false], ["in a process of its own", true]]) test(`a pane's sandbox time is booked on the run's ledger at its provider's price, as a headless run's computer time is (${where}): Archil's list price, its usage lines priced, its interval's booked time counted, and the run's end cost holding it`, { timeout: 120_000 }, async (t) => {
  const { server, sandbox, logged } = await paneRun(t, { intervals: true, metered: true, ownProcesses });
  const said = () => logged.join("\n");
  assert.ok(await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`));
  await until(() => sandbox.made.count === 1, `the session's sandbox made: ${said()}`);
  assert.ok(sandbox.made.compute?.ledger?.paid, "the pane hands its sandbox's claim the run's ledger for its time");
  // A second or so of 2 vCPUs and 4 GiB at Archil's list price: a figure, never unpriced.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  await sendCommand(server, RUN, { kind: "stop" });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state === "stopped" && now.runner === null && now;
  }, `the stop ends the pane: ${said()}`);
  const usage = await runUsageOverStore(server, RUN);
  const compute = usage.lines.filter((line) => line.meter === "compute_time");
  assert.deepEqual(compute.map((line) => [line.provider, line.resource, line.basis]).sort(), [["archil", "memory", "estimate"], ["archil", "vcpu", "estimate"]], `its sandbox's time is priced: ${JSON.stringify(compute)}`);
  for (const line of compute) assert.ok(typeof line.usd === "number" && line.usd > 0, `a priced line has its dollars: ${JSON.stringify(line)}`);
  const computeUsd = compute.reduce((sum, line) => sum + line.usd, 0);
  const tokensUsd = usage.lines.filter((line) => line.meter === "tokens").reduce((sum, line) => sum + (line.usd ?? 0), 0);
  assert.ok(row.costUsd >= tokensUsd + computeUsd - 1e-9, `the run's end cost holds its sandbox's time: ${row.costUsd} vs ${tokensUsd} + ${computeUsd}`);
  const [interval] = await server.computerIntervals.forRun(RUN);
  assert.ok(interval.bookedMs > 0, `its interval counts the booked time: ${JSON.stringify(interval)}`);
});

test("a capped pane whose cap has no room for its sandbox's next stretch lets that sandbox go, in the cap's words, as a headless run parks at its cap; the time it ran is booked", { timeout: 120_000 }, async (t) => {
  // The meter's stretches are the test's: one tick, by hand. A timer the meter cancels is gone: it sets its first one anew
  // when its clock moved on while it started.
  const ticks = new Set();
  const every = (tick) => {
    const timer = () => tick();
    ticks.add(timer);
    return () => ticks.delete(timer);
  };
  // $1 a vCPU-second: one 300 s stretch of 2 vCPUs is $600, past a $1 cap, while the stretch it ran is a few dollars.
  const { server, sandbox, logged } = await paneRun(t, { intervals: true, metered: true, every, launched: { max_cost_usd: 1 }, hostEnv: { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_ARCHIL: "1" } });
  const said = () => logged.join("\n");
  assert.ok(await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`));
  await until(() => sandbox.made.count === 1 && ticks.size === 1, `the session's sandbox made and metered: ${said()}`);
  await new Promise((resolve) => setTimeout(resolve, 200));
  [...ticks][0]();
  await until(() => sandbox.made.released === 1, `the refused stretch lets the sandbox go: ${said()}`);
  assert.match(said(), /its sandbox goes, its cap has no room for its next stretch/);
  assert.equal((await server.runs.get(RUN)).state, "running", "the pane itself goes on: its next sandbox is the cap's to refuse");
  const [interval] = await server.computerIntervals.forRun(RUN);
  assert.ok(interval.bookedMs > 0, `the stretch it ran is booked, owed, past the cap: ${JSON.stringify(interval)}`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("paneBoxLedger: nothing is judged or booked until the pane's ledger is opened, then each step goes to it; a claim that ends first fails every wait rather than holding it for good", async () => {
  const admitted = [];
  let paid;
  const opened = paneBoxLedger(() => paid, async () => {});
  assert.equal(opened.ledger.judges(), false);
  const waiting = opened.ledger.paid.admit({ id: "a", name: "x", holdUsd: 1, basis: "b" });
  paid = { admit: async (request) => (admitted.push(request.id), { booked: false }), settle: async () => ({}) };
  opened.opened();
  await waiting;
  await opened.ledger.judged();
  assert.equal(opened.ledger.judges(), true);
  assert.deepEqual(admitted, ["a"], "a step asked before the ledger opened goes to it once it is");
  opened.never();
  await opened.ledger.judged();

  const ended = paneBoxLedger(() => undefined, async () => {});
  const stuck = ended.ledger.paid.admit({ id: "b", name: "x", holdUsd: 1, basis: "b" });
  ended.never();
  await assert.rejects(stuck, /ended before its ledger was opened/);
  await assert.rejects(ended.ledger.judged(), /ended before its ledger was opened/);
  ended.opened();
  await assert.rejects(ended.ledger.judged(), /ended before its ledger was opened/, "an open after the end changes nothing");
  assert.equal(ended.ledger.judges(), false);
});

test("a runner gone between a stopped pane's end and its sandbox's release: the run is final with the sandbox's interval open, and the end sweep's or the janitor's delete ends it, once; the release's own answer after it changes nothing", { timeout: 120_000 }, async (t) => {
  let finish;
  const releaseWaits = new Promise((resolve) => (finish = resolve));
  t.after(() => finish());
  const { server, sandbox, logged } = await paneRun(t, { releaseWaits, intervals: true });
  const said = () => logged.join("\n");
  const intervals = async () => (await server.computerIntervals.forRun(RUN)).map((one) => [one.providerId, one.endedAt]);
  assert.ok(await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`));
  await until(() => sandbox.made.count === 1, `the session's sandbox made: ${said()}`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the run reads stopped: ${said()}`, 10_000);
  // What a crash here leaves: a final run, its sandbox's interval open (computer-janitor.test.mjs: a computer the sweep
  // deleted ends its run's interval at the sweep's time). The sweep's delete answers first.
  assert.deepEqual(await intervals(), [["box-1", null]]);
  await intervalWrites(server, undefined, () => 1_234).ended("archil", "box-1");
  assert.deepEqual(await intervals(), [["box-1", 1_234]], "the sweep's delete ends it");
  finish();
  await until(() => sandbox.made.released === 1, `the release ends: ${said()}`);
  assert.deepEqual(await intervals(), [["box-1", 1_234]], "the release's answer after the sweep's ends nothing again");
});

for (const end of ["parked", "failed", "stopped"]) storeTest(`a pane waits for a release already in progress unless a person stops it: ${end}`, { timeout: 60_000 }, async (t) => {
  const { codexDriver } = await import("../dist/runner/pane-drivers.js");
  const deleted = Promise.withResolvers();
  t.after(() => deleted.resolve());
  let stopped = false;
  let metering = false;
  const every = () => {
    metering = true;
    return () => { metering = false; };
  };
  t.mock.method(codexDriver, "start", async ({ common }) => {
    const box = sharedBox(common.makeBox, 60_000, common.clock);
    const held = await box.get(() => undefined);
    void box.drop("process start timed out", held, "idle");
    return {
      ended: new Promise(() => {}),
      async stop() {
        await box.drop("the session stopped");
        stopped = true;
        if (end === "failed") throw new Error("session cleanup failed");
      },
    };
  });
  const schema = onPostgres ? await freshSchema() : undefined;
  const { server, sandbox, logged } = await paneRun(t, {
    storeOpen: (options) => openStore({ ...options, url: PG_URL ?? "", env: { ...process.env, ...(schema && { AGENTRUN_STORE_SCHEMA: schema }) } }),
    idleMs: 100, mirrorMs: 20, metered: true, every, intervals: true, releaseWaits: deleted.promise,
  });
  if (schema) t.after(() => dropSchema(schema));
  await until(() => stopped && sandbox.made.releasing === 1, `the session ended during release: ${logged.join("\n")}`);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal((await server.runs.get(RUN)).state, "running");
  assert.equal(metering, true);
  if (end === "stopped") {
    await sendCommand(server, RUN, { kind: "stop" });
    await until(async () => (await server.runs.get(RUN)).state === "stopped", "a person's stop still ends the run immediately");
    assert.equal(sandbox.made.released, 0);
  }
  deleted.resolve();
  await until(async () => sandbox.made.released === 1 && (await server.runs.get(RUN)).state === end, "release finished once");
  assert.equal(metering, false);
  const [interval] = await server.computerIntervals.forRun(RUN);
  assert.ok(interval.endedAt !== null && interval.bookedMs >= 250);
});

test("a pane with no stop is unchanged: its park still waits for its sandbox's release before the run reads parked", { timeout: 120_000 }, async (t) => {
  let finish;
  const releaseWaits = new Promise((resolve) => (finish = resolve));
  t.after(() => finish());
  const { server, sandbox, logged } = await paneRun(t, { idleMs: 1_500, turnSettleMs: 100, releaseWaits, intervals: true });
  const said = () => logged.join("\n");
  await until(() => sandbox.made.releasing === 1, `the park lets the sandbox go: ${said()}`, 30_000);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.equal((await server.runs.get(RUN)).state, "running", "not parked while its release runs");
  finish();
  await until(async () => (await server.runs.get(RUN)).state === "parked", `parked once the release ends: ${said()}`);
  assert.equal(sandbox.made.released, 1);
  assert.equal((await server.computerIntervals.forRun(RUN))[0].endedAt !== null, true, "its interval ended at the release");
});

test("a stop closes the session's attached clients as the run ends, with a close frame that says so: a TLS edge in between passes a frame on at once, where it may hold a bare TCP close for seconds", { timeout: 120_000 }, async (t) => {
  const { WebSocket } = await import("ws");
  const { server, logged } = await paneRun(t);
  const said = () => logged.join("\n");
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  const ws = new WebSocket(`ws://127.0.0.1:${handover.port}`, { headers: { authorization: `Bearer ${handover.token}` } });
  await new Promise((resolve, reject) => (ws.once("open", resolve), ws.once("error", reject)));
  const closed = new Promise((resolve) => ws.once("close", (code, reason) => resolve({ code, reason: String(reason) })));
  await sendCommand(server, RUN, { kind: "stop" });
  assert.deepEqual(await closed, { code: 1000, reason: "the run ended" }, `told in a close frame, not dropped (1006): ${said()}`);
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("a live pane's run reads working while its turn works and between turns once it ends", { timeout: 120_000 }, async (t) => {
  const statusOf = async (server) => {
    const now = await viewOverStore(server, RUN, { origin: "", serverSecrets: () => [], sealKey: SEAL_KEY });
    return `${now.status}/${now.state}`;
  };

  // Codex: its session's first model request is held until the test lets it answer.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const codex = await paneRun(t, { turnSettleMs: 200, answer: (res, n) => (n === 1 ? (void held.then(() => res.writeHead(500).end()), true) : false) });
  await until(() => readAgentAttach(codex.server, SEAL_KEY, RUN, "codex"), `the codex session handed over: ${codex.logged.join("\n")}`);
  await until(() => codex.requests.length === 1, "its model request is in flight");
  assert.equal(await until(async () => ((await statusOf(codex.server)) === "working/working" ? "working/working" : undefined), "working mid-turn", 5_000).catch(async () => statusOf(codex.server)), "working/working", "a codex pane mid-turn reads working");
  release();
  assert.equal(await until(async () => ((await statusOf(codex.server)) === "working/idle" ? "working/idle" : undefined), "between turns").catch(async () => statusOf(codex.server)), "working/idle", "the turn's end reaches the run: between turns");
});

async function retriesBusyPublication(t, requests) {
  const schema = onPostgres ? await freshSchema() : undefined;
  const storeOpen = (options) => openStore({
    ...options,
    url: PG_URL ?? "",
    env: { ...process.env, ...(schema ? { AGENTRUN_STORE_SCHEMA: schema } : {}) },
  });
  let failed = 0;
  let started = 0;
  let overlapped = false;
  const onWork = () => { started += 1; };
  channel(workStarted).subscribe(onWork);
  t.after(() => channel(workStarted).unsubscribe(onWork));
  const journalOf = (real) => new Proxy(real, {
    get(target, key) {
      if (key === "commit") {
        return async (batches, ...rest) => {
          const busy = batches.flat().some((write) => write.type === "entry" && write.value.kind === PANE_TURN && write.value.data?.busy === true);
          if (busy && failed === 0) {
            failed = 1;
            throw new Error("the busy turn write was refused");
          }
          const firstReceipt = batches.flat().some((write) => write.type === "entry" && write.value.kind === RUNNER_RECORDS.turn && write.value.data?.turn === 1);
          if (requests === 2 && firstReceipt) {
            await until(() => started >= 2, "the second request starts before the first receipt commits", 5_000);
            overlapped = true;
          }
          return target.commit(batches, ...rest);
        };
      }
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const held = Promise.withResolvers();
  const active = Promise.withResolvers();
  t.after(() => held.resolve());
  let pane;
  try {
    pane = await paneRun(t, {
      storeOpen,
      journalOf,
      turnSettleMs: 200,
      instructions: `Code. [fake: model requests only] [fake: ${requests} requests together]`,
      async answer(_res, n) {
        if (n === requests) {
          active.resolve(true);
          await held.promise;
        }
        return false;
      },
    });
  } catch (error) {
    if (schema) await dropSchema(schema);
    throw error;
  }
  if (schema) t.after(() => dropSchema(schema));
  const said = () => pane.logged.join("\n");
  const statusOf = async () => {
    const now = await viewOverStore(pane.server, RUN, { origin: "", serverSecrets: () => [], sealKey: SEAL_KEY });
    return `${now.status}/${now.state}`;
  };
  await Promise.race([active.promise, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error(`the held request did not start: ${said()}`)), 10_000);
    t.after(() => clearTimeout(timer));
  })]);
  if (requests === 2) await until(() => overlapped, "the first receipt reached the second admission");
  assert.equal(failed, 1, "the first busy write was refused once");
  assert.equal(pane.requests.length, requests);
  assert.equal(started, requests, "only model requests contribute to the admission count");
  assert.equal(await until(async () => ((await statusOf()) === "working/working" ? "working/working" : undefined), "the held request reads busy", 5_000).catch(statusOf), "working/working");
  held.resolve();
  assert.equal(await until(async () => ((await statusOf()) === "working/idle" ? "working/idle" : undefined), "the settled turn reads idle").catch(statusOf), "working/idle");
  const entries = await pane.entries();
  assert.deepEqual(entries.filter((entry) => entry.kind === PANE_TURN).slice(-2).map((entry) => entry.data.busy), [true, false], "activity ends with the successful start and idle marker in order");
  assert.deepEqual(entries.filter((entry) => entry.kind === RUNNER_RECORDS.turn).map((entry) => entry.data.turn), requests === 1 ? [1] : [1, 2]);
}

for (const [scenario, requests] of [["overlapping requests", 2], ["one long request", 1]]) {
  storeTest(`a pane retries a failed busy publication during ${scenario}, on either store`, { timeout: 120_000 }, (t) => retriesBusyPublication(t, requests));
}

/** A fake GitHub: installation 777 covers acme/widgets, a token minted for it at each ask, and each revoke kept. */
async function fakeGitHubApp(t) {
  const minted = [];
  const revoked = [];
  const gh = createServer((req, res) => {
    req.resume().on("end", () => {
      const answer = (status, doc) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(doc));
      if (req.url === "/repos/acme/widgets/installation") return answer(200, { id: 777 });
      if (req.method === "POST" && req.url === "/app/installations/777/access_tokens") {
        const token = `not-a-secret-ghs-pane-${minted.length + 1}`;
        minted.push(token);
        return answer(201, { token, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
      }
      if (req.method === "DELETE" && req.url === "/installation/token") return revoked.push(String(req.headers.authorization).replace(/^Bearer /, "")), res.writeHead(204).end();
      return answer(404, { message: "Not Found" });
    });
  });
  await new Promise((resolve) => gh.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => gh.close(resolve)));
  return { api: `http://127.0.0.1:${gh.address().port}`, minted, revoked };
}

/** A Codex pane of an agent granted a GitHub App MCP server's tool: the server's token is minted for each claim (the
 *  claim's MCP, passed to the pane loop to hold), and revoked at GitHub when the claim lets it go. `binary`: the
 *  app-server the pane runs (the stand-in by default). */
async function githubAppPane(t, { idleMs = 60_000, binary } = {}) {
  const { generateKeyPairSync } = await import("node:crypto");
  const { seal } = await import("../dist/sealing.js");
  const { registryPin } = await import("./store-helpers.mjs");
  const { startFakeMcp } = await import("./fixtures/fake-mcp-server.mjs");
  const github = await fakeGitHubApp(t);
  const fake = await startFakeMcp({ token: (authorization) => /^Bearer not-a-secret-ghs-pane-/.test(authorization ?? "") });
  t.after(() => fake.close());
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const add = { name: "add", title: "Add", description: "Add two numbers.", input_schema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] }, annotations: { readOnlyHint: true } };
  const revised = async (server) => {
    for (const [field, value] of [["app_id", "4242"], ["private_key", privateKey], ["slug", "agentrun-test-app"]]) {
      await server.triggerSettings.put({ adapter: "github", scope: "server", field, sealed: seal(SEAL_KEY, Buffer.from(value, "utf8"), `trigger_settings|github|server|${field}`).toString("base64") });
    }
    await server.mcp.put({ name: "gh", url: fake.url, auth: "github_app", tools: [add], sealed: null });
    return { body: { tools: ["mcp:gh/add"], approvals: "never" }, mcpPin: await registryPin(server) };
  };
  const run = await paneRun(t, {
    idleMs,
    revised,
    launched: { input: { content: "Fix https://github.com/acme/widgets" } },
    hosted: { mcpLoopback: true, githubApi: github.api, githubMcpOrigin: new URL(fake.url).origin, ...(binary ? { paneCodex: { binary, boxBinary: "/fake/codex" } } : {}) },
  });
  const state = async (want) => until(async () => {
    const row = await run.server.runs.get(RUN);
    return row.state === want && row.runner === null && row;
  }, `the pane ${want}: ${run.logged.join("\n")}`, 60_000);
  // The revoke is sent as the token is let go, best effort: it lands with the claim's end, or soon after.
  const revokedAll = async (what) => until(() => github.minted.length > 0 && github.minted.every((token) => github.revoked.includes(token)), `${what}: minted ${JSON.stringify(github.minted)}, revoked ${JSON.stringify(github.revoked)}`, 10_000);
  return { ...run, github, state, revokedAll };
}

/** An app-server for `paneCodex.binary`: the stand-in, ended with `code` after `ms` (0: ended before it says where it
 *  listens, so the session's start throws). */
function endingAppServer(t, ms, code) {
  const file = join(scratch(t, "ending-app-server"), "app-server.mjs");
  writeFileSync(file, ms === 0 ? `#!/usr/bin/env node\nprocess.exit(${code});\n` : `#!/usr/bin/env node\nawait import(${JSON.stringify(APP_SERVER)});\nsetTimeout(() => process.exit(${code}), ${ms});\n`, { mode: 0o755 });
  return file;
}

/** An app-server for `paneCodex.binary` that ends itself (exit 0, as Codex's ends on a SIGTERM) once `flag` exists: the
 *  CLI a stop's signal to the runner's whole process group (Ctrl+C on the terminal, a systemd stop) ends at once. */
function flaggedAppServer(t) {
  const dir = scratch(t, "flagged-app-server");
  const flag = join(dir, "end");
  const file = join(dir, "app-server.mjs");
  writeFileSync(file, `#!/usr/bin/env node\nimport { existsSync } from "node:fs";\nawait import(${JSON.stringify(APP_SERVER)});\nsetInterval(() => existsSync(${JSON.stringify(flag)}) && process.exit(0), 20);\n`, { mode: 0o755 });
  return { file, flag };
}

test("a dedicated Codex session stops waiting when its CLI ignores EOF and the account cleanup cannot signal it", { timeout: 25_000, skip: process.platform !== "linux" }, async (t) => {
  const root = scratch(t, "codex-stop");
  const helper = join(root, "helper");
  writeFileSync(helper, '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o755 });
  const app = flaggedAppServer(t);
  const logged = [];
  let kills = 0;
  const session = await startCodexAttach({
    runId: RUN, home: join(root, "home"), dir: join(root, "private"), path: process.env.PATH,
    claim: { signal: new AbortController().signal, underClaim: (operation) => operation() },
    binary: app.file, boxBinary: "/fake/codex", jail: FAKE_JAIL,
    paneSlot: { root, prepare: async () => ({ helper, slot: 0, uid: 1001, kill: async () => { kills++; } }), release: async () => {} },
    makeBox: async () => { throw new Error("no sandbox needed"); },
    model: { model: "gpt-5.4-mini", origin: "https://example.com", credential: () => "unused", fetch: async () => new Response(null, { status: 503 }) },
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => {} },
    hand: { put: async () => true, drop: async () => {} },
    log: (line) => logged.push(line),
  });
  try {
    await session.stop();
    assert.equal(kills, 1);
    assert.ok(logged.some((line) => line.includes("handing off to slot cleanup")));
  } finally {
    writeFileSync(app.flag, "");
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
});

test("a pane whose CLI ends as its runner closes (a stop's signal to the whole process group, heard first) is handed back, not failed", { timeout: 120_000 }, async (t) => {
  const app = flaggedAppServer(t);
  const { server, runner, logged, entries } = await paneRun(t, { hosted: { paneCodex: { binary: app.file, boxBinary: "/fake/codex", jail: FAKE_JAIL } } });
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  // The CLI's death is heard first; the runner's own signal is handled a moment later (runner.ts RUN_GONE_CLOSE_WAIT_MS).
  writeFileSync(app.flag, "");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await runner.close();
  const row = await server.runs.get(RUN);
  assert.notEqual(row.state, "failed", `the machine's stop failed the pane: ${JSON.stringify(row)} ${said()}`);
  assert.equal(row.runner, null, "its claim was let go");
  assert.deepEqual((await entries()).filter((e) => e.kind === KINDS.end), [], "no end written: the next claim resumes it");
});

test("a person's stop that lands while a pane whose CLI ended waits on its runner's close still ends it, stopped: never handed back", { timeout: 120_000 }, async (t) => {
  const app = flaggedAppServer(t);
  const { server, runner, logged, entries } = await paneRun(t, { hosted: { paneCodex: { binary: app.file, boxBinary: "/fake/codex", jail: FAKE_JAIL } } });
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  // The CLI ends with nobody stopping it, so the pane waits on its runner's close (RUN_GONE_CLOSE_WAIT_MS); a person's
  // stop lands in that wait, and the runner closes before it ends.
  writeFileSync(app.flag, "");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await sendCommand(server, RUN, { kind: "stop" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await runner.close();
  const row = await server.runs.get(RUN);
  assert.deepEqual([row.state, row.outcome, row.summary, row.runner], ["stopped", "cancelled", "stopped by a person", null], `the person's stop ends the pane: ${JSON.stringify(row)} ${said()}`);
  assert.equal((await entries()).filter((e) => e.kind === KINDS.end).length, 1, "its end is written once");
  const stop = (await server.commands(RUN, 0)).find((one) => one.kind === "stop");
  assert.ok(stop.takenAt !== null && stop.refused === null, `the stop's row is taken by the end: ${JSON.stringify(stop)}`);
});

test("a pane whose CLI ends with no runner closing still fails, in the same words", { timeout: 120_000 }, async (t) => {
  const app = flaggedAppServer(t);
  const { server, logged } = await paneRun(t, { hosted: { paneCodex: { binary: app.file, boxBinary: "/fake/codex", jail: FAKE_JAIL } } });
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  writeFileSync(app.flag, "");
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state === "failed" && now.runner === null && now;
  }, `the pane fails: ${said()}`);
  assert.equal(row.summary, "Codex's session ended: app-server exited (0)");
  // Still its CLI's own error, served with its model: a CLI that ran and ended is never the harness missing.
  const view = await viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [], sealKey: SEAL_KEY });
  assert.deepEqual(view.error?.details, { reason: "harness_error", model: "openai/gpt-5.4-mini" }, JSON.stringify(view.error));
});

/** A fetch of the pane's Codex on the runner, run as runnerCodex runs its own (codexOnRunner), that waits on a child of
 *  its shell until something signals it: the child's pid written to `pid` once it runs. */
function stalledFetch(t) {
  const pid = join(scratch(t, "stalled-fetch"), "pid");
  return { pid, fetch: () => codexOnRunner(`set -eu\nsleep 60 &\necho $! > ${JSON.stringify(pid)}\nwait $!`) };
}

/** The pid `fetching`'s child wrote, once the pane waits on the fetch to start its CLI (it says what the CLI is told
 *  right before): a signal then ends the step before the session, never the setup before it. */
async function fetchWaitedOn(fetching, logged) {
  const said = () => logged.join("\n");
  await until(() => /Codex is told \d+ bytes of instructions/.test(said()), `the pane waits on its Codex: ${said()}`);
  return Number(await until(() => existsSync(fetching.pid) && readFileSync(fetching.pid, "utf8").trim(), `the fetch runs: ${said()}`));
}

test("a pane whose Codex fetch on the runner a machine's stop ends as its runner closes is handed back, not failed, and the next runner starts it", { timeout: 120_000 }, async (t) => {
  const fetching = stalledFetch(t);
  const { server, runner, another, logged, entries } = await paneRun(t, { hosted: { paneCodex: { fetch: fetching.fetch, boxBinary: "/fake/codex", jail: FAKE_JAIL } } });
  const said = () => logged.join("\n");
  // The stop's signal reaches the fetch's child first (its shell exits 143, "Terminated"); the runner's own is handled a
  // moment later (runner.ts RUN_GONE_CLOSE_WAIT_MS).
  process.kill(await fetchWaitedOn(fetching, logged), "SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await runner.close();
  const row = await server.runs.get(RUN);
  assert.notEqual(row.state, "failed", `the machine's stop failed the pane before its session: ${JSON.stringify(row)} ${said()}`);
  assert.equal(row.runner, null, "its claim was let go");
  assert.deepEqual((await entries()).filter((e) => e.kind === KINDS.end), [], "no end written: the next claim starts it");
  // The next runner claims it and its Codex starts there.
  another({ paneCodex: { binary: APP_SERVER, boxBinary: "/fake/codex", jail: FAKE_JAIL } });
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the next runner's session is handed over: ${said()}`);
  const resumed = await server.runs.get(RUN);
  assert.equal(resumed.runner, "runner-b", JSON.stringify(resumed));
  assert.notEqual(resumed.state, "failed", JSON.stringify(resumed));
});

test("a pane whose Codex fetch on the runner fails with no runner closing fails as the harness not available here, never as its model's error", { timeout: 120_000 }, async (t) => {
  // Signalled too, but by nothing that closes the runner: the run fails once the runner's close does not come.
  const fetching = stalledFetch(t);
  const signalled = await paneRun(t, { hosted: { paneCodex: { fetch: fetching.fetch, boxBinary: "/fake/codex", jail: FAKE_JAIL } } });
  process.kill(await fetchWaitedOn(fetching, signalled.logged), "SIGTERM");
  const row = await until(async () => {
    const now = await signalled.server.runs.get(RUN);
    return now.state === "failed" && now.runner === null && now;
  }, `the pane fails: ${signalled.logged.join("\n")}`);
  assert.match(row.summary, /^Codex \S+ on the runner: /, JSON.stringify(row));
  const view = await viewOverStore(signalled.server, RUN, { origin: "https://run.test", serverSecrets: () => [], sealKey: SEAL_KEY });
  assert.deepEqual(view.error?.details, { reason: "harness_install" }, JSON.stringify(view.error));

  // A fetch that fails on its own: its words, the same class.
  const failing = await paneRun(t, { hosted: { paneCodex: { fetch: () => codexOnRunner("echo 'the Codex package fetched is not the pinned one (sha512-x)' >&2; exit 4"), boxBinary: "/fake/codex", jail: FAKE_JAIL } } });
  const failed = await until(async () => {
    const now = await failing.server.runs.get(RUN);
    return now.state === "failed" && now;
  }, `the pane fails: ${failing.logged.join("\n")}`);
  assert.match(failed.summary, /^Codex \S+ on the runner: the Codex package fetched is not the pinned one \(sha512-x\)$/);
  assert.match(failing.logged.join("\n"), new RegExp(`pane ${RUN}: Codex failed: Codex \\S+ on the runner: the Codex package fetched`), failing.logged.join("\n"));
  const failedView = await viewOverStore(failing.server, RUN, { origin: "https://run.test", serverSecrets: () => [], sealKey: SEAL_KEY });
  assert.deepEqual(failedView.error?.details, { reason: "harness_install" }, JSON.stringify(failedView.error));
});

test("a person's stop no delivery has handed on yet, when its runner's close hands back a pane whose Codex fetch a machine's stop ended, ends it at that close, stopped: no later claim fetches its CLI again", { timeout: 120_000 }, async (t) => {
  const fetching = stalledFetch(t);
  const { server, runner, another, logged, entries } = await paneRun(t, { unheard: true, hosted: { paneCodex: { fetch: fetching.fetch, boxBinary: "/fake/codex", jail: FAKE_JAIL } } });
  const said = () => logged.join("\n");
  const pid = await fetchWaitedOn(fetching, logged);
  // Written before the close, never handed on: the runner did not hear it and its command poll's tick has not come.
  const sent = await sendCommand(server, RUN, { kind: "stop" });
  process.kill(pid, "SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await runner.close();
  const row = await server.runs.get(RUN);
  assert.deepEqual([row.state, row.outcome, row.summary, row.runner], ["stopped", "cancelled", "stopped by a person", null], `the queued stop ends the pane at the close: ${JSON.stringify(row)} ${said()}`);
  assert.equal((await entries()).filter((e) => e.kind === KINDS.end).length, 1, "its end is written once");
  const stop = (await server.commands(RUN, 0)).find((one) => one.id === sent.id);
  assert.ok(stop.takenAt !== null && stop.refused === null, `the stop's row is taken by the end: ${JSON.stringify(stop)}`);
  // A runner that starts after it never claims the run, so never fetches its Codex again.
  let fetched = 0;
  another({ paneCodex: { fetch: async () => (fetched++, APP_SERVER), boxBinary: "/fake/codex", jail: FAKE_JAIL } });
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  assert.equal(fetched, 0, `a later claim fetched the CLI again: ${said()}`);
  const after = await server.runs.get(RUN);
  assert.deepEqual([after.state, after.runner], ["stopped", null], JSON.stringify(after));
});

test("a pane's GitHub App MCP token is let go at every claim's end: a park revokes it, the woken claim mints its own, and a stop revokes that one", { timeout: 120_000 }, async (t) => {
  const { server, github, state, revokedAll, logged } = await githubAppPane(t, { idleMs: 1_500 });
  await state("parked");
  assert.equal(github.minted.length, 1, `the claim minted the server's token: ${logged.join("\n")}`);
  await revokedAll("the park revoked the claim's token");
  const woken = await paneAttach(server, SEAL_KEY, RUN, "codex", { waitMs: 30_000 });
  assert.ok(woken, `the attach woke it: ${logged.join("\n")}`);
  await until(() => github.minted.length === 2, "the woken claim minted its own token");
  await sendCommand(server, RUN, { kind: "stop" });
  await state("stopped");
  await revokedAll("the stop revoked the woken claim's token");
});

test("a pane's GitHub App MCP token is let go when its session ends on its own (the pane fails)", { timeout: 120_000 }, async (t) => {
  const { github, state, revokedAll } = await githubAppPane(t, { binary: endingAppServer(t, 1_500, 3) });
  const row = await state("failed");
  assert.match(row.summary ?? "", /session ended/, JSON.stringify(row));
  assert.equal(github.minted.length, 1);
  await revokedAll("the failed pane revoked its token");
});

test("a pane's GitHub App MCP token is let go when its session's start throws", { timeout: 120_000 }, async (t) => {
  const { github, state, revokedAll } = await githubAppPane(t, { binary: endingAppServer(t, 0, 1) });
  await state("failed");
  assert.equal(github.minted.length, 1, "the claim's MCP was made before the session's start threw");
  await revokedAll("the start's throw revoked the claim's token");
});

test("the runner's Codex is fetched into the server's data directory while the agent's repository is cloned, not after", { timeout: 120_000 }, async (t) => {
  const { existsSync } = await import("node:fs");
  const { gitHttp, pullRepo } = await import("./fixtures/git-http.mjs");
  const gh = join(scratch(t, "pane-gh"), "gh");
  pullRepo(gh, "acme/widgets");
  const site = await gitHttp(t, gh);
  const fetched = [];
  let workspace;
  const fetch = async (cache) => {
    fetched.push({ cache, cloned: existsSync(join(workspace, ".git")) });
    return APP_SERVER;
  };
  const { server, logged, dir } = await paneRun(t, { launched: { repo: "acme/widgets" }, hosted: { githubWeb: site.url, paneCodex: { fetch, boxBinary: "/fake/codex", jail: FAKE_JAIL } } });
  workspace = join(dir, "disk", "agents", agentDirName("agent-1"), "workspace");
  const said = () => logged.join("\n");
  assert.ok(await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`));
  assert.ok(existsSync(join(workspace, ".git")), "the repository was cloned");
  assert.deepEqual(fetched, [{ cache: join(dir, "cache", "codex"), cloned: false }], "fetched once, into the data directory, before the clone was done");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("a stop to a parked pane ends it with no session started and no sandbox made", { timeout: 120_000 }, async (t) => {
  const { server, sandbox, logged } = await paneRun(t, { idleMs: 1_500 });
  const said = () => logged.join("\n");
  await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks: ${said()}`);
  const made = sandbox.made.count;
  const started = logged.filter((line) => /Codex session for run/.test(line)).length;
  await sendCommand(server, RUN, { kind: "stop" });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state === "stopped" && now.runner === null && now;
  }, `the stop ends the parked pane: ${said()}`);
  assert.equal(row.outcome, "cancelled");
  assert.equal(sandbox.made.count, made, `no sandbox made for a stop: ${said()}`);
  assert.equal(logged.filter((line) => /Codex session for run/.test(line)).length, started, `no session started for a stop: ${said()}`);
});

test("a runner's stop lets the pane's sandbox go before what the claim holds (its Archil keys) is dropped", { timeout: 120_000 }, async (t) => {
  const { server, sandbox, logged, runner } = await paneRun(t);
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), "the session handed over");
  await until(() => sandbox.made.count === 1, `the session's eager connection made its sandbox: ${said()}`);
  await runner.close();
  assert.equal(sandbox.made.released, 1, `the stop let the sandbox go: ${said()}`);
  assert.deepEqual(sandbox.made.last, [false], "a runner that closes gives the files not saved no further try");
  assert.equal(sandbox.made.heldAtRelease, true, `the sandbox was let go while the claim still held its keys, so its folder's modes and links are recorded: ${said()}`);
});

test("single-account Archil takes the stand-alone pane region from the process", { timeout: 60_000 }, async t => {
  const { withEnv } = await import("./support.mjs");
  withEnv(t, { AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-us-east-1" }, [
    "AGENTRUN_ARCHIL_PLACEMENT", ...Object.getOwnPropertyNames(process.env).filter(name => name.startsWith("ARCHIL_API_KEY_")),
  ]);
  const hostEnv = { AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-us-west-2" };
  const { server, sandbox } = await paneRun(t, { hostEnv });
  await until(async () => sandbox.made.count || (await server.runs.get(RUN)).state === "failed", "a box requested or a failed pane");
  assert.deepEqual(sandbox.made.settings, [{ archilRegion: "aws-us-east-1" }], JSON.stringify((await server.runs.get(RUN)).error));
});

test("a pane on a Mode 2 server asks for its sandbox with Archil's region, as every run's claim does, so an Archil computer can be made", { timeout: 120_000 }, async (t) => {
  const disk = new FakeArchilDisk();
  const control = archilControlFetch();
  const setup = async (server) => {
    await saveArchilSettings(server, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
    await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0001"));
  };
  const { server, sandbox, logged } = await paneRun(t, { setup, hosted: { makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } } });
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${logged.join("\n")}`);
  await until(() => sandbox.made.count === 1, `the session's eager connection made its sandbox: ${logged.join("\n")}`);
  assert.equal(sandbox.made.settings[0]?.archilRegion, "aws-us-east-1", `the claim named Archil's region: ${JSON.stringify(sandbox.made.settings)}`);
});

test("Mode 1 pane claims ignore workspace placement while Archil storage is off", { timeout: 60_000 }, async t => {
  const hostEnv = { AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-east-1", AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-us-west-2" };
  const { server, sandbox } = await paneRun(t, { hostEnv });
  await until(async () => sandbox.made.count || (await server.runs.get(RUN)).state === "failed", "a box requested or a failed pane");
  assert.deepEqual(sandbox.made.settings, [{ archilRegion: "aws-us-west-2" }], JSON.stringify((await server.runs.get(RUN)).error));
});

test("a pane uses the saved AWS disk for its box, file API and mirror on a GCP default", { timeout: 60_000 }, async (t) => {
  const { workspaceDiskKey } = await import("../dist/workspace/workspace-disk.js");
  const disk = new FakeArchilDisk(), region = "aws-us-east-1", opened = [];
  const control = archilControlFetch({ region, strict: true, disks: [{ id: disk.id }] });
  const setup = async (server) => server.settings.put(workspaceDiskKey(null), { diskId: disk.id, region, scope: { kind: "workspace", id: null } });
  const paneKey = "fake-pane-key";
  const hostEnv = { AGENTRUN_ARCHIL_REGION: "gcp-us-central1", ARCHIL_API_KEY: DEFAULT_ARCHIL_KEY,
    AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-west-2", ARCHIL_API_KEY_AWS_US_EAST_1: paneKey };
  const launched = { repo: "example/notes", archil_disk: { kind: "workspace", disk_id: disk.id, region } };
  const { server, sandbox, logged } = await paneRun(t, { setup, hostEnv, launched, hosted: {
    makeArchilDisk: (options) => { opened.push([options.disk, options.region, options.key()]); return disk; },
    mountControl: { fetch: control.fetch }, githubWeb: "http://127.0.0.1:9",
  } });
  await until(async () => sandbox.made.count || (await server.runs.get(RUN)).state === "failed", "a box requested or a failed pane");
  assert.deepEqual(opened, [[disk.id, region, paneKey]]);
  assert.deepEqual(sandbox.made.settings[0], { archilRegion: region });
  assert.deepEqual([...new Set(control.requests.map(request => request.authorization))], [`Bearer ${paneKey}`]);
  assert.ok(disk.calls.some(call => call.op === "exec"), "the disk runs the checkout");
  assert.match(logged.join("\n"), /repos\/example\/notes\.git not kept: this server has no GitHub App/, "the mirror ran and reported its missing prerequisite");
  assert.doesNotMatch(logged.join("\n"), /fake-pane-key|fake-default-key/);
});

test("a workspace pane whose repository is checked out already: its mirror keep, fetching with the run's operator token, is cut and settled before the claim's holds go at a stop", { timeout: 90_000 }, async (t) => {
  const { createServer: httpServer } = await import("node:http");
  const { workspaceDiskKey } = await import("../dist/workspace/workspace-disk.js");
  const { hookServer } = await import("./trigger-support.mjs");
  const { besideLearningJudge, writeLearningJudge } = await import("../dist/learning-judge.js");
  const { mintSecret } = await import("../dist/standard-webhooks.js");
  const disk = new FakeArchilDisk(), region = "aws-us-east-1";
  // The agent's workspace holds a repository already: the pane clones nothing, so nothing waits on the mirror's keep.
  const at = `agents/${agentDirName("agent-1")}/workspace/.git`;
  for (const dir of ["agents", `agents/${agentDirName("agent-1")}`, `agents/${agentDirName("agent-1")}/workspace`, at]) disk.dirs.add(dir);
  disk.files.set(`${at}/HEAD`, Buffer.from("ref: refs/heads/main\n"));
  // GitHub as the keep reaches it: it takes the fetch and never answers, so the keep is still under way at the stop.
  const asked = [];
  const sockets = new Set();
  const github = httpServer((req) => void asked.push(req.url));
  github.on("connection", (socket) => (sockets.add(socket), socket.on("close", () => sockets.delete(socket))));
  await new Promise((resolve) => github.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); github.close(resolve); }));
  const token = `not-a-secret-${"pane-mirror-keep-token-01"}`;
  const hook = await hookServer(t, (res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token, expires_at: new Date(Date.now() + 3600_000).toISOString() })));
  // What happened, in order: the keep's end (its line in the runner's log) and the operator token's revoke at GitHub's
  // API (a hold of the claim, let go at its end).
  const order = [];
  const control = archilControlFetch({ region, strict: true, disks: [{ id: disk.id }] });
  const api = httpServer((req, res) => {
    if (req.method === "DELETE" && req.url === "/installation/token") order.push("revoke");
    res.writeHead(204).end();
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => api.close(resolve)));
  const lines = [];
  const log = (line) => {
    lines.push(line);
    if (/no mirror kept|repos\/acme\/private\.git (?:not kept|made|fetched)/.test(line)) order.push("keep ended");
  };
  const hostEnv = { AGENTRUN_ARCHIL_REGION: region, ARCHIL_API_KEY: DEFAULT_ARCHIL_KEY };
  const { server } = await paneRun(t, {
    workspace: "team:acme",
    hostEnv,
    launched: { repo: "acme/private", github: "operator", archil_disk: { kind: "workspace", disk_id: disk.id, region } },
    hosted: { makeArchilDisk: () => disk, mountControl: { fetch: control.fetch }, githubWeb: `http://127.0.0.1:${github.address().port}`, githubApi: `http://127.0.0.1:${api.address().port}`, log },
    setup: async (stored, data) => {
      await stored.settings.put(workspaceDiskKey("team:acme"), { diskId: disk.id, region, scope: { kind: "workspace", id: "team:acme" } });
      await writeLearningJudge(stored.settings, { judged: false, relay: true });
      t.after(besideLearningJudge(data, { url: hook.url, secret: mintSecret() }));
    },
  });
  const said = () => lines.join("\n");
  await until(() => asked.some((url) => url.includes("/acme/private.git/")), `the keep's fetch reached GitHub: ${said()}`);
  assert.ok(hook.got.some((ask) => ask.sent.kind === "github_token"), "the keep fetched with the run's operator token");
  assert.deepEqual(order, [], "the keep is still under way, and no hold has gone");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  await until(() => order.includes("revoke"), `the claim's holds went (the operator token revoked): ${said()}`);
  assert.equal(order[0], "keep ended", `the keep was cut and settled before any hold went: ${JSON.stringify(order)}; ${said()}`);
});

test("a slow agent disk claim in the pane loop leaves the next runner's workspace pin intact", { timeout: 60_000 }, async t => {
  const disk = new FakeArchilDisk(), region = "aws-us-east-1";
  const control = archilControlFetch({ region, strict: true, disks: [{ id: disk.id }] });
  const workspace = { diskId: "dsk-00000000000000ab", region: "aws-us-west-2", scope: { kind: "workspace", id: null } };
  const workspaceKey = "fake-west-account";
  const hostEnv = { AGENTRUN_ARCHIL_REGION: region, ARCHIL_API_KEY: DEFAULT_ARCHIL_KEY, ARCHIL_API_KEY_AWS_US_WEST_2: workspaceKey };
  let now = Date.now(), db, taken;
  const storeOpen = options => openSqliteStore({ ...options, now: () => now });
  const setup = async server => {
    db = server;
    await server.settings.put("archil.agent.agent-1", { diskId: disk.id });
  };
  const fetch = async (url, init) => {
    const response = await control.fetch(url, init);
    if (!taken) {
      // The first claim's GET has not returned. Its lease expires and a new runner
      // finds the workspace disk ready. Let the first runner finish last.
      now += 31_000;
      const second = await db.claim(RUN, "runner-b", { leaseMs: 60_000 });
      await keepPaneDisk(db.settings, second, workspace);
      taken = second;
    }
    return response;
  };
  const { server, runner, sandbox } = await paneRun(t, { setup, storeOpen, hostEnv,
    hosted: { makeArchilDisk: () => disk, mountControl: { fetch } } });
  await until(() => taken, "the next pane claim recorded its workspace disk");
  await runner.close();
  assert.equal(taken.epoch, 2);
  assert.deepEqual(await server.settings.get(runDiskKey(RUN)), { diskId: workspace.diskId, region: workspace.region, kind: "workspace" });
  assert.equal(sandbox.made.count, 0);
});

test("a pane that switches to a newly ready workspace disk releases its box in the claimed region", { timeout: 60_000 }, async t => {
  const { runLabels } = await import("@parcha/agentrun-computer");
  const { KINDS: kinds } = await import("./workspace-kinds-fixture.mjs");
  const { serverIdOf } = await import("../dist/workspace/agent-computer.js");
  const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");
  const { workspaceDiskKey } = await import("../dist/workspace/workspace-disk.js");
  const disk = new FakeArchilDisk(), region = "aws-us-east-1";
  const control = archilControlFetch({ region, strict: true, disks: [{ id: disk.id }] });
  const defaultKey = "fake-default", paneKey = "fake-pane";
  const hostEnv = { AGENTRUN_ARCHIL_REGION: "gcp-us-central1", ARCHIL_API_KEY: defaultKey, ARCHIL_API_KEY_AWS_US_EAST_1: paneKey };
  // Admission checked the agent disk's region. The workspace disk is ready there by the claim.
  const launched = { archil_disk: { disk_id: "dsk-bbbbbbbbbbbbbbbb", kind: "agent", region } };
  const setup = server => server.settings.put(workspaceDiskKey(null), { diskId: disk.id, region, scope: { kind: "workspace", id: null } });
  const revised = () => ({ body: { computer: { kind: "sandbox", provider: "archil" } } });
  const { server, sandbox, logged } = await paneRun(t, { setup, hostEnv, launched, revised,
    hosted: { makeArchilDisk: () => disk, mountControl: { fetch: control.fetch } } });
  await until(async () => sandbox.made.count || (await server.runs.get(RUN)).state === "failed", "the pane's box");
  assert.deepEqual(sandbox.made.settings, [{ archilRegion: region }], logged.join("\n"));
  assert.deepEqual(await server.settings.get(runDiskKey(RUN)), { diskId: disk.id, kind: "workspace", region });
  const { epoch, startedAt } = await server.runs.get(RUN);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", "the stopped pane");
  // The cleanup must find a box left behind even after the workspace row goes away.
  await server.settings.remove(workspaceDiskKey(null));
  const labels = runLabels(RUN, epoch, await serverIdOf(server), startedAt);
  const released = [];
  const providers = { archil: options => ({
    id: "archil",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    list: async () => ({ ok: true, value: [{ ref: { id: "box-1", name: "box-1" }, labels, state: "running" }] }),
    release: async (ref, how) => { released.push([options.region, options.apiKey, ref.id, how]); return { ok: true }; },
  }) };
  await runEndComputers({ store: server, computers: { kinds, providers, keyOf: async () => defaultKey },
    env: hostEnv, sealKey: SEAL_KEY, timeoutMs: 2_000, retryMs: 10, log: line => logged.push(line) })({ runId: RUN, epoch, startedAt });
  assert.deepEqual(released, [[region, paneKey, "box-1", "delete"]], logged.join("\n"));
});

for (const pending of [false, true]) test(`workspace placement refuses a pane with a ${pending ? "pending" : "missing"} workspace disk before touching its agent disk`, { timeout: 60_000 }, async t => {
  const { workspaceDiskKey } = await import("../dist/workspace/workspace-disk.js");
  const control = archilControlFetch({ region: "gcp-us-central1" });
  const setup = async server => {
    if (pending) await server.settings.put(workspaceDiskKey(null), { diskId: "dsk-aaaaaaaaaaaaaaaa", region: "aws-us-east-1", pending: true });
    await server.settings.put("archil.agent.agent-1", { diskId: "dsk-bbbbbbbbbbbbbbbb", region: "gcp-us-central1" });
  };
  const hostEnv = { AGENTRUN_ARCHIL_REGION: "gcp-us-central1", ARCHIL_API_KEY: DEFAULT_ARCHIL_KEY, AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-east-1" };
  const { server, sandbox } = await paneRun(t, { setup, hostEnv, hosted: { makeArchilDisk: () => new FakeArchilDisk(), mountControl: { fetch: control.fetch } } });
  const run = await until(async () => {
    const row = await server.runs.get(RUN);
    return row.state === "failed" || sandbox.made.count ? row : undefined;
  }, "a failed pane or a box requested");
  assert.equal(run.state, "failed");
  assert.match(JSON.stringify(run.error ?? run), /workspace disk.*POST .*workspace\/disk/);
  assert.equal(control.requests.length, 0);
  assert.equal(sandbox.made.count, 0);
});

// An open-egress pane is told, at every claim, the workspace disk's instructions its start read (PANE_LAYERS): a file a
// caller who may not drive it writes there after its start never reaches its next turn on the open network. A pane
// without open egress reads them again at each claim, as it always did.
for (const open of [true, false]) test(`${open ? "an open-egress" : "a listed"} pane woken after desk/AGENTS.md changed is told ${open ? "the instructions its start read, not the new file" : "the new file"}`, { timeout: 120_000 }, async (t) => {
  const { workspaceDiskKey } = await import("../dist/workspace/workspace-disk.js");
  const disk = new FakeArchilDisk();
  await disk.putObject("desk/AGENTS.md", Buffer.from("Say MARK-FIRST."));
  const control = archilControlFetch();
  const setup = async (server) => {
    await saveArchilSettings(server, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
    await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0001"));
    await server.settings.put(workspaceDiskKey(null), { diskId: disk.id });
  };
  const { server, logged, entries } = await paneRun(t, { setup, idleMs: 1_500, turnSettleMs: 100, launched: open ? { egress: "open" } : {}, hosted: { makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } } });
  const said = () => logged.join("\n");
  const toldLines = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((line) => line.instructions !== undefined);
  const told = async () => (await toldLines()).map((line) => line.instructions);
  await until(async () => (await told()).length === 1, `the first claim's instructions mirrored: ${said()}`);
  assert.match((await told())[0], /MARK-FIRST/, "the start is told the disk's file");
  await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks: ${said()}`);
  // Written after the start, as a console key may write the workspace disk.
  await disk.putObject("desk/AGENTS.md", Buffer.from("Say MARK-LATER."));
  assert.ok(await paneAttach(server, SEAL_KEY, RUN, "codex", { waitMs: 30_000 }), `the attach woke it: ${said()}`);
  await until(async () => (await told()).length === 2, `the woken claim's instructions mirrored: ${said()}`);
  const woken = (await told())[1];
  // The fake records the actual config at both starts. Network policy never grants project trust.
  const folders = (await toldLines()).map((line) => line.folder);
  assert.deepEqual(folders, [0, 1].map(() => ({ docBytes: "0", fallbacks: "[]", trust: "untrusted" })));
  if (open) {
    assert.ok(/MARK-FIRST/.test(woken) && !/MARK-LATER/.test(woken), `the woken open pane is told what its start read: ${woken}`);
    assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS).length, 1, "kept once, at its start");
  } else {
    assert.ok(/MARK-LATER/.test(woken) && !/MARK-FIRST/.test(woken), `the woken listed pane reads the disk again: ${woken}`);
    assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS).length, 0, "a listed pane keeps none");
  }
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

// Woken after Archil is turned off, an open pane is still told the layers its start kept.
test("an open-egress pane woken after Archil is turned off is told the instructions its start kept", { timeout: 120_000 }, async (t) => {
  const { clearArchilSettings } = await import("../dist/archil-settings.js");
  const { server, told, said } = await openLayersPane(t, new FakeArchilDisk(), "Say MARK-FIRST.");
  await until(async () => (await told()).length === 1 && (await server.runs.get(RUN)).state === "parked", `the pane parks: ${said()}`);
  await clearArchilSettings(server);
  assert.ok(await paneAttach(server, SEAL_KEY, RUN, "codex", { waitMs: 30_000 }), `the attach woke it: ${said()}`);
  await until(async () => (await told()).length === 2, `the woken claim's instructions mirrored: ${said()}`);
  assert.match((await told())[1], /MARK-FIRST/, "the woken claim is told the kept layers");
});

test("a pane whose launch names an archil_disk while its workspace keeps panes on another disk is refused at its claim in words naming both, never moved to the workspace's disk", { timeout: 120_000 }, async (t) => {
  const { workspaceDiskKey } = await import("../dist/workspace/workspace-disk.js");
  const disk = new FakeArchilDisk();
  const control = archilControlFetch();
  const named = "dsk-00000000000000bb";
  const setup = async (server) => {
    await saveArchilSettings(server, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
    await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0001"));
    // The workspace's disk, made after the launch named its own (the launch's check reads none then).
    await server.settings.put(workspaceDiskKey(null), { diskId: disk.id });
  };
  const opened = [];
  const { server, logged } = await paneRun(t, { setup, launched: { archil_disk: { disk_id: named, kind: "launch" } }, hosted: { makeArchilDisk: (options) => (opened.push(options?.disk), disk), mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } } });
  const said = () => logged.join("\n");
  const row = await until(async () => {
    if (await readAgentAttach(server, SEAL_KEY, RUN, "codex")) return { state: "handed over on the workspace's disk" };
    const one = await server.runs.get(RUN);
    return ["failed", "ended", "stopped"].includes(one.state) ? one : undefined;
  }, `the pane ended or was handed over: ${said()}`, 60_000);
  assert.equal(row.state, "failed", `refused: ${JSON.stringify(row)}`);
  const words = JSON.stringify(row.error ?? row);
  assert.match(words, new RegExp(named), `the launch's disk named: ${words}`);
  assert.match(words, new RegExp(disk.id), `the workspace's disk named: ${words}`);
  assert.equal(await readAgentAttach(server, SEAL_KEY, RUN, "codex"), undefined, "no session handed over");
  assert.ok(!opened.includes(disk.id), `the workspace's disk was never opened for it: ${JSON.stringify(opened)}`);
});

test(`a Codex pane of a Mode 2 (Archil) agent, claimed as a server's runner claims (each run that does not stay a process of its own), stays in its runner: its session is handed over, never refused for opening the agent's workspace`, { timeout: 120_000 }, async (t) => {
  const disk = new FakeArchilDisk();
  const control = archilControlFetch();
  const setup = async (server) => {
    await saveArchilSettings(server, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
    await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0001"));
  };
  const { server, logged } = await paneRun(t, { setup, ownProcesses: true, hosted: { makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } } });
  const outcome = await until(async () => {
    if (await readAgentAttach(server, SEAL_KEY, RUN, "codex")) return "handed over";
    const row = await server.runs.get(RUN);
    return ["failed", "ended", "stopped"].includes(row.state) ? `${row.state}: ${JSON.stringify(row.error ?? row)}` : undefined;
  }, `the Codex pane handed over or ended: ${logged.join("\n")}`, 60_000);
  assert.equal(outcome, "handed over", `the Codex pane came up in its runner:\n${logged.join("\n")}`);
});

for (const reason of ["claim abort", "app-server exit", "session stop"]) {
  test(`the Codex bridge disconnects on ${reason} before the handover drains`, { timeout: 20_000 }, async (t) => {
    const { WebSocket } = await import("ws");
    const root = scratch(t, "codex-bridge");
    const home = join(root, "home");
    const claim = new AbortController();
    const app = reason === "app-server exit" ? flaggedAppServer(t) : undefined;
    const drain = Promise.withResolvers();
    const session = await startCodexAttach({
      runId: RUN, home, dir: join(root, "private"), path: process.env.PATH,
      claim: { signal: claim.signal, underClaim: (operation) => operation() },
      binary: app?.file ?? APP_SERVER, boxBinary: "/fake/codex", jail: FAKE_JAIL,
      makeBox: async () => { throw new Error("no sandbox needed"); },
      model: { model: "gpt-5.4-mini", origin: "https://example.com", credential: () => "unused", fetch: async () => new Response(null, { status: 503 }) },
      hooks: { beforeRequest: async () => ({}), afterRequest: async () => {} },
      hand: { put: async () => true, drop: () => drain.promise },
    });
    t.after(async () => {
      drain.resolve();
      await session.stop();
    });
    const file = join(home, "environments.toml");
    const [{ url, auth_bearer_token }] = parseToml(readFileSync(file, "utf8")).environments;
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${auth_bearer_token}` } });
    t.after(() => ws.terminate());
    await once(ws, "open");
    const closed = once(ws, "close");
    if (app) {
      writeFileSync(app.flag, "");
      await session.ended;
    } else if (reason === "claim abort") claim.abort();
    else void session.stop();
    await closed;
    assert.ok(existsSync(file), "cleanup has not yet run");
    drain.resolve();
    await session.stop();
    assert.ok(!existsSync(file), "the session removed its private environment file");
  });
}

test("the Codex bridge admits only its own app-server under the current claim and disconnects with its sandbox", { timeout: 60_000 }, async (t) => {
  const { WebSocket } = await import("ws");
  const { server, store, sandbox, dir, logged, entries } = await paneRun(t);
  const hand = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), "a live session");
  await until(() => sandbox.made.started.length === 1, "the stand-in connected");
  const epoch = await server.runs.heldAt(RUN);
  const file = join(scratchFolder(dir, "agent-1", RUN), "pane", String(epoch), "codex-home", "environments.toml");
  const [{ url, auth_bearer_token: token }] = parseToml(readFileSync(file, "utf8")).environments;
  const dial = async (key) => {
    const ws = new WebSocket(url, { headers: key ? { authorization: `Bearer ${key}` } : {} });
    t.after(() => ws.terminate());
    await once(ws, "open");
    return ws;
  };
  await assert.rejects(dial(), /401/);
  await assert.rejects(dial(hand.token), /401/);
  assert.ok(typeof token === "string" && token.length === 43 && token !== hand.token);
  assert.ok(!url.includes(token));
  const initialize = JSON.stringify({ id: 1, method: "initialize", params: { clientName: "codex-environment" } });
  const ws = await dial(token);
  ws.send(initialize);
  assert.equal(JSON.parse((await once(ws, "message"))[0]).result.method, "initialize");
  assert.equal(sandbox.made.count, 1, "a reconnect uses the same computer");
  const disconnected = once(ws, "close");
  sandbox.made.lost[0]("gone");
  await disconnected;
  await until(() => sandbox.made.released === 1, "the sandbox went");

  // A socket that hasn't asked for a sandbox yet must still hold the claim at its first request.
  const waiting = await dial(token);
  const withClaim = store.runs.withBridgeClaim;
  try {
    store.runs.withBridgeClaim = (claim, op) => withClaim({ ...claim, runner: "other" }, op);
    await assert.rejects(dial(token), /403/);
    const refused = once(waiting, "close");
    waiting.send(initialize);
    await refused;
    store.runs.withBridgeClaim = (claim, op) => withClaim({ ...claim, epoch: epoch + 1 }, op);
    await assert.rejects(dial(token), /403/);
    store.runs.withBridgeClaim = async () => { throw new Error("store unavailable"); };
    await assert.rejects(dial(token), /403/);
  } finally {
    store.runs.withBridgeClaim = withClaim;
  }
  assert.equal(sandbox.made.count, 1, "no computer made after the claim was lost");
  assert.equal(sandbox.made.started.length, 2);
  const fresh = await dial(token);
  fresh.send(initialize);
  assert.equal(JSON.parse((await once(fresh, "message"))[0]).result.method, "initialize");
  assert.equal(sandbox.made.count, 2, "a fresh connection can use the replacement");
  const stopped = once(fresh, "close");
  await sendCommand(server, RUN, { kind: "stop" });
  await stopped;
  await until(async () => (await server.runs.get(RUN)).state === "stopped", "the session stopped");
  assert.ok(!JSON.stringify([logged, await entries()]).includes(token));
  await assert.rejects(dial(token), /ECONNREFUSED/);
});

test("the session's environments.toml names the box alone: default = \"box\", include_local = false, its one environment the bridge on loopback, so Codex's model shell never runs on the runner", { timeout: 120_000 }, async (t) => {
  // With the pinned Codex's unified exec on, this file is what keeps the model's commands off the runner: Codex offers a
  // "local" environment (app-server's own host) unless include_local is false. The front drops every environment a TUI
  // names (codex-front-methods.test.mjs, "a turn's overrides that name a place").
  const { server, dir, logged } = await paneRun(t);
  const said = () => logged.join("\n");
  assert.ok(await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`));
  const panes = join(scratchFolder(dir, "agent-1", RUN), "pane");
  const file = await until(() => existsSync(panes) && readdirSync(panes).map((epoch) => join(panes, epoch, "codex-home", "environments.toml")).find((one) => existsSync(one)), `the session's environments.toml written: ${said()}`);
  const environments = parseToml(readFileSync(file, "utf8"));
  assert.equal(environments.default, "box");
  assert.equal(environments.include_local, false, "no environment on the runner's own host");
  assert.deepEqual(environments.environments.map((one) => one.id), ["box"], "the box alone");
  assert.match(environments.environments[0].url, /^ws:\/\/127\.0\.0\.1:\d+$/, "the bridge to the sandbox's exec-server, on loopback");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("a runner's stop mirrors what the thread gained since the last mirror before the home goes, so the next claim restores it whole", { timeout: 120_000 }, async (t) => {
  // No mirror on the session's timer before the stop: every line the thread has reaches the journal at the stop alone.
  const { server, dir, logged, runner, entries } = await paneRun(t, { mirrorMs: 600_000 });
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  const panes = join(scratchFolder(dir, "agent-1", RUN), "pane");
  await until(() => existsSync(panes) && readdirSync(panes).some((epoch) => existsSync(join(panes, epoch, "codex-home", "stand-in.ready"))), `the stand-in wrote its thread: ${said()}`);
  assert.equal((await entries()).filter((e) => e.kind === ROLLOUT).length, 0, "nothing mirrored before the stop");
  await runner.close();
  const text = (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("");
  assert.equal(text.split("\n").filter(Boolean).length, 2, `the thread's lines mirrored at the stop: ${said()}`);
});

// Await the command's own receipt. A refusal also has a takenAt, but no raise entry.
async function paneRaise(server, body) {
  const command = await sendCommand(server, RUN, { kind: "raise", body });
  return until(async () => (await server.commands(RUN, 0)).find((row) => row.id === command.id && row.takenAt !== null), "the pane answered the raise");
}

/** Ask the stand-in CLI for another turn on the same live connection. */
async function paneClient(t, server) {
  const { WebSocket } = await import("ws");
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), "the session handed over");
  const ws = new WebSocket(`ws://127.0.0.1:${handover.port}`, { headers: { authorization: `Bearer ${handover.token}` } });
  t.after(() => ws.terminate());
  const messages = [];
  ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
  await once(ws, "open");
  let seq = 0;
  const ask = async (method, params) => {
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    const reply = await until(() => messages.find((message) => message.id === id), `${method} answered`);
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    return reply.result;
  };
  await ask("initialize", { clientInfo: { name: "test", version: "1" } });
  const turn = async (text = "continue") => (await ask("turn/start", { threadId: "thread", input: [{ type: "text", text }] })).answer;
  const command = async () => {
    const start = messages.length;
    await ask("thread/shellCommand", { threadId: "thread", command: "pwd" });
    return until(() => messages.slice(start).find(m => m.method === "item/completed" && m.params.item.source === "userShell")?.params.item, "the command ended");
  };
  return { turn, command };
}

// The route charges $1 per million input tokens and $4 per million output tokens. Each answer costs $0.0161.
// At either cap the remaining $0.0019 or less cannot cover a second request's minimum output.
function paneAnswer(res, n) {
  const id = `r${n}`;
  const events = [
    { type: "response.created", response: { id, object: "response", status: "in_progress" } },
    { type: "response.completed", response: { id, object: "response", status: "completed", usage: { input_tokens: 100, output_tokens: 4000 } } },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
}

test("Codex in a pane with room left blocks commands from a model budget refusal until a raise", { timeout: 120_000 }, async t => {
  const { server, requests, entries, logged } = await paneRun(t, { answer: paneAnswer, launched: { max_cost_usd: 0.018, ceiling_usd: 0.034 } });
  const { turn, command } = await paneClient(t, server);
  const bookings = async () => (await entries()).filter(e => e.kind === RUNNER_RECORDS.turn);
  await until(async () => (await bookings()).length === 1, "the first turn was booked");
  const before = await bookings();
  assert.equal((await command()).exitCode, 0, "room remains and the model has not been refused");
  assert.match(await turn(), /^400 /);
  assert.match(logged.join("\n"), /spend_cap_reached/);
  assert.equal(requests.length, 1);
  assert.match((await command()).aggregatedOutput, /spending limit is used up/);
  assert.deepEqual(await bookings(), before);
  assert.equal((await paneRaise(server, { capUsd: 0.034 })).refused, null);
  assert.equal((await command()).exitCode, 0, "the same terminal sees the raise before the next model request");
});

test("Codex in a pane remembers a budget refusal in the host's money until a raise", { timeout: 120_000 }, async t => {
  const { server, logged, requests } = await paneRun(t, {
    launched: { max_cost_usd: 0.000001, host_cap: { usd: "none", rate: 2 } },
  });
  const { command } = await paneClient(t, server);
  // The host names no amount. The cap still returns the run's refusal figures with hostAmounts.
  await until(() => logged.some(line => line.includes(NO_SUM_REFUSAL)), "the host's refusal of the first request");
  assert.equal(requests.length, 0);
  assert.match((await command()).aggregatedOutput, /spending limit is used up/);
  assert.equal((await paneRaise(server, { capUsd: 1 })).refused, null);
  assert.equal((await command()).exitCode, 0);
});

test("Codex in a pane lets commands run again when a smaller model request fits without a raise", { timeout: 120_000 }, async t => {
  const { server, logged, requests, entries } = await paneRun(t, { launched: { max_cost_usd: 0.018 } });
  const { turn, command } = await paneClient(t, server);
  const turns = async () => (await entries()).filter(e => e.kind === RUNNER_RECORDS.turn);
  await until(async () => (await turns()).length === 1, "the first turn was booked");
  assert.match(await turn("large input ".repeat(20_000)), /^400 /);
  assert.match(logged.join("\n"), /spend_cap_reached/);
  assert.equal(requests.length, 1);
  assert.match((await command()).aggregatedOutput, /spending limit is used up/);
  assert.match(await turn("hi"), /^200 /);
  assert.equal(requests.length, 2);
  assert.equal((await command()).exitCode, 0);
  assert.equal((await entries()).some(e => e.kind === KINDS.raise), false);
});

test("a pane spends only the current cap, continues after a raise in the same session and stops sending at its ceiling", { timeout: 120_000 }, async (t) => {
  const { server, requests, entries, logged } = await paneRun(t, { answer: paneAnswer, launched: { max_cost_usd: 0.018, ceiling_usd: 0.034 } });
  const { turn } = await paneClient(t, server);
  const turns = async () => (await entries()).filter((e) => e.kind === RUNNER_RECORDS.turn);
  await until(async () => (await turns()).length === 1, "the first turn was booked");
  assert.equal(requests.length, 1);
  assert.match(await turn(), /^400 /, "the ceiling is no permission to spend");
  assert.match(logged.join("\n"), /spend_cap_reached/);
  assert.equal(requests.length, 1, "the proxy refused the second request before dispatch");

  // Use the same writer as PATCH and let the runner consume its command without reconnecting.
  const deps = { origin: "", serverSecrets: () => [], sealKey: SEAL_KEY };
  const moment = await momentOverStore(server, RUN, deps);
  assert.equal(moment.paneCeilingUsd, 0.034);
  const result = await raiseCap(server, moment, 0.034);
  assert.match(result.note, /new requests/);
  const raised = await until(async () => (await server.commands(RUN, 0)).find((row) => row.kind === "raise" && row.takenAt !== null), "the runner took the raise");
  assert.equal(raised.refused, null);
  assert.match(await turn(), /^200 /, "a fresh turn fits after the raise");
  await until(async () => (await turns()).length === 2, "the new turn was booked");
  const view = await viewOverStore(server, RUN, deps);
  assert.equal(view.cost.cap_usd, 0.034);
  assert.equal(view.cost.usd, 0.0322);
  assert.match(await turn(), /^400 /, "the next turn cannot fit at the ceiling");
  assert.equal(requests.length, 2);
  assert.match((await paneRaise(server, { capUsd: 1 })).refused, /ceiling/);
  assert.match(await turn(), /^400 /);
  assert.equal(requests.length, 2, "a refused raise has no effect on admission");
  const raises = (await entries()).filter((e) => e.kind === KINDS.raise);
  assert.deepEqual(raises.map((e) => e.data), [{ capUsd: 0.034, ceilingUsd: 0.034, takes: [raised.id] }]);
});

test("the pane runner refuses a raise above the ceiling even when a command skips HTTP validation", { timeout: 120_000 }, async (t) => {
  const { server, entries } = await paneRun(t, { launched: { max_cost_usd: 1, ceiling_usd: 3 } });
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), "the pane is live");
  for (const body of [{ capUsd: 4 }, { capUsd: 4, ceilingUsd: 4 }, { capUsd: 2, ceilingUsd: 4 }, { capUsd: 2, ceilingUsd: 1 }, { capUsd: 2, ceilingUsd: "3" }]) {
    const row = await paneRaise(server, body);
    assert.match(row.refused, /ceiling/, JSON.stringify(body));
  }
  assert.equal((await entries()).some((e) => e.kind === KINDS.raise), false);
  assert.equal((await paneRaise(server, { capUsd: 2 })).refused, null);
  assert.equal((await paneRaise(server, { capUsd: 2 })).refused, null, "a retry changes nothing");
  assert.match((await paneRaise(server, { capUsd: 4 })).refused, /ceiling/, "omitting the ceiling never clears it");
  assert.equal((await paneRaise(server, { capUsd: 3 })).refused, null, "the ceiling itself is allowed");
  const raises = (await entries()).filter((e) => e.kind === KINDS.raise);
  assert.deepEqual(raises.map((e) => [e.data.capUsd, e.data.ceilingUsd]), [[2, 3], [2, 3], [3, 3]]);
});

test("a pane keeps the raised cap and the ceiling when a new claim restores the session", { timeout: 120_000 }, async (t) => {
  const { server, requests, entries } = await paneRun(t, { idleMs: 1_500, launched: { max_cost_usd: 0.000001, ceiling_usd: 5 } });
  await until(async () => (await entries()).some((e) => e.kind === ROLLOUT && e.data.text.includes('"mcp"')), "the pane finished its first request");
  assert.equal(requests.length, 0, "the launch cap applied");
  assert.equal((await paneRaise(server, { capUsd: 1, ceilingUsd: 3 })).refused, null);
  assert.equal((await paneRaise(server, { capUsd: 2 })).refused, null, "an omitted ceiling keeps the tighter bound");
  await until(async () => (await server.runs.get(RUN)).state === "parked", "the pane parked");
  assert.ok(await paneAttach(server, SEAL_KEY, RUN, "codex", { waitMs: 30_000 }));
  await until(() => requests.length === 1, "the next claim uses the raised cap");
  const moment = await momentOverStore(server, RUN, { origin: "", serverSecrets: () => [], sealKey: SEAL_KEY });
  assert.equal(moment.paneCeilingUsd, 3, "the server sees the same restored ceiling as the runner");
  assert.match((await paneRaise(server, { capUsd: 4 })).refused, /ceiling/);
  assert.equal((await paneRaise(server, { capUsd: 3 })).refused, null);
  const view = await viewOverStore(server, RUN, { origin: "", serverSecrets: () => [], sealKey: SEAL_KEY });
  assert.equal(view.cost.cap_usd, 3);
});

test("a raise that reaches a terminal as it opens is taken by that opening, once, and its first request has the new cap", { timeout: 120_000 }, async (t) => {
  const { server, requests, entries } = await paneRun(t, { idleMs: 1_500, launched: { max_cost_usd: 0.000001 } });
  const parked = () => until(async () => { const row = await server.runs.get(RUN); return row.state === "parked" && row.runner === null; }, "the pane parked");
  await parked();
  const { epoch } = await server.runs.get(RUN);
  const sent = await sendCommand(server, RUN, { kind: "raise", body: { capUsd: 1 } });
  await until(async () => (await server.commands(RUN, 0)).find((row) => row.id === sent.id).takenAt, "the raise taken");
  assert.equal((await server.runs.get(RUN)).epoch, epoch + 1, "by the opening it caused");
  await until(() => requests.length === 1, "its first request fits the new cap");
  await parked();
  assert.deepEqual((await entries()).filter((e) => e.kind === KINDS.raise).map((e) => [e.data.capUsd, e.data.takes]), [[1, [sent.id]]], "counted once");
});

/** The stand-in app-server connects to the bridge on its own. The test controls the claim and computer. */
async function bridgeSession(t, underClaim, makeBox, options = {}) {
  const root = scratch(t, "codex-bridge");
  let hand;
  const session = await startCodexAttach({
    runId: RUN, home: join(root, "home"), dir: join(root, "private"), path: process.env.PATH,
    claim: { signal: new AbortController().signal, underClaim },
    binary: APP_SERVER, jail: FAKE_JAIL, makeBox,
    model: { model: "gpt-5.4-mini", origin: "https://example.com", credential: () => "unused", fetch: async () => new Response(null, { status: 503 }) },
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => {} },
    hand: { put: async (value) => { hand = value; return true; }, drop: async () => {} },
    ...options,
  });
  t.after(() => session.stop());
  return { session, hand };
}

test("the Codex bridge forwards the fresh home to the exec-server and pane commands", { timeout: 15_000 }, async t => {
  const { WebSocket } = await import("ws");
  const started = Promise.withResolvers(), command = Promise.withResolvers();
  let home;
  const client = {
    async call(method, params) {
      if (method === "exec.run") {
        if (params.argv[0] === "pwd") command.resolve(params);
        else home = params.env;
        return { ok: true, value: { exitCode: 0, stdout: Buffer.from("/image/codex").toString("base64"), stderr: "" } };
      }
      if (method === "process.start") {
        started.resolve(params);
        return { ok: true, value: { id: "exec-server" } };
      }
      if (method === "process.read") return { ok: true, value: { data: "", nextOffset: 0, exited: true } };
      if (method === "files.read") return { ok: true, value: { data: "", eof: true, size: 0 } };
      return { ok: true, value: {} };
    },
  };
  const { hand } = await bridgeSession(t, operation => operation(), async () => ({ client, release: async () => {} }));
  const server = await started.promise;
  assert.ok(home.HOME);
  assert.deepEqual(server.env, home);
  const ws = new WebSocket(`ws://127.0.0.1:${hand.port}`, { headers: { authorization: `Bearer ${hand.token}` } });
  t.after(() => ws.terminate());
  await once(ws, "open");
  ws.send(JSON.stringify({ id: 1, method: "command/exec", params: { command: ["pwd"], env: { HOME: "/workspace", LANG: "C" } } }));
  assert.deepEqual((await command.promise).env, { ...home, LANG: "C" });
});

test("the Codex bridge does not install Codex on a computer delivered after a handoff", { timeout: 15_000 }, async (t) => {
  const making = Promise.withResolvers();
  const deliver = Promise.withResolvers();
  const released = Promise.withResolvers();
  const calls = [];
  let held = true;
  t.after(() => deliver.resolve());
  await bridgeSession(t, async (operation) => {
    if (!held) throw new Error("claim ended");
    return operation();
  }, async () => {
    making.resolve();
    await deliver.promise;
    return {
      client: { call: async (method) => { calls.push(method); return { ok: false }; } },
      release: async () => released.resolve(),
    };
  });
  await making.promise;
  held = false;
  deliver.resolve();
  await released.promise;
  assert.deepEqual(calls, []);
});

test("the Codex bridge waits for late provisioning and release when the dispatch commit fails", { timeout: 15_000 }, async (t) => {
  const failed = Promise.withResolvers();
  const delivery = Promise.withResolvers();
  const releasing = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const events = [];
  t.after(() => { delivery.reject(new Error("test ended")); finish.resolve(); });
  const { session } = await bridgeSession(t, async (operation) => {
    const result = await operation();
    if (result?.answer === delivery.promise) {
      failed.resolve();
      throw new Error("dispatch commit failed");
    }
    return result;
  }, () => delivery.promise);
  await failed.promise;
  const stopped = session.stop().then(() => events.push("stopped"));
  delivery.resolve({
    client: { call: async () => assert.fail("the discarded computer must not be used") },
    release: async () => {
      releasing.resolve();
      await finish.promise;
      events.push("released");
    },
  });
  await releasing.promise;
  // An untracked release lets the whole session drain while deletion is still pending.
  await Promise.race([stopped, new Promise((resolve) => setTimeout(resolve, 500))]);
  finish.resolve();
  await stopped;
  assert.deepEqual(events, ["released", "stopped"]);
});

for (const method of ["command/exec", "thread/shellCommand"]) {
  test(`the Codex bridge reports an uncertain ${method} result after handoff without replay or output`, { timeout: 15_000 }, async (t) => {
    const { WebSocket } = await import("ws");
    let dispatched = 0;
    const client = {
      async call(name) {
        if (name !== "exec.run") return { ok: false };
        dispatched++;
        return { ok: true, value: { exitCode: 0, stdout: Buffer.from("withheld output").toString("base64"), stderr: "" } };
      },
    };
    const { hand } = await bridgeSession(t, async (operation) => {
      if (dispatched) throw new Error("claim ended");
      return operation();
    }, async () => ({ client, release: async () => {} }), { boxBinary: "/fake/codex" });
    const ws = new WebSocket(`ws://127.0.0.1:${hand.port}`, { headers: { authorization: `Bearer ${hand.token}` } });
    t.after(() => ws.terminate());
    const got = [];
    ws.on("message", (data) => got.push(JSON.parse(data.toString())));
    await once(ws, "open");
    const params = method === "command/exec" ? { command: ["pwd"] } : { threadId: "th-1", command: "pwd" };
    ws.send(JSON.stringify({ id: 1, method, params }));
    const message = await until(() => got.find((m) => m.id === 1)?.error?.message ?? got.find((m) => m.method === "item/completed")?.params.item.aggregatedOutput, "the command outcome");
    assert.match(message, /may have run.*before retrying/i);
    assert.doesNotMatch(JSON.stringify(got), /did not run|withheld output|claim ended/);
    assert.equal(dispatched, 1);
  });
}

test("a pane that needs a second sandbox in the same claim creates it under a request id of its own, so a provider enforcing create-after-release serves it", { timeout: 60_000 }, async (t) => {
  const { WebSocket } = await import("ws");
  const { readBackOf } = await import("@parcha/agentrun-computer");
  const { claimComputer } = await import("../dist/workspace/computer-deps.js");
  const { fakeComputer } = await import("./workspace-fake-computer.mjs");
  const { KINDS } = await import("./workspace-kinds-fixture.mjs");
  const { agentWorkspaceFolder } = await import("../dist/workspace/paths.js");

  const requests = [];
  const labels = [];
  const live = new Map();
  const byId = new Map();
  const released = new Set();
  const lostCallbacks = [];
  const started = [];
  const procs = new Map();
  let boxSeq = 0;
  let procSeq = 0;
  let workspaceRoot;

  const makeClient = (root) => {
    const fs = fakeComputer(root);
    return {
      readBack: () => fs.readBack(),
      client: {
        async call(method, params) {
          if (method === "process.start") {
            const id = `p${++procSeq}`;
            started.push(params.argv.slice(1).join(" "));
            const child = spawn(process.execPath, [EXEC_SERVER], { stdio: ["pipe", "pipe", "ignore"] });
            const p = { child, out: Buffer.alloc(0), exited: false, waiters: [] };
            const wakeAll = () => p.waiters.splice(0).forEach((w) => w());
            child.stdout.on("data", (d) => ((p.out = Buffer.concat([p.out, d])), wakeAll()));
            child.on("exit", () => ((p.exited = true), wakeAll()));
            procs.set(id, p);
            return { ok: true, value: { id } };
          }
          if (method.startsWith("process.")) {
            const p = procs.get(params?.id);
            if (method === "process.write") return p.child.stdin.write(Buffer.from(params.data, "base64")), { ok: true, value: {} };
            if (method === "process.signal") return p?.child.kill("SIGKILL"), { ok: true, value: {} };
            if (method === "process.read") {
              if (p.out.length <= params.offset && !p.exited) await new Promise((resolve) => { p.waiters.push(resolve); setTimeout(resolve, Math.min(params.waitMs ?? 1000, 1000)); });
              const data = p.out.subarray(params.offset);
              return { ok: true, value: { data: data.toString("base64"), nextOffset: params.offset + data.length, exited: p.exited && p.out.length <= params.offset + data.length } };
            }
          }
          return fs.client.call(method, params);
        },
      },
    };
  };

  t.after(() => { for (const p of procs.values()) p.child.kill("SIGKILL"); });

  // A provider enforcing the create-after-release conformance rule: reusing a released requestId is refused with "exists".
  const provider = () => {
    const computer = makeClient(workspaceRoot);
    return {
      id: "docker",
      version: "0",
      capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
      check: () => [],
      prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
      async list(filter) {
        const matched = [...live.values()].filter((one) => Object.entries(filter).every(([k, v]) => one.labels[k] === v));
        return { ok: true, value: matched.map((one) => ({ ref: one.ref, labels: one.labels, state: "running", network: "none" })) };
      },
      async create(spec, context) {
        const requestId = context?.requestId;
        requests.push(requestId);
        labels.push(spec.labels);
        if (requestId && released.has(requestId)) {
          return { ok: false, error: { code: "exists", message: `computer for ${requestId} was made for this request and has ended: create with a new request id` } };
        }
        if (requestId && live.has(requestId)) return { ok: true, value: live.get(requestId).ref };
        const id = `box-${++boxSeq}`;
        const ref = { id, name: id };
        if (requestId) {
          live.set(requestId, { ref, labels: spec.labels });
          byId.set(id, requestId);
        }
        return { ok: true, value: ref };
      },
      async connect() {
        return { ok: true, value: { client: computer.client, hello: { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] }, close: async () => {} } };
      },
      async attach(ref) {
        const read = await computer.readBack();
        return { ok: true, value: { id: ref.id ?? "box-1", name: ref.name ?? "box-1", spec: { image: "agentrun/computer:prepared", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
      },
      async release(ref) {
        const requestId = byId.get(ref.id);
        if (requestId) {
          live.delete(requestId);
          released.add(requestId);
        }
        for (const p of procs.values()) p.child.kill("SIGKILL");
        return { ok: true, value: undefined };
      },
    };
  };

  const { server, dir, logged } = await paneRun(t, {
    revised: () => ({ body: { computer: { kind: "sandbox", provider: "docker" } } }),
    setup: (_server, dataDir) => { workspaceRoot = agentWorkspaceFolder(dataDir, "agent-1"); },
    hosted: {
      computerForClaim: (launch, store, deps) => {
        if (deps.onLost) lostCallbacks.push(deps.onLost);
        return claimComputer(launch, store, deps);
      },
      computerDeps: {
        kinds: KINDS,
        providers: { docker: provider },
        spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }),
        check: { readBackOf },
      },
    },
  });
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `a live session: ${said()}`);
  await until(() => started.length === 1, `the first sandbox started its exec-server: ${said()}`);
  assert.equal(requests.length, 1);

  const epoch = await server.runs.heldAt(RUN);
  const file = join(scratchFolder(dir, "agent-1", RUN), "pane", String(epoch), "codex-home", "environments.toml");
  const [{ url, auth_bearer_token: token }] = parseToml(readFileSync(file, "utf8")).environments;

  // Release the first sandbox as lost within the same claim.
  assert.equal(typeof lostCallbacks[0], "function");
  lostCallbacks[0]("gone");
  await until(() => released.size === 1, `the first sandbox released: ${said()}`);

  // A fresh bridge connection asks for a second sandbox in the same claim.
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
  t.after(() => ws.terminate());
  await once(ws, "open");
  ws.send(JSON.stringify({ id: 1, method: "initialize", params: { clientName: "codex-environment" } }));
  const answer = await Promise.race([
    once(ws, "message").then(([raw]) => ({ kind: "message", body: JSON.parse(raw) })),
    once(ws, "close").then(([code, reason]) => ({ kind: "close", code, reason: String(reason) })),
  ]);
  assert.equal(answer.kind, "message", `second sandbox should be created, not refused: ${JSON.stringify(answer)}\nrequests=${JSON.stringify(requests)}\n${said()}`);
  assert.equal(answer.body.result.method, "initialize");
  assert.equal(requests.length, 2, "two create requests made");
  assert.notEqual(requests[0], requests[1], "the second sandbox uses a distinct requestId");
  assert.deepEqual(labels[0], labels[1], "labels stay unchanged");

  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the session stopped: ${said()}`);
});

test("Codex in a pane checks model and sandbox spend together and sees a raise on the open socket", { timeout: 120_000 }, async t => {
  const { server, entries, sandbox } = await paneRun(t, { launched: { max_cost_usd: 1 } });
  const { command } = await paneClient(t, server);
  const bookings = async () => (await entries()).filter(e => e.kind === RUNNER_RECORDS.turn);
  await until(async () => (await bookings()).length && sandbox.made.compute, "model booked and sandbox open");
  const { paid } = sandbox.made.compute.ledger;
  // The first model answer costs 0.00014. Fill the rest with computer time.
  await paid.admit({ id: "time", name: "computer", tool: "compute", holdUsd: 0.99986, basis: "time", hold: true });
  await paid.settle("time", 0.99986);
  const before = await bookings();
  assert.match((await command()).aggregatedOutput, /spending limit is used up/);
  assert.deepEqual(await bookings(), before);
  assert.equal((await paneRaise(server, { capUsd: 2 })).refused, null);
  assert.equal((await command()).exitCode, 0);
});
