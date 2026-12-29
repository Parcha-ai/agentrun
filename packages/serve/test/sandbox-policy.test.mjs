import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { recordedClient } from "../dist/computer-calls.js";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { computerObservation, denial, runnerPolicy, sandboxReporter } from "../dist/sandbox-policy.js";
import { runTimeline } from "../dist/store-reads/journal.js";
import { sandboxEvent } from "../dist/timeline/sandbox.js";
import { keepPresence } from "../dist/runner/presence.js";
import { queued, storeOn } from "./store-helpers.mjs";
import { serve } from "./support.mjs";

test("capabilities require current process marks, ignore refused runners and expose no runner identity", async t => {
  const { api, store } = await serve(t, { runner: false, runnerApart: true });
  const read = async () => (await api("GET", "/capabilities")).body.sandbox;
  assert.deepEqual(await read(), { reporting: false, evidence: "no_claimants" });
  const presence = keepPresence(store.runners, "private-runner", null, { settings: store.settings, isolation: "uid", env: {} });
  t.after(() => presence.close());
  await presence.relay(null);
  const caps = await read();
  assert.ok(Number.isFinite(Date.parse(caps.expires_at)));
  assert.deepEqual(caps, { reporting: true, policy_version: "sandbox/1", evidence: "runner_presence",
    expires_at: caps.expires_at, user: "separate", script_jail: "off" });
  await store.runners.put({ runner: "old", incarnation: "unmarked", refused: null, slots: 1, version: null });
  assert.equal((await read()).reporting, false);
  assert.equal((await read()).user, "unknown");
  await store.runners.put({ runner: "old", incarnation: "unmarked", refused: "offline", slots: 1, version: null });
  assert.equal((await read()).reporting, true);
  await presence.close();
  assert.deepEqual(await store.settings.all({ prefix: "runner.sandbox." }), []);
});

test("a flood coalesces by reason and phase and leaves room for an unknown outcome", () => {
  let at = 0;
  const events = [];
  const report = sandboxReporter((summary, event) => events.push(event), () => at);
  for (let second = 0; second < 100; second++) {
    at = second * 1000;
    for (let i = 0; i < 10; i++) report(denial("gate_denied"));
    if (second === 4) assert.equal(events.length, 1);
  }
  assert.equal(events.length, 12);
  report(denial("gate_denied", true));
  assert.equal(events.length, 13);
  assert.equal(events.at(-1).next, "reconcile");
  assert.equal(new Set(events.map(event => event.operation_id)).size, events.length);
  for (const event of events) assert.deepEqual(sandboxEvent(event), event);
});

test("a computer can still receive command grants without a run-folder shell", () => {
  assert.equal(runnerPolicy("process", "none", undefined, true, { granted: true, computer: { card: { groups: ["exec"] } } }).command_credentials, "configured");
  assert.equal(runnerPolicy("process", "none", "read-only", true).command_credentials, "withheld");
  assert.equal(runnerPolicy("process", "none", undefined, false).command_credentials, "unset");
});

test("only host decisions can assert non-dispatch, never a provider code or arbitrary returned text", () => {
  for (const code of ["denied", "refused", "timeout", "unreachable", "gone", "unfinished"]) {
    const event = computerObservation(code, "exec.run");
    assert.equal(event.evidence, "observation");
    assert.equal(event.dispatch, "unknown");
    assert.equal(event.next, "reconcile");
  }
  assert.equal(computerObservation("denied at https://private.invalid/?key=test", "exec.run"), undefined);
  const launch = runnerPolicy("process", "local", "private policy", true);
  assert.equal(launch.user, "shared");
  assert.equal(launch.serverless_network, "deny_requested");
  assert.equal(launch.command_credentials, "withheld");
  assert.equal(launch.bash_policy, "unknown");
  const event = { ...launch, policy_version: "sandbox/1" };
  assert.deepEqual(sandboxEvent(event), event);
  assert.equal(sandboxEvent({ ...event, command: "private" }), undefined);
  assert.equal(sandboxEvent({ ...event, evidence: "private" }), undefined);
});

test("credential evidence distinguishes withheld grants from absent grants and checks computer execution", () => {
  const access = (enabled, groups, offered, granted) => runnerPolicy("uid", "none", undefined, offered,
    { granted, computer: { exec: enabled, card: { groups } } }).command_credentials;
  assert.equal(access(false, ["exec"], true, true), "withheld");
  assert.equal(access(undefined, ["display"], true, true), "withheld");
  assert.equal(access(undefined, ["exec"], false, true), "withheld");
  assert.equal(access(undefined, ["processes"], true, true), "configured");
  assert.equal(access(undefined, ["exec"], false, false), "unset");
  assert.equal(runnerPolicy("uid", "local", undefined, false, { granted: true }).command_credentials, "withheld");
  assert.equal(runnerPolicy("uid", "local", undefined, true, { granted: true }).command_credentials, "configured");
});

test("a mounted computer permits image reads beyond the folder even without shell execution", () => {
  const event = runnerPolicy("uid", "none", undefined, false, { granted: false, computerImages: true });
  assert.equal(event.filesystem, "run_folder_and_computer_images");
  assert.equal(runnerPolicy("uid", "local", undefined, false).filesystem, "run_folder");
  assert.deepEqual(sandboxEvent({ ...event, policy_version: "sandbox/1" }), { ...event, policy_version: "sandbox/1" });
});

test("imported evidence cannot upgrade a specification or an uncertain outcome", () => {
  const spec = { surface: "computer", phase: "claim", provider: "test", layer: "computer", evidence: "spec",
    managed_by: "server", requested: "allow", selected: "allow", enforced: "unknown", expires_at: null };
  const read = event => sandboxEvent({ ...event, policy_version: "sandbox/1" });
  assert.ok(read(spec));
  assert.equal(read({ ...spec, enforced: "open" }), undefined);
  assert.equal(read({ ...spec, evidence: "provider_readback" }), undefined);
  for (const event of [computerObservation("timeout", "exec.run"), denial("approval_denied", true)]) {
    assert.ok(read(event));
    assert.equal(read({ ...event, dispatch: "not_sent", next: "request_scoped_access" }), undefined);
    assert.equal(read({ ...event, next: "request_scoped_access" }), undefined);
  }
  assert.equal(read({ ...denial("gate_denied"), layer: "computer" }), undefined);
  assert.equal(read({ ...denial("gate_denied"), reason: "outcome_unknown" }), undefined);
  assert.equal(read({ ...runnerPolicy("uid", "local", undefined, false), surface: "computer" }), undefined);
});

const READ_ONLY_METHODS = [
  "apps.list",
  "files.list",
  "files.read",
  "files.stat",
  "hello",
  "ping",
  "process.list",
  "process.read",
  "process.wait",
  "screen.read",
  "screen.shot",
  "ui.observe",
];

const UNKNOWN_OUTCOME_CODES = ["timeout", "unreachable", "gone", "unfinished"];

test("unknown-outcome computer calls that only read emit no uncertain warning", () => {
  for (const method of READ_ONLY_METHODS) {
    for (const code of UNKNOWN_OUTCOME_CODES) {
      assert.equal(computerObservation(code, method), undefined, `${method} with ${code}`);
    }
  }
});

test("mutating and unknown methods still warn on unknown outcomes, and refused reads still warn", () => {
  for (const method of ["process.start", "exec.run", "files.write", "input.actions", "unknown.method", undefined]) {
    for (const code of UNKNOWN_OUTCOME_CODES) {
      const event = computerObservation(code, method);
      assert.ok(event, `${String(method)} with ${code}`);
      assert.equal(event.evidence, "observation");
      assert.equal(event.reason, "outcome_unknown");
      assert.equal(event.dispatch, "unknown");
      assert.equal(event.next, "reconcile");
    }
  }
  for (const method of READ_ONLY_METHODS) {
    for (const code of ["denied", "refused"]) {
      const event = computerObservation(code, method);
      assert.ok(event, `${method} with ${code}`);
      assert.equal(event.evidence, "observation");
      assert.equal(event.reason, "reported_denial");
      assert.equal(event.dispatch, "unknown");
      assert.equal(event.next, "reconcile");
    }
  }
});

test("a tool call ending with an open process.list and answered process.start leaves no timeline warning and keeps unfinished in the record", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "owner", { leaseMs: 60_000 });

  let finishList;
  const openList = new Promise((resolve) => { finishList = resolve; });
  t.after(() => finishList({ ok: true, value: { processes: [], truncated: false, next: 0 } }));

  const recorded = recordedClient({
    call: async (method) => {
      if (method === "process.start") return { ok: true, value: { id: "p1", pid: 42 } };
      if (method === "process.list") return await openList;
      return { ok: false, error: { kind: "unsupported", message: "unexpected" } };
    },
    close() {},
  });

  const tool = {
    name: "bg_start",
    description: "Start a background command",
    inputSchema: { type: "object" },
    replay: "never",
    call: async () => {
      await recorded.call("process.start", { argv: ["sleep", "1"] });
      void recorded.call("process.list", {});
      return { text: "started" };
    },
  };

  const adapter = {
    id: "cli",
    check: () => [],
    async open(spec, io) {
      let turn;
      return {
        state: "new",
        async send() {
          turn = (async () => {
            const call = { callId: "call-1", tool: tool.name, args: {} };
            await io.gate(call);
            io.onEvent({ type: "tool_start", name: call.tool, callId: call.callId, args: {} });
            await spec.tools.find((item) => item.name === tool.name).call({}, { callId: call.callId, signal: io.signal });
            io.onEvent({ type: "tool_end", callId: call.callId, name: call.tool, isError: false, result: "started" });
            io.onEvent({ type: "text", delta: "Started." });
            io.onEvent({ type: "turn_end", status: "completed" });
            return { status: "completed" };
          })();
        },
        turnEnd: () => turn,
        async recover() {},
        async settleOpenTurn() {},
        async interrupt() {},
        async close() {},
      };
    },
  };

  const make = createAdapterLoop(() => ({
    adapter,
    record: "loop",
    input: "Start a command.",
    gate: () => "allow",
    session: { key: "root", label: "root", system: [], tools: [tool], context: "fresh" },
    runCap: { capUsd: () => undefined, modelOf() {} },
  }), { restartLimit: 0, tracing: Promise.resolve(undefined) });

  const loop = make({
    journal: () => store.journal(claim),
    signal: new AbortController().signal,
    delivered: Promise.resolve(),
    flush: () => store.flush(),
    redact: heldRedactor((s) => s),
  });

  const end = await loop.start(claim);
  assert.equal(end.state, "ended");

  const rows = await runTimeline(store, "run-1", ctx);
  const warnings = rows.filter((row) => row.sandbox?.evidence === "observation" || /Computer call outcome uncertain/.test(row.summary ?? ""));
  assert.deepEqual(warnings, [], `expected no uncertain warning on timeline, got: ${JSON.stringify(warnings)}`);

  const result = rows.find((row) => row.kind === "tool_result" && row.computer_calls);
  assert.ok(result, `expected tool_result row with computer_calls: ${JSON.stringify(rows.map((r) => r.kind))}`);
  assert.deepEqual(
    result.computer_calls.map(({ ms, started_at, ...rest }) => (assert.equal(typeof ms, "number"), assert.ok(Date.parse(started_at) > 0), rest)),
    [
      { method: "process.start", ok: true },
      { method: "process.list", ok: false, code: "unfinished" },
    ],
  );
});
