// Runs in processes of their own, end to end through the API, as the CLI's start runs them (run-child-host.ts
// childLoops): an upload named at a run's start is in its work folder before its process starts; a priced MCP tool's
// call from a run's process is held and booked under its run's cap; an SDK backend run past its deadline is closed by its
// runner and ends; a slot whose reap does not hold is retired before
// any run of it starts; where runs have users of their own, a claude-agent run on AgentRun's own Claude Code login
// folder is claimed and handed to the helper, the login in none of its arguments; and the server started with its runner beside it (serveWithRunner, the
// image's start) runs each run in a process of its own. image-custody.sh shows the same as the image's users.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, claimsAfterRow, client, FAST_BEATS, follow, serve, webhookLookup, whenFree, withEnv } from "./support.mjs";

const { serveWithRunner } = await import("../dist/runner/beside.js");
const { settingFor } = await import("../dist/claude-login.js");
const { runFolder } = await import("../dist/workspace/paths.js");

const FAUX_MCP = new URL("./fixtures/faux-mcp.mjs", import.meta.url).pathname;
const FAUX_CHANNEL = new URL("./fixtures/faux-channel.mjs", import.meta.url).pathname;
const TOKEN = `not-a-secret-${"run-child-e2e-0123"}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Each test's scratch folder goes once the file's tests are done, never in the test's own hooks: those run in the order they
// were added and stop at the first that throws, so a folder made before the test's server was removed while that server still
// wrote into it (ENOTEMPTY), and the server's close after it never ran, its runner holding the file open until CI's timeout.
const scratch = [];
after(() => Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5 }))));
const scratchDir = (prefix) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};
const answerOf = async (api, runId) => (await api("GET", `/runs/${runId}`)).body.result?.final_answer;

async function started(api, id, extra, body) {
  const made = await whenFree(() => api("POST", "/agents", agent(id, extra)));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await whenFree(() => api("POST", `/agents/${id}/runs`, body));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  return run.body.run_id;
}

test("a run's process reads the upload its start named, at inputs/<path> in its work folder", { timeout: 120_000 }, async (t) => {
  const reader = join(scratchDir("child-reader-"), "faux-reader.mjs");
  writeFileSync(reader, `const textOf = (m) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));
export default function reply(context, faux) {
  const last = context.messages.at(-1);
  if (last?.role === "toolResult") return faux.message(\`Read: \${textOf(last)} by \${process.pid}\`);
  return faux.message(faux.toolCall("read", { path: "inputs/brief/notes.txt" }), { stopReason: "toolUse" });
}
`);
  const lines = [];
  const server = await serve(t, { faux: reader, childRuns: { log: (line) => void lines.push(line) } });
  const words = "The upload reached the run's process.";
  const sent = await fetch(`${server.baseUrl}/files?path=brief/notes.txt`, { method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "text/plain" }, body: words });
  assert.equal(sent.status, 201, await sent.clone().text());
  const file = (await sent.json()).file;
  const runId = await started(server.api, "reader", { tools: ["read"] }, { input: { content: "Read the upload." }, file_ids: [file.file_id] });
  await follow(server.api, runId, ["completed"], { deadlineMs: 60_000 });
  const said = await answerOf(server.api, runId);
  const match = /^Read: (.*) by (\d+)$/s.exec(said ?? "");
  assert.ok(match, `${said}; ${lines.join("\n")}`);
  assert.match(match[1], new RegExp(words.replace(/[.']/g, "\\$&")));
  assert.notEqual(Number(match[2]), process.pid, "read in a process of its own");
  // Its end swept its TMPDIR: the runner's fence on the claim, asked over the channel (LoopDeps.stillHolds), said held.
  const folder = runFolder(server.data, "reader", runId);
  assert.ok(existsSync(folder), `the run's folder: ${folder}`);
  assert.ok(!existsSync(join(folder, ".agentrun", "tmp")), "the end swept the run's TMPDIR");
});

test("a priced MCP tool called from a run's process is held under its run's cap and booked as its tool cost", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const lines = [];
  const server = await serve(t, { faux: FAUX_MCP, accounts: true, openSetup: true, childRuns: { log: (line) => void lines.push(line) } });
  const { api } = server;
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  assert.equal((await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN }, prices: { paid: 0.05 } })).status, 200);
  assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" } })).status, 200);
  const runId = await started(api, "roomy", { tools: ["mcp:fake/paid"] }, { input: { content: 'Call mcp__fake__paid with {"query":"ada"}' }, max_cost_usd: 1 });
  const { rows } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(await answerOf(api, runId), "The tool said: paid for ada", `${JSON.stringify(rows.filter((row) => row.kind === "phase" || row.kind === "error").map((row) => row.summary ?? row.text))}; ${lines.join("\n")}`);
  assert.equal(fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "paid").length, 1, "sent once");
  const charge = rows.find((row) => row.kind === "phase" && row.tool_name === "mcp:fake/paid");
  assert.deepEqual([charge?.summary, charge?.usage?.usd], ["Tool cost: fake charged $0.0500 for mcp:fake/paid", 0.05], JSON.stringify(rows.filter((row) => row.kind === "phase")));
  assert.equal((await api("GET", `/runs/${runId}`)).body.cost?.usd, 0.05, "the run's cost is the tool's");
});

test("an SDK backend run whose deadline passed is closed by its runner and ends failed: its inbox closed, never claimed again and again", { timeout: 90_000 }, async (t) => {
  const lines = [];
  const server = await serve(t, { childRuns: { log: (line) => void lines.push(line) } });
  const { api, store } = server;
  const definition = { id: "sdk-close", name: "SDK close", instructions: "Use application policy.", sdk: { runtime: "claude-agent-sdk" }, learning: false, tools: [] };
  assert.equal((await whenFree(() => api("POST", "/agents", { definition }))).status, 201);
  const sdkRun = await api("POST", "/agents/sdk-close/sdk-runs", { runtime: "claude-agent-sdk", input: "A paid application task.", instructions: "Keep the whole application policy." }, { "Idempotency-Key": "close" });
  assert.equal(sdkRun.status, 201, JSON.stringify(sdkRun.body));
  const id = sdkRun.body.run_id;
  const key = `sdk-run:${id}`;
  // Its deadline moved to the past, as a backend that never completes it reaches.
  for (let tries = 0; ; tries++) {
    const row = await store.settings.get(key);
    if (await store.settings.replaceIf(key, row, { ...row, expires_at: Date.now() - 1_000 })) break;
    assert.ok(tries < 20, "the inbox kept changing");
  }
  const { last } = await follow(api, id, ["failed"], { deadlineMs: 60_000 }).catch((error) => assert.fail(`${error.message}; ${lines.filter((line) => line.includes("may not")).join("\n")}`));
  assert.equal(last.status, "failed");
  assert.equal((await store.settings.get(key)).closed, "expired");
  assert.deepEqual(lines.filter((line) => line.includes("a run's process may not")), [], "no store call refused");
});

test("a slot whose reap does not end every process of its user is retired before any run starts on it: the helper is never asked to run the run there", { timeout: 60_000 }, async (t) => {
  const dir = scratchDir("runas-");
  const helper = join(dir, "agentrun-runas");
  writeFileSync(helper, `#!/bin/sh\necho "$*" >> "$(dirname "$0")/log"\ncase "$1" in\ncheck) exit 0 ;;\nreap) echo "a process of the slot's user is still alive" >&2; exit 1 ;;\nesac\nexit 0\n`);
  chmodSync(helper, 0o755);
  const helperLog = () => {
    try {
      return readFileSync(join(dir, "log"), "utf8").trim().split("\n");
    } catch {
      return [];
    }
  };
  const lines = [];
  const server = await serve(t, { childRuns: { isolation: { kind: "uid", helper, first: 0, slots: 1 }, log: (line) => void lines.push(line) } });
  const runId = await started(server.api, "stale-slot", {}, { input: { content: "Hello." } });
  for (const end = Date.now() + 30_000; !lines.some((line) => line.includes("slot 0 is retired")); await sleep(50)) {
    assert.ok(Date.now() < end, `the slot was never retired: ${lines.join("\n")}; the helper was asked: ${helperLog().join(" | ")}`);
  }
  assert.ok(lines.some((line) => line === `run ${runId}: slot 0 is retired: the runner could not confirm cleanup and will not reuse it until restart`), lines.join("\n"));
  // The helper is asked one thing: the slot's reap, before any folder of the run is laid (a reap at a run's end gives its
  // folders back, --fix); never to run anything on it.
  await sleep(500);
  const asked = helperLog();
  assert.equal(asked.length, 1, `the helper is asked only the slot's reap: ${asked.join(" | ")}`);
  assert.match(asked[0], /^reap 0 --check-ipc /, asked[0]);
  assert.ok(!asked[0].includes("--fix"), `reaped before the run's folders were laid: ${asked[0]}`);
  assert.notEqual((await server.api("GET", `/runs/${runId}`)).body.state, "completed");
});

for (const [reason, reap, giveBack, sweep] of [
  ["IPC only", 3, 0, true],
  ["process or file cleanup", 1, 0, false],
  ["IPC and folder return", 3, 1, false],
]) {
  test(`a retired slot after ${reason} failure leaves scratch ${sweep ? "swept" : "untouched"}`, { timeout: 90_000 }, async (t) => {
    const { scratchFolder } = await import("../dist/workspace/paths.js");
    const helper = join(scratchDir("runas-end-"), "helper");
    // Inject failures only after the run starts. Record that scratch existed at give-back.
    writeFileSync(helper, `#!/bin/sh
case "$1" in
  run) touch "$0.ran"; shift 2; while [ "$1" != -- ]; do shift; done; shift; exec "$@" ;;
  reap) if [ -f "$0.ran" ]; then exit ${reap}; fi ;;
  own) if [ "$2" = runner ] && [ -f "$0.ran" ]; then
    [ -d "$4/tmp" ] && touch "$0.returned"
    exit ${giveBack}
  fi ;;
esac
`, { mode: 0o755 });
    const lines = [];
    const server = await serve(t, { childRuns: { isolation: { kind: "uid", helper, first: 0, slots: 1 }, log: (line) => lines.push(line) } });
    const runId = await started(server.api, "cleanup", {}, { input: { content: "Hello." } });
    await follow(server.api, runId, ["completed"], { deadlineMs: 60_000 });
    for (const end = Date.now() + 10_000; !lines.some((line) => line.includes("slot 0 is retired")); await sleep(50)) {
      assert.ok(Date.now() < end, lines.join("\n"));
    }
    assert.ok(existsSync(`${helper}.returned`), "the runner attempted to take back the scratch folder");
    assert.equal(existsSync(scratchFolder(server.data, "cleanup", runId)), !sweep, lines.join("\n"));
  });
}

test("a claim that finds the run's folders shut by its last slot (a runner that ended before giving them back) takes them back before it lays anything, and the run completes; its recordings stay the server's", { timeout: 90_000 }, async (t) => {
  const { FAUX, startInProcessRunner } = await import("./support.mjs");
  const { runTops } = await import("../dist/runner/run-child-host.js");
  const { recordingsFolder } = await import("../dist/workspace/paths.js");
  const dir = scratchDir("runas-resume-");
  const helper = join(dir, "agentrun-runas");
  // The image's helper, stood in for: every call logged; `own runner` reopens what it is given (the server's user owns
  // it again), `run` becomes the run's process, the rest succeed.
  writeFileSync(helper, `#!/bin/sh\necho "$*" >> "$(dirname "$0")/log"\ncase "$1" in\nown) [ "$2" = runner ] && { shift 2; chmod -R u+rwx "$@" 2>/dev/null; }; exit 0 ;;\nrun) shift 2; while [ "$1" != -- ]; do shift; done; shift; exec "$@" ;;\nesac\nexit 0\n`);
  chmodSync(helper, 0o755);
  const server = await serve(t, { runner: false });
  const runId = await started(server.api, "resumed", {}, { input: { content: "Hello." } });
  // What a runner that died mid-run leaves: the run's folder its last slot's, shut (a run's own chmod 700, to this
  // test's user: no access at all).
  const [top] = runTops(server.data, "resumed", runId);
  mkdirSync(join(top, "work"), { recursive: true });
  chmodSync(top, 0o000);
  const recordings = recordingsFolder(server.data, "resumed", runId);
  mkdirSync(recordings, { recursive: true, mode: 0o700 });
  writeFileSync(join(recordings, "desktop.mp4"), "a video");
  const lines = [];
  // The runner stopped and the folder opened again here, before serve()'s own teardown (its after-hook runs first).
  const close = await startInProcessRunner(server.data, { faux: FAUX, mcpOwn: server.own, childRuns: { isolation: { kind: "uid", helper, first: 0, slots: 1 }, log: (line) => void lines.push(line) } });
  try {
    const { last } = await follow(server.api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
    assert.equal(last.status, "completed", `${JSON.stringify((await server.api("GET", `/runs/${runId}`)).body.error)}\n${lines.join("\n")}`);
  } finally {
    await close();
    chmodSync(top, 0o700);
  }
  const calls = readFileSync(join(dir, "log"), "utf8").trim().split("\n");
  const asked = calls.map((line) => line.split(" ").slice(0, 2).join(" "));
  assert.deepEqual(asked.slice(0, 4), ["reap 0", "own runner", "own 0", "run 0"], "taken back before the slot is given its folders and run");
  assert.deepEqual(asked.slice(-2), ["reap 0", "own runner"], "given back at the run's end");
  assert.ok(calls[1].split(" ").includes(recordings), `the recordings are the server's before the run starts: ${calls[1]}`);
  assert.deepEqual(calls.filter((line) => line.startsWith("own 0 ") && line.includes(join(server.data, "recordings"))), [], "no slot is given the recordings");
  assert.equal(statSync(join(server.data, "recordings")).mode & 0o077, 0, "nor opened to it");
});

test("where runs have users of their own, a claude-agent run on AgentRun's own Claude Code login folder with no model_key of its own is claimed and handed to the helper as a run of its slot's user, the login's token in none of its arguments: never refused, never a hang", { timeout: 90_000 }, async (t) => {
  withEnv(t, { ANTHROPIC_API_KEY: "not-a-secret" }, ["AGENTRUN_CLAUDE_CODE_LOGIN", "CLAUDE_CODE_OAUTH_TOKEN"]);
  const dir = scratchDir("runas-login-");
  const helper = join(dir, "agentrun-runas");
  // The image's helper, stood in for: every call logged, none run, so the run's process never starts and the run ends.
  writeFileSync(helper, `#!/bin/sh\necho "$*" >> "$(dirname "$0")/log"\nexit 0\n`);
  chmodSync(helper, 0o755);
  const lines = [];
  const server = await serve(t, { faux: undefined, childRuns: { isolation: { kind: "uid", helper, first: 0, slots: 1 }, log: (line) => void lines.push(line) } });
  // Claude Code's login on this machine, turned on for this machine as the owner's turn-on saves it, and signed in: a
  // credentials file in the pinned CLI's shape, its values fake, its token an hour from its end.
  await server.store.settings.put("claude_login", settingFor("agentrun", server.data));
  const loginToken = `not-a-secret-login-access-${randomBytes(6).toString("hex")}`;
  const refresh = `not-a-secret-login-refresh-${randomBytes(6).toString("hex")}`;
  mkdirSync(join(server.data, "claude-login"), { recursive: true, mode: 0o700 });
  writeFileSync(join(server.data, "claude-login", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: loginToken, refreshToken: refresh, expiresAt: Date.now() + 3_600_000, scopes: ["user:inference"], subscriptionType: null, rateLimitTier: null } }), { mode: 0o600 });
  const runId = await started(server.api, "on-login", { harness: "claude-agent", model: "anthropic/claude-haiku-5-5" }, { input: { content: "Say hi." } });
  const { last } = await follow(server.api, runId, ["failed", "completed"], { deadlineMs: 60_000 });
  const error = JSON.stringify((await server.api("GET", `/runs/${runId}`)).body.error);
  assert.doesNotMatch(error, /needs runs under the server's own user/, `never refused at its claim: ${error}`);
  const asked = existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8") : "";
  assert.ok(asked.split("\n").some((line) => line.startsWith("run 0 ")), `the helper was asked to run the run on its slot: ${asked}\n${lines.join("\n")}`);
  assert.equal(last.status, "failed", "the stand-in helper ran nothing, so the run ends");
  for (const value of [loginToken, refresh]) {
    assert.ok(!asked.includes(value), "no login value in the helper's arguments (the run's process's argv)");
    assert.ok(!error.includes(value) && !lines.join("\n").includes(value), "no login value in the run's error or the runner's lines");
  }
});

test("a lost create's recovery under way in a run's process when its loop ends is waited for there: the browser it finds is released before the process exits", { timeout: 120_000 }, async (t) => {
  const dir = scratchDir("child-recovery-");
  const pidFile = join(dir, "pid");
  const releasedFile = join(dir, "released");
  const computer = new URL("../../computer/dist/index.js", import.meta.url).href;
  // The run's model starts a recovery in the run's process (its vendor lists the browser 1.5 s later) and answers at
  // once: the run's loop ends, and its process is told to go, while the recovery is under way.
  const reply = join(dir, "faux-recovery.mjs");
  writeFileSync(reply, `import { writeFileSync } from "node:fs";
import { recoverCreate } from ${JSON.stringify(computer)};
let started = false;
export default function reply(context, faux) {
  if (!started) {
    started = true;
    writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    const listed = () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, value: ["b-lost"] }), 1_500));
    void recoverCreate("browser", listed, async (id) => (writeFileSync(${JSON.stringify(releasedFile)}, id), { ok: true, value: undefined }), async () => {}, 4_000).catch(() => {});
  }
  return faux.message("Done.");
}
`);
  const lines = [];
  const server = await serve(t, { faux: reply, childRuns: { log: (line) => void lines.push(line) } });
  const runId = await started(server.api, "recovering", {}, { input: { content: "Go." } });
  await follow(server.api, runId, ["completed"], { deadlineMs: 60_000 });
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.notEqual(pid, process.pid, "the recovery ran in the run's own process");
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let waited = 0; alive() && waited < 15_000; waited += 50) await sleep(50);
  assert.equal(alive(), false, "the run's process exited");
  assert.equal(existsSync(releasedFile) ? readFileSync(releasedFile, "utf8") : null, "b-lost", `the browser the recovery found was released before the process exited; ${lines.join("\n")}`);
});

test("the server started with its runner beside it (serveWithRunner) runs each run in a process of its own", { timeout: 90_000 }, async (t) => {
  const data = join(scratchDir("beside-"), "agents");
  const started_ = await serveWithRunner({ data, port: 0, faux: FAUX_CHANNEL, drainTimeout: "5s", mcpLoopback: true, webhookLookup });
  t.after(() => started_.close());
  const api = client(started_.serve.baseUrl, started_.serve.token);
  const runId = await started(api, "own-process", {}, { input: { content: "Who are you?" } });
  await follow(api, runId, ["completed"], { deadlineMs: 60_000 });
  const said = JSON.parse((await answerOf(api, runId)) ?? "{}");
  assert.equal(typeof said.pid, "number", JSON.stringify(said));
  assert.notEqual(said.pid, process.pid, "the run ran in the server's own process");
});

test("a person's stop of a run in a process of its own, its browser's release never answering, books the cut's charge and writes the cut before the runner ends the process", { timeout: 180_000 }, async (t) => {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { journalRecords } = await import("../dist/runner/journal-reader.js");
  const dir = scratchDir("child-stop-cut-");
  // The vendor is asked to release the session and never answers until the test lets it go (faux-browser.mjs).
  const hold = join(dir, "let-go");
  t.after(() => existsSync(dir) && writeFileSync(hold, ""));
  withEnv(t, { BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project", FAUX_BROWSER_RELEASE_HOLD: hold }, ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "FAUX_BROWSER_RELEASE_HOLD", "FAUX_BROWSER_PROVIDER"]);
  const gate = join(dir, "gate");
  const lines = [];
  // A 1.5 s cleanup bound (the release cut at it and its margin, 6.5 s), not the providers' default 30 s: the same cut,
  // before the same end of the process (the runner gives a stopped process the release's whole bound and more).
  const { api, store } = await serve(t, { faux: new URL("./fixtures/faux-browse-gated.mjs", import.meta.url).pathname, fauxBrowser: new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname, childRuns: { log: (line) => void lines.push(line) }, runnerTiming: { cleanupMs: 1_500 } });
  const records = async (runId) => (await journalRecords(store.readJournal(runId), BACKGROUND_CONTEXT)).entries;
  const charges = async (runId) => (await records(runId)).filter((entry) => entry.kind === "agentrun.browser_charged").map((entry) => entry.data);
  // The run browses once and then waits, its session open, on a gate that never opens: only the person's stop ends it.
  const runId = await started(api, "browse-stop", { tools: ["browser"] }, { input: { content: `Browse the example page 1 times, then answer once ${gate} exists.` } });
  for (let waited = 0; (await charges(runId)).length === 0; waited += 100) {
    assert.ok(waited < 60_000, `the snapshot's call was charged; ${lines.join("\n")}`);
    await sleep(100);
  }
  assert.equal((await api("POST", `/runs/${runId}/stop`)).body.stopped, true);
  // The stop's end lands and the runner lets the run go once the run's process has ended, by itself or killed.
  for (let waited = 0; ; waited += 200) {
    const row = await store.runs.get(runId);
    if (row.runner === null && row.state !== "running" && row.state !== "queued") break;
    assert.ok(waited < 120_000, `the run's stop ended it: ${JSON.stringify({ state: row.state, runner: row.runner })}`);
    await sleep(200);
  }
  assert.ok(existsSync(`${hold}.asked`), "the vendor was asked to release the session");
  const asked = statSync(`${hold}.asked`).mtimeMs;
  const entries = await records(runId);
  const cuts = entries.filter((entry) => entry.kind === "agentrun.release.cut").map((entry) => entry.data);
  assert.equal(cuts.length, 1, `the run says its release was cut, before its process was ended: ${JSON.stringify(cuts)}; ${lines.join("\n")}`);
  const cut = (await charges(runId)).filter((charge) => !charge.final && Date.parse(charge.at) >= asked);
  assert.equal(cut.length, 1, `the cut charged the session's time through the cut: ${JSON.stringify({ charges: await charges(runId), asked: new Date(asked).toISOString() })}`);
});

test("a run in a process of its own takes its runner's release margin: a cut whose booking hangs is written that margin after the booking began, not the default margin after", { timeout: 60_000 }, async (t) => {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { journalRecords } = await import("../dist/runner/journal-reader.js");
  const { RELEASE_MARGIN_MS } = await import("../dist/runner/loop-contract.js");
  const dir = scratchDir("child-margin-");
  // The vendor's release never answers, so the release is cut; the cut's booking then hangs on the vendor's list (its
  // let-go of the run's unheld sessions), so the cut is written only once the release's margin is over (faux-browser.mjs).
  const hold = join(dir, "let-go");
  const listHold = join(dir, "list-go");
  t.after(() => existsSync(dir) && (writeFileSync(hold, ""), writeFileSync(listHold, "")));
  withEnv(t, { BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project", FAUX_BROWSER_RELEASE_HOLD: hold, FAUX_BROWSER_LIST_HOLD: listHold }, ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "FAUX_BROWSER_RELEASE_HOLD", "FAUX_BROWSER_LIST_HOLD", "FAUX_BROWSER_PROVIDER"]);
  // A margin well under the default: a process that never got it would wait RELEASE_MARGIN_MS for the booking.
  const timing = { cleanupMs: 500, releaseMarginMs: 700, commandPollMs: 50 };
  assert.ok(timing.releaseMarginMs + 2_000 < RELEASE_MARGIN_MS);
  const gate = join(dir, "gate");
  const lines = [];
  const { api, store } = await serve(t, { faux: new URL("./fixtures/faux-browse-gated.mjs", import.meta.url).pathname, fauxBrowser: new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname, childRuns: { log: (line) => void lines.push(line) }, runnerTiming: timing });
  const records = async (runId) => (await journalRecords(store.readJournal(runId), BACKGROUND_CONTEXT)).entries;
  const cutsOf = async (runId) => (await records(runId)).filter((entry) => entry.kind === "agentrun.release.cut").map((entry) => entry.data);
  // The run browses once and then waits, its session open, on a gate that never opens: only the person's stop ends it.
  const runId = await started(api, "browse-margin", { tools: ["browser"] }, { input: { content: `Browse the example page 1 times, then answer once ${gate} exists.` } });
  for (let waited = 0; !(await records(runId)).some((entry) => entry.kind === "agentrun.browser_charged"); waited += 50) {
    assert.ok(waited < 30_000, `the snapshot's call was charged; ${lines.join("\n")}`);
    await sleep(50);
  }
  const stopSent = performance.now();
  assert.equal((await api("POST", `/runs/${runId}/stop`)).body.stopped, true);
  let cuts = [];
  for (let waited = 0; (cuts = await cutsOf(runId)).length === 0; waited += 25) {
    assert.ok(waited < 20_000, `the run says its release was cut; ${lines.join("\n")}`);
    await sleep(25);
  }
  const elapsed = performance.now() - stopSent;
  assert.ok(existsSync(`${listHold}.asked`), "the cut's booking was under way, held on the vendor's list");
  assert.equal(cuts.length, 1, JSON.stringify(cuts));
  assert.equal(cuts[0].bound_ms, timing.cleanupMs + timing.releaseMarginMs, `the release was bound at the cleanup bound and the runner's margin: ${JSON.stringify(cuts[0])}`);
  // after_ms covers release up to the start of booking. The remaining time includes stop delivery and journal
  // polling, but a late list marker cannot shorten it. Even with that overhead the cut must beat the default margin.
  const booking = elapsed - cuts[0].after_ms;
  assert.ok(booking >= timing.releaseMarginMs - 100 && booking < timing.releaseMarginMs + 2_000, `time from stop to cut less release was ${booking} ms (runner margin ${timing.releaseMarginMs} ms, default ${RELEASE_MARGIN_MS} ms)`);
});

test("a run's process: a raise its loop refuses (not above the cap) on a run parked at its cap is written refused, and the run stays parked, claimed once for it and never again on each poll", { timeout: 180_000 }, async (t) => {
  const { sendCommand } = await import("../dist/runner/commands.js");
  const lines = [];
  const server = await serve(t, { faux: new URL("./fixtures/faux-output-priced.mjs", import.meta.url).pathname, childRuns: { log: (line) => void lines.push(line) }, runnerTiming: FAST_BEATS });
  const { api, store } = server;
  // Its first request (least $0.1024) is refused under a $0.05 cap: the run parks.
  const runId = await started(api, "capped", {}, { input: { content: "Write one.md" }, max_cost_usd: 0.05 });
  await follow(api, runId, ["input_required", "completed", "failed"], { deadlineMs: 60_000 });
  assert.equal((await api("GET", `/runs/${runId}`)).body.pending?.kind, "budget", lines.join("\n"));
  for (let row = await store.runs.get(runId); !(row.state === "parked" && row.runner === null); row = await store.runs.get(runId)) await sleep(50);
  const before = (await store.runAttempts.forRun(runId)).length;
  // A raise to the cap it stands at, as a stale retry or the second of two raises at once is: the cap's rule refuses it.
  const raise = await sendCommand(store, runId, { kind: "raise", body: { capUsd: 0.05 } });
  const { claims, row, run } = await claimsAfterRow(store, runId, raise.id, before, server.runnerBeats);
  assert.equal(claims, 1, `claimed once for the raise, never again: ${claims} claims; the row ${JSON.stringify(row)}`);
  assert.match(String(row?.refused), /raise/i, `written refused in the cap's words: ${JSON.stringify(row)}`);
  assert.equal(run.state, "parked", JSON.stringify(run));
});

test("where runs have users of their own, a run reopened by a message while its last process's slot is still reaped starts its next process only once that cleanup is done: its folders and TMPDIR survive it", { timeout: 120_000 }, async (t) => {
  const dir = scratchDir("runas-reopen-");
  const helper = join(dir, "agentrun-runas");
  // The image's helper, stood in for: every call logged, `run` becomes the run's process, and a slot's reap after a run of
  // it is slow (its processes killed one by one), so the run's end commit lands well before its claim lets go. Its 3 s is
  // a window, not a wait for something: a runner that started the reopened run's next process under the reap would do so
  // inside it, and no event the right runner makes says it did not.
  writeFileSync(helper, `#!/bin/sh\nd=$(dirname "$0")\nran=no; grep -q "^run $2 " "$d/log" 2>/dev/null && ran=yes\necho "$*" >> "$d/log"\ncase "$1" in\nreap) [ "$ran" = yes ] && { sleep 3; echo "reaped $2" >> "$d/events"; }; exit 0 ;;\nrun) echo "run $2" >> "$d/events"; shift 2; while [ "$1" != -- ]; do shift; done; shift; exec "$@" ;;\nesac\nexit 0\n`);
  chmodSync(helper, 0o755);
  // Its first turn answers at once; its second (the message's) waits until the first claim's cleanup is over (released,
  // written by the test at the runner's release of that claim, after its reap and sweep), then says whether its TMPDIR is
  // still there and takes a file.
  const released = join(dir, "released");
  const faux = join(dir, "faux-tmpdir.mjs");
  writeFileSync(faux, `import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default async function reply(context, faux) {
  if (context.messages.filter((m) => m.role === "user").length < 2) return faux.message("First.");
  while (existsSync(${JSON.stringify(dir)}) && !existsSync(${JSON.stringify(released)})) await new Promise((resolve) => setTimeout(resolve, 50));
  const tmp = process.env.TMPDIR;
  let wrote = "no";
  try { writeFileSync(join(tmp, "after.txt"), "x"); wrote = "yes"; } catch (error) { wrote = error.code; }
  return faux.message(\`tmp \${existsSync(tmp) ? "kept" : "gone"}, write \${wrote}\`);
}
`);
  // The run's first claim (its epoch, the server's one run's first): its release, the runner's once the claim's cleanup
  // is over, lets the second turn look.
  let firstEpoch;
  const onEvent = (event) => {
    if (event.type === "claimed") firstEpoch ??= event.claim.epoch;
    else if (event.type === "released" && event.epoch === firstEpoch) writeFileSync(released, "");
  };
  const lines = [];
  const server = await serve(t, { faux, onEvent, childRuns: { isolation: { kind: "uid", helper, first: 0, slots: 2 }, log: (line) => void lines.push(line) } });
  const runId = await started(server.api, "reopened", {}, { input: { content: "Hello." } });
  await follow(server.api, runId, ["completed"], { deadlineMs: 60_000 });
  assert.equal(await answerOf(server.api, runId), "First.");
  // The message lands while the first process's slot is still reaped: the run is open again, its first claim not let go.
  const sent = await server.api("POST", `/runs/${runId}/messages`, { content: "And again." });
  assert.ok(sent.status < 300, JSON.stringify(sent.body));
  // The answer and the status from one read: two reads let the run end between them, and a status read after its end
  // beside an answer read before it is no answer at all.
  let run;
  for (const end = Date.now() + 60_000; (run = (await server.api("GET", `/runs/${runId}`)).body).status !== "completed" || run.result?.final_answer === "First."; await sleep(100)) {
    assert.ok(Date.now() < end, `the reopened run never completed: ${JSON.stringify(run)}\n${lines.join("\n")}`);
  }
  assert.equal(run.result?.final_answer, "tmp kept, write yes", `the second process's TMPDIR was swept under it: ${JSON.stringify(run)}\n${lines.join("\n")}`);
  // The first process's slot was reaped before the second process started.
  const events = readFileSync(join(dir, "events"), "utf8").trim().split("\n");
  const runs = events.flatMap((event, at) => (event.startsWith("run ") ? [at] : []));
  assert.equal(runs.length, 2, events.join(" | "));
  const reaped = events.findIndex((event) => event.startsWith("reaped "));
  assert.ok(reaped > runs[0] && reaped < runs[1], `the first slot's reap ended before the second process ran: ${events.join(" | ")}`);
});

test("a person's stop of a run in a process of its own, sent in its runner's drain, its browser's release never answering, has the cut's charge and record land inside the close's window, the run ending stopped", { timeout: 180_000 }, async (t) => {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { journalRecords } = await import("../dist/runner/journal-reader.js");
  const { RELEASE_MARGIN_MS } = await import("../dist/runner/loop-contract.js");
  const { runnerStopBy } = await import("../dist/runner/runner.js");
  const dir = scratchDir("child-close-stop-");
  const hold = join(dir, "let-go");
  t.after(() => existsSync(dir) && writeFileSync(hold, ""));
  withEnv(t, { BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project", FAUX_BROWSER_RELEASE_HOLD: hold }, ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "FAUX_BROWSER_RELEASE_HOLD", "FAUX_BROWSER_PROVIDER"]);
  // A 4 s lease less its 1 s margin is a 3 s stop, after a 4 s drain: the close's window ends 11.5 s from its start, its
  // release cut at 6.5 s (the 1.5 s cleanup bound and its margin), the margin kept after it for the cut's booking. The stop comes 2.5 s into the drain, so a release bound
  // from its own start would be cut past the window; a stopping run is sent no shutdown stop at the drain's end.
  const cleanupMs = 1_500;
  const timing = { leaseMs: 4_000, renewEveryMs: 500, stopMarginMs: 1_000, drainMs: 4_000, cleanupMs, commandPollMs: 50 };
  const releaseBy = cleanupMs + RELEASE_MARGIN_MS;
  const windowMs = releaseBy + Math.max(timing.stopMarginMs, RELEASE_MARGIN_MS);
  assert.equal(runnerStopBy(0, timing.drainMs, timing.leaseMs, timing.stopMarginMs, cleanupMs), windowMs);
  const gate = join(dir, "gate");
  const lines = [];
  const { api, store, closeRunner } = await serve(t, { faux: new URL("./fixtures/faux-browse-gated.mjs", import.meta.url).pathname, fauxBrowser: new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname, childRuns: { log: (line) => void lines.push(line) }, runnerTiming: timing });
  const records = async (runId) => (await journalRecords(store.readJournal(runId), BACKGROUND_CONTEXT)).entries;
  const charges = async (runId) => (await records(runId)).filter((entry) => entry.kind === "agentrun.browser_charged").map((entry) => entry.data);
  // The run browses once and then waits, its session open, on a gate that never opens: only the person's stop ends it.
  const runId = await started(api, "browse-close-stop", { tools: ["browser"] }, { input: { content: `Browse the example page 1 times, then answer once ${gate} exists.` } });
  for (let waited = 0; (await charges(runId)).length === 0; waited += 100) {
    assert.ok(waited < 60_000, `the snapshot's call was charged; ${lines.join("\n")}`);
    await sleep(100);
  }
  const began = Date.now();
  const closing = closeRunner();
  await sleep(2_500);
  assert.equal((await api("POST", `/runs/${runId}/stop`)).body.stopped, true);
  for (let waited = 0; !existsSync(`${hold}.asked`); waited += 50) {
    assert.ok(waited < 10_000, `the run's stop asked the vendor to release its session; ${lines.join("\n")}`);
    await sleep(50);
  }
  const asked = statSync(`${hold}.asked`).mtimeMs;
  assert.ok(asked - began < timing.drainMs, `the release began in the drain: ${asked - began} ms`);
  await closing;
  const took = Date.now() - began;
  assert.ok(took < windowMs + 1_500, `the close ended inside its window (${windowMs} ms): ${took} ms`);
  assert.equal((await store.runs.get(runId)).state, "stopped", "the person's stop is the run's end");
  const cuts = (await records(runId)).filter((entry) => entry.kind === "agentrun.release.cut").map((entry) => entry.data);
  assert.equal(cuts.length, 1, `the run says its release was cut, inside the close's window: ${JSON.stringify(cuts)}; ${lines.join("\n")}`);
  assert.ok(cuts[0].bound_ms < releaseBy, `cut where the close's window cuts the release, not a whole bound after its start: ${JSON.stringify({ cut: cuts[0], from: asked - began })}`);
  const cut = (await charges(runId)).filter((charge) => !charge.final && Date.parse(charge.at) >= asked);
  assert.equal(cut.length, 1, `the cut charged the session's time through the cut: ${JSON.stringify({ charges: await charges(runId), asked: new Date(asked).toISOString() })}`);
});
