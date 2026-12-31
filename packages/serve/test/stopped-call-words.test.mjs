// A person's stop or cancel while a command runs: the call's stored result says "Stopped before it finished.", never the
// runner's inner words for its loop (runner/loop.ts Interrupted). Each harness on the adapter contract that takes the
// host's bash, through the runner, the command a real process behind a fake computer. The call's row is marked `stopped`,
// so a reader tells it from one a runner's shutdown cut.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { acpSpec, closeOpenSessions as closeAcp } from "./conformance-acp.mjs";
import { claudeAgentSpec, closeOpenSessions as closeClaude } from "./conformance-claude-agent.mjs";
import { codexSpec, closeOpenSessions as closeCodex } from "./conformance-codex.mjs";
import { closeOpenSessions as closePi, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { localWorkspace, runTools } = await import("../dist/workspace/index.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");

const dirs = [];
after(async () => {
  for (const close of [closeAcp, closeClaude, closeCodex, closePi]) await close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const PLAIN = "Stopped before it finished.";
const HARNESSES = {
  acp: (setup) => acpSpec(setup, { load: true, http: true, style: "goose", askMcp: true }),
  "claude-agent": (setup) => claudeAgentSpec(setup),
  codex: (setup) => codexSpec(setup),
  pi: (setup) => piAdapterSpec(setup),
};

/** A run of `harness` whose first call is `call`, begun: `tools` gives its session's host tools from the run's folder.
 *  `then` are the calls its model makes after it. With `held`, clients are attached to the session, `interrupt` their
 *  stop of its turn. */
async function running(t, harness, call, tools, { then = [], held = false, secrets = [] } = {}) {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "stopped-call-words-"));
  dirs.push(root);
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const session = await tools(root);
  const suite = { [call.call]: { name: call.call, replaySafe: false, ask: false, run: async () => "" } };
  const made = HARNESSES[harness]({ script: [call, ...then, { say: "done" }], tools: suite, hooks: { beforeIntent: async () => {}, beforeResult: async () => {} } });
  let attachedTo;
  let holds = 0;
  const spec = async (claim, run) => {
    if (secrets.length) run.redact.hold(secrets);
    const own = await made(claim, run);
    const open = async (...given) => (attachedTo = await own.adapter.open(...given));
    return {
      ...own,
      session: { ...own.session, tools: session.tools },
      ...(held ? { adapter: { ...own.adapter, open }, attached: { held: () => true, used: () => void (holds += 1) } } : {}),
    };
  };
  const start = (name) => {
    const runner = startRunner({ store: opened.runners[0], createLoop: createAdapterLoop(spec), name, ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 });
    t.after(() => runner.close().catch(() => {}));
    return runner;
  };
  const runner = start("runner-a");
  await until(() => session.began(root), "the call at work", 30_000);
  const rows = async () => (await runTimeline(opened.server, "run-1", ctx)).filter((row) => row.kind === "tool_result");
  const results = async () => (await rows()).map((row) => row.tool_result_preview);
  /** A next runner's claim of the run, to its end. */
  const goOn = async () => {
    start("runner-b");
    await until(async () => (await opened.server.runs.get("run-1")).state === "ended", "the run ended", 30_000);
    return rows();
  };
  const stop = async (kind) => {
    await sendCommand(opened.server, "run-1", { kind });
    await until(async () => (await opened.server.runs.get("run-1")).state === "stopped", "the run stopped", 30_000);
    return results();
  };
  /** A client's stop of the turn under way, resolved once the run holds for its clients. */
  const interrupt = async () => {
    await attachedTo.interrupt();
    await until(() => holds === 1, "the run holds for its clients", 30_000);
  };
  const steer = (text) => sendCommand(opened.server, "run-1", { kind: "steer", body: { text } });
  const outcome = async () => (await opened.server.runs.get("run-1")).outcome;
  const whole = async () => (await runTimeline(opened.server, "run-1", ctx, { calls: { result: 120_000 } })).find((row) => row.kind === "tool_result").tool_result_text;
  return { runner, start, stop, outcome, whole, results, rows, goOn, interrupt, steer, began: (file) => existsSync(join(root, file)) };
}

/** The run's own bash, on a sandbox whose processes are this machine's. */
const bash = async (root) => {
  const computer = realProcesses(fakeComputer(root), root);
  const made = await runTools(localWorkspace(root), { kind: "sandbox", computer, check: { readBackOf } }, { mode: 1, context: ctx, signal: new AbortController().signal });
  return { tools: made.hostTools(["bash"]), began: () => existsSync(join(root, "began")) };
};
const machineBash = async (root) => {
  const machine = { folder: "/work/repo", files: "/work/files" };
  const files = join(root, "files");
  mkdirSync(files);
  const computer = realProcesses(fakeComputer(undefined, { folders: { [machine.folder]: root, [machine.files]: files } }));
  const made = await runTools(localWorkspace(root), { kind: "sandbox", computer, machine }, { mode: 1, context: ctx });
  return { tools: made.hostTools(["bash"]), began: () => existsSync(join(root, "began")) };
};
const waiting = (command) => ({ call: "bash", args: { command: `${command}touch began; sleep 30` } });
const COMMAND = { call: "bash", args: { command: "echo out-before; touch began; sleep 30" } };

/** A tool that printed, then failed in the words of its stop, as a host tool answers one (host-tools.ts hostToolOf). */
const printed = async (root) => ({
  began: () => existsSync(join(root, "began")),
  tools: [{
    name: "bash", description: "d", inputSchema: { type: "object" }, replay: "never",
    call: async (_args, { signal }) => {
      writeFileSync(join(root, "began"), "");
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return { text: `out-before\n\n${signal.reason.message}`, isError: true };
    },
  }],
});

for (const harness of ["acp", "claude-agent", "codex"]) {
  for (const [binding, tools] of [["workspace", bash], ["machine", machineBash]]) {
    for (const kind of ["stop", "cancel"]) {
      test(`${harness}: ${binding} bash keeps two lines before a ${kind}`, { timeout: 90_000 }, async (t) => {
        const run = await running(t, harness, waiting("echo first; echo second; "), tools);
        assert.deepEqual(await run.stop(kind), [`first\nsecond\n\n${PLAIN}`]);
        assert.deepEqual(marks(await run.rows()), [["bash", "failed", true, true]]);
      });
    }
  }

  test(`${harness}: silent bash keeps just the stop sentence`, async (t) => {
    const run = await running(t, harness, waiting(""), bash);
    assert.deepEqual(await run.stop("stop"), [PLAIN]);
  });

  test(`${harness}: stopped bash keeps the last 2000 lines and the omission notice`, async (t) => {
    const run = await running(t, harness, waiting("seq 1 2001; printf end; "), bash);
    await run.stop("stop");
    const lines = Array.from({ length: 1999 }, (_, i) => i + 3).join("\n");
    assert.equal(await run.whole(), `[earlier output omitted]\n${lines}\nend\n\n${PLAIN}`);
  });

  test(`${harness}: stopped bash covers a held value in its output`, async (t) => {
    const run = await running(t, harness, waiting("printf 'before %s%s' sample- hidden; "), bash, { secrets: ["sample-hidden"] });
    assert.deepEqual(await run.stop("stop"), [`before [redacted]\n\n${PLAIN}`]);
  });

  test(`${harness}: stopped bash keeps a value the run holds covered at the end of its output`, async (t) => {
    const run = await running(t, harness, waiting("printf 'before meadowlark'; "), bash, { secrets: ["meadowlark in spring"] });
    assert.deepEqual(await run.stop("stop"), [`before [redacted]\n\n${PLAIN}`]);
  });

  test(`${harness}: cancelling bash keeps its output and ends the run as cancelled`, async (t) => {
    const run = await running(t, harness, COMMAND, bash);
    const result = await run.stop("cancel");
    assert.equal(await run.outcome(), "cancelled");
    assert.deepEqual(result, [`out-before\n\n${PLAIN}`]);
  });

  test(`${harness}: what a call had printed before the stop stays, the sentence after it`, { timeout: 90_000 }, async (t) => {
    const run = await running(t, harness, COMMAND, printed);
    assert.deepEqual(await run.stop("stop"), [`out-before\n\n${PLAIN}`]);
  });

  test(`${harness}: a command a script runs, cut by a stop, stores the same words`, { timeout: 90_000 }, async (t) => {
    const script = { call: "codemode", args: { script: "text(await tools.bash({ command: 'touch began; sleep 30' }))" } };
    const run = await running(t, harness, script, bash);
    assert.equal((await run.stop("stop"))[0], PLAIN);
  });

  test(`${harness}: a runner's shutdown in a command stores no result: the call is the next runner's`, { timeout: 90_000 }, async (t) => {
    const run = await running(t, harness, COMMAND, bash);
    await run.runner.close();
    assert.deepEqual(await run.results(), []);
  });
}

const marks = (rows) => rows.map((row) => [row.tool_name, row.tool_status, row.interrupted, row.stopped]);
const SCRIPT = { call: "codemode", args: { script: "text(await tools.bash({ command: 'touch began; sleep 30' }))" } };

for (const harness of ["acp", "claude-agent", "codex", "pi"]) {
  test(`${harness}: a stop or a cancel marks the calls it cut stopped`, { timeout: 90_000 }, async (t) => {
    for (const [kind, call] of [["stop", COMMAND], ["cancel", COMMAND], ["stop", SCRIPT]]) {
      const run = await running(t, harness, call, bash);
      await run.stop(kind);
      const cut = marks(await run.rows());
      assert.ok(cut.length > 0);
      assert.deepEqual(cut, cut.map(([tool]) => [tool, "failed", true, true]), `${kind} ${call.call}`);
    }
  });

  test(`${harness}: a call a runner's shutdown cut is never marked stopped`, { timeout: 90_000 }, async (t) => {
    const run = await running(t, harness, COMMAND, bash);
    await run.runner.close();
    assert.deepEqual(marks(await run.goOn()), [["bash", "failed", true, undefined]]);
  });
}

// pi's rows take their mark from the run's end that says a stop ended it: only the calls cut in the stretch of work that
// end closes, never one cut before the model was asked again.
const AGAIN = { call: "bash", args: { command: "touch again; sleep 30" } };

test("pi: a call a shutdown cut reads interrupted and a later call a person's stop cut reads stopped", { timeout: 90_000 }, async (t) => {
  const run = await running(t, "pi", COMMAND, bash, { then: [AGAIN] });
  await run.runner.close();
  run.start("runner-b");
  await until(() => run.began("again"), "the second call at work", 30_000);
  await run.stop("stop");
  assert.deepEqual(marks(await run.rows()), [["bash", "failed", true, undefined], ["bash", "failed", true, true]]);
});

test("pi: a call a client's interrupt cut is not marked by a later stop of the run", { timeout: 90_000 }, async (t) => {
  const run = await running(t, "pi", COMMAND, bash, { then: [AGAIN], held: true });
  await run.interrupt();
  await run.steer("Go on.");
  await until(() => run.began("again"), "the second call at work", 30_000);
  await run.stop("stop");
  assert.deepEqual(marks(await run.rows()), [["bash", "failed", true, undefined], ["bash", "failed", true, true]]);
});

test("pi: a stop while a bash command runs keeps the output and pi's own words, never the loop's", { timeout: 90_000 }, async (t) => {
  const run = await running(t, "pi", COMMAND, bash);
  assert.deepEqual(await run.stop("stop"), ["out-before\n\nTool bash was aborted"]);
});
