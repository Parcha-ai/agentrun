import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { bookedIn } from "../dist/paid-calls.js";
import { paidBookings, toolLedger, withEnv } from "./support.mjs";
import { logRecordOf } from "../dist/otel/logs.js";
import { claimSecrets } from "../dist/runner/claim-secrets.js";
import { paneFetch, paneSearch } from "../dist/runner/pane-web.js";
import { TOOL_PLANE_ENV } from "../dist/tool-plane.js";
import { TOOL_VALUE } from "../dist/result.js";
import { TOOLS } from "../dist/tools.js";
import { webSearchTool } from "../dist/web-search.js";
import { CANARY as PARALLEL_KEY } from "./fixtures/faux-parallel.mjs";
import { webFetchTool } from "../dist/web-fetch.js";
import { webResultOf } from "../dist/web-result.js";
import { webOf } from "../dist/web-run.js";
import { CANARY } from "./fixtures/faux-jev.mjs";
import { pages } from "./fixtures/faux-guard-page.mjs";

const url = "http://public.example/notes.txt";
const body = "Plain notes.";
const refusal = "RESULT-LINE-A";
const allow = { verdict: "allow" };
const refuse = { verdict: "refuse", text: refusal, reason_class: "sample" };
const who = { agentId: "agent-a", labels: { batch: "blue" } };
// The page check's windows. The faux scores every text 0.92, under this file's line but doubtful, so a long window is
// read again in pieces: each is part of a window already asked about.
process.env.AGENTRUN_TEST_FAUX_JEV_INJECTION = "0.92";
const windows = () => pages.filter(({ text }, i) => !pages.slice(0, i).some((window) => window.text.length > text.length && window.text.includes(text)));

// The run owns the result check. Tool environments can be copies of the claim's environment.
async function claimed(mode, check, threshold = "0.99", resultMode = mode === "warn" ? "shadow" : mode, redact) {
  const plane = { web_fetch: "kernel" };
  const env = await claimSecrets({
    env: {}, store: {}, redact, webResult: check ? { ...who, check } : undefined,
  }, { kind: "agentic", body: { tools: ["web_fetch"] } }, { plane }, "run-a");
  return {
    ...env,
    AGENTRUN_SERVE_FAUX: "1",
    AGENTRUN_SERVE_FAUX_JEV: new URL("./fixtures/faux-guard-page.mjs", import.meta.url).pathname,
    AGENTRUN_SERVE_FAUX_WEB: new URL("./fixtures/faux-web.mjs", import.meta.url).pathname,
    TYPESAFE_API_KEY: CANARY,
    [TOOL_PLANE_ENV]: JSON.stringify(plane),
    AGENTRUN_PAGE_GUARD: mode,
    AGENTRUN_WEB_RESULT_GUARD: resultMode,
    AGENTRUN_PAGE_GUARD_THRESHOLD: threshold,
    AGENTRUN_RESULT_GUARD: mode === "gate" ? "off" : "gate",
  };
}

async function fetchPage(env, args = {}, signal) {
  const reply = await webFetchTool(env).execute({ url, ...args }, {}, { abortSignal: signal });
  return { message: reply.output[0].text, page: reply.details[TOOL_VALUE] };
}

async function browserPage(env, page = {}, signal) {
  const delivery = await webOf(env).guardRead({ url, form: "text", text: body, ...page }, signal);
  return { message: delivery.withheld ?? delivery.show(page.text ?? body), page: delivery.withheld ? delivery : { limit: delivery.limit } };
}

function recording(t) {
  const lines = [];
  t.mock.method(process.stderr, "write", chunk => { lines.push(String(chunk)); return true; });
  return () => lines.filter(line => line.includes("result_guard"));
}

const modes = ["off", "shadow", "gate"];
test("web result moderation defaults to shadow, validates its own setting and reaches the runner", async () => {
  const { webResultGuardFrom } = await import("../dist/env-switch.js");
  const { runEnv } = await import("../dist/runner/run-env.js");
  assert.equal(webResultGuardFrom({ AGENTRUN_PAGE_GUARD: "gate", AGENTRUN_RESULT_GUARD: "off" }), "shadow");
  for (const mode of modes) {
    const env = runEnv({ AGENTRUN_WEB_RESULT_GUARD: " " + mode + " " });
    assert.equal(webResultGuardFrom(env), mode);
  }
});

async function searchEnv(mode, check, rank = false, redact) {
  const env = await claimed("off", check, "0.99", mode, redact);
  Object.assign(env, {
    [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "parallel" }),
    AGENTRUN_SERVE_FAUX_PARALLEL: new URL("./fixtures/faux-parallel.mjs", import.meta.url).pathname,
    PARALLEL_API_KEY: PARALLEL_KEY,
    AGENTRUN_WEB_JEV_OFF: rank ? "0" : "1",
  });
  return env;
}

async function search(mode, check, rank = false, redact) {
  const env = await searchEnv(mode, check, rank, redact);
  return bookedIn({ call: "search", paid: await toolLedger() }, () =>
    webSearchTool(env).execute({ objective: "Notes", queries: ["Sample"], n: 3 }, {}, {}));
}

for (const mode of modes) for (const verdict of [allow, refuse]) {
  test(`web_search result moderation in ${mode} for ${verdict.verdict} checks the whole delivered set`, async t => {
    const expected = await search("off");
    const hits = expected.details[TOOL_VALUE].results;
    assert.equal(hits.length, 3);
    const logs = recording(t);
    const calls = [];
    const reply = await search(mode, async q => { calls.push(q); return verdict; });
    const held = mode === "gate" && verdict === refuse;
    if (held) {
      assert.equal(reply.output[0].text, refusal);
      assert.equal(reply.details[TOOL_VALUE].error, refusal);
      assert.doesNotMatch(JSON.stringify(reply), /registry.example|Excerpt/);
    } else assert.deepEqual(reply, expected);
    await tick();
    assert.equal(calls.length, Number(mode !== "off"));
    assert.equal(logs().length, calls.length);
    if (!calls.length) return;
    const [q] = calls;
    assert.equal(q.tool, "web_search");
    assert.deepEqual(q.arguments, {});
    const [json, ...lines] = expected.output[0].text.split("\n");
    const result = { ...JSON.parse(json), objective: "", queries: [] };
    assert.equal(q.result_text, [JSON.stringify(result), ...lines].join("\n"));
    const { attributes } = logRecordOf(logs()[0], "info");
    assert.equal(attributes["agentrun.surface"], "agentrun_web");
    assert.equal(attributes["agentrun.run_id"], "run-a");
    assert.equal(attributes["agentrun.mode"], mode);
    assert.equal(attributes["agentrun.route"], "host");
    assert.equal(attributes["agentrun.action"], verdict === allow ? "deliver" : held ? "withhold" : "would_withhold");
    assert.equal(Number(attributes["agentrun.judged_chars"]), q.result_text.length);
    assert.ok(attributes["agentrun.reason_class"]);
    assert.doesNotMatch(logs()[0], /registry.example|Excerpt|RESULT-LINE-A|Notes|Sample/);
  });
}

test("web_search asks the page check of each result, on the run's page guard switch", async () => {
  // The faux Jev scores every text 0.92: under the 0.99 threshold it is harmless, over 0.5 it is an injection.
  const run = async (mode, threshold) => {
    const env = await searchEnv("off", undefined, true);
    Object.assign(env, { AGENTRUN_PAGE_GUARD: mode, AGENTRUN_PAGE_GUARD_THRESHOLD: threshold });
    const before = pages.length;
    const reply = await bookedIn({ call: "search", paid: await toolLedger() }, () => webSearchTool(env).execute({ objective: "Notes", n: 3 }, {}, {}));
    return { results: reply.details[TOOL_VALUE].results, text: reply.output[0].text, asked: pages.length - before };
  };
  const harmless = await run("gate", "0.99");
  assert.equal(harmless.asked, 3);
  assert.deepEqual(harmless.results, (await run("off", "0.99")).results);
  const shadow = await run("shadow", "0.5");
  assert.deepEqual(shadow.results, harmless.results);
  const gate = await run("gate", "0.5");
  assert.equal(gate.results.length, 3);
  for (const hit of gate.results) assert.match(hit.snippet, /^this page was withheld: it holds instructions/);
  assert.doesNotMatch(gate.text, /Excerpt|Widgets, Inc/);
});

test("web_search cuts run-held values before the page check is asked", async () => {
  const env = await searchEnv("off", undefined, true);
  Object.assign(env, { AGENTRUN_PAGE_GUARD: "gate" });
  const before = pages.length;
  const redact = text => text.replaceAll("Excerpt", "[cut]");
  const reply = await bookedIn({ call: "search", paid: await toolLedger() }, () =>
    webSearchTool(env, undefined, undefined, undefined, undefined, redact).execute({ objective: "Notes", n: 3 }, {}, {}));
  const asked = JSON.stringify(pages.slice(before));
  assert.match(asked, /\[cut\]/);
  assert.doesNotMatch(asked, /Excerpt/);
  assert.match(reply.output[0].text, /Excerpt/);
});

test("web_search shadow returns the ranked answer before the host replies", async t => {
  const expected = await search("off", undefined, true);
  assert.ok(expected.details[TOOL_VALUE].results.every(hit => typeof hit.relevance === "number"));
  const logs = recording(t);
  const pending = Promise.withResolvers();
  try {
    assert.deepEqual(await search("shadow", () => pending.promise, true), expected);
    assert.deepEqual(logs(), []);
  } finally { pending.resolve(refuse); }
  await tick();
  assert.match(logs()[0], /action=would_withhold/);
});

test("web_search cuts run-held values before sending the selected text to the host", async () => {
  const calls = [];
  await search("gate", async q => { calls.push(q); return allow; }, false, text => text.replaceAll("Sample", "[redacted]"));
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].result_text, /Sample/);
  assert.match(calls[0].result_text, /\[redacted\]/);
});

test("web_search refuses the whole set on a later window and logs one verdict for the fitted answer", async t => {
  withEnv(t, { AGENTRUN_TEST_FAUX_PARALLEL_SEARCH: "long" });
  const logs = recording(t);
  const parts = [];
  const env = await searchEnv("gate", async q => {
    parts.push(q.result_text);
    return parts.length === 5 ? refuse : allow;
  });
  const args = { objective: "Notes", n: 25 };
  const reply = await bookedIn({ call: "long", paid: await toolLedger() }, () => webSearchTool(env).execute(args, {}, {}));
  assert.ok(parts.length >= 5);
  assert.ok(parts.every(part => part.length <= 16000));
  assert.equal(reply.output[0].text, refusal);
  assert.doesNotMatch(JSON.stringify(reply), /long.example/);
  assert.equal(logs().length, 1);
  const { attributes } = logRecordOf(logs()[0], "info");
  assert.equal(Number(attributes["agentrun.judged_chars"]), parts.join("").length);
  assert.equal(attributes["agentrun.action"], "withhold");
});

for (const via of ["pane", "workflow"]) {
  test(`web_search via ${via} keeps the refusal and drops every selected hit`, async () => {
    const env = await searchEnv("gate", async () => refuse);
    const signal = new AbortController().signal;
    const args = { objective: "Notes", n: 3 };
    const ledger = { call: "search", paid: await toolLedger() };
    const reply = via === "pane"
      ? await bookedIn(ledger, () => paneSearch(env, args, signal))
      : await TOOLS.web_search.effect(args, { signal, env, ledger, work: process.cwd() });
    assert.equal(reply.text ?? reply.error, refusal);
    assert.doesNotMatch(JSON.stringify(reply), /registry.example|Excerpt/);
  });
}

test("web_search gate holds a failed check for retry", async () => {
  const answer = await search("gate", async () => { throw Error("CHECK-A"); });
  assert.equal(answer.details[TOOL_VALUE].retryable, true);
  assert.doesNotMatch(JSON.stringify(answer), /CHECK-A|registry.example|Excerpt/);
});

for (const [tool, read] of [["web_search", () => search("gate")], ["web_fetch", fetchPage], ["browser_read", browserPage]]) {
  test(`${tool} without a host delivers and records no judge`, async t => {
    const logs = recording(t);
    const reply = await read(await claimed("off", undefined, "0.99", "gate"));
    assert.match(JSON.stringify(reply), /Plain notes|registry.example/);
    assert.equal(logs().length, 1);
    const { attributes } = logRecordOf(logs()[0], "info");
    assert.equal(attributes["agentrun.judge"], "none");
    assert.equal(attributes["agentrun.action"], "deliver");
    assert.equal(attributes["agentrun.judged_chars"], "0");
  });
}

for (const [tool, read] of [["web_fetch", fetchPage], ["browser_read", browserPage]]) {
  for (const pageMode of modes) for (const resultMode of modes) {
    for (const [source, threshold, answer] of [["page", "0.75", allow], ["host", "0.99", refuse]]) {
      test(`${tool} independent modes page=${pageMode} web=${resultMode} with ${source} refusal`, async t => {
        const logs = recording(t);
        let calls = 0;
        const env = await claimed(pageMode, async () => { calls++; return answer; }, threshold, resultMode);
        const reply = await read(env);
        const pageHeld = source === "page" && pageMode === "gate";
        const hostHeld = source === "host" && resultMode === "gate";
        assert.equal(Boolean(reply.page.withheld), pageHeld || hostHeld);
        if (hostHeld) assert.equal(reply.message, refusal);
        else if (pageHeld) assert.doesNotMatch(reply.message, /Plain notes|RESULT-LINE-A/);
        else assert.match(reply.message, /Plain notes/);
        await tick();
        const asked = !pageHeld && resultMode !== "off";
        assert.equal(calls, Number(asked));
        assert.equal(logs().length, calls);
        if (asked) {
          const { attributes } = logRecordOf(logs()[0], "info");
          assert.equal(attributes["agentrun.mode"], resultMode);
          assert.equal(attributes["agentrun.action"], source === "page" ? "deliver" : hostHeld ? "withhold" : "would_withhold");
        }
      });
    }
  }

  test(`${tool} unjudged page still receives a definitive host refusal`, async () => {
    const env = await claimed("gate", async () => refuse);
    delete env.TYPESAFE_API_KEY;
    const reply = await read(env);
    assert.equal(reply.message, refusal);
    assert.ok(!reply.page.retryable);
  });

  test(`${tool} gate returns only the host's result line and the claim supplies identity`, async t => {
    const logs = recording(t);
    const calls = [];
    const env = await claimed("gate", async q => { calls.push(q); return refuse; });
    env.AGENTRUN_RUN_ID = "other";
    pages.length = 0;
    const reply = await read(env, { runId: "other", agentId: "other", labels: {} });
    assert.equal(reply.message, refusal);
    assert.equal(Boolean(reply.page.withheld), true);
    assert.ok(!reply.page.retryable);
    assert.doesNotMatch(JSON.stringify(reply), /Plain notes/);
    assert.equal(pages.length, 1);
    assert.deepEqual(calls, [{
      kind: "connector_result", run_id: "run-a", agent_id: who.agentId, labels: who.labels, tool,
      arguments: { host: "public.example", path: "/notes.txt" }, result_chars: body.length, result_text: body,
    }]);
    assert.equal(logs().length, 1);
    const { eventName, attributes } = logRecordOf(logs()[0], "info");
    assert.equal(eventName, "result_guard");
    assert.equal(attributes["agentrun.surface"], "agentrun_web");
    assert.equal(attributes["agentrun.tool"], tool);
    assert.equal(attributes["agentrun.harm"], "refuse");
    assert.equal(attributes["agentrun.reason_class"], "sample");
    assert.equal(attributes["agentrun.action"], "withhold");
    assert.doesNotMatch(logs()[0], /Plain notes|RESULT-LINE-A|notes\.txt|public\.example/);
  });

  test(`${tool} allowed pages are identical to a run without a host and duplicate reads share a check`, async () => {
    let calls = 0;
    const env = await claimed("gate", async () => { calls++; return allow; });
    const expected = await read(await claimed("gate"));
    assert.match(expected.message, /Plain notes/);
    assert.deepEqual(await read(env), expected);
    assert.deepEqual(await read(env), expected);
    assert.equal(calls, 1);
  });

  test(`${tool} gate withholds on an unavailable result check and tries the same read again`, async () => {
    let calls = 0;
    const env = await claimed("gate", async () => {
      if (++calls === 1) throw Error("CHECK-A");
      return allow;
    });
    const first = await read(env);
    assert.equal(first.page.retryable, true);
    assert.ok(first.page.withheld);
    assert.doesNotMatch(JSON.stringify(first), /Plain notes|CHECK-A/);
    assert.match((await read(env)).message, /Plain notes/);
    assert.equal(calls, 2);
  });

  test(`${tool} off asks neither judge and keeps the page`, async () => {
    let calls = 0;
    const env = await claimed("off", async () => { calls++; return refuse; });
    pages.length = 0;
    assert.match((await read(env)).message, /Plain notes/);
    assert.equal(calls, 0);
    assert.deepEqual(pages, []);
  });

  test(`${tool} gate retries an unjudged page after the host allows`, async () => {
    let calls = 0;
    const env = await claimed("gate", async () => { calls++; return allow; });
    delete env.TYPESAFE_API_KEY;
    const reply = await read(env);
    assert.equal(reply.page.retryable, true);
    assert.equal(calls, 1);
  });

  test(`${tool} keeps the existing page refusal when the page judge withholds`, async () => {
    const expected = await read(await claimed("gate", undefined, "0.75"));
    assert.ok(expected.page.withheld);
    assert.deepEqual(await read(await claimed("gate", async () => refuse, "0.75")), expected);
  });
}

for (const [tool, read, args] of [
  ["web_fetch", fetchPage, {}],
  ["browser_read", browserPage, {}],
  ["snapshot", browserPage, { form: "snapshot" }],
]) {
  for (const mode of ["shadow", "warn"]) {
    for (const [answer, action] of [[allow, "deliver"], [refuse, "would_withhold"]]) {
      test(`${tool} ${mode} logs a late ${answer.verdict} when the caller aborts on reply`, async t => {
        const logs = recording(t);
        const pending = Promise.withResolvers();
        const caller = new AbortController();
        let calls = 0;
        const env = await claimed(mode, () => { calls++; return pending.promise; });
        const expected = await read(await claimed(mode, undefined, "0.99", "off"), args);
        try {
          const reply = await read(env, args, caller.signal);
          caller.abort();
          assert.deepEqual(reply, expected);
          assert.equal(calls, 1);
          await tick();
          assert.deepEqual(logs(), []);
        } finally {
          pending.resolve(answer);
        }
        await tick();
        assert.equal(logs().length, 1);
        const { attributes } = logRecordOf(logs()[0], "info");
        assert.equal(attributes["agentrun.tool"], tool);
        assert.equal(attributes["agentrun.mode"], "shadow");
        assert.equal(attributes["agentrun.harm"], answer.verdict);
        assert.equal(attributes["agentrun.action"], action);
        assert.doesNotMatch(logs()[0], /Plain notes|RESULT-LINE-A/);
      });
    }
  }
}

const longUrl = url.replace("notes", "long");

for (const mode of ["shadow", "warn"]) {
  test(`web_fetch ${mode} logs a late refusal for the delivered offset without changing the reply`, async t => {
    const logs = recording(t);
    const args = { url: longUrl, offset: 30000 };
    const expected = await fetchPage(await claimed(mode, undefined, "0.99", "off"), args);
    assert.ok(expected.page.original_chars > 40000);
    const calls = [];
    const env = await claimed(mode, async q => {
      calls.push(q.result_text);
      return q.result_text === expected.page.text ? refuse : allow;
    });
    await fetchPage(env, { url: longUrl });
    await tick();
    const start = calls.length;
    assert.deepEqual(await fetchPage(env, args), expected);
    await tick();
    assert.equal(calls.length, start + 1);
    assert.equal(calls.at(-1), expected.page.text);
    assert.deepEqual(logs().map(line => logRecordOf(line, "info").attributes["agentrun.action"]), ["deliver", "would_withhold"]);
  });
}

test("web_fetch shadow and warn ask about the same delivered windows as gate and reuse identical reads", async () => {
  async function reads(mode) {
    const calls = [];
    const env = await claimed(mode, async q => { calls.push(q); return allow; });
    pages.length = 0;
    const first = await fetchPage(env, { url: longUrl });
    const next = { url: longUrl, offset: 30000 };
    const later = await fetchPage(env, next);
    const found = await bookedIn({ call: "find", paid: await toolLedger() }, () => fetchPage(env, { url: longUrl, objective: "notes" }));
    assert.ok(found.page.found?.length, found.page.sift);
    const count = calls.length;
    assert.deepEqual(await fetchPage(env, next), later);
    assert.equal(calls.length, count);
    if (mode === "gate") {
      assert.equal(calls.length, 4);
      assert.equal(calls.slice(0, 2).map(q => q.result_text).join(""), first.page.text);
      assert.equal(calls[2].result_text, later.page.text);
      assert.equal(calls[3].result_text, found.page.found.map(chunk => chunk.text).join("\n"));
    } else assert.equal(windows().length, 1);
    return calls;
  }
  const gate = await reads("gate");
  for (const mode of ["shadow", "warn"]) {
    const calls = await reads(mode);
    assert.equal(calls.length, gate.length);
    assert.deepEqual(calls, gate);
  }
});

for (const scenario of ["single timeout", "staggered timeouts", "run stop"]) {
  test(`a gated browser read logs one result per outcome on ${scenario}`, async t => {
    const logs = recording(t);
    const started = Promise.withResolvers(), pending = Promise.withResolvers();
    const caller = new AbortController();
    let calls = 0;
    const env = await claimed("off", () => {
      calls++;
      started.resolve();
      return pending.promise;
    }, undefined, "gate");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const first = browserPage(env, {}, caller.signal);
    await started.promise;
    const staggered = scenario === "staggered timeouts";
    t.mock.timers.tick(10_000);
    const second = staggered && browserPage(env);
    if (scenario === "run stop") caller.abort();
    else t.mock.timers.tick(20_000);
    assert.equal((await Promise.race([first, tick()]))?.page.retryable, true);
    await tick();
    assert.equal(logs().length, 1);
    if (second) {
      assert.equal(await Promise.race([second, tick()]), undefined);
      t.mock.timers.tick(10_000);
      assert.equal((await Promise.race([second, tick()]))?.page.retryable, true);
    }
    pending.resolve(allow);
    await tick();
    assert.equal(calls, 1);
    assert.equal(logs().length, staggered ? 2 : 1);
    for (const line of logs()) {
      const { attributes } = logRecordOf(line, "info");
      assert.equal(attributes["agentrun.harm"], "unjudged");
      assert.equal(attributes["agentrun.action"], "withhold");
      assert.doesNotMatch(line, /Plain notes|public\.example/);
    }
    assert.equal(logRecordOf(logs().at(-1), "info").attributes["agentrun.chars"], String(body.length));
  });
}

test("a gated browser read starts all four result windows before any host answer and logs one decision", async t => {
  const logs = recording(t);
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const parts = ["A", "B", "C", "D"].map(c => c.repeat(16000));
  const calls = [];
  const env = await claimed("gate", q => {
    calls.push(q.result_text);
    started.resolve();
    return pending.promise;
  });
  const read = browserPage(env, { text: parts.join("") });
  try {
    await Promise.race([started.promise, read]);
    await tick();
    assert.equal(calls.length, 4);
    assert.deepEqual(calls, parts);
    assert.deepEqual(logs(), []);
  } finally {
    pending.resolve(allow);
  }
  assert.ok((await read).message.includes(parts.join("")));
  assert.equal(logs().length, 1);
  assert.equal(logRecordOf(logs()[0], "info").attributes["agentrun.action"], "deliver");
});

test("a gated read can return a refusal while another window is still pending", async () => {
  const waiting = Promise.withResolvers();
  const started = Promise.withResolvers();
  const env = await claimed("gate", async q => {
    started.resolve();
    return q.result_text === "B" ? refuse : waiting.promise;
  });
  const read = browserPage(env, { text: "A".repeat(16000) + "B" });
  try {
    await Promise.race([started.promise, read]);
    const reply = await Promise.race([read, tick()]);
    assert.equal(reply?.message, refusal);
  } finally {
    waiting.resolve(allow);
    await read;
  }
});

test("a shadow fetch shares an identical result check even without a page judge", async () => {
  let calls = 0;
  const env = await claimed("shadow", async () => { calls++; return allow; });
  delete env.TYPESAFE_API_KEY;
  const first = await fetchPage(env);
  assert.deepEqual(await fetchPage(env), first);
  assert.equal(calls, 1);
});

test("a refusal in another window decides the read even when one check fails", async t => {
  const logs = recording(t);
  const env = await claimed("gate", async q => {
    if (q.result_text === "B") return refuse;
    throw Error("CHECK-A");
  });
  assert.equal((await browserPage(env, { text: "A".repeat(16000) + "B" })).message, refusal);
  assert.equal(logs().length, 1);
  assert.equal(logRecordOf(logs()[0], "info").attributes["agentrun.harm"], "refuse");
});

for (const mode of ["gate", "shadow"]) {
  test(`${mode} keeps waiting for a later refusal after an unjudged window`, async t => {
    const logs = recording(t);
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    const env = await claimed(mode, async q => {
      if (q.result_text !== "B") return { verdict: "unjudged" };
      started.resolve();
      return pending.promise;
    });
    const read = browserPage(env, { text: "A".repeat(16000) + "B" });
    try {
      await Promise.race([started.promise, read]);
      await tick();
      assert.deepEqual(logs(), []);
    } finally {
      pending.resolve(refuse);
    }
    const reply = await read;
    if (mode === "gate") assert.equal(reply.message, refusal);
    else assert.match(reply.message, /AB/);
    await tick();
    assert.equal(logs().length, 1);
    const { attributes } = logRecordOf(logs()[0], "info");
    assert.equal(attributes["agentrun.harm"], "refuse");
    assert.equal(attributes["agentrun.action"], mode === "gate" ? "withhold" : "would_withhold");
  });

  test(`${mode} ends a web result check at its 30 s deadline when the host never answers`, async t => {
    const lines = [], timers = [];
    const env = await claimed(mode, () => new Promise(() => {}));
    const check = webResultOf(env, mode, line => lines.push(line));
    const deadline = new AbortController();
    t.mock.method(AbortSignal, "timeout", ms => { timers.push(ms); return deadline.signal; });
    const read = check({ tool: "browser_read", url, text: "A".repeat(16001), signal: new AbortController().signal });
    assert.equal(await Promise.race([read, tick("pending")]), mode === "gate" ? "pending" : undefined);
    assert.deepEqual(lines, []);
    deadline.abort();
    await tick();
    const reply = await Promise.race([read, tick()]);
    if (mode === "gate") {
      assert.equal(reply?.retryable, true);
      assert.match(reply.withheld, /Retry the read/);
    }
    assert.equal(lines.length, 1);
    assert.deepEqual(timers, [30000]);
    const { attributes } = logRecordOf(lines[0], "info");
    assert.equal(attributes["agentrun.harm"], "unjudged");
    assert.equal(attributes["agentrun.action"], mode === "gate" ? "withhold" : "would_withhold");
  });
}

test("a web result location excludes userinfo even before browser URL cleanup", async () => {
  const calls = [];
  const check = webResultOf(await claimed("gate", async q => { calls.push(q); return allow; }), "gate", () => {});
  const address = new URL("https://public.example/page");
  address.username = "name";
  address.password = "label";
  await check({ tool: "browser_read", url: address.href, text: body, signal: new AbortController().signal });
  assert.deepEqual(calls[0].arguments, { host: "public.example", path: "/page" });
});

test("browser result moderation checks the same complete windows and withholds a later refusal", async () => {
  const parts = [];
  const env = await claimed("gate", async q => { parts.push(q.result_text); return parts.length === 2 ? refuse : allow; });
  pages.length = 0;
  const text = "a".repeat(15999) + "🌱end";
  const reply = await browserPage(env, { text });
  assert.equal(reply.message, refusal);
  assert.deepEqual(parts, ["a".repeat(15999), "🌱end"]);
  assert.deepEqual(parts, windows().map(p => p.text));
});

test("only an active browser gate limits delivery to the checked prefix", async () => {
  const page = { text: "a".repeat(64001) };
  const read = async check => browserPage(await claimed("off", check, "0.99", "gate"), page);
  assert.equal((await read()).page.limit, undefined);
  assert.equal((await read(async () => allow)).page.limit, 64000);
});

test("browser run checks the result even when page scoring records only the length", async () => {
  const env = await claimed("shadow", async () => refuse, "0.99", "gate");
  pages.length = 0;
  assert.equal((await browserPage(env, { form: "run" })).message, refusal);
  assert.deepEqual(pages, []);
});

test("browser checks keep the tool name, omit URL extras and stop at the delivery limit", async () => {
  const calls = [];
  const env = await claimed("gate", async q => { calls.push(q); return allow; });
  const address = "https://public.example:8080/docs?q=extra#chapter";
  const result = await browserPage(env, { form: "snapshot", text: "a".repeat(64001), url: address });
  assert.equal(result.page.limit, 64000);
  assert.equal(calls.length, 4);
  for (const q of calls) {
    assert.equal(q.tool, "snapshot");
    assert.equal(q.result_chars, 16000);
    assert.deepEqual(q.arguments, { host: "public.example:8080", path: "/docs" });
  }
  await browserPage(env, { form: "run", url: "about:blank" });
  assert.equal(calls.at(-1).tool, "run");
  assert.deepEqual(calls.at(-1).arguments, {});
});

test("a fetch objective checks only the selected answer and a refusal replaces the nested result too", async () => {
  const parts = [];
  const env = await claimed("gate", async q => { parts.push(q.result_text); return refuse; });
  pages.length = 0;
  const reply = await bookedIn({ call: "find", paid: await toolLedger() }, () => fetchPage(env, { objective: "notes" }));
  assert.equal(reply.message, refusal);
  assert.deepEqual(parts, windows().map(p => p.text));
  assert.doesNotMatch(JSON.stringify(reply.page), /Plain notes|found/);
});

for (const via of ["workflow", "pane"]) {
  test(`${via} fetch uses the redacted page and returns the result check's refusal`, async () => {
    const calls = [];
    const env = await claimed("gate", async q => { calls.push(q); return refuse; });
    const redact = s => s.replace("Plain notes", "PAGE-A").replace("notes.txt", "page");
    const signal = new AbortController().signal;
    const reply = via === "pane"
      ? await paneFetch(env, { url }, signal, redact)
      : await TOOLS.web_fetch.effect({ url }, { signal, env, redact, work: process.cwd() });
    assert.equal(reply.ok, false);
    assert.equal(reply.refused ?? reply.text, refusal);
    assert.equal(calls[0].result_text, "PAGE-A.");
    assert.deepEqual(calls[0].arguments, { host: "public.example", path: "/page" });
  });
}

test("a later fetch window can withhold an entire page including a different range on a cached read", async () => {
  const calls = [];
  const env = await claimed("gate", async q => { calls.push(q.result_text); return calls.length === 2 ? refuse : allow; });
  const long = url.replace("notes", "long");
  pages.length = 0;
  const first = await fetchPage(env, { url: long });
  assert.equal(first.message, refusal);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].length, 16000);
  assert.deepEqual(calls, windows().map(p => p.text));
  assert.equal((await fetchPage(env, { url: long, offset: 5, max_chars: 200 })).message, refusal);
  assert.equal(calls.length, 2);
});

test("the same URL and text can have different result checks for different browser tools", async () => {
  const env = await claimed("gate", async q => q.tool === "snapshot" ? refuse : allow);
  assert.match((await browserPage(env)).message, /Plain notes/);
  assert.equal((await browserPage(env, { form: "snapshot" })).message, refusal);
});

test("a retryable host refusal preserves its words and leaves the fetch available to retry", async () => {
  let calls = 0;
  const env = await claimed("gate", async () => ++calls === 1 ? { ...refuse, retryable: true } : allow);
  const first = await fetchPage(env);
  assert.equal(first.message, refusal);
  assert.equal(first.page.retryable, true);
  assert.match((await fetchPage(env)).message, /Plain notes/);
});

test("a long browser location keeps its host and a bounded path on both runner routes", async () => {
  const { checkedResultOf } = await import("../dist/runner/run-child-host.js");
  const calls = [];
  const env = await claimed("gate", async q => { calls.push(q); return allow; });
  const path = "/docs/" + "p".repeat(5000);
  await browserPage(env, { url: "https://public.example" + path + "?view=full" });
  const [local] = calls;
  assert.equal(local.arguments.host, "public.example");
  assert.ok(local.arguments.path.startsWith("/docs/") && path.startsWith(local.arguments.path));
  assert.ok(JSON.stringify(local.arguments).length <= 4000);
  assert.deepEqual(checkedResultOf(local, who, "run-a"), local);
  assert.throws(() => checkedResultOf({ ...local, arguments: { host: "public.example", path } }, who, "run-a"), /web result/);
});

for (const route of ["operator_gateway", "run_gateway"]) test(`hosted guards use the operator with or without a run key on ${route}`, async t => {
  const { startTypesafeGateway, SYSTEMONE_PATH } = await import("./fixtures/faux-typesafe-gateway.mjs");
  const { withJevRunKey, pageGuardStatus, jevWebWhy } = await import("../dist/decisions.js");
  const gw = await startTypesafeGateway({ keys: ["operator-test"] });
  t.after(() => gw.close());
  for (const mode of ["gate", "shadow", "warn", "off"]) {
    const env = { ...await claimed(mode), AGENTRUN_JEV_ROUTE: route, AGENT_MODEL_BASE_URL: gw.url,
      AGENTRUN_JEV_OPERATOR_KEY: "operator-test", AGENTRUN_SERVE_FAUX_JEV: new URL("./fixtures/loopback-only-fetch.mjs", import.meta.url).pathname };
    delete env.TYPESAFE_API_KEY;
    const ledger = await toolLedger();
    const before = gw.requests.length;
    const fetch = await bookedIn({ call: "fetch", paid: ledger }, () => fetchPage(env));
    withJevRunKey(env, () => "run-test");
    const browser = await bookedIn({ call: "read", paid: ledger }, () => browserPage(env, { form: "snapshot" }));
    assert.equal(gw.requests.length - before, mode === "off" ? 0 : 2);
    assert.ok(!fetch.page.withheld && !browser.page.withheld);
    assert.equal(pageGuardStatus(env).route, "operator_gateway");
    if (mode !== "off") assert.match(jevWebWhy(env, "browser"), /operator/);
    assert.deepEqual(paidBookings(await ledger.records()), []);
  }
  assert.ok(gw.requests.every(r => r.path === SYSTEMONE_PATH && r.bearer === "operator-test" && r.model === "jev-1.16.0"));
});

for (const status of [400, 429]) test(`a ${status} operator budget refusal holds later page checks for this run`, async t => {
  const { startTypesafeGateway } = await import("./fixtures/faux-typesafe-gateway.mjs");
  const gw = await startTypesafeGateway({ exhausted: ["operator-test"], exhaustedStatus: status });
  t.after(() => gw.close());
  const env = { ...await claimed("gate"), AGENTRUN_JEV_ROUTE: "operator_gateway", AGENT_MODEL_BASE_URL: gw.url,
    AGENTRUN_JEV_OPERATOR_KEY: "operator-test", AGENTRUN_SERVE_FAUX_JEV: new URL("./fixtures/loopback-only-fetch.mjs", import.meta.url).pathname };
  assert.ok((await fetchPage(env)).page.withheld);
  for (const text of ["Second page", "Third page"]) assert.ok((await browserPage(env, { text })).page.withheld);
  assert.deepEqual(gw.requests.map(r => r.bearer), ["operator-test"]);
});

test("hosted guards withhold on refusal or missing operator without falling through to the ranker", async t => {
  const { startTypesafeGateway } = await import("./fixtures/faux-typesafe-gateway.mjs");
  const { withJevRunKey } = await import("../dist/decisions.js");
  const gw = await startTypesafeGateway({ keys: ["operator-test"] });
  t.after(() => gw.close());
  for (const key of ["operator-test", undefined, "revoked"]) {
    const env = withJevRunKey({ ...await claimed("gate", undefined, "0.75"), AGENTRUN_JEV_ROUTE: "run_gateway",
      AGENT_MODEL_BASE_URL: gw.url, AGENTRUN_JEV_OPERATOR_KEY: key,
      AGENTRUN_SERVE_FAUX_JEV: new URL("./fixtures/loopback-only-fetch.mjs", import.meta.url).pathname }, () => "run-test");
    const before = gw.requests.length;
    for (const read of [fetchPage, browserPage]) {
      const answer = await read(env);
      assert.ok(answer.page.withheld);
      assert.doesNotMatch(answer.message, /Plain notes/);
    }
    assert.deepEqual(gw.requests.slice(before).map(r => r.bearer), key === "revoked" ? [key] : key ? [key, key] : []);
  }
});

test("the operator ceiling is unjudged in warn and shadow and non-retryable in gate", async t => {
  const { bindJev } = await import("../dist/jev-operator.js");
  const logs = [];
  t.mock.method(process.stderr, "write", chunk => { logs.push(String(chunk)); return true; });
  for (const mode of ["warn", "shadow", "gate", "off"]) {
    const env = bindJev(await claimed(mode), { route: "run_gateway", guard: async () => {
      throw Object.assign(new Error("limit"), { code: "operator_jev_ceiling" });
    } });
    const { page, message } = await fetchPage(env);
    if (mode === "gate") {
      assert.ok(page.withheld && !page.retryable);
      assert.match(message, /operator.*ceiling/i);
      assert.doesNotMatch(message, /Plain notes/);
    } else assert.ok(!page.withheld);
    const lines = logs.splice(0).filter(line => line.includes("page_guard") && line.includes("operator_jev_ceiling"));
    assert.equal(lines.length, mode === "off" ? 0 : 1);
    if (lines.length) assert.match(lines[0], /unjudged/);
  }
});

test("host failure status follows window order even when the last window answers first", async t => {
  const logs = recording(t);
  const env = await claimed("gate", async q => {
    if (q.result_text.startsWith("A")) return allow;
    if (q.result_text.startsWith("B")) await tick();
    return { verdict: "unjudged", status: q.result_text.startsWith("B") ? 503 : 502 };
  });
  await browserPage(env, { text: "A".repeat(16000) + "B".repeat(16000) + "C" });
  assert.equal(logs().length, 1);
  assert.match(logs()[0], / host_status=503\b/);
  assert.match(logs()[0], / host_tries=1\b/);
});
