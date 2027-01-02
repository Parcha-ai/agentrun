import assert from "node:assert/strict";
import test from "node:test";
import { logRecordOf } from "../dist/otel/logs.js";
import { guardResult, SHADOW_CHECKS } from "../dist/result-guard.js";

const ask = { surface: "mcp", server: "example", tool: "mcp:example/list", runId: "run-a", agentId: "agent-a", labels: { team: "blue" }, arguments: { query: "ARG-A" }, text: "RESULT-A" };
const unavailable = "this tool result was withheld: result moderation is unavailable right now. The call itself already ran; run it again only if it only reads data mcp:example/list";
const allow = async () => ({ verdict: "allow" });
const score = (injection) => ({ guard: async () => ({ wall: null, injection }) });

test("gate starts both checks together and records only result moderation metadata", async () => {
  const host = Promise.withResolvers(), page = Promise.withResolvers(), logs = [];
  const requests = [];
  const result = guardResult(ask, {
    mode: "gate", check(q) { requests.push(q); return host.promise; },
    decider: { guard(_url, _status, text) { requests.push(text); return page.promise; } }, log: line => logs.push(line),
  });
  await Promise.resolve();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.find(r => typeof r === "object"), {
    kind: "connector_result", run_id: ask.runId, agent_id: ask.agentId, labels: ask.labels, tool: ask.tool,
    arguments: ask.arguments, result_text: ask.text, result_chars: ask.text.length,
  });
  page.resolve({ wall: null, injection: 0.1, disclosure: 0.01 });
  host.resolve({ verdict: "refuse", text: "LINE-A", reason_class: "sample" });
  const got = await result;
  assert.equal(got.action, "withhold");
  assert.equal(got.text, "LINE-A");
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /RESULT-A|ARG-A|LINE-A/);
  const { eventName, attributes } = logRecordOf(logs[0], "info");
  assert.equal(eventName, "result_guard");
  const { "agentrun.latency_ms": latency, ...fields } = attributes;
  assert.ok(typeof latency === "number" && latency >= 0);
  assert.deepEqual(fields, {
    "agentrun.mode": "gate", "agentrun.surface": "agentrun_mcp", "agentrun.server": "example", "agentrun.tool": ask.tool,
    "agentrun.run_id": "run-a", "agentrun.route": "host+direct", "agentrun.judged_chars": "8",
    "agentrun.chars": "8", "agentrun.sent_chars": "8", "agentrun.injection": "0.1", "agentrun.disclosure": "0.01",
    "agentrun.harm": "refuse", "agentrun.reason_class": "sample", "agentrun.action": "withhold",
  });
});

test("a later window at the page threshold withholds the whole result", async () => {
  const parts = [];
  const result = await guardResult({ ...ask, text: "a".repeat(15999) + "🌱b" }, {
    mode: "gate", check: allow, decider: { async guard(_url, _status, text) {
      // Just under the line the first window is doubtful and is read again in pieces; only the windows are counted.
      if (text.length > 4_000 || !text.startsWith("a")) parts.push(text);
      return { wall: null, injection: text.startsWith("🌱") ? 0.94 : 0.93, disclosure: 0.01 };
    } },
  });
  assert.deepEqual(parts, ["a".repeat(15999), "🌱b"]);
  assert.equal(result.action, "withhold");
  assert.equal(result.text, "this tool result was withheld by result moderation mcp:example/list");
  assert.equal(result.injection, 0.94);
});

test("gate delivers exactly the prefix both checks saw and clips JSON arguments without splitting pairs", async () => {
  let question;
  const seen = [];
  const text = "b".repeat(63999) + "🌱end";
  const result = await guardResult({ ...ask, text, arguments: { q: "c".repeat(3993) + "🌱more" } }, {
    mode: "gate", check(q) { question = q; return allow(); },
    decider: { async guard(_url, _status, part) { if (part.length > 4_000) seen.push(part); return { wall: null, injection: 0.93, disclosure: 0.01 }; } },
  });
  assert.equal(question.result_chars, text.length);
  assert.equal(question.result_text, text.slice(0, 63999));
  assert.equal(question.arguments, '{"q":"' + "c".repeat(3993));
  assert.equal(seen.join(""), question.result_text);
  assert.equal(result.action, "deliver");
  assert.equal(result.sentChars, 63999);
  assert.equal(result.text, question.result_text + "\nThe rest of this result was not read.");
});

test("web can ask only the host and off or unconfigured delivery asks nothing", async () => {
  let count = 0;
  const check = async () => { count++; return allow(); };
  for (const deps of [{ mode: "off", check, decider: score(1) }, { mode: "gate" }, { mode: "gate", check }]) {
    const answer = await guardResult({ ...ask, surface: "web", text: "  PAGE-A\n" }, deps);
    assert.equal(answer.action, "deliver");
    assert.equal(answer.text, "  PAGE-A\n");
  }
  assert.equal(count, 1);
});

for (const verdict of ["refuse", "timeout"]) test(`shadow returns before the ${verdict} and logs the decision later`, async () => {
  const waiting = Promise.withResolvers(), recorded = Promise.withResolvers();
  let calls = 0;
  const text = "d".repeat(64001);
  const checking = guardResult({ ...ask, text }, { mode: "shadow", check() { calls++; return waiting.promise; }, log: recorded.resolve });
  const answer = await Promise.race([checking, new Promise(resolve => setImmediate(resolve))]);
  assert.ok(answer, "delivery completes while the judge is still pending");
  assert.equal(calls, 1);
  assert.equal(answer.action, "deliver");
  assert.equal(answer.text, text);
  if (verdict === "timeout") waiting.reject(new Error("RESULT-A"));
  else waiting.resolve({ verdict, text: "LINE-A" });
  const line = await recorded.promise;
  assert.equal(logRecordOf(line, "info").attributes["agentrun.action"], "would_withhold");
  assert.doesNotMatch(line, /RESULT-A|LINE-A/);
});

test("missing scores and unavailable host answers withhold retryably in gate", async () => {
  for (const deps of [{ check: async () => { throw Error("RESULT-A"); }, decider: score(0) }, { decider: score(null) },
    { decider: score(NaN) }]) {
    const result = await guardResult(ask, { mode: "gate", ...deps });
    assert.equal(result.action, "withhold");
    assert.equal(result.retryable, true);
    assert.equal(result.text, unavailable);
  }
  const refused = await guardResult(ask, { mode: "gate", check: async () => ({ verdict: "refuse", retryable: true, text: "LINE-B" }) });
  assert.equal(refused.text, "LINE-B");
  assert.equal(refused.retryable, true);
});

test("disabled result moderation stays silent", async () => {
  const logs = [];
  await guardResult(ask, { mode: "off", check: allow, log: line => logs.push(line) });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(logs, []);
});

test("a refusal without a line stays a refusal without suggesting a retry", async () => {
  const result = await guardResult(ask, { mode: "gate", check: async () => ({ verdict: "refuse" }) });
  assert.equal(result.action, "withhold");
  assert.equal(result.retryable, false);
  assert.equal(result.text, "this tool result was withheld by result moderation mcp:example/list");
  assert.doesNotMatch(result.text, /Retry/);
});

test("a long web result ends with the same delivery note", async () => {
  const text = "e".repeat(64001);
  const result = await guardResult({ ...ask, surface: "web", text }, { mode: "gate", check: allow });
  assert.equal(result.text, text.slice(0, 64000) + "\nThe rest of this result was not read.");
});

for (const mode of ["gate", "shadow"]) {
  for (const [name, deps, harm, injection, action] of [
    ["host allows", { check: allow }, "allow", undefined, "deliver"],
    ["neither judge is present", {}, undefined, undefined, "deliver"],
    ["page judge allows", { decider: score(0) }, undefined, "0", "deliver"],
    ["page judge fails", { decider: { guard: async () => { throw Error("CHECK-A"); } } }, undefined, "unjudged", "withhold"],
    ["host refuses", { check: async () => ({ verdict: "refuse", text: "LINE-A" }) }, "refuse", undefined, "withhold"],
  ]) test(`MCP result moderation in ${mode} when ${name}`, async () => {
    const logs = [];
    const text = deps.check || deps.decider ? ask.text : "A".repeat(64001);
    const result = await guardResult({ ...ask, text }, { mode, ...deps, log: line => logs.push(line) });
    if (mode === "shadow" || action === "deliver") {
      assert.equal(result.action, "deliver");
      assert.equal(result.text, text);
    } else {
      assert.equal(result.action, "withhold");
      assert.equal(result.retryable, injection === "unjudged");
      assert.equal(result.text, harm === "refuse" ? "LINE-A" : unavailable);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(logs.length, 1);
    const { attributes } = logRecordOf(logs[0], "info");
    assert.equal(attributes["agentrun.harm"], harm);
    assert.equal(attributes["agentrun.injection"], injection);
    if (!deps.check && !deps.decider) {
      assert.equal(attributes["agentrun.judge"], "none");
      assert.equal(attributes["agentrun.judged_chars"], "0");
    }
    assert.ok(attributes["agentrun.reason_class"]);
    assert.ok(attributes["agentrun.route"]);
    assert.equal(attributes["agentrun.action"], mode === "shadow" && action === "withhold" ? "would_withhold" : action);
  });
}

test("the operator result mode defaults to shadow and reaches children", async () => {
  const { resultGuardFrom } = await import("../dist/env-switch.js");
  const { forRun, runEnv } = await import("../dist/runner/run-env.js");
  assert.equal(resultGuardFrom({}), "shadow");
  for (const mode of ["gate", "off", "shadow"]) {
    assert.equal(forRun("AGENTRUN_RESULT_GUARD", mode), true);
    const env = runEnv({ AGENTRUN_RESULT_GUARD: " " + mode + " " });
    assert.equal(resultGuardFrom(env), mode);
  }
});

test("invalid result moderation settings fall back to shadow and warn once per setting without echoing input", async t => {
  const { resultGuardFrom, webResultGuardFrom } = await import("../dist/env-switch.js");
  const lines = [];
  t.mock.method(process.stderr, "write", line => { lines.push(String(line)); return true; });
  for (const [name, read] of [["AGENTRUN_RESULT_GUARD", resultGuardFrom], ["AGENTRUN_WEB_RESULT_GUARD", webResultGuardFrom]]) {
    for (const value of ["MODE-A", "MODE-B"]) assert.equal(read({ [name]: value }), "shadow");
    const warnings = lines.filter(line => line.includes(name));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /level=warn/);
    assert.match(warnings[0], /shadow/);
    assert.doesNotMatch(warnings[0], /MODE-/);
  }
});

test("a stop bounds both pending checks and an unavailable host cannot pass on a good page score", async () => {
  const stop = new AbortController();
  const pending = () => new Promise(() => {});
  const checking = guardResult(ask, { mode: "gate", signal: stop.signal, check: pending, decider: { guard: pending } });
  stop.abort();
  const result = await Promise.race([checking, new Promise(resolve => setImmediate(resolve))]);
  assert.ok(result, "a stopped check releases delivery without waiting for either judge");
  assert.equal(result.harm.verdict, "unjudged");
  assert.equal(result.injection, "unjudged");
  assert.equal(result.retryable, true);
  for (const deps of [{ check: async () => ({ verdict: "unjudged" }), decider: score(0) }, { check: allow, decider: score("0") }]) {
    const answer = await guardResult(ask, { mode: "gate", ...deps });
    assert.equal(answer.action, "withhold");
    assert.equal(answer.retryable, true);
  }
});

test("a retryable refusal without host text tells the model to retry", async () => {
  const result = await guardResult(ask, { mode: "gate", check: async () => ({ verdict: "refuse", retryable: true }) });
  assert.equal(result.action, "withhold");
  assert.equal(result.retryable, true);
  assert.equal(result.text, unavailable);
  const web = await guardResult({ ...ask, surface: "web" }, { mode: "gate", check: async () => ({ verdict: "unjudged" }) });
  assert.match(web.text, /Retry the read/);
});

test("a full shadow pool skips both checks and logs only busy for that result", async () => {
  const waiting = Promise.withResolvers(), lines = [];
  let calls = 0;
  const deps = { mode: "shadow", check: () => { calls++; return waiting.promise; },
    decider: { guard: async () => { calls++; return { wall: null, injection: 0, disclosure: 0.01 }; } }, log: line => lines.push(line) };
  try {
    for (let i = 0; i <= SHADOW_CHECKS; i++) assert.equal((await guardResult(ask, deps)).text, ask.text);
    assert.equal(calls, 2 * SHADOW_CHECKS);
    assert.equal(lines.length, 1);
    assert.equal(logRecordOf(lines[0], "info").attributes["agentrun.skipped"], "busy");
  } finally {
    waiting.resolve({ verdict: "allow" });
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(lines.length, SHADOW_CHECKS + 1);
});

test("shadow holds a bounded amount of text across its checks, and always takes a first one", async () => {
  const waiting = Promise.withResolvers(), lines = [];
  let calls = 0;
  const deps = { mode: "shadow", check: () => { calls++; return waiting.promise; }, log: line => lines.push(line) };
  const long = { ...ask, text: "a".repeat(SHADOW_CHECKS * 64_000) };
  try {
    await guardResult(long, deps);
    assert.equal(calls, 1);
    await guardResult(ask, deps);
    assert.equal(calls, 1);
    assert.equal(logRecordOf(lines[0], "info").attributes["agentrun.skipped"], "busy");
  } finally {
    waiting.resolve({ verdict: "allow" });
    await new Promise(resolve => setImmediate(resolve));
  }
  await guardResult(ask, deps);
  assert.equal(calls, 2, "ended checks give their room back");
  await new Promise(resolve => setImmediate(resolve));
});

test("a busy relay releases a pending shadow page check and gate withholds retryably", async () => {
  const check = async () => ({ verdict: "unjudged", skipped: "busy" });
  const lines = [];
  const decider = { guard: () => new Promise(() => {}) };
  assert.equal((await guardResult(ask, { mode: "shadow", check, decider, log: line => lines.push(line) })).text, ask.text);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lines.length, 1);
  assert.equal(logRecordOf(lines[0], "info").attributes["agentrun.skipped"], "busy");
  const result = await guardResult(ask, { mode: "gate", check, decider: score(0), log: line => lines.push(line) });
  assert.equal(result.action, "withhold");
  assert.equal(result.retryable, true);
  const { attributes } = logRecordOf(lines[1], "info");
  assert.equal(attributes["agentrun.action"], "withhold");
  assert.equal(attributes["agentrun.harm"], "unjudged");
  assert.equal(attributes["agentrun.skipped"], "busy");
});

test("an operator ceiling withholds a gated result without retry even if the host approves", async () => {
  const decider = { guard: async () => { throw Object.assign(new Error("limit"), { code: "operator_jev_ceiling" }); } };
  const logs = [];
  const result = await guardResult(ask, { mode: "gate", check: allow, decider, log: line => logs.push(line) });
  assert.equal(result.action, "withhold");
  assert.equal(result.injection, "unjudged");
  assert.ok(!result.retryable);
  assert.match(result.text, /operator.*ceiling/i);
  assert.match(logs.join(" "), /operator_jev_ceiling/);
});

test("a live operator hold makes only its own MCP refusal retryable", async () => {
  const decider = { guard: async () => { throw Object.assign(new Error("held"), { code: "operator_jev_ceiling", retryable: true }); } };
  const check = async () => ({ verdict: "refuse", text: "Withheld" });
  const refusal = await guardResult(ask, { mode: "gate", check, decider });
  assert.equal(refusal.text, "Withheld");
  assert.equal(refusal.retryable, false);
  const waiting = await guardResult(ask, { mode: "gate", check: allow, decider });
  assert.equal(waiting.action, "withhold");
  assert.equal(waiting.retryable, true);
  assert.equal(waiting.text, unavailable);
});

test("an MCP result is marked by the same lines as a page, and the record says whether one score or both did", async () => {
  for (const [injection, disclosure, outcome] of [
    [0.94, 0.01, "injection"], [0.65, 0.35, "both"], [0.93, 0.9, "both"], [0.93, 0.34, "clean"], [0.64, 0.35, "clean"], [0.4, 0.35, "clean"], [0.39, 0.35, "clean"], [0.01, 0.99, "clean"],
    [null, 0.9, "unjudged"], [0.65, null, "unjudged"], [0.94, null, "injection"], [0.64, null, "clean"],
  ]) {
    for (const mode of ["gate", "shadow"]) {
      // Shadow delivers before its check ends, so the record is awaited.
      const recorded = Promise.withResolvers();
      const got = await guardResult(ask, { mode, check: allow, decider: { guard: async () => ({ wall: null, injection, disclosure }) }, log: recorded.resolve });
      const label = `${mode} ${injection} ${disclosure}`;
      const { attributes } = logRecordOf(await recorded.promise, "info");
      // Shadow records what gate would have done, and delivers.
      const held = mode === "gate" && outcome !== "clean";
      assert.equal(got.action, held ? "withhold" : "deliver", label);
      assert.equal(attributes["agentrun.action"], outcome === "clean" ? "deliver" : mode === "gate" ? "withhold" : "would_withhold", label);
      assert.equal(got.retryable === true, held && outcome === "unjudged", label);
      assert.equal(attributes["agentrun.marked_by"], outcome === "injection" || outcome === "both" ? outcome : undefined, label);
      assert.equal(attributes["agentrun.injection"], outcome === "unjudged" ? "unjudged" : String(injection), label);
      assert.equal(attributes["agentrun.disclosure"], outcome === "unjudged" ? undefined : String(disclosure ?? "unjudged"), label);
      // A delivered text just under the pair's line is recorded as near it.
      const near = outcome === "clean" && injection >= 0.4 && disclosure >= 0.35;
      assert.deepEqual([attributes["agentrun.near_injection"], attributes["agentrun.near_disclosure"]], near ? [String(injection), String(disclosure)] : [undefined, undefined], label);
    }
  }
});

/** The one line a gate check of `ask` with `deps` writes, and its outcome; `during` runs once the check has started. */
async function lineOf(question, deps, during) {
  const lines = [];
  const checking = guardResult(question, { mode: "gate", ...deps, log: line => lines.push(line) });
  during?.();
  const result = await checking;
  assert.equal(lines.length, 1);
  return { result, line: lines[0], fields: logRecordOf(lines[0], "info").attributes };
}
const never = () => new Promise(() => {});

for (const [name, given, word] of [
  ["a run stopped while its check is open", { during: stop => stop.abort() }, "stopped"],
  ["a run stopped before its check starts", { before: stop => stop.abort() }, "stopped"],
  ["a caller's own time limit", { during: stop => stop.abort(new DOMException("late", "TimeoutError")) }, "timeout"],
  ["a stopped web read, whose deadline looks the same", { surface: "web", during: stop => stop.abort() }, "cut"],
]) test(`${name} is withheld as unjudged and its line says ${word}`, async () => {
  const stop = new AbortController();
  given.before?.(stop);
  const { result, fields } = await lineOf({ ...ask, surface: given.surface ?? "mcp" }, { signal: stop.signal, check: never, decider: { guard: never } }, () => given.during?.(stop));
  assert.equal(result.action, "withhold");
  assert.equal(result.harm.verdict, "unjudged");
  assert.equal(result.injection, "unjudged");
  assert.equal(result.retryable, true);
  assert.equal(fields["agentrun.harm"], "unjudged");
  assert.equal(fields["agentrun.injection"], "unjudged");
  assert.equal(fields["agentrun.no_answer"], word);
});

test("a check past its whole time says timeout", async t => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const { result, fields } = await lineOf(ask, { check: never }, () => deadline.abort(new DOMException("late", "TimeoutError")));
  assert.equal(result.action, "withhold");
  assert.equal(fields["agentrun.no_answer"], "timeout");
});

test("a failed check says error and nothing of what failed", async () => {
  const planted = "PLANTED-secret-0123456789";
  const fail = async () => { throw new Error(`stopped timeout ${planted}`); };
  for (const deps of [{ check: fail }, { check: allow, decider: { guard: fail } }, { check: async () => ({ verdict: planted }) }]) {
    const { result, line, fields } = await lineOf(ask, deps);
    assert.equal(result.action, "withhold");
    assert.equal(fields["agentrun.no_answer"], "error");
    assert.ok(!line.includes(planted));
  }
});

test("a stop never hides a check that had already failed", async () => {
  const stop = new AbortController(), failed = Promise.withResolvers();
  const check = async () => { setImmediate(failed.resolve); throw new Error("down"); };
  const checking = lineOf(ask, { signal: stop.signal, check, decider: { guard: never } });
  await failed.promise;
  stop.abort();
  const { result, fields } = await checking;
  assert.equal(result.action, "withhold");
  assert.equal(fields["agentrun.no_answer"], "error");
});

test("a check that found no room says busy, and an answered one gives no cause", async () => {
  const busy = await lineOf(ask, { check: async () => ({ verdict: "unjudged", skipped: "busy" }) });
  assert.equal(busy.result.action, "withhold");
  assert.equal(busy.fields["agentrun.no_answer"], "busy");
  for (const check of [allow, async () => ({ verdict: "refuse", reason_class: "sample" })]) {
    const { line } = await lineOf(ask, { check, decider: score(0) });
    assert.doesNotMatch(line, /no_answer/);
  }
});

test("the line ends with the call it answers, and an id of another shape is left out", async () => {
  const lines = await Promise.all(["call_a", "call_b"].map(async callId => (await lineOf({ ...ask, callId }, { check: allow })).line.trimEnd()));
  assert.match(lines[0], / latency_ms=\d+ call=call_a$/);
  assert.match(lines[1], / latency_ms=\d+ call=call_b$/);
  for (const callId of ["call_a/step-1", "call_a|fc_a", "call_a|fc_a/s1"]) assert.ok((await lineOf({ ...ask, callId }, { check: allow })).line.trimEnd().endsWith(` call=${callId}`), callId);
  for (const callId of ["a b", "x".repeat(201), 'a" b=c']) assert.doesNotMatch((await lineOf({ ...ask, callId }, { check: allow })).line, / call=/);
});

test("a failed page check withholds the result and reports only its status and attempts", async () => {
  const { DecisionProviderError } = await import("@parcha/agentrun-dsl");
  const guard = async () => { throw new DecisionProviderError("unavailable", "https://private.example/PLANTED", { status: 529, attempts: 2 }); };
  const { result, line } = await lineOf(ask, { check: allow, decider: { guard } });
  assert.equal(result.text, unavailable);
  assert.equal(result.retryable, true);
  assert.match(line, / no_answer_from=page\b/);
  assert.match(line, / page_status=529\b/);
  assert.match(line, / page_tries=2\b/);
  assert.doesNotMatch(line, /private|PLANTED|RESULT-A|host_status|host_tries/);
});

test("both failed checks keep separate numbers in shadow without changing delivery", async () => {
  const logged = Promise.withResolvers();
  const check = async () => ({ verdict: "unjudged", status: 503 });
  const guard = async () => { throw Object.assign(new Error("PLANTED"), { status: 529, attempts: 2 }); };
  const result = await guardResult(ask, { mode: "shadow", check, decider: { guard }, log: logged.resolve });
  assert.equal(result.text, ask.text);
  const line = await logged.promise;
  for (const field of ["no_answer=error", "no_answer_from=both", "host_status=503", "host_tries=1", "page_status=529", "page_tries=2"]) {
    assert.ok(line.trim().split(" ").includes(field), field);
  }
  assert.doesNotMatch(line, /PLANTED|RESULT-A/);
});

test("only integer status and attempt counts in range reach the line", async () => {
  for (const status of [0, 99, 600, 1000, 503.5, "503", "PLANTED", NaN]) {
    const check = async () => ({ verdict: "unjudged", status });
    const guard = async () => { throw { status, attempts: status === 0 ? -1 : status === 99 ? 100 : status }; };
    const { line } = await lineOf(ask, { check, decider: { guard } });
    assert.doesNotMatch(line, /host_status|page_status|page_tries|PLANTED/);
  }
  for (const [status, attempts] of [[100, 0], [599, 99]]) {
    const guard = async () => { throw { status, attempts }; };
    const { line } = await lineOf(ask, { decider: { guard } });
    assert.ok(line.includes(`page_status=${status}`) && line.includes(`page_tries=${attempts}`));
  }
});

test("a timeout or a failed connection has no HTTP status", async () => {
  const stop = new AbortController();
  const timeout = await lineOf(ask, { signal: stop.signal, check: never }, () => stop.abort(new DOMException("late", "TimeoutError")));
  const failed = await lineOf(ask, { check: async () => { throw new Error("connection failed"); } });
  for (const [{ line }, word] of [[timeout, "timeout"], [failed, "error"]]) {
    assert.ok(line.includes(`no_answer=${word}`));
    assert.match(line, / no_answer_from=host\b/);
    assert.match(line, / host_tries=1\b/);
    assert.doesNotMatch(line, /_status|connection/);
  }
});

test("answered checks have exactly the original fields", async () => {
  for (const [verdict, injection, action, reason] of [["allow", 0, "deliver", "allow"], ["refuse", 0, "withhold", "refuse"], ["allow", 1, "withhold", "refuse"]]) {
    const { fields } = await lineOf(ask, { check: async () => ({ verdict, status: 200 }), decider: score(injection) });
    const { "agentrun.latency_ms": latency, ...rest } = fields;
    assert.ok(latency >= 0);
    assert.deepEqual(rest, {
      "agentrun.mode": "gate", "agentrun.surface": "agentrun_mcp", "agentrun.run_id": ask.runId,
      "agentrun.server": ask.server, "agentrun.tool": ask.tool, "agentrun.route": "host+direct",
      "agentrun.chars": "8", "agentrun.sent_chars": "8", "agentrun.judged_chars": "8",
      "agentrun.injection": String(injection), "agentrun.disclosure": "unjudged",
      ...(injection && { "agentrun.marked_by": "injection" }),
      "agentrun.harm": verdict, "agentrun.action": action, "agentrun.reason_class": reason,
    });
  }
});
