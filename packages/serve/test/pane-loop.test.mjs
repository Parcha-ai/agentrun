// A pane (runner/pane-loop.ts): a run that is a person's Codex session, its loop on the runner, its commands in a
// sandbox made when needed. Its threads outlive each claim in the journal; it parks when nothing uses it and an attach
// wakes it; a stop ends it.
//
// The integration tests run the real runner and store with a stand-in app-server (fixtures/fake-codex-app-server.mjs)
// and a stand-in sandbox: a computer client whose processes run on this machine. Nothing is rented or downloaded.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { createServer } from "node:http";
import { EventEmitter, once } from "node:events";
import { appendFileSync, chmodSync, closeSync, existsSync, linkSync, mkdtempSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { parse as parseToml } from "smol-toml";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerHooks } from "node:module";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { dropSchema, freshSchema, onPostgres, PG_URL } from "./store-target.mjs";

// Observe work starting even while other work is alive, so a receipt can wait for the next admission in the retry test.
const paneLoopUrl = new URL("../dist/runner/pane-loop.js", import.meta.url).href;
const clockUrl = new URL("../dist/runner/activity-clock.js", import.meta.url).href;
const workStarted = "agentrun.test.pane.workStarted";
const observedClock = `data:text/javascript,${encodeURIComponent(`
  import { channel } from "node:diagnostics_channel";
  import { activityClock as create } from ${JSON.stringify(clockUrl)};
  export function activityClock(...args) {
    const clock = create(...args);
    return { ...clock, work: { ...clock.work, start() { clock.work.start(); channel(${JSON.stringify(workStarted)}).publish(); } } };
  }
`)}`;
const clockHook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === paneLoopUrl && specifier === "./activity-clock.js") return { url: observedClock, shortCircuit: true };
    return next(specifier, context);
  },
});
const { openSqliteStore, openStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { childLoops } = await import("../dist/runner/run-child-host.js");
const { SANDBOX_MCP } = await import("../dist/runner/pty-pane.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { createPaneLoop, LAYER_READ_RETRIES, mirrorThreads, ownGrowth, paneBoxLedger, paneModel, pushThroughBox, restoreThreads, ROLLOUT } = await import("../dist/runner/pane-loop.js");
clockHook.deregister();
const { bridgeConnection, codexOnRunner, sharedBox, startCodexAttach } = await import("../dist/runner/codex-attach.js");
const { activityClock } = await import("../dist/runner/activity-clock.js");
const { CODEX_TUI_FLAG, paneIssues, paneOf } = await import("../dist/attach-clis.js");
const { paneAttach, readAgentAttach } = await import("../dist/agent-attach.js");
const { journalEntries } = await import("../dist/runner/journal-reader.js");
const { KINDS, PANE_LAYERS, PANE_LAYERS_UNREAD, PANE_TURN } = await import("../dist/runner/journal-kinds.js");
const { RUN_SELF_CLOSE_RESUMES } = await import("../dist/runner/run-death.js");
const { raw } = await import("./store-target.mjs");
const { SECRET_GRANTS_KEY } = await import("../dist/onepassword/grants.js");
const { onePasswordFixture } = await import("./fixtures/onepassword.mjs");
const { createHash } = await import("node:crypto");
const { momentOverStore, paidPartsOverStore, viewOverStore } = await import("../dist/store-view.js");
const { raiseCap } = await import("../dist/runs-over-store.js");
const { localFolderOf } = await import("../dist/workspace/local.js");
const { agentDirName, runFolder, scratchFolder } = await import("../dist/workspace/paths.js");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { paidRequest, paidLedger } = await import("../dist/paid-calls.js");
const { parallelSearchFee } = await import("@parcha/agentrun-web/server");
const { putSealedKey } = await import("../dist/server-keys.js");
const { intervalWrites } = await import("../dist/workspace/computer-intervals.js");
const { computeMeter } = await import("../dist/compute-cost.js");
const { runUsageOverStore } = await import("../dist/run-usage.js");
const { saveToolSettings } = await import("../dist/tool-plane.js");
const { descendantEnvs, filesUnder } = await import("./fixtures/descendants.mjs");
const { keepPaneDisk, runDiskKey, saveArchilSettings } = await import("../dist/archil-settings.js");
const { ARCHIL_API_KEY_ROW } = await import("../dist/workspace/index.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");
const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");
const { archilControlFetch } = await import("./archil-control-fake.mjs");

const APP_SERVER = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));
const FAKE_AGY_ASKS = fileURLToPath(new URL("./fixtures/fake-agy-asks.mjs", import.meta.url));
const FAKE_AGY_ESC = fileURLToPath(new URL("./fixtures/fake-agy-esc.mjs", import.meta.url));
const FAKE_JAIL = fileURLToPath(new URL("./fixtures/fake-pane-jail.mjs", import.meta.url));
const REFUSING_JAIL = fileURLToPath(new URL("./fixtures/refusing-pane-jail.sh", import.meta.url));
const EXEC_SERVER = fileURLToPath(new URL("./fixtures/fake-codex-exec-server.mjs", import.meta.url));
const FAKE_CLAUDE = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
const FAKE_CLAUDE_ASKS = fileURLToPath(new URL("./fixtures/fake-claude-asks.mjs", import.meta.url));
const FAKE_CLAUDE_ESC = fileURLToPath(new URL("./fixtures/fake-claude-esc.mjs", import.meta.url));
const FAKE_AGY = fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url));
const FAKE_AGY_GROWS = fileURLToPath(new URL("./fixtures/fake-agy-grows.mjs", import.meta.url));
const FAKE_AGY_GROWS_PAST = fileURLToPath(new URL("./fixtures/fake-agy-grows-past.mjs", import.meta.url));
const SEAL_KEY = Buffer.alloc(32, 7);
const DEFAULT_ARCHIL_KEY = "fake-default-key";
const RUN = "run-pane";

const scratch = (t, name) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const until = async (done, what, ms = 20_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

// This file's broad pane suite remains SQLite-only. `storeTest` is the one focused store-contract case that also runs in
// the Postgres shard through store-target.mjs.
const test = (name, options, run) =>
  typeof options === "function"
    ? nodeTest(name, { skip: onPostgres ? "the broad pane suite is SQLite-only" : false }, options)
    : nodeTest(name, { ...options, skip: onPostgres ? "the broad pane suite is SQLite-only" : options.skip }, run);
const storeTest = nodeTest;

/** A person's terminal ends when its test does, including after a failed assertion. */
function runTestPtyPane(t, run, options) {
  const over = Promise.withResolvers();
  t.after(() => over.resolve("test over"));
  return run({ ...options, ended: over.promise });
}

test("pane: on only with the server's flag, a CLI a pane runs, no hold, and an agent whose computer is a sandbox", () => {
  const on = { [CODEX_TUI_FLAG]: "1" };
  assert.deepEqual(paneIssues({}, {}), [], "no pane asked");
  assert.deepEqual(paneIssues({ pane: "codex" }, {}).map((i) => [i.field, i.reason]), [["pane", "not_allowed"]]);
  assert.deepEqual(paneIssues({ pane: "codex" }, on), []);
  assert.deepEqual(paneIssues({ pane: "cursor" }, on).map((i) => [i.field, i.reason]), [["pane", "not_an_option"]]);
  assert.deepEqual(paneIssues({ pane: "codex", hold: true }, on).map((i) => [i.field, i.reason]), [["pane", "not_an_option"]]);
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

/** A sandbox's computer client whose processes run here (process.* and exec.run as the computer protocol has them).
 *  `releaseWaits`: each release, once begun (counted in `releasing`), ends when that promise does, as a vendor's delete
 *  that takes its time (Archil's, about 30 s). `intervals`: each sandbox's interval written as the claim's provider
 *  writes it (computer-intervals.ts): opened at its create, ended when its delete answers ok, at the release's end. */
function localSandbox({ releaseWaits, intervals, metered = false, every } = {}) {
  const procs = new Map();
  let next = 0;
  const made = { count: 0, releasing: 0, released: 0, started: [], startNow: [], workspaces: [], settings: [], lost: [] };
  const client = {
    async call(method, params) {
      if (method === "process.start") {
        const id = `p${++next}`;
        made.started.push(params.argv.slice(1).join(" "));
        const child = spawn(process.execPath, [EXEC_SERVER], { stdio: ["pipe", "pipe", "ignore"] });
        const p = { child, out: Buffer.alloc(0), exited: false, waiters: [] };
        const wakeAll = () => p.waiters.splice(0).forEach((w) => w());
        child.stdout.on("data", (d) => ((p.out = Buffer.concat([p.out, d])), wakeAll()));
        child.on("exit", () => ((p.exited = true), wakeAll()));
        procs.set(id, p);
        return { ok: true, value: { id } };
      }
      const p = procs.get(params?.id);
      if (method === "process.write") return p.child.stdin.write(Buffer.from(params.data, "base64")), { ok: true, value: {} };
      if (method === "process.signal") return p?.child.kill("SIGKILL"), { ok: true, value: {} };
      if (method === "process.read") {
        if (p.out.length <= params.offset && !p.exited) await new Promise((resolve) => { p.waiters.push(resolve); setTimeout(resolve, Math.min(params.waitMs ?? 1000, 1000)); });
        const data = p.out.subarray(params.offset);
        return { ok: true, value: { data: data.toString("base64"), nextOffset: params.offset + data.length, exited: p.exited && p.out.length <= params.offset + data.length } };
      }
      if (method === "exec.run") return { ok: true, value: { exitCode: 0, stdout: "", stderr: "" } };
      return { ok: false, error: { code: "unknown_method", method } };
    },
  };
  const computerForClaim = async (_claim, _store, deps) => {
    made.count += 1;
    // The ledger the pane hands for its sandbox's time (computer-for-claim.ts deps.compute), kept for the test to read.
    made.compute = deps.compute;
    // How the pane asked for it: a sandbox not started now is made at the run's first tool call of it
    // (computer-for-claim.ts lazyLaunch), and a pane's commands come from its Codex session, never from a tool call.
    made.startNow.push(deps.startNow === true);
    // The folder the sandbox mounts.
    made.workspaces.push(localFolderOf(deps.workspace));
    // The provider settings it was made with (Archil's region among them in Mode 2).
    made.settings.push(deps.settings);
    // What the claim tells when its provider is found to have lost the sandbox (computer-for-claim.ts onLost).
    made.lost.push(deps.onLost);
    // Whether what the claim holds (its Archil keys, its signal) was still held when the sandbox was let go.
    const id = `box-${made.count}`;
    const figures = { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null };
    await intervals?.opened("archil", id, RUN, "sandbox", figures);
    // `metered`: its time metered as computer-for-claim.ts meters a computer it makes, on the ledger the pane handed.
    const meter = metered && deps.compute ? computeMeter({ env: deps.compute.env, ledger: deps.compute.ledger, runId: RUN, ...(intervals ? { booked: intervals.booked, owed: intervals.owed } : {}), ...(every ? { every } : {}) }) : undefined;
    meter?.start("archil", id, figures);
    return { computer: { kind: "sandbox", computer: { client } }, ...(meter ? { settle: () => meter.stopAll() } : {}), release: async () => { made.releasing += 1; await releaseWaits; await meter?.stop("archil", id); await intervals?.ended("archil", id); made.released += 1; made.heldAtRelease = !deps.signal.aborted; for (const p of procs.values()) p.child.kill("SIGKILL"); } };
  };
  return { computerForClaim, made };
}

/** A pane run on the real store, its runner started over createPaneLoop. The model is a loopback Responses gateway. */
async function paneRun(t, { idleMs = 60_000, mirrorMs = 50, turnSettleMs, layerMs, primeMs, launched = {}, hosted = {}, setup, workspace, journalOf = (journal) => journal, storeOpen = openSqliteStore, instructions = "Code.", revised, ownProcesses = false, isolation, hostEnv = {}, answer, chargedBy, outputCeiling = 4096, releaseWaits, intervals = false, metered = false, every, started, unheard = false } = {}) {
  const dir = started?.data ?? scratch(t, "pane-run");
  const server = started?.store ?? await storeOpen({ dataDir: dir, role: "server" });
  const store = await storeOpen({ dataDir: dir, role: "runner" });
  t.after(async () => {
    await store.close().catch(() => {});
    if (!started) await server.close().catch(() => {});
  });
  // A run started through the public API has its own revision, launch and seal in this same store.
  if (!started) {
    // `revised(server)`: what the test's revision adds to the body, and its MCP pin (a save's), made on the server's store.
    const { body: more = {}, ...pinned } = revised ? await revised(server, dir) : {};
    // `workspace`: the agent is a workspace's, so its runs are in that workspace (Runs.workspace).
    await server.agents.create({ id: "agent-1", name: "Pane", ...(workspace !== undefined ? { workspace } : {}) }, { id: "rev-1", kind: "agentic", body: { instructions, computer: { kind: "sandbox", provider: "e2b" }, ...more }, ...pinned });
    const launch = { input: { content: "" }, title: "pane", place: { mode: "runner" }, model: { provider: "openai", modelId: "gpt-5.4-mini" }, pane: "codex", ...launched };
    await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  }
  // What the server keeps before the claim (a Mode 2 server's Archil settings and key; a launch hook beside it).
  await setup?.(server, dir);

  const requests = [];
  const gw = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    // Only the Responses requests count: something else on the machine may probe a new loopback port.
    if (req.method !== "POST" || !req.url.endsWith("/responses")) return void res.writeHead(404).end();
    requests.push(`${req.method} ${req.url} ${body.length}`);
    // `answer(res, n)`: the test's own answer to the n-th request instead of the whole one below (false: the whole one).
    if (answer && answer(res, requests.length) !== false) return;
    const events = [
      { type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } },
      { type: "response.completed", response: { id: "r1", object: "response", status: "completed", usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } } } },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise((resolve) => gw.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => gw.close(resolve)));
  const origin = `http://127.0.0.1:${gw.address().port}`;
  const route = { provider: { api: "openai-responses", origin, credential: async () => "not-a-secret" }, model: "gpt-5.4-mini", ...(chargedBy && { chargedBy }), outputCeiling, cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 0 }, price: (_model, usage) => (usage.input * 1 + usage.output * 4) / 1e6 };

  const sandbox = localSandbox({ releaseWaits, metered, every, ...(intervals ? { intervals: intervalWrites(store) } : {}) });
  const logged = [];
  const host = {
    serverFacts: () => ({ host: "127.0.0.1" }),
    // The model's gateway: Codex's wire sends the run's model there (paneModel), priced by the route (routeOf).
    env: { PATH: process.env.PATH, AGENT_MODEL_BASE_URL: origin, ...hostEnv },
    data: dir,
    journal: (claim) => store.journal(claim),
    store,
    sealKey: SEAL_KEY,
    routeOf: async () => route,
    computerForClaim: sandbox.computerForClaim,
    computerDeps: {},
    log: (line) => logged.push(line),
    paneTimes: { idleMs, mirrorMs, ...(turnSettleMs !== undefined ? { turnSettleMs } : {}), ...(layerMs !== undefined ? { layerMs } : {}), ...(primeMs !== undefined ? { primeMs } : {}) },
    paneCodex: { binary: APP_SERVER, boxBinary: "/fake/codex", jail: FAKE_JAIL },
    ...hosted,
  };
  // The store the runner claims through: each claim's journal as `journalOf` hands it (the pane writes its entries there).
  // `unheard`: the runner hears no command written (a store in another process) and its command poll's tick never comes, so
  // a row sent is handed on by no delivery: only a read of the close's own finds it.
  const watched = (target) => (listen) => target.watchCommands((event) => (unheard && event.what === "written" ? undefined : listen(event)));
  const claimed = new Proxy(store, { get: (target, key) => (key === "journal" ? (claim) => journalOf(target.journal(claim)) : key === "watchCommands" ? watched(target) : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
  const runnerOf = (name, deps) => {
    const one = startRunner({
      store: claimed, name, ...CONFORMANCE_TIMING, leaseMs: 30_000, stopMarginMs: 5_000, ...(unheard ? { commandPollMs: 600_000 } : {}),
      // `ownProcesses`: claimed as a server's runner claims (run-child-host.ts childLoops), where each run that does not stay
      // in its runner is a process of its own; else the pane loop alone, in this process.
      createLoop: ownProcesses || isolation
        ? childLoops({ deps, isolation: isolation ?? { kind: "process", why: "a test's runner" }, log: host.log })
        : createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (_name, given) => (given.pane ? createPaneLoop(given, deps) : undefined) }),
    });
    t.after(() => one.close().catch(() => {}));
    return one;
  };
  const runner = runnerOf("runner-a", host);
  // `another(hosted)`: a second runner over the same store, its host as `hosted` changes it.
  const another = (more = {}) => runnerOf("runner-b", { ...host, ...more });
  const entries = async () => (await journalEntries(server.readJournal(started?.runId ?? RUN), BACKGROUND_CONTEXT)).slice().sort((a, b) => Number(a.id) - Number(b.id));
  return { server, store, sandbox, logged, requests, entries, runner, another, dir };
}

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
  const refusal = () => logged.find(line => line.includes("model proxy") && line.includes("refused"));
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
  // The meter's stretches are the test's: one tick, by hand.
  const ticks = [];
  const every = (tick) => (ticks.push(tick), () => {});
  // $1 a vCPU-second: one 300 s stretch of 2 vCPUs is $600, past a $1 cap, while the stretch it ran is a few dollars.
  const { server, sandbox, logged } = await paneRun(t, { intervals: true, metered: true, every, launched: { max_cost_usd: 1 }, hostEnv: { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_ARCHIL: "1" } });
  const said = () => logged.join("\n");
  assert.ok(await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`));
  await until(() => sandbox.made.count === 1 && ticks.length === 1, `the session's sandbox made and metered: ${said()}`);
  await new Promise((resolve) => setTimeout(resolve, 200));
  ticks[0]();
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
  const { piDriver } = await import("../dist/runner/pane-drivers.js");
  const deleted = Promise.withResolvers();
  t.after(() => deleted.resolve());
  let stopped = false;
  let metering = false;
  const every = () => {
    metering = true;
    return () => { metering = false; };
  };
  t.mock.method(piDriver, "start", async ({ common }) => {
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
    launched: { pane: "pi" }, idleMs: 100, mirrorMs: 20, metered: true, every, intervals: true, releaseWaits: deleted.promise,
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

// Record the account boundary without changing OS users. Each wake gets a different
// home and its only copy of the previous conversation comes from the journal.
function terminalAccounts(t) {
  const dir = scratch(t, "terminal-helper");
  const helper = join(dir, "runas");
  const events = join(dir, "starts");
  writeFileSync(helper, `#!/bin/sh
set -eu
[ "$1 $2 $3" = "run 7 --" ]
shift 3
echo "$HOME" >> "${events}"
exec "$@"
`, { mode: 0o755 });
  const homes = [];
  const takePaneSlot = async () => {
    const root = mkdtempSync(join(dir, "claim-"));
    homes.push(root);
    let stopped = false;
    return {
      root, uid: process.getuid(),
      prepare: async () => ({ helper, uid: process.getuid(), slot: 7 }),
      share: async () => false,
      stopProcesses: async () => { stopped = true; },
      release: async () => {
        assert.ok(stopped, "stop the terminals before returning the account");
        rmSync(root, { recursive: true, force: true });
      },
    };
  };
  return {
    takePaneSlot,
    check(claims) {
      assert.equal(homes.length, claims);
      const starts = readFileSync(events, "utf8").trim().split("\n");
      for (const home of homes) {
        assert.ok(starts.some((path) => path.startsWith(home + "/")), "the helper started a terminal in this claim's home");
        assert.ok(!existsSync(home), "release before publishing the stop");
      }
    },
  };
}

for (const assigned of [false, true]) test((assigned ? "reserved account: " : "") + "a Claude Code pane on the same loop: its CLI started by a person's terminal, its conversation mirrored into the run's journal; parked, an attach wakes it and the next terminal goes on with that conversation, restored", { timeout: 120_000 }, async (t) => {
  const accounts = assigned ? terminalAccounts(t) : undefined;
  const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");
  const { WebSocket } = await import("ws");
  const anthropic = { provider: { api: "anthropic-messages", origin: "http://127.0.0.1:9", credential: async () => "not-a-secret", auth: "x-api-key" }, model: "claude-sonnet-5-5" };
  const { server, logged, entries } = await paneRun(t, {
    idleMs: 1_500,
    launched: { pane: "claude", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } },
    hosted: { ...(accounts ? { takePaneSlot: accounts.takePaneSlot } : {}), routeOf: async () => anthropic, paneClaude: { binary: FAKE_CLAUDE } },
  });
  const said = () => logged.join("\n");
  const rollouts = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data);
  /** A person's terminal on the pane's hand-over until `seen` is on its screen; then Ctrl-]. */
  const terminal = async (handover, hello, seen) => {
    let input;
    const screen = { columns: 100, rows: 30, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (screen.written += Buffer.from(bytes).toString("utf8")) };
    const done = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handover.port}`, token: handover.token, terminal: screen, hello, WebSocketImpl: WebSocket, pingMs: 200 });
    const found = await until(() => seen.exec(screen.written), `${seen} on the terminal: ${JSON.stringify(screen.written)} ${said()}`);
    input(Buffer.from([0x1d]));
    assert.equal((await done).left, "escape");
    return found;
  };

  const first = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "claude"), `the session handed over: ${said()}`);
  const [, id] = await terminal(first, { pty: "new" }, /NEW (conv-\d+)/);
  await until(async () => (await rollouts()).some((r) => r.path === `${id}.jsonl`), `its conversation mirrored: ${said()}`);
  const mirrored = (await rollouts()).filter((r) => r.path === `${id}.jsonl`).map((r) => r.text).join("");
  assert.deepEqual(JSON.parse(mirrored), { seen: 0, model: "claude-sonnet-5-5" }, "the conversation's file as the CLI wrote it, on the run's model");
  assert.ok((await rollouts()).every((r) => !r.path.includes("/")), "only the working directory's conversations, at the folder's top");

  await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks when nothing uses it: ${said()}`);
  assert.equal(await readAgentAttach(server, SEAL_KEY, RUN, "claude"), undefined, "a parked pane hands over no session");

  // An attach wakes it; the terminal with none named goes on with the conversation, its file restored from the journal.
  const woken = await paneAttach(server, SEAL_KEY, RUN, "claude", { waitMs: 30_000 });
  assert.ok(woken, `the attach found the woken session's hand-over: ${said()}`);
  const [, again, lines] = await terminal(woken, {}, /RESUMED (conv-\d+) LINES (\d+)/);
  assert.equal(again, id, "the conversation the person had");
  assert.equal(lines, "2", "its file restored as it was, then gone on with");

  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  accounts?.check(2);
});

for (const [given, bound, why] of [
  [undefined, "32000", "none set: the pane's own bound"],
  ["8000", "8000", "a lower one set wins"],
  ["64000", "32000", "a higher one set is held to the pane's"],
  ["many", "32000", "one that is no number is not read"],
]) {
  test(`a Claude Code pane's CLI asks for at most 32000 output tokens a request (CLAUDE_CODE_MAX_OUTPUT_TOKENS), so each request's hold on the run's cap is at most that much output: ${why}`, { timeout: 120_000 }, async (t) => {
    const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");
    const { WebSocket } = await import("ws");
    const anthropic = { provider: { api: "anthropic-messages", origin: "http://127.0.0.1:9", credential: async () => "not-a-secret", auth: "x-api-key" }, model: "claude-sonnet-5-5" };
    const { server, logged } = await paneRun(t, {
      launched: { pane: "claude", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } },
      hosted: { routeOf: async () => anthropic, paneClaude: { binary: FAKE_CLAUDE } },
      ...(given === undefined ? {} : { hostEnv: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: given } }),
    });
    const said = () => logged.join("\n");
    const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "claude"), `the session handed over: ${said()}`);
    let input;
    const screen = { columns: 100, rows: 30, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (screen.written += Buffer.from(bytes).toString("utf8")) };
    const done = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handover.port}`, token: handover.token, terminal: screen, hello: { pty: "new" }, WebSocketImpl: WebSocket, pingMs: 200 });
    const [, told] = await until(() => /NEW conv-\d+ OUTPUT (\S+)/.exec(screen.written), `the CLI's start on the terminal: ${JSON.stringify(screen.written)} ${said()}`);
    input(Buffer.from([0x1d]));
    await done;
    assert.equal(told, bound, `the CLI's CLAUDE_CODE_MAX_OUTPUT_TOKENS, ${given ?? "none"} set`);
    await sendCommand(server, RUN, { kind: "stop" });
    await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  });
}

for (const assigned of [false, true]) test((assigned ? "reserved account: " : "") + "an agy pane on the same loop: its conversation's state (its files under agy's home, not its -shm) kept in the run's journal; parked, an attach wakes it on a home rebuilt from the journal and the next terminal goes on with that conversation", { timeout: 120_000 }, async (t) => {
  const accounts = assigned ? terminalAccounts(t) : undefined;
  const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");
  const { WebSocket } = await import("ws");
  const { PANE_STATE } = await import("../dist/runner/pane-drivers.js");
  const { agyModels } = await import("../dist/harness-agy.js");
  const { MODEL_PROVIDER } = await import("../dist/model.js");
  const [model] = agyModels();
  assert.ok(model, "the ACP package lists agy's models");
  // The agent has an MCP server of its own (calc): the pane serves it, and agy connects it beside the session's.
  const { revised } = await agentMcp(t);
  const { server, logged, entries, dir } = await paneRun(t, {
    idleMs: 1_500,
    revised,
    launched: { pane: "agy", model: { provider: MODEL_PROVIDER, modelId: model } },
    hosted: { ...(accounts ? { takePaneSlot: accounts.takePaneSlot } : {}), paneAgy: { binary: FAKE_AGY }, mcpLoopback: true },
  });
  const said = () => logged.join("\n");
  const states = async () => (await entries()).filter((e) => e.kind === PANE_STATE).map((e) => e.data);
  const terminal = async (handover, hello, seen) => {
    let input;
    const screen = { columns: 100, rows: 30, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (screen.written += Buffer.from(bytes).toString("utf8")) };
    const done = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handover.port}`, token: handover.token, terminal: screen, hello, WebSocketImpl: WebSocket, pingMs: 200 });
    const found = await until(() => seen.exec(screen.written), `${seen} on the terminal: ${JSON.stringify(screen.written)} ${said()}`);
    input(Buffer.from([0x1d]));
    assert.equal((await done).left, "escape");
    return found;
  };

  const first = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "agy"), `the session handed over: ${said()}`);
  const [, id, servers] = await terminal(first, { pty: "new" }, /NEW ([0-9a-f-]+) MCP (\S+)/);
  assert.equal(servers, ["agentrun", SANDBOX_MCP, "calc"].sort().join(","), "agy's own MCP config names the session's servers and the agent's own, which it connects at its start");
  const kept = async () => JSON.stringify(await states());
  await until(async () => (await kept()).includes(`conversations/${id}.db`) && (await kept()).includes(`brain/${id}/plan.md`), `its conversation's state kept: ${said()}`);
  assert.ok(!(await kept()).includes(".db-shm"), "a database's shared memory is never kept");
  assert.ok((await kept()).includes("last_conversations.json"), "nor is which conversation was last lost");

  await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks when nothing uses it: ${said()}`);
  assert.equal(await readAgentAttach(server, SEAL_KEY, RUN, "agy"), undefined, "a parked pane hands over no session");
  // Each claim's home is its own, fresh (pane-loop.ts): the next one's is rebuilt from the journal alone. Its working
  // directory goes too, as on another runner.
  rmSync(join(dir, "pane-agy"), { recursive: true, force: true });

  const woken = await paneAttach(server, SEAL_KEY, RUN, "agy", { waitMs: 30_000 });
  assert.ok(woken, `the attach found the woken session's hand-over: ${said()}`);
  const [, again, bytes, brain] = await terminal(woken, {}, /RESUMED (\S+) BYTES (\d+) BRAIN (\w+)/);
  assert.equal(again, id, "the conversation the person had");
  assert.equal(bytes, "71000", "its file restored as it was, then gone on with");
  assert.equal(brain, "yes", "its brain folder restored with it");

  if (assigned) {
    const [, newer] = await terminal(woken, { pty: "new" }, /NEW ([0-9a-f-]+) MCP/);
    assert.notEqual(newer, id);
    await until(async () => (await server.runs.get(RUN)).state === "parked", "the second claim parks");
    const third = await paneAttach(server, SEAL_KEY, RUN, "agy", { waitMs: 30_000 });
    const [, resumed] = await terminal(third, {}, /RESUMED (\S+) BYTES/);
    assert.equal(resumed, newer, "a fresh home resumes the second claim's new conversation");
  }

  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  accounts?.check(3);
});

test("an agy pane whose conversation grows past the state's budget over two claims keeps it across two redeploys: each claim's budget counts from its own base, and the third claim goes on with the conversation the person had", { timeout: 180_000 }, async (t) => {
  const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");
  const { WebSocket } = await import("ws");
  const { PANE_STATE, PANE_STATE_BUDGET } = await import("../dist/runner/pane-drivers.js");
  const { agyModels } = await import("../dist/harness-agy.js");
  const { MODEL_PROVIDER } = await import("../dist/model.js");
  const [model] = agyModels();
  // Each start adds this many fresh bytes to the conversation's store (fake-agy-grows.mjs): two claims' records together
  // pass the budget (base64 in the journal, a third more), one claim's alone does not.
  const grow = Math.floor(PANE_STATE_BUDGET * 0.45);
  const { server, logged, entries, dir } = await paneRun(t, {
    idleMs: 1_500,
    launched: { pane: "agy", model: { provider: MODEL_PROVIDER, modelId: model } },
    hosted: { paneAgy: { binary: FAKE_AGY_GROWS } },
  });
  const said = () => logged.join("\n");
  const states = async () => (await entries()).filter((e) => e.kind === PANE_STATE).map((e) => e.data);
  const terminal = async (handover, hello, seen) => {
    let input;
    const screen = { columns: 100, rows: 30, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (screen.written += Buffer.from(bytes).toString("utf8")) };
    const done = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handover.port}`, token: handover.token, terminal: screen, hello, WebSocketImpl: WebSocket, pingMs: 200 });
    const found = await until(() => seen.exec(screen.written), `${seen} on the terminal: ${JSON.stringify(screen.written)} ${said()}`);
    input(Buffer.from([0x1d]));
    assert.equal((await done).left, "escape");
    return found;
  };
  /** Parks the pane, takes its working directory away as another runner would not have it, and wakes it: a redeploy. */
  const redeploy = async (what) => {
    await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks (${what}): ${said()}`);
    rmSync(join(dir, "pane-agy"), { recursive: true, force: true });
    const woken = await paneAttach(server, SEAL_KEY, RUN, "agy", { waitMs: 30_000 });
    assert.ok(woken, `the attach found the woken session's hand-over (${what}): ${said()}`);
    return woken;
  };
  const keptBytes = async () => (await states()).reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record)), 0);

  const first = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "agy"), `the session handed over: ${said()}`);
  const [, id] = await terminal(first, { pty: "new" }, /NEW ([0-9a-f-]+) MCP/);
  const second = await redeploy("the first");
  const [, once] = await terminal(second, {}, /(?:RESUMED|MISSING) (\S+)/);
  assert.equal(once, id);
  const third = await redeploy("the second");
  // Before each claim had a base of its own, the second claim's mirror passed the run's one budget, stopped, and the
  // third claim started agy on a home with no conversation in it (MISSING).
  const [shown] = await terminal(third, {}, /(?:RESUMED|MISSING|NEW) \S+[^\r]*/);
  assert.match(shown, new RegExp(`^RESUMED ${id} BYTES ${70_000 + grow + 2 * (1_000 + grow)} BRAIN yes`), `the conversation the person had, with both claims' growth: ${shown} ${said()}`);
  assert.ok((await keptBytes()) > PANE_STATE_BUDGET, `the run's records passed one budget: ${await keptBytes()}`);
  const kept = await states();
  assert.equal(kept.filter((record) => record.base === true).length, 3, "a base at each claim's start");
  assert.ok(!kept.some((record) => record.dropped === true), "no claim passed its own budget, and the run its ceiling");
  assert.doesNotMatch(said(), /kept no more/, "nothing said of a mirror stopped");

  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("an agy pane whose claim passes the state's budget says so in the run's timeline, in the same commit as the record of the drop: both are kept, or neither", { timeout: 120_000 }, async (t) => {
  const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");
  const { WebSocket } = await import("ws");
  const { PANE_STATE, PANE_STATE_BUDGET } = await import("../dist/runner/pane-drivers.js");
  const { HOST_PHASE } = await import("../dist/timeline/index.js");
  const { stateClaimPassed } = await import("@parcha/agentrun-harness-acp");
  const { agyModels } = await import("../dist/harness-agy.js");
  const { MODEL_PROVIDER } = await import("../dist/model.js");
  const [model] = agyModels();
  const { server, logged, entries } = await paneRun(t, {
    launched: { pane: "agy", model: { provider: MODEL_PROVIDER, modelId: model } },
    hosted: { paneAgy: { binary: FAKE_AGY_GROWS_PAST } },
  });
  const said = () => logged.join("\n");
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "agy"), `the session handed over: ${said()}`);
  let input;
  const screen = { columns: 100, rows: 30, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (screen.written += Buffer.from(bytes).toString("utf8")) };
  const done = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handover.port}`, token: handover.token, terminal: screen, hello: { pty: "new" }, WebSocketImpl: WebSocket, pingMs: 200 });
  await until(() => /NEW \S+/.exec(screen.written), `the conversation began: ${JSON.stringify(screen.written)} ${said()}`);
  input(Buffer.from([0x1d]));
  await done;
  const words = stateClaimPassed(PANE_STATE_BUDGET);
  const kept = await until(async () => {
    const all = await entries();
    const drop = all.findIndex((e) => e.kind === PANE_STATE && e.data?.dropped === true);
    return drop >= 0 ? { all, drop } : undefined;
  }, `the claim's drop kept: ${said()}`);
  const { all, drop } = kept;
  assert.equal(all[drop].data.limit, PANE_STATE_BUDGET, "a claim's budget, not the run's ceiling");
  assert.equal(all[drop].data.run, undefined);
  const phases = all.filter((e) => e.kind === HOST_PHASE && e.data?.summary === words);
  assert.equal(phases.length, 1, `said once in the timeline: ${JSON.stringify(all.filter((e) => e.kind === HOST_PHASE).map((e) => e.data))}`);
  assert.equal(all[drop + 1], phases[0], "the words right after the drop's record: one commit");
  assert.match(said(), new RegExp(`passed the claim's budget[^\\n]*"bytes":\\d+,"limit":${PANE_STATE_BUDGET}`), "the log line names the bytes");

  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("an agy pane on OpenRouter (no model gateway), its model named as the start names it: each answer is booked at its price, so the run's $2 cap keeps letting it ask", { timeout: 120_000 }, async (t) => {
  const { RUNNER_RECORDS } = await import("@parcha/agentrun-kernel");
  const { routeOf } = await import("../dist/runner/model-route.js");
  // OpenRouter, in this process: the route's translation (gemini-chat-fetch.ts) asks its chat completions here.
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith("https://openrouter.ai/")) return real(url, init);
    asked.push(JSON.parse(String(init.body)).model);
    const chunks = [
      { id: "gen-1", model: "google/gemini-4-neon", choices: [{ index: 0, delta: { role: "assistant", content: "one" }, finish_reason: null }] },
      { id: "gen-1", model: "google/gemini-4-neon", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { id: "gen-1", model: "google/gemini-4-neon", choices: [], usage: { prompt_tokens: 2000, completion_tokens: 100, total_tokens: 2100 } },
    ];
    return new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  t.after(() => { globalThis.fetch = real; });
  const { server, logged, entries } = await paneRun(t, {
    launched: { pane: "agy", model: { provider: "openrouter", modelId: "google/gemini-4-neon" }, max_cost_usd: 2 },
    hostEnv: { AGENT_MODEL_BASE_URL: undefined, OPENROUTER_API_KEY: `not-a-secret-${"openrouter"}`, FAKE_AGY_MODEL: "gemini-4-neon" },
    hosted: { routeOf, paneAgy: { binary: FAKE_AGY_ASKS }, mcpLoopback: true },
  });
  const said = () => logged.join("\n");
  // agy starts when a terminal attaches: its screen says what each turn was answered.
  const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");
  const { WebSocket } = await import("ws");
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "agy"), `the session handed over: ${said()}`);
  let input;
  const screen = { columns: 100, rows: 30, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (screen.written += Buffer.from(bytes).toString("utf8")) };
  let ended;
  const done = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handover.port}`, token: handover.token, terminal: screen, hello: { pty: "new" }, WebSocketImpl: WebSocket, pingMs: 200 }).then((r) => (ended = r));
  await until(() => /ASKED AGAIN [^\r]*\r/.exec(screen.written) || ended, "both turns asked").catch((error) => assert.fail(`${error.message}: ${JSON.stringify(screen.written)} ${said()}`));
  assert.equal(ended, undefined, `the terminal ended: ${JSON.stringify(ended)} ${JSON.stringify(screen.written)} ${said()}`);
  input(Buffer.from([0x1d]));
  await done;
  const turns = async () => (await entries()).filter((e) => e.kind === RUNNER_RECORDS.turn).map((e) => e.data);
  assert.match(screen.written, /ASKED 200 one\r/, "the first turn answered");
  assert.match(screen.written, /ASKED AGAIN 200 one\r/, `the second turn answered, not refused for the cap: ${JSON.stringify(screen.written)}`);
  await until(async () => (await turns()).length >= 2, `two answers booked: ${said()}`);
  assert.doesNotMatch(said(), /spend_cap_reached/, "no request refused for the cap");
  const booked = await turns();
  assert.equal(booked.length, 2, JSON.stringify(booked));
  // Gemini 4 Neon at Google's list price, which OpenRouter bills: $3 in, $15 out per million tokens.
  for (const turn of booked) assert.equal(turn.usd, (2000 * 3 + 100 * 15) / 1e6, `booked at its price: ${JSON.stringify(turn)} ${said()}`);
  assert.deepEqual(asked, ["google/gemini-4-neon", "google/gemini-4-neon"]);
});

// A person's Esc on an agy pane on OpenRouter, measured on a live run: the stopped request was booked at the bound of
// what it can have streamed, which counts the unseen thinking at the fastest speed, where OpenRouter charged about a
// quarter of that (an Esc 8 s into Gemini's thinking: $0.081 booked, about $0.021 charged). OpenRouter keeps a record of
// each request (GET /api/v1/generation?id=), which says what it charged: the stopped request is booked at that.
const STOPPED_GEN = "gen-1765396800-StoppedByEscAbCdEf";
/** An agy pane on OpenRouter whose first request a person stops once its first piece came, OpenRouter answering its
 *  generation record as `generation(n)` does on the n-th ask (a Response). The second turn is asked once `askAgain()`. */
async function escPane(t, { generation, maxCostUsd = 2, generationWaitMs = 10_000 }) {
  const { RUNNER_RECORDS } = await import("@parcha/agentrun-kernel");
  const { routeOf } = await import("../dist/runner/model-route.js");
  const asks = [];
  let chats = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    if (!href.startsWith("https://openrouter.ai/")) return real(url, init);
    if (href.startsWith("https://openrouter.ai/api/v1/generation?")) {
      asks.push({ id: new URL(href).searchParams.get("id"), auth: new Headers(init.headers).get("authorization") });
      return generation(asks.length);
    }
    chats += 1;
    const piece = (c) => `data: ${JSON.stringify(c)}\n\n`;
    if (chats === 1) {
      // The first turn: its first piece, then the stream held open, as Gemini thinks on, until the Esc's abort ends it.
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(piece({ id: STOPPED_GEN, model: "google/gemini-4-neon", choices: [{ index: 0, delta: { role: "assistant", content: "one" }, finish_reason: null }] })));
          init.signal?.addEventListener("abort", () => c.error(new Error("aborted")), { once: true });
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    const chunks = [
      { id: "gen-1765396900-SecondTurnAbCdEf", model: "google/gemini-4-neon", choices: [{ index: 0, delta: { role: "assistant", content: "two" }, finish_reason: "stop" }] },
      // OpenRouter's charge, apart from the table's price for it ($3 in, $15 out per million tokens: $0.0075).
      { id: "gen-1765396900-SecondTurnAbCdEf", model: "google/gemini-4-neon", choices: [], usage: { prompt_tokens: 2000, completion_tokens: 100, total_tokens: 2100, cost: 0.0061, is_byok: false } },
    ];
    return new Response(`${chunks.map(piece).join("")}data: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  t.after(() => { globalThis.fetch = real; });
  // A pane's agy gets an env of its own, none of the server's: the file the second turn waits for is named in a launcher.
  const esc = scratch(t, "esc-again");
  const againFile = join(esc, "again");
  const binary = join(esc, "agy.mjs");
  writeFileSync(binary, `#!/usr/bin/env node\nprocess.env.FAKE_AGY_AGAIN = ${JSON.stringify(againFile)};\nawait import(${JSON.stringify(pathToFileURL(FAKE_AGY_ESC).href)});\n`);
  chmodSync(binary, 0o755);
  const { server, logged, entries } = await paneRun(t, {
    launched: { pane: "agy", model: { provider: "openrouter", modelId: "google/gemini-4-neon" }, max_cost_usd: maxCostUsd },
    hostEnv: { AGENT_MODEL_BASE_URL: undefined, OPENROUTER_API_KEY: `not-a-secret-${"openrouter"}`, FAKE_AGY_MODEL: "gemini-4-neon" },
    hosted: { routeOf, paneAgy: { binary }, mcpLoopback: true, paneTimes: { idleMs: 60_000, mirrorMs: 50, generationWaitMs } },
  });
  const said = () => logged.join("\n");
  const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");
  const { WebSocket } = await import("ws");
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "agy"), `the session handed over: ${said()}`);
  const screen = { columns: 100, rows: 30, written: "", start: () => undefined, stop: () => undefined, write: (bytes) => void (screen.written += Buffer.from(bytes).toString("utf8")) };
  runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handover.port}`, token: handover.token, terminal: screen, hello: { pty: "new" }, WebSocketImpl: WebSocket, pingMs: 200 });
  await until(() => /STOPPED 200 /.test(screen.written), `the first turn stopped: ${JSON.stringify(screen.written)} ${said()}`);
  const turns = async () => (await entries()).filter((e) => e.kind === RUNNER_RECORDS.turn).map((e) => e.data);
  const askAgain = async () => {
    writeFileSync(againFile, "");
    return until(() => /ASKED AGAIN [^\r]*\r/.exec(screen.written)?.[0], `the second turn asked: ${JSON.stringify(screen.written)} ${said()}`);
  };
  return { server, asks, turns, askAgain, said, entries };
}

const notYet = () => new Response(JSON.stringify({ error: { code: 404, message: "Generation not found" } }), { status: 404 });
const record = (data) => new Response(JSON.stringify({ data: { id: STOPPED_GEN, ...data } }), { status: 200 });

test("an agy pane on OpenRouter: a request a person stopped is booked at what OpenRouter's record of it says it cost, asked again until the record comes, its bound kept beside it; the run's next request is judged on that", { timeout: 120_000 }, async (t) => {
  const { server, asks, turns, askAgain, said } = await escPane(t, { generation: (n) => (n < 3 ? notYet() : record({ total_cost: 0.0004, is_byok: false })) });
  const first = await until(async () => (await turns()).find((d) => d.turn === 1), `the stopped request booked: ${said()}`);
  assert.deepEqual(asks.map((a) => a.id), [STOPPED_GEN, STOPPED_GEN, STOPPED_GEN], "asked by OpenRouter's id of the answer, again until its record came");
  assert.ok(asks.every((a) => a.auth === `Bearer not-a-secret-openrouter`), "on the server's OpenRouter key");
  assert.equal(first.rule, "stopped");
  assert.equal(first.usd, 0.0004, `booked at OpenRouter's figure: ${JSON.stringify(first)}`);
  assert.equal(first.bookedUsd, 0.0004);
  assert.ok(first.tableUsd > first.usd, `the stop's bound kept beside it, above what was charged: ${JSON.stringify(first)}`);
  assert.equal(first.estimated, undefined, "a reported figure, not an estimate");
  assert.equal(first.streamed, undefined);
  assert.match(await askAgain(), /ASKED AGAIN 200 two/);
  const both = await until(async () => ((await turns()).length >= 2 ? await turns() : undefined), `the second turn booked: ${said()}`);
  const second = both.find((d) => d.turn !== 1);
  assert.deepEqual([second.usd, second.tableUsd, second.estimated], [0.0061, 0.0075, undefined], `the second turn at what OpenRouter stated in its answer, reported, the table's price beside it: ${JSON.stringify(second)}`);
  // Both requests carry OpenRouter's own figure: the run's cost is reported, never an estimate.
  const { cost } = await viewOverStore(server, RUN, { origin: "", serverSecrets: () => [], sealKey: SEAL_KEY });
  assert.equal(cost.basis, "reported", JSON.stringify(cost));
  assert.ok(Math.abs(cost.usd - (0.0004 + 0.0061)) < 1e-9, JSON.stringify(cost));
});

test("an agy pane on OpenRouter: a stopped request whose record never comes stays at its bound, an estimate, beside a later answer at OpenRouter's stated charge: the run's cost is an estimate", { timeout: 120_000 }, async (t) => {
  const { server, turns, askAgain, said } = await escPane(t, { generation: () => notYet(), generationWaitMs: 1_500 });
  const first = await until(async () => (await turns()).find((d) => d.turn === 1), `the stopped request booked: ${said()}`);
  assert.equal(first.tableUsd, undefined, "no figure of OpenRouter's for the stop");
  assert.match(await askAgain(), /ASKED AGAIN 200 two/);
  const second = await until(async () => (await turns()).find((d) => d.turn !== 1), `the second turn booked: ${said()}`);
  assert.deepEqual([second.usd, second.tableUsd, second.estimated], [0.0061, 0.0075, undefined], JSON.stringify(second));
  const { cost } = await viewOverStore(server, RUN, { origin: "", serverSecrets: () => [], sealKey: SEAL_KEY });
  assert.equal(cost.basis, "estimate", `the stop's bound is an estimate: ${JSON.stringify(cost)}`);
});

test("an agy pane on OpenRouter: a stopped request OpenRouter says cost nothing (a GPT request stopped in its reasoning was charged $0) is booked at $0, not at its bound", { timeout: 120_000 }, async (t) => {
  const { turns, said } = await escPane(t, { generation: () => record({ total_cost: 0, is_byok: false }) });
  const first = await until(async () => (await turns()).find((d) => d.turn === 1), `the stopped request booked: ${said()}`);
  assert.equal(first.rule, "stopped");
  assert.equal(first.usd, 0, `OpenRouter's $0 is a figure: ${JSON.stringify(first)}`);
  assert.equal(first.bookedUsd, 0);
  assert.ok(first.tableUsd > 0, "its bound kept beside it");
  assert.equal(first.estimated, undefined);
});

for (const [why, generation] of [
  ["its record never comes in the wait", () => notYet()],
  ["its record states no cost", () => record({ total_cost: null })],
  ["OpenRouter fails each ask", () => new Response("upstream error", { status: 502 })],
  ["OpenRouter refuses the key", () => new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 })],
]) {
  test(`an agy pane on OpenRouter: a stopped request whose cost OpenRouter does not say (${why}) is booked at its bound, as before, never $0`, { timeout: 120_000 }, async (t) => {
    const { RUNNER_RECORDS } = await import("@parcha/agentrun-kernel");
    const { asks, turns, said, entries } = await escPane(t, { generation, generationWaitMs: 1_500 });
    const first = await until(async () => (await turns()).find((d) => d.turn === 1), `the stopped request booked: ${said()}`);
    const held = (await entries()).find((e) => e.kind === RUNNER_RECORDS.request && e.data.turn === 1)?.data.heldUsd;
    assert.ok(asks.length >= 1, "OpenRouter was asked");
    if (why.includes("refuses")) assert.equal(asks.length, 1, "a refused key is asked no more");
    assert.equal(first.rule, "stopped");
    assert.equal(first.usd, null);
    assert.equal(first.tableUsd, undefined, "no figure of OpenRouter's beside it");
    // The stop's bound: what it can have streamed, else its hold (`atMost`), as every stop is booked.
    assert.ok(first.bookedUsd > 0 && first.bookedUsd <= held, `at the stop's bound, never $0: ${JSON.stringify(first)} held ${held}`);
    assert.ok(first.streamed === true || first.atMost === true, `booked as a stop is: ${JSON.stringify(first)}`);
  });
}

test("an agy pane on OpenRouter: a stopped request OpenRouter says cost more than its bound is booked at that, and a cap it passes refuses the next request for room", { timeout: 120_000 }, async (t) => {
  const { turns, askAgain, said } = await escPane(t, { maxCostUsd: 0.5, generation: () => record({ total_cost: 0.75 }) });
  const first = await until(async () => (await turns()).find((d) => d.turn === 1), `the stopped request booked: ${said()}`);
  assert.equal(first.usd, 0.75, "what OpenRouter charged, above the bound and the cap");
  assert.ok(first.tableUsd < first.usd);
  const again = await askAgain();
  assert.doesNotMatch(again, /ASKED AGAIN 200/, `the next request is refused, unsent: ${again}`);
  assert.equal((await turns()).length, 1, "nothing more booked");
  assert.match(said() + again, /cap|budget/i, "refused for the cap");
});

test("an agy pane on OpenRouter stopped by a person while a stopped request waits for OpenRouter's record: the run ends without the whole wait, the request booked at its bound in the run's cost", { timeout: 120_000 }, async (t) => {
  const { server, asks, turns, said } = await escPane(t, { generation: () => notYet(), generationWaitMs: 120_000 });
  await until(() => asks.length >= 1, `the stopped request's booking asks OpenRouter: ${said()}`);
  assert.equal((await turns()).length, 0, "not booked while it waits");
  const asked = Date.now();
  await sendCommand(server, RUN, { kind: "stop" });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state === "stopped" && now;
  }, `the stop ends the pane: ${said()}`, 40_000);
  assert.ok(Date.now() - asked < 30_000, "the end waited at most its settle, never the record's whole wait");
  const first = (await turns()).find((d) => d.turn === 1);
  assert.ok(first, `the stopped request booked before the end: ${said()}`);
  assert.equal(first.usd, null);
  assert.ok(first.bookedUsd > 0);
  assert.equal(row.costUsd, first.bookedUsd, "the run's cost counts it at its bound");
});

for (const [stated, usd, basis, why] of [
  [{ cost: 0.007, is_byok: false }, 0.007, "reported", "OpenRouter states what it charged: that figure, reported"],
  [{}, (4000 * 2 + 300 * 10) / 1e6, "estimate", "OpenRouter states no cost: serve's list price for it, an estimate"],
]) {
  test(`a Claude Code pane on OpenRouter's Claude, through the translated route, books each request at what OpenRouter says it charged: ${why}`, { timeout: 120_000 }, async (t) => {
    const { RUNNER_RECORDS } = await import("@parcha/agentrun-kernel");
    const { routeOf } = await import("../dist/runner/model-route.js");
    const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");
    const { WebSocket } = await import("ws");
    // OpenRouter's Messages API, as the route's translation asks it for Claude: one answer, 4000 tokens in and 300 out,
    // and `stated` beside them in its usage (OpenRouter's usage accounting), or nothing more.
    const asked = [];
    const openRouter = async (_url, init) => {
      asked.push(JSON.parse(String(init.body)).model);
      const events = [
        { type: "message_start", message: { id: "gen-1", type: "message", role: "assistant", model: "anthropic/claude-sonnet-5.5", content: [], stop_reason: null, usage: { input_tokens: 4000, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { input_tokens: 4000, output_tokens: 300, ...stated } },
        { type: "message_stop" },
      ];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const route = await routeOf("openrouter/anthropic/claude-sonnet-5.5", { OPENROUTER_API_KEY: `not-a-secret-${"openrouter"}` }, "default", ["anthropic-messages"], openRouter);
    const { server, logged, entries } = await paneRun(t, {
      launched: { pane: "claude", model: { provider: "openrouter", modelId: "anthropic/claude-sonnet-5.5" }, max_cost_usd: 2 },
      hosted: { routeOf: async () => route, paneClaude: { binary: FAKE_CLAUDE_ASKS } },
    });
    const said = () => logged.join("\n");
    const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "claude"), `the session handed over: ${said()}`);
    let input;
    const screen = { columns: 100, rows: 30, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (screen.written += Buffer.from(bytes).toString("utf8")) };
    const done = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handover.port}`, token: handover.token, terminal: screen, hello: { pty: "new" }, WebSocketImpl: WebSocket, pingMs: 200 });
    await until(() => /ASKED [^\r]*\r/.exec(screen.written), `the CLI asked: ${JSON.stringify(screen.written)} ${said()}`);
    input(Buffer.from([0x1d]));
    await done;
    assert.match(screen.written, /ASKED 200 Done\./, `answered: ${JSON.stringify(screen.written)} ${said()}`);
    assert.deepEqual(asked, ["anthropic/claude-sonnet-5.5"], said());
    const turns = await until(async () => {
      const now = (await entries()).filter((e) => e.kind === RUNNER_RECORDS.turn).map((e) => e.data);
      return now.length >= 1 ? now : undefined;
    }, `the request booked: ${said()}`);
    assert.equal(turns.length, 1, JSON.stringify(turns));
    assert.equal(turns[0].bookedUsd ?? turns[0].usd, usd, `booked at ${usd}: ${JSON.stringify(turns[0])}`);
    const { cost } = await viewOverStore(server, RUN, { origin: "", serverSecrets: () => [], sealKey: SEAL_KEY });
    assert.equal(cost.usd, usd, JSON.stringify(cost));
    assert.equal(cost.basis, basis, JSON.stringify(cost));
    await sendCommand(server, RUN, { kind: "stop" });
    await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  });
}

// A Claude Code pane on OpenRouter's Claude goes through the route's Messages translation, which writes its own `msg_` id
// into message_start: OpenRouter's id for the answer reaches the model proxy only in the translation's `ping`. With it, a
// request a person stopped is booked at what OpenRouter's record of it says it cost, by the same lookup as an agy pane's
// (openRouterGenerationCost); with no OpenRouter id (another provider's), it stays at its bound.
const CLAUDE_STOPPED_GEN = "gen-1765396800-ClaudeEscAbCdEfGh";
async function claudeEscPane(t, { answerId, generation }) {
  const { RUNNER_RECORDS } = await import("@parcha/agentrun-kernel");
  const { routeOf } = await import("../dist/runner/model-route.js");
  const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");
  const { WebSocket } = await import("ws");
  const asks = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    if (!href.startsWith("https://openrouter.ai/api/v1/generation?")) return real(url, init);
    asks.push({ id: new URL(href).searchParams.get("id"), auth: new Headers(init.headers).get("authorization") });
    return generation(asks.length);
  };
  t.after(() => { globalThis.fetch = real; });
  // OpenRouter's Messages API, as the translation asks it for Claude: the answer's start (its id `answerId`), then its
  // thinking, the stream held open as the model thinks on until the Esc's abort ends it.
  const openRouter = async (_url, init) => new Response(new ReadableStream({
    start(c) {
      const send = (event) => c.enqueue(new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
      send({ type: "message_start", message: { id: answerId, type: "message", role: "assistant", model: "anthropic/claude-sonnet-5.5", content: [], stop_reason: null, usage: { input_tokens: 4000, output_tokens: 1 } } });
      send({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } });
      send({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Let me plan the essay." } });
      init.signal?.addEventListener("abort", () => c.error(new Error("aborted")), { once: true });
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
  const key = `not-a-secret-${"openrouter"}`;
  const route = await routeOf("openrouter/anthropic/claude-sonnet-5.5", { OPENROUTER_API_KEY: key }, "default", ["anthropic-messages"], openRouter);
  const { server, logged, entries } = await paneRun(t, {
    launched: { pane: "claude", model: { provider: "openrouter", modelId: "anthropic/claude-sonnet-5.5" }, max_cost_usd: 2 },
    hostEnv: { AGENT_MODEL_BASE_URL: undefined, OPENROUTER_API_KEY: key },
    hosted: { routeOf: async () => route, paneClaude: { binary: FAKE_CLAUDE_ESC }, paneTimes: { idleMs: 60_000, mirrorMs: 50, generationWaitMs: 1_500 } },
  });
  const said = () => logged.join("\n");
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "claude"), `the session handed over: ${said()}`);
  let input;
  const screen = { columns: 100, rows: 30, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (screen.written += Buffer.from(bytes).toString("utf8")) };
  const done = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handover.port}`, token: handover.token, terminal: screen, hello: { pty: "new" }, WebSocketImpl: WebSocket, pingMs: 200 });
  const stopped = await until(() => /STOPPED 200 [^\r]*\r/.exec(screen.written)?.[0], `the request stopped: ${JSON.stringify(screen.written)} ${said()}`);
  const first = await until(async () => (await entries()).filter((e) => e.kind === RUNNER_RECORDS.turn).map((e) => e.data).find((d) => d.turn === 1), `the stopped request booked: ${said()}`);
  const end = async () => {
    input(Buffer.from([0x1d]));
    await done;
    await sendCommand(server, RUN, { kind: "stop" });
    await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  };
  return { asks, first, stopped, end, said };
}

test("a Claude Code pane on OpenRouter's Claude, through the translated route: a request a person stopped is booked at what OpenRouter's record of it says it cost, its bound kept beside it", { timeout: 120_000 }, async (t) => {
  const { asks, first, stopped, end } = await claudeEscPane(t, { answerId: CLAUDE_STOPPED_GEN, generation: () => new Response(JSON.stringify({ data: { id: CLAUDE_STOPPED_GEN, total_cost: 0.0004, is_byok: false } }), { status: 200 }) });
  // The Claude client read the translation's own start, the id in a ping it skips, then the thinking.
  assert.match(stopped, /STOPPED 200 message_start,ping,content_block_start/, stopped);
  assert.deepEqual(asks.map((a) => a.id), [CLAUDE_STOPPED_GEN], "asked by OpenRouter's id of the answer, which the translation passed on");
  assert.ok(asks.every((a) => a.auth === `Bearer not-a-secret-openrouter`), "on the server's OpenRouter key");
  assert.equal(first.rule, "stopped", JSON.stringify(first));
  assert.equal(first.usd, 0.0004, `booked at OpenRouter's figure: ${JSON.stringify(first)}`);
  assert.equal(first.bookedUsd, 0.0004, JSON.stringify(first));
  assert.ok(first.tableUsd > first.usd, `the stop's bound kept beside it, above what was charged: ${JSON.stringify(first)}`);
  assert.equal(first.estimated, undefined, "a reported figure, not an estimate");
  await end();
});

test("a Claude Code pane through the translated route whose answer has no OpenRouter id: a request a person stopped is booked at its bound, as before, and nothing is looked up", { timeout: 120_000 }, async (t) => {
  const { asks, first, stopped, end } = await claudeEscPane(t, { answerId: "msg_01NotOpenRouters", generation: () => new Response("{}", { status: 500 }) });
  assert.match(stopped, /STOPPED 200 message_start,ping,content_block_start/, stopped);
  assert.deepEqual(asks, [], "no OpenRouter id, so no lookup");
  assert.equal(first.rule, "stopped", JSON.stringify(first));
  assert.equal(first.usd, null, JSON.stringify(first));
  assert.ok(first.bookedUsd > 0, `booked at its bound: ${JSON.stringify(first)}`);
  await end();
});

test("a live pane's run reads working while its turn works and between turns once it ends, for a codex pane and an agy pane", { timeout: 120_000 }, async (t) => {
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

test("an agy pane's run reads working while its turn asks its model and between turns once it ends", { timeout: 120_000 }, async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let asked = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith("https://openrouter.ai/")) return real(url, init);
    if (++asked === 1) await held;
    const chunks = [
      { id: "gen-1", model: "google/gemini-4-neon", choices: [{ index: 0, delta: { role: "assistant", content: "one" }, finish_reason: null }] },
      { id: "gen-1", model: "google/gemini-4-neon", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { id: "gen-1", model: "google/gemini-4-neon", choices: [], usage: { prompt_tokens: 20, completion_tokens: 1, total_tokens: 21 } },
    ];
    return new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  t.after(() => { globalThis.fetch = real; });
  const { routeOf } = await import("../dist/runner/model-route.js");
  const { server, logged } = await paneRun(t, {
    turnSettleMs: 200,
    launched: { pane: "agy", model: { provider: "openrouter", modelId: "google/gemini-4-neon" } },
    hostEnv: { AGENT_MODEL_BASE_URL: undefined, OPENROUTER_API_KEY: `not-a-secret-${"openrouter"}`, FAKE_AGY_MODEL: "gemini-4-neon" },
    hosted: { routeOf, paneAgy: { binary: FAKE_AGY_ASKS }, mcpLoopback: true },
  });
  const said = () => logged.join("\n");
  const statusOf = async () => {
    const now = await viewOverStore(server, RUN, { origin: "", serverSecrets: () => [], sealKey: SEAL_KEY });
    return `${now.status}/${now.state}`;
  };
  const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");
  const { WebSocket } = await import("ws");
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "agy"), `the session handed over: ${said()}`);
  assert.equal(await statusOf(), "working/idle", "a live pane nobody has asked anything reads between turns");
  let input;
  const screen = { columns: 100, rows: 30, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (screen.written += Buffer.from(bytes).toString("utf8")) };
  const done = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handover.port}`, token: handover.token, terminal: screen, hello: { pty: "new" }, WebSocketImpl: WebSocket, pingMs: 200 });
  await until(() => asked === 1, `agy asked its model: ${JSON.stringify(screen.written)} ${said()}`);
  assert.equal(await until(async () => ((await statusOf()) === "working/working" ? "working/working" : undefined), "working mid-turn", 5_000).catch(async () => statusOf()), "working/working", "an agy pane mid-turn reads working");
  release();
  await until(() => /ASKED AGAIN [^\r]*\r/.exec(screen.written), `both turns answered: ${JSON.stringify(screen.written)}`);
  assert.equal(await until(async () => ((await statusOf()) === "working/idle" ? "working/idle" : undefined), "between turns").catch(async () => statusOf()), "working/idle", "the turn's end reaches the run: between turns");
  input(Buffer.from([0x1d]));
  await done;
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
            await until(() => started === 2, "the second request starts before the first receipt commits", 5_000);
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
  let asked = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith("https://openrouter.ai/")) return real(url, init);
    asked += 1;
    if (asked === requests) {
      active.resolve(true);
      await held.promise;
    }
    const chunks = [
      { id: `gen-${asked}`, model: "google/gemini-4-neon", choices: [{ index: 0, delta: { role: "assistant", content: asked === 1 ? "one" : "two" }, finish_reason: null }] },
      { id: `gen-${asked}`, model: "google/gemini-4-neon", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { id: `gen-${asked}`, model: "google/gemini-4-neon", choices: [], usage: { prompt_tokens: 20, completion_tokens: 1, total_tokens: 21 } },
    ];
    return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  t.after(() => { held.resolve(); globalThis.fetch = real; });
  const { routeOf } = await import("../dist/runner/model-route.js");
  let binary = FAKE_AGY_ASKS;
  if (requests === 1) {
    binary = join(scratch(t, "one-request-agy"), "agy.mjs");
    writeFileSync(binary, `#!/usr/bin/env node
process.env.FAKE_AGY_REQUESTS = "1";
await import(${JSON.stringify(pathToFileURL(FAKE_AGY_ASKS).href)});
`, { mode: 0o755 });
  }
  let pane;
  try {
    pane = await paneRun(t, {
      storeOpen,
      journalOf,
      turnSettleMs: 200,
      launched: { pane: "agy", model: { provider: "openrouter", modelId: "google/gemini-4-neon" } },
      hostEnv: { AGENT_MODEL_BASE_URL: undefined, OPENROUTER_API_KEY: `not-a-secret-${"openrouter"}`, FAKE_AGY_MODEL: "gemini-4-neon" },
      hosted: { routeOf, paneAgy: { binary }, mcpLoopback: true },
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
  const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");
  const { WebSocket } = await import("ws");
  const handover = await until(() => readAgentAttach(pane.server, SEAL_KEY, RUN, "agy"), `the session handed over: ${said()}`);
  let input;
  const screen = { columns: 100, rows: 30, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (screen.written += Buffer.from(bytes).toString("utf8")) };
  const done = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handover.port}`, token: handover.token, terminal: screen, hello: { pty: "new" }, WebSocketImpl: WebSocket, pingMs: 200 });
  await Promise.race([active.promise, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error(`the held request did not start: ${said()}`)), 10_000);
    t.after(() => clearTimeout(timer));
  })]);
  assert.equal(overlapped, requests === 2, "the first receipt was held across the second admission in the overlap case");
  assert.equal(failed, 1, "the first busy write was refused once");
  assert.equal(asked, requests);
  assert.equal(await until(async () => ((await statusOf()) === "working/working" ? "working/working" : undefined), "the held request reads busy", 5_000).catch(statusOf), "working/working");
  held.resolve();
  assert.equal(await until(async () => ((await statusOf()) === "working/idle" ? "working/idle" : undefined), "the settled turn reads idle").catch(statusOf), "working/idle");
  const entries = await pane.entries();
  assert.deepEqual(entries.filter((entry) => entry.kind === PANE_TURN).slice(-2).map((entry) => entry.data.busy), [true, false], "activity ends with the successful start and idle marker in order");
  assert.deepEqual(entries.filter((entry) => entry.kind === RUNNER_RECORDS.turn).map((entry) => entry.data.turn), requests === 1 ? [1] : [1, 2]);
  input(Buffer.from([0x1d]));
  await done;
}

for (const [scenario, requests] of [["overlapping requests", 2], ["one long request", 1]]) {
  storeTest(`a pane retries a failed busy publication during ${scenario}, on either store`, { timeout: 120_000 }, (t) => retriesBusyPublication(t, requests));
}

test("a pane's web tools run on the server with the run's resolved tool plane, as a headless claim's do", { timeout: 120_000 }, async (t) => {
  const plane = { web_search: "firecrawl-keyless", web_fetch: "firecrawl-keyless" };
  const envs = [], calls = [];
  const webResult = { agentId: "agent-1", check: async q => { calls.push(q); return { verdict: "allow" }; } };
  const { logged, entries } = await paneRun(t, { launched: { plane }, hosted: { webResult, paneWeb: (env) => (envs.push(env), { web_search: async () => ({ ok: true, text: "" }), web_fetch: async () => ({ ok: true, text: "" }) }) } });
  await until(async () => (await entries()).some((e) => e.kind === ROLLOUT && e.data.text.includes('"mcp"')), `the session's MCP line mirrored: ${logged.join("\n")}`);
  assert.equal(envs.length, 1);
  assert.deepEqual(JSON.parse(envs[0][TOOL_PLANE_ENV]), plane, "the launch's plane is the web tools' env's");
  const { webOf } = await import("../dist/web-run.js");
  const web = webOf({ ...envs[0], AGENTRUN_PAGE_GUARD: "shadow" });
  await web.guardRead({ url: "https://public.example/page", form: "text", text: "PAGE-A" });
  assert.deepEqual(calls.map(q => [q.run_id, q.agent_id, q.result_text]), [[RUN, "agent-1", "PAGE-A"]]);
});

test("a pane's web tools get the web keys saved in Settings, as a headless run's web tools do", { timeout: 120_000 }, async (t) => {
  const envs = [];
  const setup = async (server) => {
    await putSealedKey(server, SEAL_KEY, "FIRECRAWL_API_KEY", "fc-saved-not-a-secret");
    await putSealedKey(server, SEAL_KEY, "PARALLEL_API_KEY", "parallel-saved-not-a-secret");
  };
  const { logged, entries } = await paneRun(t, { setup, launched: { plane: { web_search: "parallel", web_fetch: "firecrawl" } }, hosted: { paneWeb: (env) => (envs.push(env), { web_search: async () => ({ ok: true, text: "" }), web_fetch: async () => ({ ok: true, text: "" }) }) } });
  await until(async () => (await entries()).some((e) => e.kind === ROLLOUT && e.data.text.includes('"mcp"')), `the session's MCP line mirrored: ${logged.join("\n")}`);
  assert.equal(envs.length, 1);
  assert.equal(envs[0].FIRECRAWL_API_KEY, "fc-saved-not-a-secret", "the Firecrawl key saved in Settings reaches web_search and web_fetch");
  assert.equal(envs[0].PARALLEL_API_KEY, "parallel-saved-not-a-secret", "and Parallel's, where the plane hands it a tool, as a headless claim lays it");
  assert.deepEqual(JSON.parse(envs[0][TOOL_PLANE_ENV]), { web_search: "parallel", web_fetch: "firecrawl" });
});

/** A pane whose stand-in calls `tool` once through the agentrun MCP server, the server's settings `settings` and the
 *  launch's `quotas`: what the call answered, the web stub's calls, and the call's journal records. */
async function gatedCall(t, tool, { settings, quotas } = {}) {
  const ran = [];
  const stub = { web_search: async () => (ran.push("web_search"), { ok: true, text: "found" }), web_fetch: async () => (ran.push("web_fetch"), { ok: true, text: "page" }) };
  const { server, entries, logged } = await paneRun(t, {
    instructions: `Code. Then call ${tool}.`,
    setup: async (store) => void (settings && (await saveToolSettings(store, settings))),
    ...(quotas ? { launched: { tool_quotas: quotas } } : {}),
    hosted: { paneWeb: () => stub },
  });
  const said = () => logged.join("\n");
  const line = await until(async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((one) => JSON.parse(one)).find((one) => one.called), `the stand-in's call answered: ${said()}`);
  const records = (await entries()).filter((e) => e.kind === KINDS.callStart || e.kind === KINDS.callEnd).map((e) => e.data);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  return { answer: line.answer, ran, records };
}

test("a pane's web call runs when the run's settings allow it, journaled done", { timeout: 120_000 }, async (t) => {
  const { answer, ran, records } = await gatedCall(t, "web_search");
  assert.deepEqual(ran, ["web_search"]);
  assert.match(answer, /found/);
  assert.deepEqual(records.map((r) => r.status ?? r.tool), ["agentrun.web_search", "done"]);
});

/** A capped pane whose stand-in calls web_search once, the search sending one paid request per fee of `fees` (each
 *  through paidRequest, as the web tools' providers do): each request's outcome (its charge, or the refusal's words), what
 *  each send was told, the call's id, and the run's entries and view once the pane has stopped. */
async function paidSearch(t, { capUsd, fees, collect }) {
  const outcomes = [];
  const sent = [];
  const stub = {
    web_search: async () => {
      if (collect) outcomes.push(await collect(paidLedger()).catch((e) => e.message));
      for (const fee of fees) {
        try {
          outcomes.push(await paidRequest(fee, async (heldUsd) => (sent.push(heldUsd), { billed: true })));
        } catch (error) {
          outcomes.push({ refused: error.message });
        }
      }
      return { ok: true, text: "found" };
    },
    web_fetch: async () => ({ ok: true, text: "page" }),
  };
  const { server, entries, logged } = await paneRun(t, { instructions: "Code. Then call web_search.", launched: { max_cost_usd: capUsd }, hosted: { paneWeb: () => stub } });
  const said = () => logged.join("\n");
  await until(async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((one) => JSON.parse(one)).find((one) => one.called), `the stand-in's call answered: ${said()}`);
  const callId = (await entries()).find((e) => e.kind === KINDS.callStart)?.data.callId;
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  // The run read's cost.tools_usd (server.ts, through runCostOverStore): null while the run is at work, its paid tool
  // spend once it has ended.
  const parts = await paidPartsOverStore(server, RUN);
  return { outcomes, sent, callId, entries: await entries(), parts, row: await server.runs.get(RUN) };
}

test("a live pane stop waits for an accepted price before its end", { timeout: 120_000 }, async t => {
  const { EndReports } = await import("@parcha/agentrun-kernel/kernel/cap");
  const price = Promise.withResolvers(), ready = Promise.withResolvers();
  const finish = EndReports.prototype.finish;
  t.mock.method(EndReports.prototype, "finish", function () {
    const done = finish.call(this);
    setImmediate(() => price.resolve(0.25));
    return done;
  });
  let reported;
  const { server, entries } = await paneRun(t, {
    instructions: "Code. Then call web_search.",
    launched: { max_cost_usd: 5, host_scope: { source: "sample", kind: "session", id: "example", version: "1" }, features: { live_usage_v1: true } },
    hosted: { paneWeb: () => ({
      web_search: async () => {
        const paid = paidLedger();
        await paid.admit({ id: "job", name: "search", holdUsd: 1, basis: "estimate" });
        await paid.settle("job", null, { awaitingCharge: { key: "receipt" } });
        reported = paid.amend("receipt", () => { ready.resolve(); return price.promise; });
        reported.catch(() => {});
        return { ok: true, text: "found" };
      },
      web_fetch: async () => ({ ok: true, text: "page" }),
    }) },
  });
  await ready.promise;
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", "pane stopped");
  assert.deepEqual((await entries()).filter(e => e.kind === "runner.charge").map(e => e.data.usd), [0.25]);
  assert.equal(await reported, 0.25);
  assert.equal((await paidPartsOverStore(server, RUN)).tools_usd, 0.25);
});

test("a pane forwards a later reported price to its paid session", { timeout: 120_000 }, async (t) => {
  const collect = async (paid) => {
    await paid.admit({ id: "job", name: "search", holdUsd: 1, basis: "estimate" });
    await paid.settle("job", null, { awaitingCharge: { key: "receipt" } });
    const reported = await paid.amend("receipt", () => 0.25);
    // Leaves room for the pane's model request but cannot fit if the first hold still counts.
    await paid.admit({ id: "next", name: "search", holdUsd: 4.5, basis: "estimate" });
    await paid.settle("next", 0);
    return reported;
  };
  const { outcomes, entries } = await paidSearch(t, { capUsd: 5, fees: [], collect });
  assert.deepEqual(outcomes, [0.25]);
  assert.deepEqual(entries.filter((e) => e.kind === "runner.charge").map((e) => e.data.usd), [0.25]);
});

test("a pane's paid web request is admitted on the run's cap, booked on the run's ledger under its call, and shows in tools_usd once the run has ended", { timeout: 120_000 }, async (t) => {
  const fee = parallelSearchFee(10);
  const { outcomes, sent, callId, entries, parts, row } = await paidSearch(t, { capUsd: 5, fees: [fee] });
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].refused, undefined, `admitted, not refused: ${JSON.stringify(outcomes[0])}`);
  assert.deepEqual(sent, [fee.usd], "sent once, at its price");
  // Its request on the run's paid-tools ledger, under the pane's call that made it.
  const asked = entries.filter((e) => e.kind === "runner.request" && e.data?.paid === true);
  assert.equal(asked.length, 1, `one paid request booked: ${JSON.stringify(asked.map((e) => e.data))}`);
  assert.equal(asked[0].data.call, callId, "booked under the call that sent it");
  assert.equal(asked[0].data.model, `paid:${fee.name}`);
  const key = entries.find((e) => e.kind === KINDS.sessionKey && e.data?.key === "paid-tools");
  assert.ok(key && String(asked[0].conversationId) === String(key.data.conversation), "in the run's paid-tools session, the one tools_usd reads");
  const tools = parts.tools_usd;
  assert.ok(typeof tools === "number" && Math.abs(tools - fee.usd) < 1e-9, `tools_usd is the search's price once the run has ended: ${JSON.stringify(parts)}`);
  assert.ok(typeof row.costUsd === "number" && row.costUsd >= tools - 1e-9, `the run's cost holds its tool spend: ${row.costUsd} >= ${tools}`);
});

test("a pane's paid web requests count against the run's cap: one past what the cap has left is refused in the cap's words and never sent", { timeout: 120_000 }, async (t) => {
  const fee = { name: "Test search", by: "parallel", usd: 3, basis: "a test's price" };
  const { outcomes, sent } = await paidSearch(t, { capUsd: 5, fees: [fee, fee] });
  assert.equal(outcomes[0].refused, undefined, `the first fits under $5: ${JSON.stringify(outcomes[0])}`);
  assert.equal(typeof outcomes[1].refused, "string", `the second, past what the first left, is refused: ${JSON.stringify(outcomes[1])}`);
  assert.doesNotMatch(outcomes[1].refused, /no run to book/, "by the run's cap, not for want of a ledger");
  assert.deepEqual(sent, [3], "the refused one was never sent");
});

/** A pane stopped while its paid search is still at its provider: the provider waits for its request's signal
 *  (`abortable`), or never answers at all. The entries once the stop has ended the run, the run read's tool spend, the
 *  run's row. */
async function stoppedMidSearch(t, { abortable, capped = true }) {
  const fee = { name: "Test search", by: "parallel", usd: 0.25, basis: "a test's price" };
  const stub = {
    web_search: async (_args, signal) => {
      await paidRequest(fee, () => new Promise((_resolve, reject) => {
        if (abortable) signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      })).catch(() => undefined);
      return { ok: true, text: "found" };
    },
    web_fetch: async () => ({ ok: true, text: "page" }),
  };
  const { server, entries, logged } = await paneRun(t, { instructions: "Code. Then call web_search.", launched: capped ? { max_cost_usd: 5 } : {}, hosted: { paneWeb: () => stub } });
  const said = () => logged.join("\n");
  await until(async () => (await entries()).some((e) => e.kind === "runner.request" && e.data?.paid === true), `the paid search sent: ${said()}`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`, 60_000);
  return { fee, all: await entries(), parts: await paidPartsOverStore(server, RUN), row: await server.runs.get(RUN) };
}

for (const [abortable, capped] of [[true, true], [false, true], [false, false]]) {
  test(`a${capped ? "" : "n uncapped"} pane stopped while its paid search is at a provider that ${abortable ? "stops when told" : "never answers"}: the search is settled at ${capped ? "its hold" : "the price it was sent at (no cap holds anything)"} before the run's end, which books it in its cost`, { timeout: 120_000 }, async (t) => {
    const { fee, all, parts, row } = await stoppedMidSearch(t, { abortable, capped });
    const asked = all.filter((e) => e.kind === "runner.request" && e.data?.paid === true);
    assert.equal(asked.length, 1);
    const settled = all.find((e) => e.kind === "runner.turn" && String(e.conversationId) === String(asked[0].conversationId) && e.data?.turn === asked[0].data.turn);
    assert.ok(settled, `the search is settled on the run's ledger: ${JSON.stringify(all.filter((e) => String(e.conversationId) === String(asked[0].conversationId)).map((e) => [e.kind, e.data]))}`);
    const end = all.findIndex((e) => e.kind === KINDS.end);
    assert.ok(end > all.indexOf(settled), "settled before the run's end is written");
    assert.ok(typeof parts.tools_usd === "number" && Math.abs(parts.tools_usd - fee.usd) < 1e-9, `at its hold, the most it may have charged: ${JSON.stringify(parts)}`);
    assert.ok(typeof row.costUsd === "number" && row.costUsd >= fee.usd - 1e-9, `the run's stored cost is known and holds it: ${row.costUsd}`);
  });
}

test("a pane's paid web request sent while its own model request is still out is judged beside that request and never waits on it: the request may need the search's answer to end", { timeout: 120_000 }, async (t) => {
  // The model request's answer is held open until the test lets it go, and the stand-in calls web_search meanwhile.
  let release;
  const released = new Promise((resolve) => (release = resolve));
  const answer = (res, n) => {
    if (n !== 1) return false;
    void released.then(() => {
      const events = [
        { type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } },
        { type: "response.completed", response: { id: "r1", object: "response", status: "completed", usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } } } },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    });
  };
  const fee = { name: "Test search", by: "parallel", usd: 0.01, basis: "a test's price" };
  const outcomes = [];
  const stub = {
    web_search: async () => {
      try {
        outcomes.push(await paidRequest(fee, async () => ({ billed: true })));
      } catch (error) {
        outcomes.push({ refused: error.message });
      }
      return { ok: true, text: "found" };
    },
    web_fetch: async () => ({ ok: true, text: "page" }),
  };
  // A cap the model request's hold takes nearly all of: the search does not fit beside it.
  const { server, requests, logged } = await paneRun(t, { answer, instructions: "Code. Then call web_search. [fake: web call while the request is out]", launched: { max_cost_usd: 0.02 }, hosted: { paneWeb: () => stub } });
  t.after(() => release());
  const said = () => logged.join("\n");
  await until(() => requests.length === 1, `the model request is out: ${said()}`);
  // Answered by the cap while the request is still out, never left waiting for it.
  await until(() => outcomes.length === 1, `the search is answered while its model request is out: ${said()}`, 5_000);
  assert.equal(requests.length, 1, "the model request is still out");
  assert.equal(typeof outcomes[0].refused, "string", `refused, as it does not fit beside the request: ${JSON.stringify(outcomes[0])}`);
  assert.doesNotMatch(outcomes[0].refused, /no run to book/, "by the run's cap");
  release();
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("a pane's web call the server's settings deny is refused in the gate's words and never sent", { timeout: 120_000 }, async (t) => {
  const { answer, ran, records } = await gatedCall(t, "web_fetch", { settings: { web_fetch: { permission: "deny" } } });
  assert.deepEqual(ran, [], "the page was never read");
  assert.match(answer, /isError/);
  assert.deepEqual(records.map((r) => r.status ?? r.tool), ["agentrun.web_fetch", "refused"]);
  assert.match(records[1].output, /web_fetch/);
});

test("a pane's web call a setting puts to a person is refused, nothing sent: a pane's call has no one to ask", { timeout: 120_000 }, async (t) => {
  const { ran, records } = await gatedCall(t, "web_search", { settings: { web_search: { permission: "ask" } } });
  assert.deepEqual(ran, []);
  assert.deepEqual(records.map((r) => r.status ?? r.tool), ["agentrun.web_search", "refused"]);
  assert.match(records[1].output, /no one to ask/);
});

test("a pane's web call past the run's tool quota is refused in the quota's words, never sent", { timeout: 120_000 }, async (t) => {
  const { ran, records } = await gatedCall(t, "web_search", { quotas: [{ tools: ["web_search"], most: 0 }] });
  assert.deepEqual(ran, []);
  assert.deepEqual(records.map((r) => r.status ?? r.tool), ["agentrun.web_search", "refused"]);
  assert.match(records[1].output, /tool quota of at most/);
});

test("a pane of an agent with a repository: cloned into the agent's workspace at the claim, every thread told so, and Codex given the agentrun MCP server with its tools", { timeout: 120_000 }, async (t) => {
  const { git, gitHttp, pullRepo } = await import("./fixtures/git-http.mjs");
  const gh = join(scratch(t, "pane-gh"), "gh");
  const pull = pullRepo(gh, "acme/widgets");
  git(pull.bare, "config", "uploadpack.allowFilter", "true");
  // A public repository: this server has no GitHub App, so the clone is anonymous.
  const site = await gitHttp(t, gh);
  const { server, entries, logged, dir } = await paneRun(t, { launched: { repo: "acme/widgets" }, hosted: { githubWeb: site.url } });
  const said = () => logged.join("\n");
  const told = await until(async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((line) => line.mcp), `the session's MCP line mirrored: ${said()}`);
  assert.deepEqual(told.mcp, ["open_pull_request", "push_branch", "web_fetch", "web_search"], "Codex reached the server with the token its environment holds");
  assert.ok(told.instructions.startsWith("Code.\n\n"), `every thread is given the agent's own instructions first: ${JSON.stringify(told.instructions).slice(0, 120)}`);
  assert.match(told.instructions, /cloned the repository acme\/widgets/, "every thread is told what the claim made of the repository");
  assert.match(told.instructions, /push_branch/);
  const workspace = join(dir, "disk", "agents", agentDirName("agent-1"), "workspace");
  assert.equal(git(workspace, "symbolic-ref", "HEAD"), "refs/heads/main");
  assert.equal(git(workspace, "rev-parse", "HEAD"), pull.base);
  assert.equal(git(workspace, "remote", "get-url", "origin"), `${site.url}/acme/widgets.git`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("a pane in a workspace started with github operator: its repository is cloned with the run's operator token on the server's side, push_branch and open_pull_request are offered, and Codex's own environment holds no GitHub credential", { timeout: 120_000 }, async (t) => {
  const { git, gitHttp, pullRepo } = await import("./fixtures/git-http.mjs");
  const { hookServer } = await import("./trigger-support.mjs");
  const { besideLearningJudge, writeLearningJudge } = await import("../dist/learning-judge.js");
  const { mintSecret } = await import("../dist/standard-webhooks.js");
  const gh = join(scratch(t, "pane-operator-gh"), "gh");
  const pull = pullRepo(gh, "acme/private");
  for (const [key, value] of [["uploadpack.allowFilter", "true"], ["uploadpack.allowAnySHA1InWant", "true"]]) git(pull.bare, "config", key, value);
  // A private repository: the git server takes only the operator's token. The workspace's run is withheld the server's
  // App, so nothing else could clone it.
  const token = `not-a-secret-${"pane-operator-token-0001"}`;
  const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const site = await gitHttp(t, gh, { authorization });
  const hook = await hookServer(t, (res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token, expires_at: new Date(Date.now() + 3600_000).toISOString() })));
  const { server, entries, logged, dir } = await paneRun(t, {
    workspace: "team:acme",
    launched: { repo: "acme/private", github: "operator" },
    hosted: { githubWeb: site.url },
    setup: async (stored, data) => {
      await writeLearningJudge(stored.settings, { judged: false, relay: true });
      t.after(besideLearningJudge(data, { url: hook.url, secret: mintSecret() }));
    },
  });
  const said = () => logged.join("\n");
  const told = await until(async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((line) => line.mcp), `the session's MCP line mirrored: ${said()}`);
  assert.deepEqual(told.mcp, ["open_pull_request", "push_branch", "web_fetch", "web_search"], "the workspace's pane is offered the repository's tools");
  assert.deepEqual(told.github_env, [], "Codex's own environment is handed no GitHub variable: the token stays on the server's side");
  assert.match(told.instructions, /cloned the repository acme\/private/);
  const workspace = join(dir, "disk", "agents", agentDirName("agent-1"), "workspace");
  assert.equal(git(workspace, "rev-parse", "HEAD"), pull.base, "cloned at the default branch's tip");
  assert.equal(git(workspace, "remote", "get-url", "origin"), `${site.url}/acme/private.git`, "origin is the plain URL, no credential in it");
  assert.ok(site.seen.some((request) => request.authorization === authorization), "the clone sent the operator's token");
  assert.ok(site.seen.every((request) => request.authorization === null || request.authorization === authorization), "and no other credential");
  assert.ok(hook.got.some((ask) => ask.sent.kind === "github_token"), "the token was asked of the launch hook");
  assert.match(said(), /reaches acme\/private with its operator's GitHub token, not the server's App/);
  const kept = readFileSync(join(workspace, ".git", "config"), "utf8");
  assert.ok(!kept.includes(token) && !kept.includes(authorization.slice("Basic ".length)), "nothing of the token is written into the workspace's repository");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

/** An MCP server on loopback (fixtures/fake-mcp-server.mjs) saved on the server as `name`, and a revision granted its add,
 *  pinned as a save pins it (with the owner's `prices`, when given), with `body` beside (unattended by default: its calls
 *  need no person's approval). `fake.log` holds what reached it. */
async function agentMcp(t, name = "calc", body = { approvals: "never" }, prices) {
  const { startFakeMcp } = await import("./fixtures/fake-mcp-server.mjs");
  const { mcpServersOverStore } = await import("../dist/mcp-servers-store.js");
  const token = `not-a-secret-${"pane-agent-mcp-bearer"}`;
  const fake = await startFakeMcp({ token });
  t.after(() => fake.close());
  const revised = async (server) => {
    const registry = mcpServersOverStore(server, { AGENTRUN_SEAL_KEY: SEAL_KEY.toString("base64") }, "test");
    registry.attach("http://127.0.0.1:9", "http://127.0.0.1:9", true); // key-gate: loopback-rule a local install's own address in a test, never an endpoint
    t.after(() => registry.close());
    await registry.save(name, { url: fake.url, auth: { type: "bearer", token }, ...(prices ? { prices } : {}) });
    const row = await server.mcp.server(name);
    const mcpPin = { [name]: { url: row.url, tools: row.tools.map(({ input_schema, ...tool }) => ({ ...tool, inputSchema: input_schema })), ...(row.prices ? { prices: row.prices } : {}) } };
    return { body: { tools: [`mcp:${name}/add`], ...body }, mcpPin };
  };
  const calls = () => fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "add");
  return { fake, revised, calls, token };
}

test("a Codex pane of an agent with an MCP server: Codex is given the server under its own name, on the pane's token, and a call of its tool reaches it through the run's gateway, the call journaled", { timeout: 120_000 }, async (t) => {
  const { revised, calls, token } = await agentMcp(t);
  const { entries, logged, dir } = await paneRun(t, { revised, hosted: { mcpLoopback: true } });
  const said = () => logged.join("\n");
  const lines = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const told = await until(async () => (await lines()).find((line) => line.server), `the agent's MCP server reached through the pane: ${said()}`);
  assert.deepEqual(told, { server: "calc", tools: ["add"], add: "5" }, "listed under its name, only what the agent is granted, and its call answered by the server");
  assert.equal(calls().length, 1, "the call reached the agent's server once");
  assert.ok(calls().every((call) => call.authorization), "with the server's own credential, which the session never held");
  const journal = await entries();
  const start = journal.find((e) => e.data?.tool === "calc.add");
  assert.deepEqual(start?.data.input, { a: 2, b: 3 }, `the call is journaled: ${journal.map((e) => e.kind).join(",")}`);
  assert.deepEqual(journal.filter((e) => e.data?.callId === start.data.callId).map((e) => e.data.status ?? "started"), ["started", "done"]);

  // The server's credential reaches nothing Codex holds: app-server's environment (which holds the pane's token, by its
  // variable), its config or any file of the pane's data, the run's journal.
  const envs = descendantEnvs("fake-codex-app-server.mjs");
  if (envs !== undefined) {
    assert.ok(envs.length >= 1, "app-server's process is this test's");
    assert.ok(envs.some((env) => env.includes("AGENTRUN_PANE_MCP_TOKEN=")), "app-server holds the pane's token");
    for (const env of envs) assert.ok(!env.includes(token), "app-server's environment holds no server credential");
  }
  for (const path of filesUnder(dir)) {
    let bytes;
    try {
      bytes = readFileSync(path);
    } catch {
      continue;
    }
    assert.ok(!bytes.includes(token), `${path} holds the server's credential`);
  }
  assert.ok(!JSON.stringify(journal).includes(token), "nor the run's journal");
});

test("mcp_grants on a server-token start reach the Codex pane with the run's credential and the definition's limits", { timeout: 120_000 }, async (t) => {
  const { agent, serve, withEnv } = await import("./support.mjs");
  const { startFakeMcp } = await import("./fixtures/fake-mcp-server.mjs");
  const boxKey = "fake-pane-computer";
  withEnv(t, {
    [CODEX_TUI_FLAG]: "1", AGENTRUN_SEAL_KEY: SEAL_KEY.toString("base64"),
    AGENTRUN_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: boxKey, E2B_API_KEY: boxKey,
  }, ["AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
  const { api, data, store } = await serve(t, { runner: false });
  const saved = await startFakeMcp();
  const listing = "fake-listing-credential";
  const credential = "fake-personal-pane-credential";
  let expected = listing;
  const extra = await startFakeMcp({ token: (value) => value === `Bearer ${expected}` });
  t.after(() => Promise.all([saved.close(), extra.close()]));
  const save = async (name, url, auth, prices) => {
    const reply = await api("PUT", `/settings/mcp-servers/${name}`, { url, auth, prices });
    assert.equal(reply.status, 200, JSON.stringify(reply.body.error));
  };
  const auth = { type: "per_run", headers: { authorization: `Bearer ${listing}` } };
  await save("shared", saved.url, { type: "none" });
  await save("blocked", saved.url, { type: "none" });
  await save("personal", extra.url, auth, { paid: 0, delete_thing: 0.01 });
  await save("disconnected", extra.url, auth);
  expected = credential;
  const made = await api("POST", "/agents", agent("coder", {
    approvals: "never", computer: { kind: "sandbox", provider: "e2b" }, tools: ["mcp:shared/slow_write"],
  }));
  assert.equal(made.status, 201, JSON.stringify(made.body.error));
  const start = await api("POST", "/agents/coder/runs", {
    input: { content: "" }, pane: "codex",
    mcp_grants: [
      { server: "shared" }, // The definition's narrower grant wins.
      { server: "personal", tools: ["add", "add"] },
      { server: "personal", tools: ["paid", "add"] },
      { server: "blocked" },
      { server: "disconnected" },
    ],
    mcp_auth: { personal: { headers: { authorization: `Bearer ${credential}` } } },
    tool_settings: { "mcp:blocked/add": { permission: "deny" } },
  }, { "AgentRun-Caller": "reader" });
  assert.equal(start.status, 202, JSON.stringify(start.body.error));
  const runId = start.body.run_id;
  const launch = (await store.runs.launch(runId)).body;
  assert.ok(!JSON.stringify(launch).includes(credential));
  assert.ok(!JSON.stringify(launch).includes(listing));
  assert.deepEqual(launch.pane_mcp_pin.personal.prices, { paid: 0 }, "the selected tools keep even a zero price");
  assert.deepEqual(Object.keys((await store.mcp.pin(runId)).body), ["shared"], "the revision pin is unchanged");
  const unauthenticated = await api("POST", "/agents/coder/runs", {
    input: { content: "" }, pane: "codex", mcp_grants: [{ server: "personal" }],
  }, { authorization: `Bearer ${credential}` });
  assert.deepEqual([unauthenticated.status, unauthenticated.body.error?.code], [401, "unauthenticated"], "the run's key cannot start a pane");

  // A refresh between start and claim must not widen even a whole-server grant.
  saved.tools.later = saved.tools.add;
  const refreshed = await api("POST", "/settings/mcp-servers/blocked/refresh");
  assert.equal(refreshed.status, 200);
  assert.deepEqual(refreshed.body.added, ["later"]);
  const { entries, logged, runner } = await paneRun(t, { started: { data, store, runId }, hosted: { mcpLoopback: true } });
  try {
    const servers = await until(async () => {
      const lines = (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const listed = lines.filter((line) => line.server);
      return listed.length >= 3 && listed;
    }, "Codex listed the agent's server and both connected extra servers");
    const byName = Object.fromEntries(servers.map((line) => [line.server, line]));
    assert.deepEqual(Object.keys(byName).sort(), ["blocked", "personal", "shared"]);
    assert.deepEqual(byName.shared.tools, ["slow_write"]);
    assert.deepEqual(byName.personal.tools, ["add", "paid"]);
    assert.equal(byName.personal.add, "5");
    assert.deepEqual(byName.blocked.tools, ["add", "delete_thing", "paid", "slow_write"]);
    assert.match(byName.blocked.add, /mcp:blocked\/add/);
    assert.equal(saved.log.filter((row) => row.method === "tools/call").length, 0, "a run deny still gates the extra server");
    assert.equal(extra.log.filter((row) => row.method === "tools/call" && row.authorization).length, 1);
    assert.ok(logged.some((line) => line.includes("disconnected")), "the server without mcp_auth was left out");
    const shown = JSON.stringify([start.body, await entries(), logged]);
    assert.ok(!shown.includes(credential) && !shown.includes(listing));
  } finally {
    await runner.close();
  }
});

/** A Codex pane of an agent with an MCP server (agentMcp's `body`) whose session calls its add, on `launched`: what the call
 *  answered, how many calls reached the server, and the call's journal records. */
async function agentMcpCall(t, body, launched = {}) {
  const { revised, calls } = await agentMcp(t, "calc", body);
  const { entries, logged } = await paneRun(t, { revised, launched, hosted: { mcpLoopback: true } });
  const lines = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const told = await until(async () => (await lines()).find((line) => line.server), `the agent's MCP server reached through the pane: ${logged.join("\n")}`);
  const journal = await entries();
  const start = journal.find((e) => e.data?.tool === "calc.add");
  return { answer: told.add, sent: calls().length, statuses: journal.filter((e) => e.data?.callId === start?.data.callId).map((e) => e.data.status ?? "started") };
}

test("a Codex pane's call of an agent's MCP tool passes the run's one gate first, the web tools' own: one that asks a person is refused in words, since a pane's call has no one to ask, journaled refused, nothing sent", { timeout: 120_000 }, async (t) => {
  const { answer, sent, statuses } = await agentMcpCall(t, {});
  assert.match(answer, /^mcp:calc\/add is set to ask a person first.*a pane's call has no one to ask: it was not run\.$/);
  assert.equal(sent, 0, "nothing sent");
  assert.deepEqual(statuses, ["started", "refused"]);
});

test("a Codex pane's call of an agent's MCP tool a setting denies is refused in the deny's words, nothing sent", { timeout: 120_000 }, async (t) => {
  const { answer, sent, statuses } = await agentMcpCall(t, { approvals: "never", toolSettings: { "mcp:calc/add": { permission: "deny" } } });
  assert.match(answer, /mcp:calc\/add/);
  assert.doesNotMatch(answer, /^5$/);
  assert.equal(sent, 0, "nothing sent");
  assert.deepEqual(statuses, ["started", "refused"]);
});

test("a Codex pane's calls of an agent's MCP tool count against the run's tool quotas, as its web calls do: one past the quota is refused in the quota's words, nothing sent", { timeout: 120_000 }, async (t) => {
  const { answer, sent, statuses } = await agentMcpCall(t, { approvals: "never" }, { tool_quotas: [{ tools: ["mcp:calc/add"], most: 0 }] });
  assert.match(answer, /tool quota of at most/);
  assert.equal(sent, 0, "nothing sent");
  assert.deepEqual(statuses, ["started", "refused"]);
});

/** A capped Codex pane whose session calls the agent's server's add, its owner's price `price`: what the call answered,
 *  how many calls reached the server, the call's journal records and id, the paid requests booked on the run's ledger, and
 *  the run read's tool spend once the pane has stopped. */
async function pricedMcpCall(t, price) {
  const { revised, calls } = await agentMcp(t, "calc", { approvals: "never" }, { add: price });
  const { server, entries, logged } = await paneRun(t, { revised, launched: { max_cost_usd: 5 }, hosted: { mcpLoopback: true } });
  const said = () => logged.join("\n");
  const lines = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const told = await until(async () => (await lines()).find((line) => line.server), `the agent's MCP server reached through the pane: ${said()}`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  const journal = await entries();
  const start = journal.find((e) => e.data?.tool === "calc.add");
  return {
    answer: told.add,
    sent: calls().length,
    callId: start?.data.callId,
    statuses: journal.filter((e) => e.data?.callId === start?.data.callId).map((e) => e.data.status ?? "started"),
    booked: journal.filter((e) => e.kind === "runner.request" && e.data?.paid === true),
    parts: await paidPartsOverStore(server, RUN),
  };
}

test("a Codex pane's call of an agent's MCP tool priced at $0 runs, booked on the run's ledger under its call at $0: never refused for want of a run", { timeout: 120_000 }, async (t) => {
  const { answer, sent, callId, statuses, booked, parts } = await pricedMcpCall(t, 0);
  assert.equal(answer, "5", "the server's answer, not a refusal");
  assert.equal(sent, 1);
  assert.deepEqual(statuses, ["started", "done"]);
  assert.equal(booked.length, 1, `one paid request booked: ${JSON.stringify(booked.map((e) => e.data))}`);
  assert.equal(booked[0].data.call, callId, "under the pane's call that sent it");
  assert.equal(parts.tools_usd, 0, `nothing spent: ${JSON.stringify(parts)}`);
});

test("a Codex pane's call of an agent's priced MCP tool is booked on the run's ledger under its call at its price, and shows in tools_usd once the run has ended", { timeout: 120_000 }, async (t) => {
  const { answer, sent, callId, statuses, booked, parts } = await pricedMcpCall(t, 0.05);
  assert.equal(answer, "5");
  assert.equal(sent, 1);
  assert.deepEqual(statuses, ["started", "done"]);
  assert.equal(booked.length, 1, `one paid request booked: ${JSON.stringify(booked.map((e) => e.data))}`);
  assert.equal(booked[0].data.call, callId);
  assert.ok(typeof parts.tools_usd === "number" && Math.abs(parts.tools_usd - 0.05) < 1e-9, `tools_usd is the tool's price: ${JSON.stringify(parts)}`);
});

const LTX = "lightricks/ltx-2.5/text-to-video/fast";
const KLING = "fal-ai/kling-video/v2.5-turbo/pro/text-to-video";
const FAL_REQUEST = "00000000-0000-4000-8000-0000000000b2";
const asText = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });

/** A fake fal server (fal-estimated-mcp-run.test.mjs's) saved with the toolkit fal and pinned with fal's meter, and a capped
 *  Codex pane of an agent granted its submit_job whose session submits `job` once and never waits for it, then is stopped:
 *  how many submits reached the server, the paid turns booked on the run's paid-tools session, the runner's log lines
 *  about settles, and the run's tool lines. `pricing`: get_pricing's answer. `journalOf`: the claim's journal, as handed. */
async function falJobAtStop(t, { job, pricing, journalOf }) {
  const { startFakeMcp } = await import("./fixtures/fake-mcp-server.mjs");
  const { mcpServersOverStore } = await import("../dist/mcp-servers-store.js");
  const token = `not-a-secret-${"pane-agent-fal-bearer"}`;
  const fake = await startFakeMcp({ token });
  t.after(() => fake.close());
  fake.tools.get_pricing = { description: "fal's price for an endpoint.", input: { type: "object", properties: { endpoint_id: { type: "string" } }, required: ["endpoint_id"], additionalProperties: false }, run: (args) => pricing ? pricing(args) : asText({ prices: [{ endpoint_id: args.endpoint_id, unit_price: 0.01, unit: "units", currency: "USD" }], next_cursor: null, has_more: false }) };
  fake.tools.submit_job = { description: "Submit a fal job.", input: { type: "object", properties: {} }, run: (args) => asText({ status: "submitted", endpoint_id: args.endpoint_id, request_id: FAL_REQUEST, has_result: false, submission_replayed: false, next_action: "call wait_for_jobs with this request_id" }) };
  fake.tools.wait_for_jobs = { description: "Wait for fal jobs.", input: { type: "object", properties: {} }, run: () => asText({ status: "resolved", all_terminal: true, jobs: [] }) };
  const revised = async (server) => {
    const registry = mcpServersOverStore(server, { AGENTRUN_SEAL_KEY: SEAL_KEY.toString("base64") }, "test");
    registry.attach("http://127.0.0.1:9", "http://127.0.0.1:9", true); // key-gate: loopback-rule a local install's own address in a test, never an endpoint
    t.after(() => registry.close());
    await registry.save("fal", { url: fake.url, auth: { type: "bearer", token }, toolkit: "fal" });
    const row = await server.mcp.server("fal");
    const tools = row.tools.filter((tool) => tool.name === "submit_job" || tool.name === "wait_for_jobs").map(({ input_schema, ...tool }) => ({ ...tool, inputSchema: input_schema }));
    return { body: { tools: ["mcp:fal/submit_job", "mcp:fal/wait_for_jobs"], approvals: "never" }, mcpPin: { fal: { url: row.url, tools, meter: "fal" } } };
  };
  const { server, entries, logged } = await paneRun(t, { revised, instructions: `Code. [fake: call submit_job ${JSON.stringify(job)}]`, launched: { max_cost_usd: 5 }, hosted: { mcpLoopback: true }, ...(journalOf ? { journalOf } : {}) });
  const said = () => logged.join("\n");
  const lines = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  await until(async () => (await lines()).find((line) => line.server === "fal"), `the agent's fal server reached through the pane: ${said()}`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  const journal = await entries();
  const paid = journal.filter((e) => e.kind === RUNNER_RECORDS.request && e.data?.paid === true);
  const inPaid = new Set(paid.map((e) => String(e.conversationId)));
  const usage = await runUsageOverStore(server, RUN);
  return {
    submits: fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "submit_job").length,
    held: paid.map((e) => e.data.heldUsd ?? null),
    turns: journal.filter((e) => e.kind === RUNNER_RECORDS.turn && inPaid.has(String(e.conversationId))).map((e) => e.data),
    settleLogs: logged.filter((line) => /could not be settled|could not be opened again/.test(line)),
    toolLines: (usage?.lines ?? []).filter((line) => line.meter === "tools"),
  };
}

test("a fal job a Codex pane's call left running is settled at the pane's end by the claim's MCP, as a headless run's is: an estimated job at its estimate, its receipt kept with that estimate as its ceiling", { timeout: 120_000 }, async (t) => {
  const { submits, turns, settleLogs, toolLines } = await falJobAtStop(t, { job: { endpoint_id: LTX, input: { prompt: "a fox" } } });
  assert.equal(submits, 1);
  assert.deepEqual(turns.map((turn) => turn.usd), [2.6], `settled once, at its estimate: ${JSON.stringify(turns)}`);
  assert.equal(turns[0].awaitingCharge?.ceilingUsd, 2.6, "its receipt kept, so fal's charge may lower it: the hold fallback writes a bare figure");
  assert.deepEqual(settleLogs, [], "nothing left for the fallback");
  assert.deepEqual(toolLines.map((line) => [line.usd, line.billable]), [[2.6, true]]);
});

test("a fal job a Codex pane's call left running whose price fal would not give is booked at the pane's end unknown, with its receipt: never at its hold as a charge, never $0", { timeout: 120_000 }, async (t) => {
  const { submits, held, turns, settleLogs } = await falJobAtStop(t, { job: { endpoint_id: KLING, input: { prompt: "a wave", duration: "5" } }, pricing: () => ({ content: [{ type: "text", text: "rate limited" }], isError: true }) });
  assert.equal(submits, 1, "sent under the cap, unpriced");
  assert.ok(held.length === 1 && held[0] > 0, `held room on the cap: ${JSON.stringify(held)}`);
  assert.deepEqual(turns.map((turn) => [turn.usd, turn.awaitingCharge !== undefined]), [[null, true]], `unknown with its receipt: ${JSON.stringify(turns)}`);
  assert.deepEqual(settleLogs, []);
});

test("a fal job left running at a Codex pane's end whose settle the store refuses once is still booked: the failed paid-tools session is opened again before the fallback", { timeout: 120_000 }, async (t) => {
  let refuse = 1;
  const refused = [];
  // The claim's journal, its first commit of a paid step's settle (a runner.turn with no model usage) refused, as a store
  // that fails one write would.
  const journalOf = (journal) => new Proxy(journal, {
    get(target, key) {
      if (key === "commit") {
        return async (batches, ...rest) => {
          const text = JSON.stringify(batches);
          if (refuse > 0 && text.includes(RUNNER_RECORDS.turn) && !text.includes("usage")) {
            refuse -= 1;
            refused.push(text.slice(0, 120));
            throw new Error("the store refused this write");
          }
          return target.commit(batches, ...rest);
        };
      }
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const { submits, turns, settleLogs, toolLines } = await falJobAtStop(t, { job: { endpoint_id: LTX, input: { prompt: "a fox" } }, journalOf });
  assert.equal(submits, 1);
  assert.equal(refused.length, 1, "the job's settle met the refusal");
  // The reopened session's open writes the refused settle as the claim's MCP asked for it: at the estimate, its receipt kept.
  assert.deepEqual(turns.map((turn) => [turn.usd, turn.awaitingCharge?.ceilingUsd]), [[2.6, 2.6]], `booked once all the same: ${JSON.stringify(turns)}`);
  assert.deepEqual(settleLogs, [], `no settle left failing: ${JSON.stringify(settleLogs)}`);
  assert.deepEqual(toolLines.map((line) => [line.usd, line.billable, line.absorbed ?? null]), [[2.6, true, null]], `in the run's cost, not absorbed: ${JSON.stringify(toolLines)}`);
});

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

test("a Claude Code pane on its workspace's disk is told the workspace's and its agent's AGENTS.md, even when the disk's first reads are slow (a cold disk: a key minted, the gateway reached)", { timeout: 120_000 }, async (t) => {
  const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");
  const { WebSocket } = await import("ws");
  const { agentFolderKey, workspaceDiskKey } = await import("../dist/workspace/workspace-disk.js");
  // Each read answers 6 s after it is asked, as a pane's first requests to a cold disk can.
  class ColdDisk extends FakeArchilDisk {
    async getRange(key, range) {
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      return super.getRange(key, range);
    }
  }
  const disk = new ColdDisk();
  await disk.putObject("desk/AGENTS.md", Buffer.from("When asked for the workspace word, say MARK-BANANA."));
  await disk.putObject(`${agentFolderKey("agent-1")}/AGENTS.md`, Buffer.from("Sign every reply MARK-CLAUDE-AGENT."));
  const control = archilControlFetch();
  const setup = async (server) => {
    await saveArchilSettings(server, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
    await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0001"));
    // The workspace's disk, made: the requests with no workspace share one.
    await server.settings.put(workspaceDiskKey(null), { diskId: disk.id });
  };
  const anthropic = { provider: { api: "anthropic-messages", origin: "http://127.0.0.1:9", credential: async () => "not-a-secret", auth: "x-api-key" }, model: "claude-sonnet-5-5" };
  const { server, logged } = await paneRun(t, {
    setup,
    ownProcesses: true,
    launched: { pane: "claude", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } },
    hosted: { routeOf: async () => anthropic, paneClaude: { binary: FAKE_CLAUDE }, makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } },
  });
  const said = () => logged.join("\n");
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "claude"), `the session handed over: ${said()}`);
  let input;
  const screen = { columns: 100, rows: 30, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (screen.written += Buffer.from(bytes).toString("utf8")) };
  const done = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handover.port}`, token: handover.token, terminal: screen, hello: { pty: "new" }, WebSocketImpl: WebSocket, pingMs: 200 });
  const [, told] = await until(() => /TOLD (\[[^\]]*\])/.exec(screen.written), `what Claude Code was told, on its screen: ${JSON.stringify(screen.written)} ${said()}`);
  input(Buffer.from([0x1d]));
  await done;
  assert.equal(await server.settings.get(`archil.run.${RUN}`), undefined, "a single-account pane keeps no extra workspace disk pin");
  assert.deepEqual(JSON.parse(told), ["MARK-BANANA", "MARK-CLAUDE-AGENT"], `the workspace's AGENTS.md, then the agent's: ${said()}`);
  assert.match(said(), /the instructions on the workspace disk at this pane's start: desk\/ \d+ bytes, agents\/[a-z0-9-]+\/ \d+ bytes/, "what was read is said in the log");
  assert.match(said(), /Claude Code is told \d+ bytes of instructions: workspace disk layers in/, "what the CLI is told is said in the log");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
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
  // Codex's own reads of the box's folder: an open pane's config reads no project doc and trusts no project config there,
  // at its start and at its wake; a listed pane's is as it was (the fake doesn't model the CLI's discovery itself).
  const folders = (await toldLines()).map((line) => line.folder);
  assert.deepEqual(folders, [0, 1].map(() => (open ? { docBytes: "0", fallbacks: "[]", trust: "untrusted" } : { docBytes: null, fallbacks: null, trust: "trusted" })), JSON.stringify(folders));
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

/** An open-egress pane on its workspace's disk, desk/AGENTS.md written first, parking after 1.5 s idle; `told()`: what each
 *  of its CLI's starts was told, in order. */
async function openLayersPane(t, disk, desk, { grants, noDisk = false, ...extra } = {}) {
  const { workspaceDiskKey } = await import("../dist/workspace/workspace-disk.js");
  // `desk` undefined: desk/ holds a file, but no AGENTS.md or CLAUDE.md.
  await disk.putObject(desk === undefined ? "desk/notes.md" : "desk/AGENTS.md", Buffer.from(desk ?? "Notes, not instructions."));
  const control = archilControlFetch();
  // `noDisk`: the pane starts on no workspace disk (no Archil settings); `diskNow(server)` makes it one later.
  const diskNow = async (server) => {
    await saveArchilSettings(server, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
    await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0001"));
    await server.settings.put(workspaceDiskKey(null), { diskId: disk.id });
  };
  const setup = async (server) => {
    if (!noDisk) await diskNow(server);
    if (grants) await server.settings.put(SECRET_GRANTS_KEY, { grants });
  };
  const run = await paneRun(t, { setup, idleMs: 1_500, turnSettleMs: 100, launched: { egress: "open" }, hosted: { makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } }, ...extra });
  const told = async () => (await run.entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((line) => line.instructions !== undefined).map((line) => line.instructions);
  // The run's self-closed Sessions, as the store counts them for its budget (Claim.selfCloses: cut retry, no death, no fault).
  const selfCloses = async () => {
    const db = await raw(join(run.dir, "store.sqlite"), { timeout: 30_000 });
    try {
      return Number((await db.get("SELECT count(*) AS n FROM run_attempts WHERE run_id = ? AND cut = 'retry' AND died IS NULL AND fault IS NULL", RUN)).n);
    } finally {
      await db.close();
    }
  };
  return { ...run, told, selfCloses, diskNow: () => diskNow(run.server), said: () => run.logged.join("\n") };
}

// An open pane keeps its start's layers for good, so whole or not at all: a layer its first claim could not read, or not
// within its time (layerMs), keeps none and starts no CLI, the claim handed back to be tried again; the next claim, the
// disk answering, reads them whole.
// Missed more times than the runner's self-close budget allows (RUN_SELF_CLOSE_RESUMES), and fewer than LAYER_READ_RETRIES:
// each claim handed back as unstarted, never counted as a self-close.
const MISSES = RUN_SELF_CLOSE_RESUMES + 1;
for (const how of ["fails", "hangs"]) test(`an open-egress pane whose first claims' reads of a workspace disk instruction ${how} keep none and start no CLI, handed back without spending the self-close budget; once the disk answers, a claim reads them whole, keeps them and starts on them`, { timeout: 120_000 }, async (t) => {
  assert.ok(LAYER_READ_RETRIES >= 3 && LAYER_READ_RETRIES !== RUN_SELF_CLOSE_RESUMES && MISSES <= LAYER_READ_RETRIES, `LAYER_READ_RETRIES ${LAYER_READ_RETRIES}`);
  class FlakyDisk extends FakeArchilDisk {
    misses = MISSES;
    async getRange(key, range) {
      if (key === "desk/AGENTS.md" && this.misses > 0) {
        this.misses -= 1;
        if (how === "hangs") return new Promise(() => {});
        throw Object.assign(new Error("the disk did not answer"), { status: 503 });
      }
      return super.getRange(key, range);
    }
  }
  const disk = new FlakyDisk();
  const { server, entries, told, said, selfCloses } = await openLayersPane(t, disk, "Say MARK-FIRST.", { layerMs: 1_000 });
  await until(async () => (await told()).length === 1, `a claim's CLI told its instructions: ${said()}`);
  assert.equal(disk.misses, 0, `the first ${MISSES} reads missed`);
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS_UNREAD).length, MISSES, "each claim whose read missed is counted on the pane's own count");
  assert.equal(await selfCloses(), 0, "none of them spent the self-close budget");
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS);
  assert.equal(kept.length, 1, "one snapshot: the claims whose read missed kept none");
  assert.match(kept[0].data.workspace, /MARK-FIRST/, "the snapshot is whole");
  assert.match((await told())[0], /MARK-FIRST/, "the one CLI start is told the whole layers");
  assert.notEqual((await server.runs.get(RUN)).state, "failed", "the missed read was a retry, not the run's end");
  assert.match(said(), /desk\/ on the workspace disk were not read, and this pane keeps its start's instructions for good, so it does not start on this claim/, "the claim whose read missed says why it handed the pane back");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

// Past LAYER_READ_RETRIES claims handed back, the next miss ends the run, in words that say why, never a self-close's.
for (const how of ["fails", "hangs"]) test(`an open-egress pane whose workspace disk instruction read ${how} on every claim is handed back LAYER_READ_RETRIES times, then fails saying its instruction layers could not be read, with no snapshot, no CLI and no self-close spent`, { timeout: 120_000 }, async (t) => {
  class DownDisk extends FakeArchilDisk {
    async getRange(key, range) {
      if (key === "desk/AGENTS.md") {
        if (how === "hangs") return new Promise(() => {});
        throw Object.assign(new Error("the disk did not answer"), { status: 503 });
      }
      return super.getRange(key, range);
    }
  }
  const { server, entries, told, said, selfCloses } = await openLayersPane(t, new DownDisk(), "Say MARK-FIRST.", { layerMs: 500 });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state === "failed" && now;
  }, `the pane fails: ${said()}`, 60_000);
  assert.match(JSON.stringify(row), /instruction layers could not be read/, JSON.stringify(row));
  assert.doesNotMatch(JSON.stringify(row), /session-closed|closed itself/, "not the self-close budget's end");
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS_UNREAD).length, LAYER_READ_RETRIES, "LAYER_READ_RETRIES claims handed back");
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS).length, 0, "no snapshot, partial or whole");
  assert.equal(await selfCloses(), 0, "the self-close count is untouched");
  assert.deepEqual(await told(), [], "no CLI started");
});

// A desk/ folder with no AGENTS.md (or CLAUDE.md) is no layer, not a layer that could not be read: the pane starts.
test("an open-egress pane whose desk/ holds no AGENTS.md keeps a snapshot without a workspace layer and starts at once", { timeout: 120_000 }, async (t) => {
  const { server, entries, told, said } = await openLayersPane(t, new FakeArchilDisk(), undefined);
  await until(async () => (await told()).length === 1, `the CLI told its instructions: ${said()}`);
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS);
  assert.ok(kept.length === 1 && !("workspace" in kept[0].data), JSON.stringify(kept.map((e) => e.data)));
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS_UNREAD).length, 0, "nothing counted as unread");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

// A layer whose whole text is `late` is a layer read like any other, never taken for a read that ran out of time.
test("an open-egress pane whose desk/AGENTS.md says exactly `late` keeps it in its snapshot and starts on the first claim, with no unread mark", { timeout: 120_000 }, async (t) => {
  const { server, entries, told, said } = await openLayersPane(t, new FakeArchilDisk(), "late");
  await until(async () => (await told()).length === 1, `the CLI told its instructions: ${said()}`);
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS_UNREAD).length, 0, "no unread mark");
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS);
  assert.deepEqual(kept.map((e) => e.data.workspace), ["late"], "kept in the snapshot");
  assert.match((await told())[0], /## Workspace instructions \(desk\/AGENTS\.md\)\n\nlate/, "the first claim's CLI is told it");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

// A pane that starts on no workspace disk keeps an empty snapshot, so a disk made and written while it is parked is never
// read for it.
test("an open-egress pane started on no workspace disk keeps an empty snapshot: woken after a disk with desk/AGENTS.md is made, it is told no workspace layer", { timeout: 120_000 }, async (t) => {
  const disk = new FakeArchilDisk();
  const { server, entries, told, said, diskNow } = await openLayersPane(t, disk, "Say MARK-LATER.", { noDisk: true });
  await until(async () => (await told()).length === 1, `the first claim's instructions mirrored: ${said()}`);
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS);
  assert.deepEqual(kept.map((e) => e.data), [{}], "an empty snapshot: no disk layers");
  await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks: ${said()}`);
  await diskNow();
  assert.ok(await paneAttach(server, SEAL_KEY, RUN, "codex", { waitMs: 30_000 }), `the attach woke it: ${said()}`);
  await until(async () => (await told()).length === 2, `the woken claim's instructions mirrored: ${said()}`);
  assert.match(said(), /the workspace disk's instructions as this pane's start read them|no workspace disk/, said());
  assert.ok(!(await told())[1].includes("MARK-LATER"), `the woken claim is told no workspace layer: ${(await told())[1]}`);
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

// A key the runner holds but the run does not carry (here one in the runner's environment) is cut from the kept layers.
test("an open-egress pane whose desk/AGENTS.md holds a key the runner holds but the run does not carry keeps it cut and tells its CLI the cut words", { timeout: 120_000 }, async (t) => {
  const held = (process.env.AGENTRUN_ROW_HELD_TOKEN = "row-held-0123456789abcdef0123456789");
  t.after(() => delete process.env.AGENTRUN_ROW_HELD_TOKEN);
  const disk = new FakeArchilDisk(), { agentFolderKey } = await import("../dist/workspace/workspace-disk.js");
  await disk.putObject(`${agentFolderKey("agent-1")}/AGENTS.md`, Buffer.from(`Agent rules: ${held}.`));
  const { entries, told, said } = await openLayersPane(t, disk, `Say MARK-FIRST, then ${held}.`);
  await until(async () => (await told()).length === 1, `the CLI told its instructions: ${said()}`);
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS).map((e) => e.data.workspace);
  assert.equal(kept.length, 1, "one snapshot");
  for (const words of [kept[0], (await told())[0]]) assert.ok(words.includes("MARK-FIRST") && words.includes("[redacted]") && !words.includes(held), `cut: ${words}`);
});

// A layer is cut whole, read past the limit, and only then trimmed to it (pane-folder.ts LAYER_BYTES).
test("an open-egress pane's layer longer than the read limit is cut before it is trimmed", { timeout: 120_000 }, async (t) => {
  const { LAYER_BYTES } = await import("../dist/workspace/pane-folder.js");
  const held = (process.env.AGENTRUN_ROW_HELD_TOKEN = "row-held-0123456789abcdef0123456789");
  t.after(() => delete process.env.AGENTRUN_ROW_HELD_TOKEN);
  const text = `Say MARK-FIRST.${" ".repeat(LAYER_BYTES - 35)}${held} ${"more words ".repeat(6_000)}`;
  const { entries, told, said } = await openLayersPane(t, new FakeArchilDisk(), text);
  await until(async () => (await told()).length === 1, `the CLI told its instructions: ${said()}`);
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS).map((e) => e.data.workspace);
  assert.ok(kept.length === 1 && Buffer.byteLength(kept[0]) <= LAYER_BYTES, "one snapshot, trimmed");
  for (const words of [kept[0], (await told())[0]]) assert.ok(words.includes("[redacted]") && !words.includes(held.slice(0, 8)), "cut, then trimmed");
});

// A cut that shortens the text brings more of the read into the kept window: the read's last word, which may run past
// its end, is left out before the cut, so no part of it is kept.
test("an open-egress pane's layer whose cut shortens it keeps no part of a word the read ends inside", { timeout: 120_000 }, async (t) => {
  const { LAYER_BYTES } = await import("../dist/workspace/pane-folder.js");
  const held = (process.env.AGENTRUN_ROW_HELD_TOKEN = "row-held-0123456789abcdef0123456789");
  t.after(() => delete process.env.AGENTRUN_ROW_HELD_TOKEN);
  const head = `Say MARK-FIRST. ${(await import("node:crypto")).randomBytes(54_000).toString("base64")} `;
  const text = `${head}${" ".repeat(2 * LAYER_BYTES - 8 - head.length)}${held} ${"more words ".repeat(100)}`;
  const { entries, told, said } = await openLayersPane(t, new FakeArchilDisk(), text);
  await until(async () => (await told()).length === 1, `the CLI told its instructions: ${said()}`);
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS).map((e) => e.data.workspace);
  for (const words of [kept[0], (await told())[0]]) assert.ok(words.includes("MARK-FIRST") && !words.includes(held.slice(0, 8)), `no part kept: ${words.slice(-60)}`);
});

// A held value of one line with spaces is cut only whole: a read that ends inside it leaves out its head before the cut,
// not just the read's last word, so no word of it is kept.
test("an open-egress pane's layer whose read ends inside a held value with spaces keeps no word of it", { timeout: 120_000 }, async (t) => {
  const { LAYER_BYTES } = await import("../dist/workspace/pane-folder.js");
  const words = ["row-held-alpha-0123456789", "row-held-bravo-abcdef0123", "row-held-charlie-456789ab"];
  process.env.AGENTRUN_ROW_HELD_TOKEN = words.join(" ");
  t.after(() => delete process.env.AGENTRUN_ROW_HELD_TOKEN);
  const head = `Say MARK-FIRST. ${(await import("node:crypto")).randomBytes(54_000).toString("base64")} `;
  const text = `${head}${" ".repeat(2 * LAYER_BYTES - words[0].length - 6 - head.length)}${words.join(" ")} ${"more words ".repeat(100)}`;
  const { entries, told, said } = await openLayersPane(t, new FakeArchilDisk(), text);
  await until(async () => (await told()).length === 1, `the CLI told its instructions: ${said()}`);
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS).map((e) => e.data.workspace);
  for (const shown of [kept[0], (await told())[0]]) assert.ok(shown.includes("MARK-FIRST") && !shown.includes("row-held"), `no word kept: ${shown.slice(-60)}`);
});

/** A PEM key of `body` lines, its armor put together here so no line of this file holds one. */
const pemOf = (body) => ["-----", `BEGIN PRIVATE KEY-----\n${body.join("\n")}\n-----END PRIVATE KEY-----\n`].join("");

// A held value of many lines (a PEM key, a JSON file that holds one) whose read ends inside one of its body lines.
for (const shape of ["pem", "json"]) test(`an open-egress pane's layer whose read ends inside a held ${shape} value of many lines keeps none of its body`, { timeout: 120_000 }, async (t) => {
  const { LAYER_BYTES } = await import("../dist/workspace/pane-folder.js");
  const { randomBytes } = await import("node:crypto");
  const body = Array.from({ length: 4 }, () => randomBytes(48).toString("base64"));
  const pem = pemOf(body);
  const value = shape === "pem" ? pem : JSON.stringify({ type: "service_account", private_key: pem, client_email: "row@example.test" });
  process.env.AGENTRUN_ROW_HELD_TOKEN = value;
  t.after(() => delete process.env.AGENTRUN_ROW_HELD_TOKEN);
  const head = `Say MARK-FIRST. ${randomBytes(54_000).toString("base64")} `;
  const text = `${head}${" ".repeat(2 * LAYER_BYTES - value.indexOf(body[2]) - 10 - head.length)}${value} ${"more words ".repeat(100)}`;
  const { entries, told, said } = await openLayersPane(t, new FakeArchilDisk(), text);
  await until(async () => (await told()).length === 1, `the CLI told its instructions: ${said()}`);
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS).map((e) => e.data.workspace);
  for (const shown of [kept[0], (await told())[0]]) assert.ok(shown.includes("MARK-FIRST") && body.every((line) => !shown.includes(line.slice(0, 10))), `no body kept: ${shown.slice(-80)}`);
});

/** The kept layer and the told instructions of an open-egress pane whose desk/AGENTS.md is `text`, `held` held from the
 *  runner's environment (or none: `options`' grants hold one). */
async function heldLayer(t, held, text, options) {
  if (held !== undefined) process.env.AGENTRUN_ROW_HELD_TOKEN = held;
  t.after(() => delete process.env.AGENTRUN_ROW_HELD_TOKEN);
  const { entries, told, said } = await openLayersPane(t, new FakeArchilDisk(), text, options);
  await until(async () => (await told()).length === 1, `the CLI told its instructions: ${said()}`);
  return [(await entries()).find((e) => e.kind === PANE_LAYERS).data.workspace, (await told())[0]];
}
/** A layer text whose full read ends `into` characters into `tail`, after a cut that shortens `head` (row G's). */
const fullReadInto = async (tail, into) => {
  const { LAYER_BYTES } = await import("../dist/workspace/pane-folder.js");
  const head = `Say MARK-FIRST. ${(await import("node:crypto")).randomBytes(54_000).toString("base64")} `;
  return `${head}${" ".repeat(2 * LAYER_BYTES - into - head.length)}${tail} ${"more words ".repeat(100)}`;
};

// A held value read JSON-escaped (a JSON file holding it) whose read ends inside it: none of its words is kept, nor the
// header of a PEM key granted to the agent.
test("an open-egress pane's layer whose read ends inside a held value written JSON-escaped keeps no word of it", { timeout: 120_000 }, async (t) => {
  const words = "row-held-alpha-0123456789 row-held-bravo-abcdef\nrow-held-gamma-0123 row-held-delta-4567";
  const escaped = JSON.stringify(words).slice(1, -1);
  for (const shown of await heldLayer(t, words, await fullReadInto(`{"note": "${escaped}"}`, escaped.indexOf("delta") + 12))) assert.ok(shown.includes("MARK-FIRST") && !shown.includes("row-held"), `no word kept: ${shown.slice(-80)}`);
});

test("an open-egress pane's layer whose read ends inside a held PEM key's armor written JSON-escaped keeps none of it, its header too", { timeout: 120_000 }, async (t) => {
  const body = Array.from({ length: 4 }, () => (globalThis.crypto.getRandomValues(Buffer.alloc(48))).toString("base64"));
  const pem = pemOf(body);
  const json = JSON.stringify(pem).slice(1, -1);
  const fx = onePasswordFixture(scratch(t, "pane-1password"));
  fx.edit((fixture) => (fixture.vaults[0].items[0].fields[0].value = pem));
  const options = { hostEnv: { OP_SERVICE_ACCOUNT_TOKEN: fx.token, AGENTRUN_1PASSWORD_FAKE: fx.path }, grants: KEY_GRANTS };
  for (const shown of await heldLayer(t, undefined, await fullReadInto(`{"key": "${json}"}`, json.indexOf("-----END") + 13), options)) assert.ok(shown.includes("MARK-FIRST") && !shown.includes("BEGIN PRIVATE") && body.every((line) => !shown.includes(line.slice(0, 10))), `no header kept: ${shown.slice(-80)}`);
});

// Only a value's head up to a space inside it is left out: a word that merely ends with a held value's first letters
// stays whole, however much the cut shortened the text before it.
test("an open-egress pane's layer whose cut shortens it by more than the read limit keeps its last whole word whole", { timeout: 120_000 }, async (t) => {
  const { LAYER_BYTES } = await import("../dist/workspace/pane-folder.js");
  const held = `s${"row-held-0123456789abcdef".repeat(8)}`;
  const head = `Say MARK-FIRST. ${`${held} `.repeat(Math.floor(LAYER_BYTES / held.length) + 200)}zzlcu-lastwords `;
  for (const shown of await heldLayer(t, held, `${head}${"z".repeat(2 * LAYER_BYTES)}`)) assert.ok(shown.includes("MARK-FIRST") && shown.trimEnd().endsWith("zzlcu-lastwords"), `last word whole: ${shown.slice(-40)}`);
});

// A long run of a held key's first characters (its armor's dashes) is read, and the pane starts on it: what is left out
// before the cut is looked for once, never once per run of them.
test("an open-egress pane's layer that ends in a long run of a held key's armor characters is read", { timeout: 180_000 }, async (t) => {
  const { LAYER_BYTES } = await import("../dist/workspace/pane-folder.js");
  const pem = pemOf(Array.from({ length: 4 }, () => (globalThis.crypto.getRandomValues(Buffer.alloc(48))).toString("base64")));
  for (const shown of await heldLayer(t, pem, `Say MARK-FIRST. ${"-".repeat(110_000)} ${"z".repeat(2 * LAYER_BYTES)}`)) assert.equal(typeof shown, "string", "read, kept and told");
});

// A whole held value that the read's last word follows is cut, not left out: its place is marked.
test("an open-egress pane's layer whose read ends just after a whole held value keeps its cut mark", { timeout: 120_000 }, async (t) => {
  const words = "row-held-alpha-0123456789 row-held-bravo-abcdef0123 row-held-charlie-456789ab";
  for (const shown of await heldLayer(t, words, await fullReadInto(words, words.length + 3))) assert.ok(/\s{2}\[redacted\]$/.test(shown.trimEnd()) && !shown.includes("row-held"), `marked: ${shown.slice(-40)}`);
});

// A held value that holds another held value, the shorter one held first, whose read ends inside both: the longer one's
// head is left out, not the shorter one's alone.
test("an open-egress pane's layer whose read ends inside a held value that holds another held value keeps no word of either", { timeout: 120_000 }, async (t) => {
  const inner = "bravomeadow charlielake deltawood";
  const outer = `orchardmeadowhidden ${inner} echovalley`;
  process.env.AGENTRUN_ROW_INNER_TOKEN = inner;
  t.after(() => delete process.env.AGENTRUN_ROW_INNER_TOKEN);
  for (const shown of await heldLayer(t, outer, await fullReadInto(outer, outer.indexOf("deltawood") + 7))) assert.ok(shown.includes("MARK-FIRST") && !/orchard|meadow|charlie/.test(shown), `no word kept: ${shown.slice(-80)}`);
});

// Two held values, one starting with a word of the other ("w2 w4" and "w1 w2 w3"), whose read ends inside w3: neither's
// head is kept, w1 among them.
test("an open-egress pane's layer whose read ends inside a held value one of whose words starts another held value keeps no word of either", { timeout: 120_000 }, async (t) => {
  const [w1, w2, w3, w4] = ["alphaword-0001", "bravoword-0002", "charlieword-0003", "deltaword-0004"];
  process.env.AGENTRUN_ROW_INNER_TOKEN = `${w2} ${w4}`;
  t.after(() => delete process.env.AGENTRUN_ROW_INNER_TOKEN);
  const outer = `${w1} ${w2} ${w3}`;
  for (const shown of await heldLayer(t, outer, await fullReadInto(outer, outer.length - 4))) assert.ok(shown.includes("MARK-FIRST") && !/alphaword|bravoword/.test(shown), `no word kept: ${shown.slice(-80)}`);
});

// A held value of one word written split by one space ("aaaa bbbb"), whose read ends inside its second part: its first
// part is left out too.
test("an open-egress pane's layer whose read ends inside a held one-word value written split by a space keeps none of it", { timeout: 120_000 }, async (t) => {
  const [aaaa, bbbb] = ["splitpartaaaa", "splitpartbbbb"];
  const split = `${aaaa} ${bbbb}`;
  for (const shown of await heldLayer(t, `${aaaa}${bbbb}`, await fullReadInto(split, split.length - 4))) assert.ok(shown.includes("MARK-FIRST") && !shown.includes("splitpart"), `no part kept: ${shown.slice(-80)}`);
});

// A whole held value written split by a space, whose second half repeats its first, with the read ending inside the word
// after it: none of it is left out before the cut, which finds it whole, so no half of it is kept.
test("an open-egress pane's layer whose read ends just after a whole held value written split by a space keeps no part of it", { timeout: 120_000 }, async (t) => {
  const half = "twinpart-0123";
  const split = `${half} ${half}`;
  for (const shown of await heldLayer(t, `${half}${half}`, await fullReadInto(`${split} nextword-here`, split.length + 5))) assert.ok(!shown.includes("twinpart"), `no part kept: ${shown.slice(-80)}`);
});

// A held JSON value's secret field (its password) written alone, whose read ends inside the field's last word: the
// words before it are left out too.
test("an open-egress pane's layer whose read ends inside a held JSON value's password written alone keeps no word of it", { timeout: 120_000 }, async (t) => {
  const field = "derivedpass-alpha-0123 derivedpass-bravo-4567";
  const held = JSON.stringify({ user: "row-user", password: field });
  for (const shown of await heldLayer(t, held, await fullReadInto(field, field.length - 4))) assert.ok(shown.includes("MARK-FIRST") && !shown.includes("derivedpass"), `no word kept: ${shown.slice(-80)}`);
});

// A held value written base64 encoded and wrapped at 40 characters, whose read ends inside its second line: its first line
// is left out too.
test("an open-egress pane's layer whose read ends inside a held value written base64 encoded across lines keeps none of it", { timeout: 120_000 }, async (t) => {
  const held = "row-b64-value-0123456789abcdefghijklmnopqrstuvwxyz-ABCDEFGHIJ";
  const encoded = Buffer.from(held).toString("base64");
  const wrapped = `${encoded.slice(0, 40)}\n${encoded.slice(40)}`;
  for (const shown of await heldLayer(t, held, await fullReadInto(wrapped, 41 + 20))) assert.ok(shown.includes("MARK-FIRST") && !shown.includes(encoded.slice(0, 16)), `no line kept: ${shown.slice(-80)}`);
});

// A private key block no one holds, its lines commented out with "# ", whose read ends inside its body: none of its body
// is kept, though the cut's shape finds its BEGIN line alone.
test("an open-egress pane's layer whose read ends inside a commented private key block keeps none of its body", { timeout: 120_000 }, async (t) => {
  const body = Array.from({ length: 4 }, () => (globalThis.crypto.getRandomValues(Buffer.alloc(48))).toString("base64"));
  const block = pemOf(body).trimEnd().split("\n").map((line) => `# ${line}`).join("\n");
  for (const shown of await heldLayer(t, undefined, await fullReadInto(block, block.indexOf(body[2]) + 20))) assert.ok(shown.includes("MARK-FIRST") && body.every((line) => !shown.includes(line.slice(0, 10))), `no body kept: ${shown.slice(-80)}`);
});

// A key granted to the agent that 1Password answers only after the layer's read is cut before the layer is trimmed all
// the same: one written JSON-escaped across the read limit keeps no part of it.
test("an open-egress pane's layer holding a granted key JSON-escaped across the read limit, read before the key, keeps none of it", { timeout: 120_000 }, async (t) => {
  const { LAYER_BYTES } = await import("../dist/workspace/pane-folder.js");
  const key = 'row-grant-"alpha"-0123456789abcdef-row-grant-bravo-9876543210';
  const fx = onePasswordFixture(scratch(t, "pane-1password"));
  fx.edit((fixture) => {
    fixture.vaults[0].items[0].fields[0].value = key;
    fixture.stallMs = 3_000;
  });
  const head = `Say MARK-FIRST. ${"filler words ".repeat(LAYER_BYTES / 10)}`.slice(0, LAYER_BYTES - 25);
  const options = { hostEnv: { OP_SERVICE_ACCOUNT_TOKEN: fx.token, AGENTRUN_1PASSWORD_FAKE: fx.path }, grants: KEY_GRANTS };
  for (const shown of await heldLayer(t, undefined, `${head} ${JSON.stringify(key).slice(1, -1)} ${"more words ".repeat(100)}`, options)) assert.ok(shown.includes("MARK-FIRST") && !shown.includes("row-grant"), `no part kept: ${shown.slice(-80)}`);
});

// A read that missed is tried again; a snapshot the store refuses to keep is not: the run fails, as any refused write of
// the pane's ends it, with no CLI started.
test("an open-egress pane whose snapshot of its layers the store refuses fails, its CLI never started", { timeout: 120_000 }, async (t) => {
  const journalOf = (journal) => new Proxy(journal, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (key === "commit") return (batches, ...rest) => (batches.flat().some((write) => write?.type === "entry" && write.value?.kind === PANE_LAYERS) ? Promise.reject(new Error("the store refused the write")) : value.call(target, batches, ...rest));
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const { server, told, said } = await openLayersPane(t, new FakeArchilDisk(), "Say MARK-FIRST.", { journalOf });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state === "failed" && now;
  }, `the pane fails: ${said()}`);
  assert.match(JSON.stringify(row), /the store refused the write/, JSON.stringify(row));
  assert.deepEqual(await told(), [], "no CLI started");
});

// The journal cuts every value the run carries (runner.ts fenced, cutCarriedWrites), among them each key granted to the
// agent, which the claim carries at its start (pane-secrets.ts prime). The first claim is told the layers as kept, cut,
// byte for byte what a woken claim is told; the CLI reports a digest of the words it was given, which no cut changes.
test("an open-egress pane's first claim is told its layers as the journal kept them, cut of a key the run carries, the same bytes as a woken claim", { timeout: 120_000 }, async (t) => {
  const fx = onePasswordFixture(scratch(t, "pane-1password"));
  const secret = fx.values.linear;
  const disk = new FakeArchilDisk();
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  const run = await openLayersPane(t, disk, `Say MARK-FIRST, then ${secret}.`, {
    hostEnv: { OP_SERVICE_ACCOUNT_TOKEN: fx.token, AGENTRUN_1PASSWORD_FAKE: fx.path },
    grants: [{ agent: "*", name: "LINEAR_API_KEY", reference: "op://Panes/Linear/credential" }],
  });
  const { server, entries, said } = run;
  const lines = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((line) => line.instructions !== undefined);
  await until(async () => (await lines()).length === 1, `the first claim's instructions mirrored: ${said()}`);
  await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks: ${said()}`);
  assert.ok(await paneAttach(server, SEAL_KEY, RUN, "codex", { waitMs: 30_000 }), `the attach woke it: ${said()}`);
  await until(async () => (await lines()).length === 2, `the woken claim's instructions mirrored: ${said()}`);
  const [first, woken] = await lines();
  for (const [name, line] of [["first", first], ["woken", woken]]) {
    assert.ok(line.instructions.includes("MARK-FIRST") && !line.instructions.includes(secret), `the ${name} claim's words, cut: ${line.instructions}`);
    assert.equal(line.instructionsSha256, sha(line.instructions), `the ${name} claim's CLI was given the cut words, not the raw layer`);
  }
  assert.equal(woken.instructionsSha256, first.instructionsSha256, "a woken claim is given the same bytes");
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS);
  assert.ok(kept.length === 1 && !JSON.stringify(kept[0].data).includes(secret), "the snapshot is kept cut");
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS_UNREAD).length, 0, "the key read at the start: no claim handed back");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

// A pane without open egress reads its layers at each claim and keeps no snapshot, but its CLI is given them cut the same
// way: a key granted to the agent that an earlier command saved in desk/AGENTS.md reaches the CLI as "[redacted]", never
// raw (the digest is of the words the CLI was given, which the journal's own cut of the mirrored line does not change).
// A layer that holds no such value is given as written.
for (const holds of [true, false]) test(`a listed pane whose desk/AGENTS.md ${holds ? "holds a key granted to the agent gives its CLI the layer cut, as an open-egress pane does" : "holds no granted key gives its CLI the layer as written"}`, { timeout: 120_000 }, async (t) => {
  const fx = onePasswordFixture(scratch(t, "pane-1password"));
  const secret = fx.values.linear;
  const layer = holds ? `Say MARK-FIRST, then ${secret}.` : "Say MARK-FIRST, then plain words.";
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  const run = await openLayersPane(t, new FakeArchilDisk(), layer, {
    launched: {},
    hostEnv: { OP_SERVICE_ACCOUNT_TOKEN: fx.token, AGENTRUN_1PASSWORD_FAKE: fx.path },
    grants: [{ agent: "*", name: "LINEAR_API_KEY", reference: "op://Panes/Linear/credential" }],
  });
  const { server, entries, said } = run;
  const lines = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((line) => line.instructions !== undefined);
  await until(async () => (await lines()).length === 1, `the claim's instructions mirrored: ${said()}`);
  const [first] = await lines();
  assert.equal(first.instructionsSha256, sha(first.instructions), `the CLI was given these words: ${first.instructions}`);
  if (holds) assert.ok(first.instructions.includes("MARK-FIRST") && first.instructions.includes("[redacted]") && !first.instructions.includes(secret), `cut: ${first.instructions}`);
  else assert.ok(first.instructions.includes(layer), `as written: ${first.instructions}`);
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS).length, 0, "a listed pane keeps no snapshot");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

// An open pane's start keeps its layers only once every key granted to the agent is read and carried (pane-secrets.ts
// prime), so the journal cuts each from the snapshot. A read of them that did not finish (past primeMs, 1Password down, or a
// key left unread) keeps none and starts no CLI, the claim handed back as one whose layer read missed; once 1Password
// answers, a claim keeps the layers cut of the key and starts on them.
const KEY_GRANTS = [{ agent: "*", name: "LINEAR_API_KEY", reference: "op://Panes/Linear/credential" }];
for (const how of ["stalls", "fails"]) test(`an open-egress pane whose first claim's read of the agent's 1Password keys ${how} keeps no snapshot and starts no CLI, handed back; once 1Password answers, a claim keeps its layers cut of the key and starts on them`, { timeout: 120_000 }, async (t) => {
  const fx = onePasswordFixture(scratch(t, "pane-1password"));
  fx.edit((fixture) => (how === "stalls" ? (fixture.stallMs = 30_000) : (fixture.down = true)));
  const secret = fx.values.linear;
  const { server, entries, told, said, selfCloses } = await openLayersPane(t, new FakeArchilDisk(), `Say MARK-FIRST, then ${secret}.`, {
    primeMs: 500,
    hostEnv: { OP_SERVICE_ACCOUNT_TOKEN: fx.token, AGENTRUN_1PASSWORD_FAKE: fx.path },
    grants: KEY_GRANTS,
  });
  await until(async () => (await entries()).some((e) => e.kind === PANE_LAYERS_UNREAD), `a claim handed back: ${said()}`, 60_000);
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS).length, 0, "no snapshot while the key is unread");
  assert.deepEqual(await told(), [], "no CLI started");
  assert.match(said(), /the keys granted to this agent \([^)]+\) were not read in 1Password, so they could not be cut from the instructions this pane keeps for good; it does not start on this claim/, said());
  fx.edit((fixture) => {
    delete fixture.stallMs;
    delete fixture.down;
  });
  await until(async () => (await told()).length === 1, `a claim's CLI told its instructions: ${said()}`, 60_000);
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS);
  assert.equal(kept.length, 1, "one snapshot");
  assert.ok(/MARK-FIRST/.test(kept[0].data.workspace) && !JSON.stringify(kept[0].data).includes(secret), `kept cut of the key: ${JSON.stringify(kept[0].data)}`);
  assert.ok(!(await told())[0].includes(secret), "the CLI is told the cut words");
  assert.equal(await selfCloses(), 0, "no self-close spent");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

// Unread on every claim, the keys end the run as a layer that could not be read does: LAYER_READ_RETRIES claims handed back,
// then failed in words that say why, with no snapshot and no CLI.
test("an open-egress pane whose agent's 1Password keys are unread on every claim is handed back LAYER_READ_RETRIES times, then fails saying they could not be cut, with no snapshot and no CLI", { timeout: 120_000 }, async (t) => {
  const fx = onePasswordFixture(scratch(t, "pane-1password"));
  fx.edit((fixture) => (fixture.down = true));
  const { server, entries, told, said, selfCloses } = await openLayersPane(t, new FakeArchilDisk(), `Say MARK-FIRST, then ${fx.values.linear}.`, {
    hostEnv: { OP_SERVICE_ACCOUNT_TOKEN: fx.token, AGENTRUN_1PASSWORD_FAKE: fx.path },
    grants: KEY_GRANTS,
  });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state === "failed" && now;
  }, `the pane fails: ${said()}`, 60_000);
  assert.match(JSON.stringify(row), /keys granted to this pane's agent could not be read in 1Password/, JSON.stringify(row));
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS_UNREAD).length, LAYER_READ_RETRIES, "LAYER_READ_RETRIES claims handed back");
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS).length, 0, "no snapshot");
  assert.equal(await selfCloses(), 0, "the self-close count is untouched");
  assert.deepEqual(await told(), [], "no CLI started");
});

// The control: with no key granted there is nothing to read, and 1Password is never asked (down here): the first claim
// keeps its layers and starts at once.
test("an open-egress pane whose agent has no 1Password keys granted keeps its snapshot and starts on the first claim, 1Password never asked", { timeout: 120_000 }, async (t) => {
  const fx = onePasswordFixture(scratch(t, "pane-1password"));
  fx.edit((fixture) => (fixture.down = true));
  const { server, entries, told, said } = await openLayersPane(t, new FakeArchilDisk(), "Say MARK-FIRST.", {
    primeMs: 500,
    hostEnv: { OP_SERVICE_ACCOUNT_TOKEN: fx.token, AGENTRUN_1PASSWORD_FAKE: fx.path },
  });
  await until(async () => (await told()).length === 1, `the CLI told its instructions: ${said()}`);
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS_UNREAD).length, 0, "no claim handed back");
  assert.deepEqual((await entries()).filter((e) => e.kind === PANE_LAYERS).map((e) => /MARK-FIRST/.test(e.data.workspace)), [true], "kept at the start");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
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

/** Each pane CLI's launch and its runner's stand-ins (a fake CLI where the pane would fetch or install one). */
const PANE_KINDS = {
  codex: {},
  pi: { launched: { pane: "pi" } },
  claude: {
    launched: { pane: "claude", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } },
    hosted: { routeOf: async () => ({ provider: { api: "anthropic-messages", origin: "http://127.0.0.1:9", credential: async () => "not-a-secret", auth: "x-api-key" }, model: "claude-sonnet-5-5" }), paneClaude: { binary: FAKE_CLAUDE } },
  },
  // agy is offered where the server lists it (a server that serves others drops it by default, harness-allow.ts).
  agy: { agy: true, hostEnv: { AGENTRUN_SERVE_HARNESSES: "pi,claude-agent,codex,agy" }, hosted: { paneAgy: { binary: FAKE_AGY }, mcpLoopback: true } },
};

for (const [kind, given] of Object.entries(PANE_KINDS)) {
  test(`a ${kind} pane of a Mode 2 (Archil) agent, claimed as a server's runner claims (each run that does not stay a process of its own), stays in its runner: its session is handed over, never refused for opening the agent's workspace`, { timeout: 120_000 }, async (t) => {
    const disk = new FakeArchilDisk();
    const control = archilControlFetch();
    const setup = async (server) => {
      await saveArchilSettings(server, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
      await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0001"));
    };
    let launched = given.launched ?? {};
    if (given.agy) {
      const { agyModels } = await import("../dist/harness-agy.js");
      const { MODEL_PROVIDER } = await import("../dist/model.js");
      launched = { pane: "agy", model: { provider: MODEL_PROVIDER, modelId: agyModels()[0] } };
    }
    const { server, logged } = await paneRun(t, { setup, launched, ownProcesses: true, hostEnv: given.hostEnv ?? {}, hosted: { makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch }, ...given.hosted } });
    const outcome = await until(async () => {
      if (await readAgentAttach(server, SEAL_KEY, RUN, kind)) return "handed over";
      const row = await server.runs.get(RUN);
      return ["failed", "ended", "stopped"].includes(row.state) ? `${row.state}: ${JSON.stringify(row.error ?? row)}` : undefined;
    }, `the ${kind} pane handed over or ended: ${logged.join("\n")}`, 60_000);
    assert.equal(outcome, "handed over", `the ${kind} pane came up in its runner:\n${logged.join("\n")}`);
  });
}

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

test("a pane's model request is judged by the cap's rule before it is sent: one whose input and output could pass the cap is refused unsent; a raise is taken by the cap's rule", { timeout: 120_000 }, async (t) => {
  // $0.000001: under $1 per million input tokens, any request's input bound alone passes it.
  const { server, requests, logged, entries } = await paneRun(t, { launched: { max_cost_usd: 0.000001 } });
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  await until(async () => (await entries()).some((e) => e.kind === ROLLOUT && e.data.text.includes('"mcp"')), `the stand-in went on past its refused request: ${said()}`);
  assert.equal(requests.length, 0, `no request reached the model: ${requests.join(" | ")}`);
  assert.deepEqual((await entries()).filter((e) => e.kind.startsWith("runner.")), [], "nothing booked for a request never sent");
  // Refused as the cap's, by its code: what a CLI's proxy answers the cap's refusal by (agy's in plain words).
  assert.match(said(), /model: model proxy \([^)]*\): refused \{[^\n]*"code":"spend_cap_reached"/, `the refusal carries the cap's code: ${said()}`);
  await sendCommand(server, RUN, { kind: "raise", body: { capUsd: 0.0000001 } });
  await until(async () => (await server.commands(RUN, 0)).find((one) => one.kind === "raise")?.refused, `a lower cap is refused: ${said()}`);
  await sendCommand(server, RUN, { kind: "raise", body: { capUsd: 5 } });
  await until(async () => (await server.commands(RUN, 0)).filter((one) => one.kind === "raise").at(-1)?.takenAt, `the raise is taken: ${said()}`);
  assert.deepEqual((await entries()).filter((e) => e.kind === "agentrun.raise").map((e) => e.data.capUsd), [5], "its entry says the raised cap");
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
  return async () => (await ask("turn/start", { threadId: "thread", input: [{ type: "text", text: "continue" }] })).answer;
}

test("a pane spends only the current cap, continues after a raise in the same session and stops sending at its ceiling", { timeout: 120_000 }, async (t) => {
  // The route charges $1 per million input tokens and $4 per million output tokens. Each answer costs $0.0161.
  // At either cap the remaining $0.0019 or less cannot cover a second request's minimum output.
  const answer = (res, n) => {
    const id = `r${n}`;
    const events = [
      { type: "response.created", response: { id, object: "response", status: "in_progress" } },
      { type: "response.completed", response: { id, object: "response", status: "completed", usage: { input_tokens: 100, output_tokens: 4000 } } },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  };
  const { server, requests, entries, logged } = await paneRun(t, { answer, launched: { max_cost_usd: 0.018, ceiling_usd: 0.034 } });
  const turn = await paneClient(t, server);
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

test("a pane's model request its client stopped part way (the CLI gone mid-answer) is booked at a figure, at most its hold, never an unknown that would refuse every later request of a capped pane", { timeout: 120_000 }, async (t) => {
  // The model starts its answer and never ends it: the request is in flight until the CLI goes.
  const answer = (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } })}\n\n`);
  };
  const { server, requests, logged, entries } = await paneRun(t, { answer, launched: { max_cost_usd: 5 } });
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  await until(() => requests.length > 0, `the request reached the model: ${said()}`);
  // A stop ends the session, the CLI with it, its request cut part way.
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  const asked = (await entries()).find((e) => e.kind === "runner.request");
  const booked = (await entries()).find((e) => e.kind === "runner.turn" && e.data.turn === asked?.data.turn);
  assert.ok(asked && typeof asked.data.heldUsd === "number" && asked.data.heldUsd > 0, `the cap held a figure for it: ${JSON.stringify(asked?.data)}`);
  assert.equal(booked?.data.rule, "stopped", `booked by the rule of a request its client stopped: ${JSON.stringify(booked?.data)}`);
  assert.ok(typeof booked.data.bookedUsd === "number" && booked.data.bookedUsd <= asked.data.heldUsd, `at a figure, at most its hold: ${JSON.stringify(booked.data)}`);
  const row = await server.runs.get(RUN);
  assert.equal(typeof row.costUsd, "number", `the run's cost is known: ${JSON.stringify(row)}`);
});

test("a capped pane's request that finds the cap's room held by one in flight waits for it and is sent once it settles, never refused at once: a CLI's side request beside its answer", { timeout: 120_000 }, async (t) => {
  // The first request's answer is held open until the test lets it go; the second is sent 50 ms after it, while the
  // first holds the room.
  let release;
  const released = new Promise((resolve) => (release = resolve));
  const answer = (res, n) => {
    if (n !== 1) return false;
    void released.then(() => {
      const events = [
        { type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } },
        { type: "response.completed", response: { id: "r1", object: "response", status: "completed", usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } } } },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    });
  };
  // A cap the first request's hold takes all of (its output cut to fit), its answer costing a small part of it.
  const { server, requests, logged, entries } = await paneRun(t, { answer, instructions: "Code. [fake: 2 requests together]", launched: { max_cost_usd: 0.02 } });
  t.after(() => release());
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  await until(() => requests.length === 1, `the first request reached the model: ${said()}`);
  const first = (await entries()).find((e) => e.kind === "runner.request");
  assert.ok(first.data.heldUsd > 0.02 - 0.004, `the first request holds the room a second needs (at least $0.004): ${JSON.stringify(first.data)}`);
  // The second waits while the first is out: not sent, not refused.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(requests.length, 1, `the second request waits while the first holds the room: ${requests.join(" | ")} ${said()}`);
  assert.doesNotMatch(said(), /spend_cap_reached/, "the second request was not refused while it waited");
  release();
  await until(() => requests.length === 2, `the second request reached the model once the first settled: ${requests.join(" | ")} ${said()}`);
  assert.doesNotMatch(said(), /spend_cap_reached/, "no request was refused for room");
  await until(async () => (await entries()).filter((e) => e.kind === "runner.turn").length === 2, `both requests booked: ${said()}`);
  const asked = (await entries()).filter((e) => e.kind === "runner.request");
  assert.equal(asked.length, 2, "two requests admitted");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

for (const [how, instructions, ends, rule] of [
  ["its CLI drops part way (an Esc, a side request it no longer needs)", "Code. [fake: 2 requests together] [fake: the first request dropped after 1000 ms]", false, "stopped"],
  ["whose stream ends with no usage", "Code. [fake: 2 requests together]", true, "answered"],
]) {
  test(`a capped pane's request in flight ${how} lets its hold go at once: booked at most its hold, and the request that waited for its room is judged on what the run spent, never held for it`, { timeout: 120_000 }, async (t) => {
    // The first request's answer starts and never completes: the gateway holds it open until the CLI drops it, or ends
    // the stream a second in with no usage. The second, sent 50 ms after it, waits for the room the first holds.
    const answer = (res, n) => {
      if (n !== 1) return false;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } })}\n\n`);
      if (ends) setTimeout(() => res.end(), 1_000);
    };
    const { server, requests, logged, entries } = await paneRun(t, { answer, instructions, launched: { max_cost_usd: 0.02 } });
    const said = () => logged.join("\n");
    const state = async () => `${requests.join(" | ")} ${JSON.stringify((await entries()).filter((e) => e.kind.startsWith("runner.")).map((e) => [e.kind, e.data]))} ${said()}`;
    await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
    await until(() => requests.length === 1, "the first request reached the model");
    const first = (await entries()).find((e) => e.kind === "runner.request");
    assert.ok(first.data.heldUsd > 0.02 - 0.004, `the first request holds the room a second needs (at least $0.004): ${JSON.stringify(first.data)}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(requests.length, 1, `the second request waits while the first holds the room: ${await state()}`);
    assert.doesNotMatch(said(), /spend_cap_reached/, "the second request was not refused while it waited");
    // The first ends a second in. Its hold is let go at once: it is booked, at a figure at most its hold, and the waiting
    // request is judged again on what the run has spent: sent, where what the first can have streamed in its second left
    // room, else refused for the cap it took, in words of spend, never of holds for steps still running, and long before a
    // wait's stall bound.
    const booked = await until(async () => (await entries()).find((e) => e.kind === "runner.turn" && e.data.turn === first.data.turn), "the first request booked").catch(async (error) => assert.fail(`${error.message}: ${await state()}`));
    assert.equal(booked.data.rule, rule, `booked by the rule of a request that ${how}: ${JSON.stringify(booked.data)}`);
    assert.ok(typeof booked.data.bookedUsd === "number" && booked.data.bookedUsd <= first.data.heldUsd, `at a figure, at most its hold: ${JSON.stringify(booked.data)}`);
    await until(() => requests.length === 2 || /spend_cap_reached/.test(said()), "the waiting request judged again once the first was booked", 10_000).catch(async (error) => assert.fail(`${error.message}: ${await state()}`));
    if (requests.length === 1) assert.match(said(), /this run has spent \$[0-9.]+ of its \$0\.02 cap/, "refused in words of what the run spent");
    assert.doesNotMatch(said(), /for steps still running/, "never for a hold still counted");
    // A request sent is answered whole, and booked only once its answer is read: wait for that before reading the books.
    if (requests.length === 2) {
      await until(async () => {
        const all = await entries();
        const second = all.find((e) => e.kind === "runner.request" && e.data.turn !== first.data.turn);
        return second && all.some((e) => e.kind === "runner.turn" && e.data.turn === second.data.turn);
      }, "the request sent once the first was booked is booked for its answer").catch(async (error) => assert.fail(`${error.message}: ${await state()}`));
    }
    const asked = (await entries()).filter((e) => e.kind === "runner.request");
    const turns = (await entries()).filter((e) => e.kind === "runner.turn");
    assert.deepEqual(asked.map((e) => e.data.turn), turns.map((e) => e.data.turn), `every request admitted is booked, none left holding: ${await state()}`);
    await sendCommand(server, RUN, { kind: "stop" });
    await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  });
}

test("a capped pane's codex request that reasons, dropped 300 ms in, counts the reasoning any model can stream in that time (the proxy's own speed), not its whole budget: priced by what it can have streamed, below its hold, never at most", { timeout: 120_000 }, async (t) => {
  // The answer starts and is held open until the CLI drops it 300 ms in. Its request asks no effort, so its reasoning
  // budget is its whole output bound (this route's 4,096 tokens), which its hold counts; no speed is stated for its model.
  // At 3,000 a second with the stop's 1,024-token allowance, the hold fills only after a second: room for a slow machine.
  // The kernel's tests show the bound's size on a 128,000-token budget; this one, that a pane's stop is priced by it.
  const answer = (res, n) => {
    if (n !== 1) return false;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } })}\n\n`);
  };
  const instructions = "Code. [fake: the first request dropped after 300 ms]";
  const { server, requests, logged, entries } = await paneRun(t, { answer, instructions, launched: { max_cost_usd: 2 } });
  const said = () => logged.join("\n");
  const state = async () => `${requests.join(" | ")} ${JSON.stringify((await entries()).filter((e) => e.kind.startsWith("runner.")).map((e) => [e.kind, e.data]))} ${said()}`;
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  await until(() => requests.length >= 1, "the request reached the model");
  const first = (await entries()).find((e) => e.kind === "runner.request");
  await until(async () => (await entries()).some((e) => e.kind === "runner.turn" && e.data.turn === first.data.turn), "the dropped request booked").catch(async (error) => assert.fail(`${error.message}: ${await state()}`));
  const booked = (await entries()).find((e) => e.kind === "runner.turn" && e.data.turn === first.data.turn);
  assert.equal(booked?.data.rule, "stopped", `booked as a stop: ${JSON.stringify(booked?.data)}`);
  assert.ok(booked.data.bookedUsd < first.data.heldUsd && !booked.data.atMost, `a second's reasoning, below its $${first.data.heldUsd} hold and never at most: ${JSON.stringify(booked.data)}`);
  assert.equal(booked.data.streamed, true, `marked streamed, so the run's cost reads that figure: ${JSON.stringify(booked.data)}`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("a run stopped while its pane's request is still open settles that request: booked by what it can have streamed, never left holding, never at most its hold", { timeout: 120_000 }, async (t) => {
  // The answer starts and is held open; the run is stopped (runs stop) while it is. Its request reasons with no effort
  // asked, so its budget is its whole output bound, 128,000 tokens here: counted whole, the stop was at most its hold.
  const answer = (res, n) => {
    if (n !== 1) return false;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } })}\n\n`);
  };
  const { server, requests, logged, entries } = await paneRun(t, { answer, instructions: "Code.", launched: { max_cost_usd: 2 }, outputCeiling: 128_000 });
  const said = () => logged.join("\n");
  const state = async () => `${requests.join(" | ")} ${JSON.stringify((await entries()).filter((e) => e.kind.startsWith("runner.")).map((e) => [e.kind, e.data]))} ${said()}`;
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  await until(() => requests.length >= 1, "the request reached the model");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  const asked = (await entries()).filter((e) => e.kind === "runner.request");
  const turns = (await entries()).filter((e) => e.kind === "runner.turn");
  assert.deepEqual(turns.map((e) => e.data.turn), asked.map((e) => e.data.turn), `every request admitted is settled at the run's end: ${await state()}`);
  for (const turn of turns) assert.ok(typeof turn.data.bookedUsd === "number" && !turn.data.atMost, `a figure, never at most its hold: ${JSON.stringify(turn.data)}`);
  const row = await server.runs.get(RUN);
  assert.equal(typeof row.costUsd, "number", `the run's cost is a figure: ${JSON.stringify(row.costUsd)}`);
});

test("a capped pane's request its CLI drops part way, with no reasoning it did not stream, is booked at what it can have streamed, priced as its admission prices it, well below its hold: the request that waited for its room is sent", { timeout: 120_000 }, async (t) => {
  // As above: the first answer starts and is held open until the CLI drops it a second in; the second waits for its room.
  const answer = (res, n) => {
    if (n !== 1) return false;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } })}\n\n`);
  };
  const instructions = "Code. [fake: 2 requests together] [fake: the first request dropped after 1000 ms] [fake: no reasoning]";
  const { server, requests, logged, entries } = await paneRun(t, { answer, instructions, launched: { max_cost_usd: 0.02 } });
  const said = () => logged.join("\n");
  const state = async () => `${requests.join(" | ")} ${JSON.stringify((await entries()).filter((e) => e.kind.startsWith("runner.")).map((e) => [e.kind, e.data]))} ${said()}`;
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  await until(() => requests.length === 1, "the first request reached the model");
  const first = (await entries()).find((e) => e.kind === "runner.request");
  assert.ok(first.data.heldUsd > 0.02 - 0.004, `the first request holds the room a second needs: ${JSON.stringify(first.data)}`);
  await until(() => requests.length === 2, "the waiting request sent once the first was booked").catch(async (error) => assert.fail(`${error.message}: ${await state()}`));
  const booked = (await entries()).find((e) => e.kind === "runner.turn" && e.data.turn === first.data.turn);
  assert.equal(booked?.data.rule, "stopped", `booked as a stop: ${JSON.stringify(booked?.data)}`);
  assert.ok(booked.data.bookedUsd < first.data.heldUsd / 2 && !booked.data.atMost, `at what it can have streamed, well below its hold: ${JSON.stringify(booked.data)}`);
  // Marked as a stop priced by what streamed (turnCostOf), so the run's cost reads that figure, never unknown.
  assert.equal(booked.data.streamed, true, `marked streamed: ${JSON.stringify(booked.data)}`);
  assert.doesNotMatch(said(), /spend_cap_reached/, "no request was refused");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  const row = await server.runs.get(RUN);
  assert.equal(typeof row.costUsd, "number", `the run's cost is known: ${JSON.stringify(row)}`);
});

test("a capped pane goes on sending after a request its gateway timed out: the cap reads the figure that request was booked at, its cost unknown", { timeout: 120_000 }, async (t) => {
  // The first request's gateway times out; every later one is answered whole.
  const answer = (res, n) => (n === 1 ? void res.writeHead(504, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "upstream timed out" } })) : false);
  const { server, requests, logged, entries } = await paneRun(t, { answer, idleMs: 1_500, launched: { max_cost_usd: 5 } });
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  await until(async () => (await entries()).some((e) => e.kind === "runner.turn"), `the timed-out request is booked: ${said()}`);
  const lost = (await entries()).find((e) => e.kind === "runner.turn");
  assert.equal(lost.data.usd, null, `its cost is unknown: ${JSON.stringify(lost.data)}`);
  assert.equal(typeof lost.data.bookedUsd, "number", `booked for the cap at a figure: ${JSON.stringify(lost.data)}`);
  await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks: ${said()}`);
  // A wake sends the next request, under the cap: admitted, never refused for an unknown spend.
  assert.ok(await paneAttach(server, SEAL_KEY, RUN, "codex", { waitMs: 30_000 }), `the attach woke the pane: ${said()}`);
  await until(() => requests.length === 2, `the capped pane's next request reached the model: ${requests.join(" | ")} ${said()}`);
  assert.doesNotMatch(said(), /spent is unknown/, "no request was refused for an unknown spend");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("a pane whose earlier claim was lost mid-request books that request cut at its hold, in the run's conversation, and a capped pane goes on sending: the cut answers the request it books", { timeout: 120_000 }, async (t) => {
  const { ROOT_CONVERSATION_ID } = await import("@earendil-works/pi-durable");
  // What an earlier claim left: its request booked in the run's conversation, its answer never (the claim lost as it streamed).
  const setup = async (server) => {
    const seed = await server.claim(RUN, "earlier-claim", { leaseMs: 30_000 });
    const journal = server.journal(seed);
    const id = await journal.mintId();
    const result = await journal.commit([[
      { type: "conversation", value: { id: ROOT_CONVERSATION_ID } },
      { type: "entry", value: { id, conversationId: ROOT_CONVERSATION_ID, kind: "runner.request", data: { turn: 1, model: "gpt-5.4-mini", aggregate: true, heldUsd: 0.001 } } },
    ]], () => {}, BACKGROUND_CONTEXT);
    assert.ok(result.stored, `the earlier claim's request is in the journal: ${result.refused}`);
    await server.release(seed);
  };
  const { server, requests, logged, entries } = await paneRun(t, { setup, launched: { max_cost_usd: 5 } });
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  await until(() => requests.length > 0, `the capped pane's request reached the model, its earlier request's cost known at most its hold: ${said()}`);
  const turns = (await entries()).filter((e) => e.kind === "runner.turn");
  const cut = turns.find((e) => e.data.cut === true);
  assert.equal(cut?.data.turn, 1, "the earlier request is booked cut");
  assert.equal(cut?.data.bookedUsd, 0.001, "at its hold");
  assert.equal(String(cut?.conversationId), String(ROOT_CONVERSATION_ID), "in the run's conversation, where its request is");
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

test("review: a refused pane request write gives back its reservation before a send", { timeout: 120_000 }, async t => {
  const { runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  let refused = 0;
  const { requests, store } = await paneRun(t, {
    launched: { host_scope: { source: "sample", kind: "session", id: "demo", version: "1" }, turn_rates: { "*": 1 }, features: { turn_budget_v1: true } },
    storeOpen: async options => {
      const db = await openSqliteStore(options);
      db.runs.turnBudget = async () => ({ turnId: "first", baselineSequence: 0, guardUsd: 1000, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 });
      return db;
    },
    journalOf: real => new Proxy(real, { get(target, key) {
      if (key === "commit") return async (batches, ...rest) => {
        if (batches.flat().some(w => w.type === "entry" && w.value.kind === "runner.request")) {
          refused++;
          throw new Error("request write refused");
        }
        return target.commit(batches, ...rest);
      };
      return typeof target[key] === "function" ? target[key].bind(target) : target[key];
    } }),
  });
  await until(() => refused > 0, "request rejected");
  await until(async () => Object.keys((await store.settings.get(runnerLedgerKey(RUN))).open).length === 0, "no open reservation");
  assert.equal((await store.settings.get(runnerLedgerKey(RUN))).settled, 0);
  assert.equal(requests.length, 0);
});

for (const [lost, host, rate] of [
  [false, "example.openai.azure.com", 3], [true, undefined, 3], [true, "unknown.example", 3], [true, "api.anthropic.com", 2],
]) nodeTest(`a protected pane books the serving provider's token rate (lost=${lost}, host=${host})`, { timeout: 120_000 }, async t => {
  const { runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const schema = onPostgres ? await freshSchema() : undefined;
  const { entries, store } = await paneRun(t, {
    launched: { host_scope: { source: "sample", kind: "session", id: "demo", version: "1" },
      turn_rates: { "*": 1, "azure/tokens": 3, "anthropic/tokens": 2 }, features: { turn_budget_v1: true } },
    storeOpen: async options => {
      const db = await openStore({ ...options, url: PG_URL ?? "", env: { ...process.env, ...(schema && { AGENTRUN_STORE_SCHEMA: schema }) } });
      db.runs.turnBudget = async () => ({ turnId: "first", baselineSequence: 0, guardUsd: 1000, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 });
      return db;
    },
    chargedBy: "openai",
    answer(res) {
      if (host) res.setHeader("x-litellm-model-api-base", `https://${host}/v1`);
      if (lost) return res.writeHead(504).end();
      return false;
    },
  });
  if (schema) t.after(() => dropSchema(schema));
  const row = () => store.settings.get(runnerLedgerKey(RUN));
  await until(async () => (await row())?.settled > 0, "the serving deployment's charge");
  const turn = (await entries()).find(e => e.kind === "runner.turn").data;
  if (lost) {
    assert.equal(turn.rule, "lost:gateway_timeout");
    assert.equal(turn.usd, null);
    assert.equal(turn.servedHost, host);
    assert.equal(turn.bookedUsd, (await entries()).find(e => e.kind === "runner.request").data.heldUsd);
    assert.equal((await row()).settled, Math.round(turn.bookedUsd * rate * 1e6));
    return;
  }
  assert.equal(turn.usd, 0.00014);
  assert.equal((await row()).settled, 420);
  assert.equal(turn.servedHost, "example.openai.azure.com");
});

// A pane's model requests are booked in ROOT with no session key naming them; its cap reads them as its "pane" session's.
// A usage sample in the turn proves that prefix, so the cap counts the model once, as it does before any sample and at
// the turn's end. The run's journal is sampled by the server's own usage delivery; the turn's other sources (tools,
// gateway, compute and browser time) are fed complete and empty, as this harness has no producers for them.
const paneCapRows = [
  { id: "A3", tokens: 3_000_000, tool: null, edge: 2, endUsd: 5 },
  { id: "B1", tokens: 100_000, tool: 1, edge: 3.9, endUsd: 5 },
];
for (const row of paneCapRows) test(`a pane turn's cap counts its model once after an in-turn sample (${row.id}: the $${row.edge} edge on a $5 cap)`, { timeout: 120_000 }, async (t) => {
  const { usageDelivery } = await import("../dist/usage-coverage.js");
  let serverRef, entriesRef;
  let queue = Promise.resolve();
  const serial = (fn) => { const next = queue.then(fn, fn); queue = next.catch(() => {}); return next; };
  let feed = async () => {};
  let quiet = false;
  // At most one timer feed is pending: a tick that finds one still running is skipped, so the drain before the
  // stand-in's first ask stays one feed long however slow the machine is.
  let feeding = false;
  const times = { start: Date.now() };
  // Set, and any sample in flight drained, before the runner's first model request is written: the journal is then
  // never sampled with that request open, so the cut before the stand-in's sample is a complete one with no model line.
  let booking = false;
  const journalOf = (real) => new Proxy(real, { get(target, key) {
    if (key === "commit") return async (batches, ...rest) => {
      if (!booking && batches.flat().some((w) => w.type === "entry" && w.value.kind === RUNNER_RECORDS.request)) {
        booking = true;
        times.request = Date.now() - times.start;
        await queue;
      }
      return target.commit(batches, ...rest);
    };
    return typeof target[key] === "function" ? target[key].bind(target) : target[key];
  } });
  const asked = [];
  // A paid call of `usd`: whether the cap admitted it. A refusal is the cap's for room alone (the run's ledger told of
  // its figures) with nothing sent; anything else fails the row.
  const ask = async (usd) => {
    let sends = 0;
    try {
      await paidRequest({ name: "Test search", by: "parallel", usd, basis: "a test's price" }, async () => (sends++, { billed: true }));
      assert.equal(sends, 1, `$${usd} admitted, sent once`);
      asked.push([usd, true]);
      return true;
    } catch (error) {
      const said = String(error?.message ?? error);
      if (error?.name !== "PaidRefused" || !said.startsWith("spend_cap_reached: ") || sends !== 0) throw Object.assign(new Error(`$${usd}: not the cap's refusal (sends ${sends}): ${said}`), { cause: error });
      asked.push([usd, false, said.match(/spent (\$[\d.]+) of/)?.[1]]);
      return false;
    }
  };
  const sampled = async () => {
    for (let attempt = 0; attempt < 50; attempt++) {
      await serial(() => feed(true));
      const latest = await serverRef.usageSnapshots.latest(RUN, Date.now());
      if (latest.cut?.complete && (latest.cut.lines ?? []).some((x) => x.meter === "tokens" && x.providerMicros !== null)) return latest.cut;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail("a complete cut with the model's priced line");
  };
  const edge = { before: [], after: [] };
  const stub = {
    web_search: async () => {
      for (let i = 0; i < 200 && !(serverRef && entriesRef); i++) await new Promise((resolve) => setTimeout(resolve, 25));
      quiet = true;
      times.stub = Date.now() - times.start;
      await queue;
      times.ask = Date.now() - times.start;
      try {
        if (row.tool !== null) await ask(row.tool);
        edge.before = [await ask(row.edge + 0.000001)];
        const cut = await sampled();
        edge.cut = cut.journalThrough ?? null;
        edge.after = [await ask(row.edge + 0.000001), await ask(row.edge)];
      } catch (error) {
        edge.error = error;
      }
      return { ok: true, text: "found" };
    },
    web_fetch: async () => ({ ok: true, text: "page" }),
  };
  const respond = (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end([{ type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } },
      { type: "response.completed", response: { id: "r1", object: "response", status: "completed", usage: { input_tokens: row.tokens, output_tokens: 0, input_tokens_details: { cached_tokens: 0 } } } }]
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  };
  const storeOpen = async (options) => {
    const opened = await openSqliteStore(options);
    if (options.role !== "server") return opened;
    const delivery = usageDelivery(opened, async () => {});
    feed = async (journal) => {
      const run = await opened.runs.get(RUN);
      if (!run || !(await opened.usageSnapshots.head(RUN))) return;
      const now = Date.now();
      if (journal) await delivery.refresh(RUN, now);
      for (const source of ["compute_time", "browser_time", "tools", "gateway"]) {
        const head = await opened.usageSnapshots.head(RUN);
        const base = { runId: RUN, turnId: head.turnId, revision: head.sequence + 1, claimEpoch: run.epoch, observedThrough: new Date(now - 1).toISOString(), validUntil: new Date(now + 60_000).toISOString(), complete: true, lines: [] };
        await (source.endsWith("_time") ? opened.usageSnapshots.recordTimeSample({ ...base, source }) : opened.usageSnapshots.recordSource({ ...base, source, unmatched: [] })).catch(() => {});
      }
    };
    // Before the model is asked, the journal is sampled with no model request booked (a valid prior cut); from then on
    // only the stub samples it.
    const timer = setInterval(() => {
      if (quiet || feeding) return;
      feeding = true;
      serial(async () => feed(!booking)).catch(() => {}).finally(() => { feeding = false; });
    }, 150);
    t.after(() => clearInterval(timer));
    return opened;
  };
  const launched = { max_cost_usd: 5, host_scope: { source: "sample", kind: "session", id: "example", version: "1" }, turn_rates: { "*": 1 }, features: { turn_budget_v1: true, live_usage_v1: true } };
  // Before the runner claims the run, one sample of every source: the pane's first model request then finds a usable
  // cut however slow the first timer feed is, and is never refused unsent for the lack of one.
  const ready = async (store) => {
    await serial(() => feed(true));
    const cut = (await store.usageSnapshots.latest(RUN, Date.now())).cut;
    assert.ok(cut?.complete, `a complete cut before the claim: ${JSON.stringify(cut && { complete: cut.complete, sequence: cut.sequence })}`);
    times.ready = Date.now() - times.start;
  };
  const { server, entries, logged } = await paneRun(t, { storeOpen, journalOf, setup: ready, instructions: "Code. Then call web_search.", launched, chargedBy: "openai", answer: respond, hosted: { paneWeb: () => stub } });
  serverRef = server;
  entriesRef = entries;
  await until(async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((one) => JSON.parse(one)).find((one) => one.called), `the stand-in's call answered (ms from start: ${JSON.stringify(times)}): ${logged.join("\n")}`);
  assert.equal(edge.error, undefined, `the stand-in's asks: ${edge.error?.stack ?? ""} ${edge.error?.cause?.stack ?? ""} ${JSON.stringify(asked)} (ms from start: ${JSON.stringify(times)})`);
  assert.deepEqual(edge.before, [false], "before a sample: a millionth past the edge is refused");
  assert.deepEqual(edge.after, [false, true], `after the sample: $${row.edge} fits exactly, a millionth more does not (${JSON.stringify(asked)}; ${JSON.stringify(edge.cut)})`);
  assert.equal(edge.cut?.pane?.through, 1, `the sample proves the pane's model prefix: ${JSON.stringify(edge.cut)}`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${logged.join("\n")}`);
  // A stopped run's claim reads are fenced (readClaimBudget), so the turn's end is read as the public read does: from
  // the server's own cut after the end, rated by the run's cap.
  const { turnBudget } = await import("../dist/turn-budget.js");
  let end;
  await until(async () => {
    await serial(() => feed(true));
    end = (await server.usageSnapshots.latest(RUN, Date.now())).cut;
    return end?.complete;
  }, "a complete cut after the end");
  const budget = turnBudget(end, 5).turn_budget;
  assert.equal(budget.turn_spent_micros, row.endUsd * 1e6, "the turn's end counts the model once, and each admitted call once");
  assert.equal(budget.cap_remaining_micros, 0, "the turn's end leaves no room on the $5 cap");
  assert.equal(Math.round((await server.runs.get(RUN)).costUsd * 1e6), row.endUsd * 1e6, "the run's cost: the same, the credit moves only the in-turn figure");
});
