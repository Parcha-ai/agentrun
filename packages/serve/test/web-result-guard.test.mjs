import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { logRecordOf } from "../dist/otel/logs.js";
import { claimSecrets } from "../dist/runner/claim-secrets.js";
import { paneFetch } from "../dist/runner/pane-web.js";
import { TOOL_PLANE_ENV } from "../dist/tool-plane.js";
import { TOOL_VALUE } from "../dist/result.js";
import { TOOLS } from "../dist/tools.js";
import { webFetchTool } from "../dist/web-fetch.js";
import { webOf } from "../dist/web-run.js";
import { CANARY } from "./fixtures/faux-jev.mjs";
import { pages } from "./fixtures/faux-guard-page.mjs";

const url = "http://public.example/notes.txt";
const body = "Plain notes.";
const refusal = "RESULT-LINE-A";
const allow = { verdict: "allow" };
const refuse = { verdict: "refuse", text: refusal, reason_class: "sample" };
const who = { agentId: "agent-a", labels: { batch: "blue" } };

// The run owns the result check. Tool environments can be copies of the claim's environment.
async function claimed(mode, check, threshold = "0.99") {
  const plane = { web_fetch: "kernel" };
  const env = await claimSecrets({
    env: {}, store: {}, webResult: check ? { ...who, check } : undefined,
  }, { kind: "agentic", body: { tools: ["web_fetch"] } }, { plane }, "run-a");
  return {
    ...env,
    AGENTRUN_SERVE_FAUX: "1",
    AGENTRUN_SERVE_FAUX_JEV: new URL("./fixtures/faux-guard-page.mjs", import.meta.url).pathname,
    AGENTRUN_SERVE_FAUX_WEB: new URL("./fixtures/faux-web.mjs", import.meta.url).pathname,
    TYPESAFE_API_KEY: CANARY,
    [TOOL_PLANE_ENV]: JSON.stringify(plane),
    AGENTRUN_PAGE_GUARD: mode,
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
  return { message: delivery.withheld ?? delivery.show(body), page: delivery.withheld ? delivery : { limit: delivery.limit } };
}

function recording(t) {
  const lines = [];
  t.mock.method(process.stderr, "write", chunk => { lines.push(String(chunk)); return true; });
  return () => lines.filter(line => line.includes("result_guard"));
}

for (const [tool, read] of [["web_fetch", fetchPage], ["browser_read", browserPage]]) {
  test(`${tool} gate returns only the host's result line and the claim supplies identity`, async t => {
    const logs = recording(t);
    const calls = [];
    const env = await claimed("gate", async q => { calls.push(q); return refuse; });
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
    assert.equal(attributes["agentrun.surface"], "web");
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
        const expected = await read(await claimed(mode), args);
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
        assert.equal(attributes["agentrun.harm"], answer.verdict);
        assert.equal(attributes["agentrun.action"], action);
        assert.doesNotMatch(logs()[0], /Plain notes|RESULT-LINE-A/);
      });
    }
  }
}

test("browser result moderation checks the same complete windows and withholds a later refusal", async () => {
  const parts = [];
  const env = await claimed("gate", async q => { parts.push(q.result_text); return parts.length === 2 ? refuse : allow; });
  pages.length = 0;
  const text = "a".repeat(15999) + "🌱end";
  const reply = await browserPage(env, { text });
  assert.equal(reply.message, refusal);
  assert.deepEqual(parts, ["a".repeat(15999), "🌱end"]);
  assert.deepEqual(parts, pages.map(p => p.text));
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
  const reply = await fetchPage(env, { objective: "notes" });
  assert.equal(reply.message, refusal);
  assert.deepEqual(parts, pages.map(p => p.text));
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
  assert.deepEqual(calls, pages.map(p => p.text));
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
