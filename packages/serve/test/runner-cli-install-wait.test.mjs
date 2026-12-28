// A CLI run claimed while its harness's first-use install is still running (#2196): the claim waits for that install
// and then runs on it, never failing with the line that installs it by hand while it installs; an install that fails
// fails the run in the install's own words. On every harness the server installs: Claude Code and Codex (whose binary
// check, its platform package's binary, is what the wait reads too). The claim reads the install's mark beside the harness's directory
// (harness-install.ts installSettled), which the server's one installer (HarnessInstall.ensure) keeps while it runs, so a
// runner beside the server and one in a process of its own read it alike. Each wait here is held open by a gate the test
// opens once the claim is seen waiting, never by time.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { stranger } from "./fixtures/stranger.mjs";

const { HarnessInstall, HarnessNotInstalled, HARNESS_INSTALLS, claimInstallsStopped, claimSettled, installDirOf, installForClaim, installMarkOf, installSettled, releaseHold, takeHold } = await import("../dist/harness-install.js");
const { CODEX_STANDIN_ENV, claudePins, codexPins } = await import("../dist/adapters.js");
const { copyStandIn } = await import("../../run-adapters-codex/test/stand-in.mjs");
/** Codex's stand-in confines its app-server with setpriv, and a platform with no Codex build has no binary to check. */
const noCodexHere = (!existsSync("/usr/bin/setpriv") && "no setpriv here") || (!(await codexPins()).target && "no Codex build for this platform");
const { DATA_ENV } = await import("../dist/server-fs.js");
const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { journalRecords, messagesOf } = await import("../dist/runner/journal-reader.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const spec = await import("../dist/runner/cli-run-spec.js");
const { fakeAnthropic } = await import("@parcha/agentrun-harness-claude/testing");
const { linkHarnesses } = await import("./support.mjs");

const SEAL_KEY = Buffer.alloc(32, 7);
const RUN = "run-1";
/** The bound on a wait for an event of the case's own: it caps the wait, it never orders anything. */
const EVENT_WAIT_MS = 30_000;

const until = async (done, what, ms = EVENT_WAIT_MS) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** A gate the test opens. */
function gate() {
  let open = () => {};
  const opened = new Promise((resolve) => (open = resolve));
  return { opened, open };
}

const scratch = (t, name) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// ---- installSettled on a fake harness ----------------------------------------------------------------------------------

/** A harness whose install is whole once its directory holds the file `whole`. */
const FAKE = { id: "fake", label: "Fake CLI", package: "fake-cli", lock: "/nowhere/package-lock.json", lacking: (dir) => (existsSync(join(dir, "whole")) ? undefined : "its CLI") };
const PINS = { version: "1.0.0", platform: "linux-x64" };

/** The server's installer of FAKE into `target`, its install held at a gate, then landing whole (or failing with `fails`). */
function heldInstall(target, { fails } = {}) {
  const held = gate();
  const install = new HarnessInstall(FAKE, target, async () => PINS, async (_entry, dir) => {
    await held.opened;
    if (fails) throw new Error(fails);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "whole"), "");
  });
  return { install, held };
}

test("installSettled: while the server's install runs it waits for it, and reads installed once it lands, the install's mark gone", async (t) => {
  const target = join(scratch(t, "install-wait"), "harnesses", "fake");
  const { install, held } = heldInstall(target);
  const installing = install.ensure();
  await until(() => existsSync(installMarkOf(target)), "the install's mark");
  const settled = installSettled(FAKE, target, PINS, { pollMs: 5 });
  held.open();
  await installing;
  assert.equal(await settled, "installed", "it waited for the install, never reading it missing while it ran");
  assert.ok(!existsSync(installMarkOf(target)), "the mark goes once the install is in");
});

test("installSettled: an install that lands between its look at the tree and its read of the mark reads installed, never none", async (t) => {
  const target = join(scratch(t, "install-lands"), "harnesses", "fake");
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(installMarkOf(target), JSON.stringify({ host: hostname(), pid: process.pid, startedAt: Date.now() }));
  // Its first look finds the tree not whole; the install then lands (the tree whole, its mark gone) before the mark is read.
  let looks = 0;
  const landing = { ...FAKE, lacking: (dir, pins) => {
    if (looks++ === 0) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "whole"), "");
      rmSync(installMarkOf(target), { force: true });
      return "its CLI";
    }
    return FAKE.lacking(dir, pins);
  } };
  assert.equal(await installSettled(landing, target, PINS, { pollMs: 5 }), "installed");
});

test("an install's mark is there from its start, before it reads its pins or what is installed: a claim made as it starts waits for it", async (t) => {
  const target = join(scratch(t, "install-start"), "harnesses", "fake");
  const pinsGiven = gate();
  let pinsAsked = false;
  const install = new HarnessInstall(FAKE, target, async () => ((pinsAsked = true), await pinsGiven.opened, PINS), async (_entry, dir) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "whole"), "");
  });
  const installing = install.ensure();
  await until(() => pinsAsked, "the install asks for its pins");
  assert.ok(existsSync(installMarkOf(target)), "the mark is there while the install has not yet read its pins");
  const settled = installSettled(FAKE, target, PINS, { pollMs: 5 });
  pinsGiven.open();
  await installing;
  assert.equal(await settled, "installed");
});

test("an install of a harness already installed whole leaves no mark", async (t) => {
  const target = join(scratch(t, "install-already"), "harnesses", "fake");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "whole"), "");
  await new HarnessInstall(FAKE, target, async () => PINS, async () => assert.fail("nothing to install")).ensure();
  assert.ok(!existsSync(installMarkOf(target)));
});

test("installSettled: an install that fails is read with the install's own words", async (t) => {
  const target = join(scratch(t, "install-fail"), "harnesses", "fake");
  const why = "Couldn't install Fake CLI (fake-cli@1.0.0) from npm: the registry answered 503";
  const { install, held } = heldInstall(target, { fails: why });
  const installing = install.ensure().then(() => assert.fail("the install fails"), (error) => error);
  await until(() => existsSync(installMarkOf(target)), "the install's mark");
  const settled = installSettled(FAKE, target, PINS, { pollMs: 5 });
  held.open();
  assert.equal((await installing).message, why);
  assert.deepEqual(await settled, { failed: why });
});

test("an install that waits while another process retries a failed install takes that retry's outcome, never the last install's failure", async (t) => {
  const target = join(scratch(t, "install-retry"), "harnesses", "fake");
  mkdirSync(join(target, ".."), { recursive: true });
  // The last install failed; another process has just taken the hold to try again and has not yet written its own mark.
  writeFileSync(installMarkOf(target), JSON.stringify({ failed: "the last install's npm answered 503", at: Date.now() }));
  const token = await takeHold(target);
  assert.ok(token, "the other process holds the install");
  let looks = 0;
  const install = new HarnessInstall(FAKE, target, async () => (looks++, PINS), async () => assert.fail("the other process installs it"));
  const installing = install.ensure();
  // It has read the old failure once and looks again, still waiting for the hold.
  await Promise.race([until(() => looks >= 2, "a second look while the hold is taken"), installing]);
  // The retry: its mark, then the harness in whole, its mark gone, its hold let go.
  writeFileSync(installMarkOf(target), JSON.stringify({ host: hostname(), pid: process.pid, startedAt: Date.now() }));
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "whole"), "");
  rmSync(installMarkOf(target), { force: true });
  await releaseHold(target, token);
  await installing;
  assert.equal(await installSettled(FAKE, target, PINS), "installed");
});

test("installSettled: with no install running (no mark, or one a process that is gone left) it reads none at once; installed whole, installed", async (t) => {
  const target = join(scratch(t, "install-none"), "harnesses", "fake");
  assert.equal(await installSettled(FAKE, target, PINS), "none", "no mark");
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(installMarkOf(target), JSON.stringify({ host: hostname(), pid: 999_999_999, startedAt: Date.now() }));
  assert.equal(await installSettled(FAKE, target, PINS, { isAlive: () => false }), "none", "its installer on this host is gone");
  writeFileSync(installMarkOf(target), JSON.stringify({ host: hostname(), pid: process.pid, startedAt: Date.now() - 11 * 60_000 }));
  assert.equal(await installSettled(FAKE, target, PINS), "none", "past the install's own limit");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "whole"), "");
  assert.equal(await installSettled(FAKE, target, PINS), "installed");
});

test("installSettled: another host's install (a runner in its own container on the same volume) is trusted within the install's limit, its pid unread here: it waits, and reads installed once it lands; past the limit, none", async (t) => {
  const target = join(scratch(t, "install-other-host"), "harnesses", "fake");
  mkdirSync(join(target, ".."), { recursive: true });
  // Its pid means nothing in this PID namespace: read as gone here, it must not end the wait.
  writeFileSync(installMarkOf(target), JSON.stringify({ host: `${hostname()}-installer`, pid: 1, startedAt: Date.now() }));
  const settled = installSettled(FAKE, target, PINS, { pollMs: 5, isAlive: () => false });
  // The other host's install lands.
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "whole"), "");
  assert.equal(await settled, "installed", "it waited on the other host's install");
  rmSync(join(target, "whole"));
  writeFileSync(installMarkOf(target), JSON.stringify({ host: `${hostname()}-installer`, pid: 1, startedAt: Date.now() - 11 * 60_000 }));
  assert.equal(await installSettled(FAKE, target, PINS, { isAlive: () => true }), "none", "past the limit the mark is stale: the claim says it is not installed");
});

test("a claim's install is joined by every claim of the process that needs it: the one that started it stopping leaves it running for the others, and it lands once", async (t) => {
  const target = join(scratch(t, "install-joined"), "harnesses", "fake");
  const held = gate();
  let installs = 0;
  // A stand-in for npm: held at the gate, then the install lands whole; a stop of it ends it at once.
  const install = async (_entry, dir, _pins, stop) => {
    installs += 1;
    await Promise.race([held.opened, new Promise((_, reject) => stop.addEventListener("abort", () => reject(new Error("stopped")), { once: true }))]);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "whole"), "");
  };
  // The first claim installs it itself.
  const first = new AbortController();
  const firstWait = installForClaim(FAKE, target, async () => PINS, { signal: first.signal, install });
  firstWait.catch(() => undefined);
  await until(() => existsSync(installMarkOf(target)), "the first claim's install has begun");
  // A second claim of the same process: it does not wait on that install from outside; it reads it as none of another's,
  // and joins it.
  const second = new AbortController();
  assert.equal(await claimSettled(FAKE, target, PINS, { pollMs: 5, signal: second.signal }), "none", "an install this process's claims run is joined, never waited on from outside");
  const secondWait = installForClaim(FAKE, target, async () => PINS, { signal: second.signal, install });
  // The first claim stops (its run cancelled): the install goes on for the second.
  first.abort(new Error("the first run was cancelled"));
  await assert.rejects(firstWait, /cancelled/);
  held.open();
  await secondWait;
  assert.equal(installs, 1, "one install, never stopped and started again");
  assert.ok(existsSync(join(target, "whole")), "it landed");
  await claimInstallsStopped();
});

test("installSettled: a claim stopped while it waits stops waiting", async (t) => {
  const target = join(scratch(t, "install-stop"), "harnesses", "fake");
  const { install, held } = heldInstall(target);
  const installing = install.ensure();
  t.after(async () => (held.open(), await installing));
  await until(() => existsSync(installMarkOf(target)), "the install's mark");
  const stop = new AbortController();
  const settled = installSettled(FAKE, target, PINS, { pollMs: 5, signal: stop.signal });
  stop.abort(new Error("the claim was stopped"));
  await assert.rejects(settled, { message: "the claim was stopped" });
});

// ---- a CLI run claimed mid-install, on every harness the server installs (claude-agent, codex) ------------------------

/** Claude Code: its first-use install lands by linking the pinned SDK and CLI, as a first use installs them; the run
 *  is a real Claude run against a fake Anthropic endpoint. */
const claude = {
  id: "claude-agent",
  label: "Claude Code",
  pins: () => claudePins(),
  land: (dir) => linkHarnesses(dir),
  async setup(t) {
    const fake = await fakeAnthropic({ reply: () => ({ text: "Hello from Claude." }) });
    t.after(() => fake.close());
    return { env: { ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}`, ANTHROPIC_BASE_URL: fake.url }, model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, answer: "Hello from Claude." };
  },
};

/** Codex: its first-use install lands as the tree an install leaves (the launcher at the pin, this platform's package
 *  with its binary), which is what Codex's own binary check reads; the run is on Codex's stand-in (no Codex binary runs)
 *  against a loopback Responses gateway. */
const codex = {
  id: "codex",
  label: "Codex",
  pins: () => codexPins(),
  async land(dir, pins) {
    const modules = join(installDirOf(dir, "codex"), "node_modules", "@openai");
    mkdirSync(join(modules, "codex"), { recursive: true });
    writeFileSync(join(modules, "codex", "package.json"), JSON.stringify({ name: "@openai/codex", version: pins.version }));
    const platform = join(modules, `codex-${pins.platform}`);
    mkdirSync(join(platform, "vendor", pins.target, "bin"), { recursive: true });
    writeFileSync(join(platform, "package.json"), JSON.stringify({ name: `@openai/codex-${pins.platform}`, version: `${pins.version}-${pins.platform}` }));
    writeFileSync(join(platform, "vendor", pins.target, "bin", process.platform === "win32" ? "codex.exe" : "codex"), "");
  },
  async setup(t, dir) {
    const was = process.env.AGENTRUN_CODEX_STANDIN;
    process.env.AGENTRUN_CODEX_STANDIN = "1";
    t.after(() => (was === undefined ? delete process.env.AGENTRUN_CODEX_STANDIN : (process.env.AGENTRUN_CODEX_STANDIN = was)));
    const origin = await responsesGateway(t, "Codex answered.");
    const standIn = join(dir, "codex-stand-in.mjs");
    await copyStandIn(standIn);
    const env = { [CODEX_STANDIN_ENV]: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote" } }), AGENT_MODEL_BASE_URL: origin, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, AGENT_MODEL_PRICE: "1,2,0.5" };
    return { env, model: { provider: "openai", modelId: "gpt-test" }, answer: "Codex answered." };
  },
};

/** A loopback gateway answering OpenAI's Responses API with `text` (SSE). */
async function responsesGateway(t, text) {
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    for await (const _chunk of req) void _chunk;
    const events = [{ type: "response.output_text.delta", delta: text }, { type: "response.completed", response: { usage: { input_tokens: 1000, output_tokens: 100 } } }];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

/** A `harness` run claimed while the server's first-use install of it runs (held at a gate; it lands as the harness's
 *  `land` lays it, or fails with `fails`). The gate opens once the claim is seen waiting for the install (its spec's
 *  installSettled entered) with the run still running; `stop`: the person stops the run instead. Returns the run's end. */
async function claimedMidInstall(t, harness, { fails, stop = false, whileWaiting } = {}) {
  // Hooks run in the order they were made: the runner is closed before its folder is removed.
  let close = async () => {};
  t.after(() => close());
  const dir = scratch(t, "runner-cli-install-wait");
  const { env: harnessEnv, model, answer } = await harness.setup(t, dir);
  const entry = HARNESS_INSTALLS[harness.id];
  const target = installDirOf(dir, harness.id);
  const held = gate();
  const install = new HarnessInstall(entry, target, harness.pins, async (_entry, into, pins) => {
    await held.opened;
    if (fails) throw new HarnessNotInstalled(entry, into, pins.version, fails);
    await harness.land(dir, pins);
  });
  let landed = false;
  const installing = install.ensure().then(() => void (landed = true), (error) => error);
  await until(() => existsSync(installMarkOf(target)), "the install's mark");

  const env = { [DATA_ENV]: dir, ...harnessEnv };
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  close = async () => {
    held.open();
    await installing;
    await runner?.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
  };
  await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer briefly.", harness: harness.id, tools: ["read"] } });
  const launch = { input: { content: "Say hello." }, title: "t", place: { mode: "runner" }, harness: harness.id, model };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  const waiting = gate();
  const deps = {
    env,
    data: dir,
    journal: (claim) => store.journal(claim),
    store,
    sealKey: SEAL_KEY,
    routeOf: async () => assert.fail("a CLI run takes no pi route"),
    computerForClaim: async () => ({ release: async () => {} }),
    installSettled: (...args) => (waiting.open(), installSettled(...args)),
  };
  runner = startRunner({
    store,
    name: "runner-a",
    leaseMs: 30_000,
    stopMarginMs: 5_000,
    createLoop: createDispatchLoop({
      launchOf: (runId) => store.runs.launch(runId),
      resolve: (name, given) => (name === harness.id ? createAdapterLoop((claim, run) => spec.cliRunSpecFromLaunch(given, run, deps, claim)) : undefined),
    }),
  });
  // The claim reaches the wait; a build with no wait fails the run on the missing install instead, said here by name ...
  let reached = false;
  void waiting.opened.then(() => (reached = true));
  const first = await until(async () => {
    if (reached) return { waited: true };
    const now = await server.runs.get(RUN);
    return ["ended", "failed", "stopped"].includes(now.state) && { waited: false, now };
  }, "the claim waits for the install, or the run ends");
  assert.ok(first.waited, `the claim waits for the install, never ending the run while it runs: ${JSON.stringify(first.now)}`);
  assert.equal((await server.runs.get(RUN)).state, "running", "waiting for the install, the run is running, not failed");
  // While it waits (the install still held): what the case reads then.
  await whileWaiting?.(server);
  // ... and only then does the install go on (or, `stop`, the person stops the run while it waits).
  if (stop) await server.command(RUN, { kind: "stop" });
  else held.open();
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return ["ended", "failed", "stopped"].includes(now.state) && now.runner === null && now;
  }, "the run's end");
  const { entries } = await journalRecords(server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
  const stillInstalling = !landed && existsSync(installMarkOf(target));
  if (stop) held.open();
  return { row, entries, messages: messagesOf(entries), install: await installing, stillInstalling, answer };
}

/** The run's phase rows' words (the host's own steps on its timeline). */
const phasesOf = (entries) => entries.filter((entry) => typeof entry.data?.summary === "string" && /phase/.test(entry.kind)).map((entry) => entry.data.summary);

for (const harness of [claude, codex]) {
  test(`a ${harness.id} run claimed while ${harness.label}'s first-use install runs waits for it, then runs on it and ends with its answer`, { timeout: 180_000, skip: harness === codex && noCodexHere }, async (t) => {
    const { row, messages, entries, answer } = await claimedMidInstall(t, harness);
    assert.equal(row.state, "ended", `the run ended: ${JSON.stringify(row)}`);
    assert.deepEqual(messages.map((message) => [message.role, message.text]), [["person", "Say hello."], ["model", answer]]);
    assert.ok(phasesOf(entries).includes(`Installing ${harness.label} (first use)…`), `the run said it waited for the install: ${JSON.stringify(phasesOf(entries))}`);
  });

  test(`a ${harness.id} run claimed while ${harness.label}'s first-use install runs, which then fails, fails in the install's own words`, { timeout: 180_000, skip: harness === codex && noCodexHere }, async (t) => {
    const why = `Couldn't install ${harness.label} from npm: the registry answered 503`;
    const { row, install } = await claimedMidInstall(t, harness, { fails: why });
    assert.ok(install instanceof HarnessNotInstalled, "the install failed");
    assert.equal(row.state, "failed", `the run failed: ${JSON.stringify(row)}`);
    assert.ok(row.summary?.includes(why), `in the install's words: ${row.summary}`);
  });
}

test("a claude-agent run waiting for Claude Code's first-use install shows its Installing row on the person's timeline while the install is still held, not after it", { timeout: 180_000 }, async (t) => {
  const words = `Installing ${claude.label} (first use)…`;
  let seen;
  await claimedMidInstall(t, claude, {
    whileWaiting: async (server) => {
      // The install is held until this returns: the row is read from the store as GET /v2/runs/{id}/timeline reads it.
      seen = await until(async () => {
        const rows = await runTimeline(server, RUN, ctx);
        return rows.some((row) => row.kind === "phase" && row.summary === words) && rows;
      }, "the Installing row on the timeline while the install is held");
    },
  });
  assert.equal(seen.filter((row) => row.kind === "phase" && row.summary === words).length, 1, "one row, while it waited");
});

test("a person's stop of a claude-agent run waiting for Claude Code's first-use install ends it stopped at once; the install goes on", { timeout: 180_000 }, async (t) => {
  const { row, stillInstalling } = await claimedMidInstall(t, claude, { stop: true });
  assert.equal(row.state, "stopped", `the run stopped: ${JSON.stringify(row)}`);
  assert.ok(stillInstalling, "it ended while the install still ran: the stop ended the wait, never the install");
});
