// What a run's trace says of the agent that ran, and what the tracer says in the log. A trace names the agent as the
// person named it (gen_ai.agent.name) with its id (gen_ai.agent.id), who the run was started for on agentrun.caller (its
// launch's caller, run-caller.ts), the harness on agentrun.harness; the tracer says
// once, at the runner's start, that tracing is on and where spans go (the endpoint's origin alone), and a collector
// that keeps failing is one line, then at most one a minute with the count of the failures it did not say.
//
// The OpenTelemetry GenAI semantic conventions v0.1.0, pinned:
//   AGENT_SPANS  https://github.com/open-telemetry/semantic-conventions-genai/blob/d0e74ba6c48bcc4ded473b1828a8212f06b23753/docs/gen-ai/gen-ai-agent-spans.md#L213-L272
//                the invoke_agent span is named `invoke_agent {gen_ai.agent.name}`, else `invoke_agent`; the name is the
//                application's, never a framework default, and is not captured when there is none.
//   REGISTRY     https://github.com/open-telemetry/semantic-conventions-genai/blob/d0e74ba6c48bcc4ded473b1828a8212f06b23753/docs/registry/attributes/gen-ai.md#L11-L12
//                gen_ai.agent.id: the agent resource's unique and stable id; gen_ai.agent.name: its human-readable name.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { until } from "./runner-support.mjs";
import { agent, FAST_BEATS, follow, serve, whenFree, withEnv } from "./support.mjs";

const { flushTraces, genAiTracing, tracePosts } = await import("../dist/otel/tracer.js");
const { secretRedactor } = await import("../dist/runner/redact.js");
const { agentOfRun } = await import("../dist/otel/genai.js");

// An endpoint with a user, a password and a key parameter, all dummies: none of them may reach a log line.
// The user and password are joined apart (USERINFO), so the source holds no URL with a credential in it.
const USER = "walk-user";
const PASS = "dummy-otlp-pass-0000";
const KEY = "dummy-otlp-key-0000";
const USERINFO = [USER, PASS].join(":");
const CREDENTIALED = { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `https://${USERINFO}@collector.invalid:4318/v1/traces?region=us-east-1&api_key=${KEY}`, OTEL_EXPORTER_OTLP_HEADERS: "x-api-key=dummy-header-key-0000" };
// The endpoint a key may go to (keyBase: no user, password, query or fragment), its key in a header, where OTLP puts one.
const CLEAN = { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://collector.invalid:4318/v1/traces", OTEL_EXPORTER_OTLP_HEADERS: "x-api-key=dummy-header-key-0000" };
// A line shows the endpoint's origin alone: where spans go, and nothing of its user, password, path, query or fragment.
const SHOWN = "https://collector.invalid:4318";
// Endpoints that carry a credential where a line's credential cut looks and where it does not: a user and password, a
// token parameter, a key parameter beside a plain one, a key as a path segment, a parameter named like no credential,
// a fragment. Each dummy is joined apart, so the source holds no URL with a credential in it.
const dummy = (what) => ["dummy", what, "0000", "1111"].join("-");
const [TOKEN, API_KEY, PATH_KEY, HMAC, FRAGMENT] = [dummy("token"), dummy("api-key"), dummy("path-key"), dummy("hmac"), dummy("fragment")];
const query = (name, value) => [name, value].join("=");
// The rule of a URL a key goes to (keyBase) refuses every one but the path's, and tracing is off for it, in words that
// name the variable and the origin alone (the third column); the path's traces, its line the origin alone.
const PASSINFO = ["", PASS].join(":");
const USERPART = `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT takes no user or password, since the key goes to it: ${SHOWN}`;
const QUERYPART = `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT takes no query or fragment: ${SHOWN}`;
const ENDPOINTS = [
  ["a user and password", `https://${USERINFO}@collector.invalid:4318/v1/traces`, USERPART],
  ["a user", `https://${USER}@collector.invalid:4318/v1/traces`, USERPART],
  ["a password", `https://${PASSINFO}@collector.invalid:4318/v1/traces`, USERPART],
  ["a token parameter", `${SHOWN}/v1/traces?${query("token", TOKEN)}`, QUERYPART],
  ["a key parameter beside a plain one", `${SHOWN}/v1/traces?${query("api_key", API_KEY)}&region=us-east-1`, QUERYPART],
  ["a key as a path segment", `${SHOWN}/v1/traces/${PATH_KEY}`],
  ["a parameter named like no credential", `${SHOWN}/v1/traces?${query("hmac", HMAC)}`, QUERYPART],
  ["a fragment", `${SHOWN}/v1/traces#${FRAGMENT}`, QUERYPART],
];
// A GitHub token's shape, a dummy: a name of that shape is cut whatever the runner holds.
const TOKEN_SHAPED = `ghp_${"a1B2".repeat(9)}`;

const attributesOf = (span) => Object.fromEntries((span.attributes ?? []).map(({ key, value }) => [key, value.stringValue ?? value.intValue ?? value.boolValue ?? value.doubleValue]));
const credentialFree = (line) => ![USER, PASS, KEY, "dummy-header-key-0000"].some((value) => line.includes(value));
/** The person a backend names in a start's AgentRun-Caller header (run-caller.ts CALLER_NAME). */
const PERSON = "user:walk-person-1";

test("a traced run of a saved agent names it: gen_ai.agent.name is the agent's name, gen_ai.agent.id its id, the run's caller on agentrun.caller, the harness on agentrun.harness; and the runner's start says once that tracing is on, without the key its header carries", { timeout: 120_000 }, async (t) => {
  // A collector on loopback that takes OTLP/HTTP JSON: every span it was sent.
  const spans = [];
  const collector = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method === "POST") {
        try {
          for (const rs of JSON.parse(Buffer.concat(chunks).toString("utf8")).resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) spans.push(...(ss.spans ?? []));
        } catch {
          // Not JSON: no span of this test.
        }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => collector.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    collector.closeAllConnections();
    collector.close();
  });
  const port = collector.address().port;
  // The endpoint the rule of a URL a key goes to takes (keyBase): no user, password, query or fragment; the key in the
  // header OTLP sends it in.
  withEnv(t, { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${port}/v1/traces`, OTEL_EXPORTER_OTLP_HEADERS: `x-api-key=${KEY}` }, ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_HEADERS", "OTEL_SDK_DISABLED", "OTEL_TRACES_SAMPLER"]);
  // The tracer's lines go to the console's warnings: every one said from the server's start on.
  const said = [];
  const warn = console.warn;
  console.warn = (...args) => {
    said.push(args.join(" "));
    warn(...args);
  };
  t.after(() => (console.warn = warn));
  const server = await serve(t);
  const made = await whenFree(() => server.api("POST", "/agents", agent("agt-billing-7", { name: "billing-helper" })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const agentId = made.body.id ?? made.body.agent?.id ?? "agt-billing-7";
  assert.notEqual(agentId, "billing-helper", "the agent's id and its name differ, so each attribute is read apart");
  // Started by the server's token for a backend's person: the run's caller is `token:<its id>/user:walk-person-1`.
  const run = await whenFree(() => server.api("POST", `/agents/${agentId}/runs`, { input: { content: "Hello." } }, { "AgentRun-Caller": PERSON }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const caller = (await server.store.runs.launch(run.body.run_id)).body.caller;
  assert.match(caller ?? "", /^token:[^/]+\/user:walk-person-1$/, `the launch's caller: ${caller}`);
  const { last } = await follow(server.api, run.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed");
  await until(async () => (await server.store.runs.get(run.body.run_id)).runner === null, "the run's claim was released", 20_000);
  await flushTraces();
  const root = await until(() => spans.find((span) => attributesOf(span)["gen_ai.operation.name"] === "invoke_agent" && attributesOf(span)["agentrun.run.id"] === run.body.run_id), "the collector took the run's invoke_agent span", 20_000);
  const rootAttributes = attributesOf(root);
  assert.equal(rootAttributes["gen_ai.agent.name"], "billing-helper", `the agent's name as the person named it: ${JSON.stringify(rootAttributes)}`);
  assert.equal(rootAttributes["gen_ai.agent.id"], agentId, "the agent's id");
  assert.equal(rootAttributes["agentrun.harness"], "pi", "the harness on its own attribute");
  assert.equal(root.name, "invoke_agent billing-helper", "the span named by the agent (AGENT_SPANS)");
  const ofRun = spans.filter((span) => attributesOf(span)["agentrun.run.id"] === run.body.run_id);
  assert.ok(ofRun.length > 1, `the run's chat and tool spans too: ${ofRun.map((span) => span.name)}`);
  for (const span of ofRun) {
    assert.equal(attributesOf(span)["gen_ai.agent.name"], "billing-helper", `${span.name} names the agent`);
    assert.equal(attributesOf(span)["gen_ai.agent.id"], agentId, `${span.name} carries its id`);
    assert.equal(attributesOf(span)["agentrun.caller"], caller, `${span.name} names the run's caller`);
  }
  assert.ok(ofRun.some((span) => attributesOf(span)["gen_ai.operation.name"] === "chat"), `a chat span names it too: ${ofRun.map((span) => span.name)}`);
  // The runner's start said once that tracing is on, and where: the endpoint's origin alone.
  const on = said.filter((line) => line.startsWith("[otel] tracing is on"));
  assert.equal(on.length, 1, `one line at the start: ${JSON.stringify(said)}`);
  assert.equal(on[0], `[otel] tracing is on: spans export to http://127.0.0.1:${port}`, "it says where spans go, as the endpoint's origin");
  assert.ok(credentialFree(on[0]), `no credential of the endpoint: ${on[0]}`);
  assert.ok(said.every(credentialFree), `no line holds one: ${JSON.stringify(said)}`);
});

test("tracing on says so once, with the origin of the endpoint its spans go to; off (no endpoint, or the SDK disabled) says nothing", async () => {
  const lines = [];
  const tracing = await genAiTracing(CLEAN, { exporter: new InMemorySpanExporter(), log: (line) => lines.push(line) });
  assert.ok(tracing, "on");
  assert.deepEqual(lines, [`[otel] tracing is on: spans export to ${SHOWN}`]);
  const quiet = [];
  assert.equal(await genAiTracing({}, { exporter: new InMemorySpanExporter(), log: (line) => quiet.push(line) }), undefined);
  assert.equal(await genAiTracing({ ...CLEAN, OTEL_SDK_DISABLED: "true" }, { exporter: new InMemorySpanExporter(), log: (line) => quiet.push(line) }), undefined);
  assert.equal(await genAiTracing({ ...CREDENTIALED, OTEL_SDK_DISABLED: "true" }, { exporter: new InMemorySpanExporter(), log: (line) => quiet.push(line) }), undefined);
  assert.deepEqual(quiet, [], "off: no line at all");
});

test("an endpoint with a user, a password, a query or a fragment is refused as a URL a key goes to (keyBase): tracing is off for it, said once with the variable and the origin alone, and nothing is ever thrown", async () => {
  const lines = [];
  const tracing = await genAiTracing(CREDENTIALED, { exporter: new InMemorySpanExporter(), log: (line) => lines.push(line) });
  assert.equal(tracing, undefined, "off: no exporter, so nothing is ever sent to the endpoint");
  assert.deepEqual(lines, [`[otel] tracing is off: ${USERPART}`]);
  assert.ok(lines.every(credentialFree), `no line holds a credential: ${JSON.stringify(lines)}`);
});

test("a collector that keeps failing is one line with the endpoint and the time, then at most one a minute that counts the failures it did not say, never one a span", async () => {
  const lines = [];
  let clock = Date.UTC(2026, 10, 25, 7, 1, 31, 465);
  const failing = { export: (_spans, done) => done({ code: 1, error: new Error("503 Service Unavailable") }), shutdown: async () => {}, forceFlush: async () => {} };
  const tracing = await genAiTracing(CLEAN, { exporter: failing, log: (line) => lines.push(line), now: () => clock });
  // Each run's root span is its own export (the test's processor exports each span as it ends): 25 failures in a second.
  const runOnce = async (n) => {
    const trace = tracing.open({ startedAt: clock });
    trace.known({ runId: `run-${n}`, harness: "pi" });
    await trace.end();
  };
  for (let n = 0; n < 25; n++) {
    await runOnce(n);
    clock += 40;
  }
  const failed = () => lines.filter((line) => !line.startsWith("[otel] tracing is on"));
  assert.deepEqual(failed(), [`[otel] a trace export to ${SHOWN} failed at 2026-11-25T07:01:31.465Z; its spans were dropped: 503 Service Unavailable`], "the first failure, said at once, and none of the 24 after it within the minute");
  // A minute after that line, the next failure is said with the count of those not said, the current one among them.
  clock = Date.UTC(2026, 10, 25, 7, 2, 32, 0);
  await runOnce(25);
  assert.deepEqual(failed().slice(1), [`[otel] 25 more trace exports to ${SHOWN} failed since 2026-11-25T07:01:31.465Z, the last at 2026-11-25T07:02:32.000Z; their spans were dropped: 503 Service Unavailable`]);
  await runOnce(26);
  assert.equal(failed().length, 2, `one more failure inside the next minute is not said: ${JSON.stringify(lines)}`);
  assert.ok(lines.every(credentialFree), `no line holds a credential: ${JSON.stringify(lines)}`);
});

test("the startup line and a failed export's line show the endpoint's origin alone, and tracing off says why with the variable and the origin alone: never its user, password, path, query or fragment, wherever a credential sits in it", async (t) => {
  // Counts every export it is handed: an endpoint refused is handed none.
  let exports = 0;
  const failing = { export: (_spans, done) => (exports++, done({ code: 1, error: new Error("503 Service Unavailable") })), shutdown: async () => {}, forceFlush: async () => {} };
  const at = Date.UTC(2026, 10, 25, 7, 1, 31, 465);
  const linesOf = async (endpoint) => {
    const lines = [];
    exports = 0;
    const tracing = await genAiTracing({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint }, { exporter: failing, log: (line) => lines.push(line), now: () => at });
    if (tracing) {
      const trace = tracing.open({ startedAt: at });
      trace.known({ runId: "run-origin", harness: "pi" });
      await trace.end();
    }
    return { tracing, lines };
  };
  const hidden = [USER, PASS, TOKEN, API_KEY, PATH_KEY, HMAC, FRAGMENT, "/v1/traces", "region"];
  // Each endpoint its own subtest, so each says its own words.
  for (const [what, endpoint, refused] of ENDPOINTS) {
    await t.test(what, async () => {
      const { tracing, lines } = await linesOf(endpoint);
      if (refused) {
        assert.equal(tracing, undefined, `${what}: tracing is off, no exporter built on it`);
        assert.equal(exports, 0, `${what}: nothing is sent`);
        assert.deepEqual(lines, [`[otel] tracing is off: ${refused}`], `${what}: one line, why, with the variable and the origin alone`);
      } else {
        assert.deepEqual(lines, [
          `[otel] tracing is on: spans export to ${SHOWN}`,
          `[otel] a trace export to ${SHOWN} failed at 2026-11-25T07:01:31.465Z; its spans were dropped: 503 Service Unavailable`,
        ], `${what}: the origin alone`);
      }
      assert.ok(lines.every((line) => !hidden.some((value) => line.includes(value))), `${what}: no part of the endpoint past its origin: ${JSON.stringify(lines)}`);
    });
  }
  await t.test("a value that is not a URL is off, said as that alone, never as written", async () => {
    const { tracing, lines } = await linesOf(`not a URL ${TOKEN}`);
    assert.equal(tracing, undefined);
    assert.equal(exports, 0);
    assert.deepEqual(lines, ["[otel] tracing is off: OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is not a URL"]);
  });
  await t.test("the general endpoint is refused in its own name", async () => {
    const lines = [];
    assert.equal(await genAiTracing({ OTEL_EXPORTER_OTLP_ENDPOINT: `${SHOWN}#${FRAGMENT}` }, { exporter: failing, log: (line) => lines.push(line) }), undefined);
    assert.deepEqual(lines, [`[otel] tracing is off: OTEL_EXPORTER_OTLP_ENDPOINT takes no query or fragment: ${SHOWN}`]);
  });
});

test("a run's process's trace names the agent and the caller its runner knows, never ones the process posts, and a name of a credential's shape is cut", async () => {
  const exporter = new InMemorySpanExporter();
  const posts = tracePosts(await genAiTracing({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://otlp.invalid:4318" }, { exporter, log: () => {} }), "run-own", secretRedactor([]), { id: "agt-billing-7", name: "billing-helper" }, `token:host/${PERSON}`);
  posts.post("open", [Date.now()]);
  posts.post("known", [{ runId: "run-other", harness: "pi", agent: { id: "agt-other", name: "someone-else" }, caller: "token:host/user:someone-else" }]);
  posts.post("request", [0, "m", undefined]);
  posts.post("ended", [0, { input: 1, output: 1, usd: 0 }, { end: "answered", usd: 0 }]);
  posts.post("end", [undefined]);
  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 2, spans.map((span) => span.name).join());
  for (const span of spans) {
    assert.equal(span.attributes["gen_ai.agent.name"], "billing-helper", `${span.name}: the runner's agent`);
    assert.equal(span.attributes["gen_ai.agent.id"], "agt-billing-7");
    assert.equal(span.attributes["agentrun.caller"], `token:host/${PERSON}`, `${span.name}: the runner's caller`);
    assert.equal(span.attributes["agentrun.harness"], "pi");
  }
  assert.equal(spans.find((span) => span.attributes["gen_ai.operation.name"] === "invoke_agent").name, "invoke_agent billing-helper");

  // An agent named like a key: cut, on the span's name and its attribute, though the runner holds no value at all.
  const shaped = new InMemorySpanExporter();
  const cut = tracePosts(await genAiTracing({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://otlp.invalid:4318" }, { exporter: shaped, log: () => {} }), "run-shaped", secretRedactor([]), { id: "agt-shaped", name: TOKEN_SHAPED });
  cut.post("open", [Date.now()]);
  cut.post("known", [{ runId: "run-shaped", harness: "pi", caller: "token:host/user:posted" }]);
  cut.post("end", [undefined]);
  const [root] = shaped.getFinishedSpans();
  assert.equal(Object.hasOwn(root.attributes, "agentrun.caller"), false, "a runner that read no caller names none, whatever the process posts");
  assert.equal(root.attributes["gen_ai.agent.id"], "agt-shaped");
  assert.equal(root.attributes["gen_ai.agent.name"], "[redacted]");
  assert.ok(![root.name, ...Object.values(root.attributes)].some((value) => String(value).includes(TOKEN_SHAPED)), `the shape is on no span: ${root.name}`);
});

test("a run in its own process carries the caller its runner read from the launch on every span: its invoke_agent and each chat span", { timeout: 120_000 }, async (t) => {
  const exporter = new InMemorySpanExporter();
  const server = await serve(t, { childRuns: { tracing: genAiTracing({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://otlp.invalid:4318" }, { exporter, log: () => {} }) } });
  const made = await whenFree(() => server.api("POST", "/agents", agent("agt-own-process", { name: "own-process-helper" })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await whenFree(() => server.api("POST", "/agents/agt-own-process/runs", { input: { content: "Hello." } }, { "AgentRun-Caller": PERSON }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const caller = (await server.store.runs.launch(run.body.run_id)).body.caller;
  assert.match(caller ?? "", /^token:[^/]+\/user:walk-person-1$/, `the launch's caller: ${caller}`);
  const { last } = await follow(server.api, run.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed");
  await until(async () => (await server.store.runs.get(run.body.run_id)).runner === null, "the run's claim was released", 20_000);
  await until(() => exporter.getFinishedSpans().some((span) => span.attributes["gen_ai.operation.name"] === "invoke_agent" && span.attributes["agentrun.run.id"] === run.body.run_id), "the run's invoke_agent span ended", 20_000);
  const ofRun = exporter.getFinishedSpans().filter((span) => span.attributes["agentrun.run.id"] === run.body.run_id);
  const operations = new Set(ofRun.map((span) => span.attributes["gen_ai.operation.name"]));
  assert.ok(operations.has("invoke_agent") && operations.has("chat"), `its run's span and its model requests: ${ofRun.map((span) => span.name)}`);
  for (const span of ofRun) assert.equal(span.attributes["agentrun.caller"], caller, `${span.name} names the run's caller`);
});

test("a trace with no agent known names none: no gen_ai.agent.name (never the harness), no gen_ai.agent.id, the span `invoke_agent` alone", async () => {
  const exporter = new InMemorySpanExporter();
  const tracing = await genAiTracing({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://otlp.invalid:4318" }, { exporter, log: () => {} });
  const trace = tracing.open({ startedAt: Date.now() });
  trace.known({ runId: "run-1", harness: "pi" });
  await trace.end();
  const [root] = exporter.getFinishedSpans();
  assert.equal(Object.hasOwn(root.attributes, "agentrun.caller"), false, "no caller known, none named");
  assert.equal(root.name, "invoke_agent");
  assert.equal(root.attributes["gen_ai.agent.name"], undefined, "a framework default is no agent's name (AGENT_SPANS)");
  assert.equal(root.attributes["gen_ai.agent.id"], undefined);
  assert.equal(root.attributes["agentrun.harness"], "pi");
});

test("a trace's agent read that fails is the agent's id alone, never a thrown run", async () => {
  const unreadable = { get: async () => { throw new Error("the store can't be read (a test's fault)"); } };
  assert.deepEqual(await agentOfRun(unreadable, "agt-unread-3"), { id: "agt-unread-3" });
  assert.deepEqual(await agentOfRun({ get: async () => ({ name: "billing-helper" }) }, "agt-billing-7"), { id: "agt-billing-7", name: "billing-helper" });
  assert.deepEqual(await agentOfRun({ get: async () => undefined }, "agt-gone-1"), { id: "agt-gone-1" });
});

test("where runs have users of their own and tracing is on, a run whose agent the runner can't read still runs and gives its slot back: its trace carries the agent's id alone, and the next run, started once the first reads completed, waits for the runner's one slot and claims it, never refused", { timeout: 180_000 }, async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runas-agent-read-"));
  // The image's helper, stood in for: `run` becomes the run's process as this user, the rest succeed. Its second reap,
  // the first run's slot's at that run's end, waits for `go`: the first run reads completed (its process wrote its end)
  // while the claim's cleanup still holds its slot, for as long as the test keeps `go` away. A test that fails before it
  // writes `go` writes it first thing in its teardown, so no reap waits on into the runner's close.
  const helper = join(dir, "agentrun-runas");
  const go = join(dir, "go");
  t.after(() => writeFileSync(go, ""));
  writeFileSync(helper, `#!/bin/sh\nd="$(dirname "$0")"\ncase "$1" in\nrun) shift 2; while [ "$1" != -- ]; do shift; done; shift; exec "$@" ;;\nreap) echo reap >> "$d/reaps"; if [ "$(wc -l < "$d/reaps")" -eq 2 ]; then while [ ! -e "$d/go" ]; do sleep 0.05; done; fi ;;\nesac\nexit 0\n`);
  chmodSync(helper, 0o755);
  const exporter = new InMemorySpanExporter();
  const unread = "agt-unread-3";
  let faults = 0;
  const lines = [];
  // The runner's store fails every read of the one agent's row (support.mjs failAgentsGet); the server's reads it.
  const server = await serve(t, {
    failAgentsGet: (id) => id === unread && ++faults > 0,
    runnerTiming: FAST_BEATS,
    childRuns: { isolation: { kind: "uid", helper, first: 0, slots: 1 }, log: (line) => void lines.push(line), tracing: genAiTracing({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://otlp.invalid:4318" }, { exporter, log: () => {} }) },
  });
  // After hooks run in the order they were added: `go`, then the server's stop (its runner's reaps), then the folder, so
  // a waiting reap always finds `go` before its folder goes.
  t.after(() => rm(dir, { recursive: true, force: true }));
  const start = async (id, name) => {
    const made = await whenFree(() => server.api("POST", "/agents", agent(id, { name })));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const run = await whenFree(() => server.api("POST", `/agents/${id}/runs`, { input: { content: "Hello." } }));
    assert.equal(run.status, 202, JSON.stringify(run.body));
    return run.body.run_id;
  };
  const ended = (runId, deadlineMs) => follow(server.api, runId, ["completed", "failed"], { deadlineMs }).then(({ last }) => last.status, (error) => `never ended: ${error.message}`);
  const why = async (runId) => JSON.stringify((await server.api("GET", `/runs/${runId}`)).body.error ?? null);
  const first = await start(unread, "unread-helper");
  const firstEnd = await ended(first, 60_000);
  // A second run as soon as the first reads completed, its slot still held (the reap waits for `go`). The runner holds no
  // more runs than its slots, so past three more of its beats (polls, each of which would claim the second had it a free
  // slot) the second still waits: never claimed onto a held slot and refused for it.
  const second = await start("agt-read-4", "read-helper");
  const seen = server.runnerBeats();
  await until(() => server.runnerBeats() >= seen + 3, "three more runner beats", 30_000);
  const waiting = (await server.api("GET", `/runs/${second}`)).body;
  assert.equal(waiting.status, "queued", `the second waits while the first's slot is given back; its error ${JSON.stringify(waiting.error ?? null)}; the first ${firstEnd}, its error ${await why(first)}\n${lines.join("\n")}`);
  // The first's slot given back: the second claims it.
  writeFileSync(go, "");
  const secondEnd = await ended(second, 45_000);
  assert.deepEqual({ first: firstEnd, second: secondEnd }, { first: "completed", second: "completed" }, `the first's error ${await why(first)}; the second's ${await why(second)}\n${lines.join("\n")}`);
  assert.ok(faults > 0, "the runner's read of the agent failed");
  await flushTraces();
  const rootOf = (runId) => until(() => exporter.getFinishedSpans().find((span) => span.attributes["gen_ai.operation.name"] === "invoke_agent" && span.attributes["agentrun.run.id"] === runId), `the invoke_agent span of ${runId}`, 20_000);
  const unreadRoot = await rootOf(first);
  assert.equal(unreadRoot.attributes["gen_ai.agent.id"], unread, "the agent's id, which the run's row holds");
  assert.equal(unreadRoot.attributes["gen_ai.agent.name"], undefined, "no name: the agent's row could not be read");
  assert.equal(unreadRoot.name, "invoke_agent");
  const readRoot = await rootOf(second);
  assert.equal(readRoot.attributes["gen_ai.agent.name"], "read-helper", "the next run's agent is named");
});
