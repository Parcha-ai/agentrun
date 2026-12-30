// Pi on a Claude model that checks older thinking, when what stands before that thinking has changed: the real Pi adapter
// and Pi's libraries under the real loop, cap, note, redaction and booking, its model settings the server's own (routeOf).
// The provider is a local fake that, as Anthropic documents its prefix check, refuses a thinking block whose system, tools
// or earlier messages changed after it was made, unless the request asks to drop such blocks (thinking.block_binding, with
// its beta header): then it drops them, answers, and says so in the answer's input_transformations. No network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { quiet, sleep, specCap, STEADY } from "./adapter-pi-cap-support.mjs";
import { hostTools } from "./conformance-pi-adapter.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const { journalSessions } = await import("../dist/runner/sessions.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { harnessLogTo } = await import("../dist/harness-log-sink.js");
const { tierProvider, DROPS_OLD_THINKING } = await import("../dist/port-models.js");
const { subagentTool } = await import("../dist/runner/subagent.js");
const { pickerCandidates } = await import("../dist/model-form.js");

const MODEL = "claude-sonnet-5-6";
const NOTE = "AgentRun server note:";
const content = (value) => (typeof value === "string" ? [{ type: "text", text: value }] : value);
const json = (value) => JSON.stringify(value, (key, v) => (key === "cache_control" ? undefined : v));
const thoughts = (messages) => messages.flatMap((m, i) => (m.role === "assistant" ? content(m.content).filter((b) => b.type === "thinking" || b.type === "redacted_thinking").map((b) => ({ at: i, signature: b.signature ?? b.data })) : []));
const prefixOf = (body, upTo) => [`system ${json(content(body.system ?? []))}`, `tools ${json(body.tools ?? [])}`, ...body.messages.slice(0, upTo).map((m) => `${m.role} ${json(content(m.content).filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking"))}`)];
const BETA = "thinking-binding-controls-2026-08-01";
const REFUSED = "the server refused the setting that drops older thinking; the conversation's requests go without it from here";
const boundWords = "messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to \"drop_block\".";

/** The thinking blocks of `body` that fail the check: those whose system, tools or earlier messages differ from what they
 *  were made after, or whose thinking block before them is not the one they were made after. */
function failing(body, made) {
  const bad = [];
  let previous;
  for (const [n, block] of thoughts(body.messages).entries()) {
    const was = made.get(block.signature);
    if (!was) continue;
    const now = prefixOf(body, block.at);
    if (json(now) !== json(was.prefix) || (n > 0 && previous !== was.previous)) bad.push(block);
    else previous = block.signature;
  }
  return bad;
}

/** What the provider answers about `request`'s older thinking: a refusal in `error`, or the blocks it dropped. */
function checked(request, made) {
  const { thinking } = request.body;
  const binding = thinking?.block_binding;
  const beta = String(request.headers["anthropic-beta"] ?? "").split(",").includes(BETA);
  if (binding && (!beta || thinking.type !== "adaptive")) return { error: { status: 400, type: "invalid_request_error", message: "thinking.block_binding: Extra inputs are not permitted" } };
  const bad = failing(request.body, made);
  if (bad.length && binding?.prefix_mismatch_behavior !== "drop_block") return { error: { status: 400, type: "invalid_request_error", message: boundWords } };
  return { dropped: bad };
}

/** A provider that thinks before each answer. `script(n, request)`: the n-th answer. */
async function thinker(t, script, { thinking = "I should read first.", usage, onRequest } = {}) {
  const made = new Map();
  let answered = 0;
  const provider = await fakeAnthropic({
    reply: async (request) => {
      const early = await onRequest?.(request);
      if (early) return early;
      const { error, dropped } = checked(request, made);
      if (error) return { error };
      const inputTransformations = dropped.map((block) => ({ type: "thinking_dropped", path: `messages.${block.at}.content.0`, reason: "prefix_binding_mismatch" }));
      const said = dropped.length ? { inputTransformations } : {};
      // The summary request offers no tools.
      if (request.tools.length === 0) return { text: "THE-SUMMARY of the files read.", ...said };
      const kept = thoughts(request.messages).filter((block) => !dropped.some((one) => one.signature === block.signature));
      made.set(`sig_fake_${provider.requests.length}`, { prefix: prefixOf(request.body, request.messages.length), previous: kept.at(-1)?.signature });
      return { thinking, ...said, ...script(answered++, request) };
    },
    usage: usage ?? (() => ({ input_tokens: 2_000, output_tokens: 100 })),
  });
  t.after(() => provider.close());
  return { provider, made };
}
const call = { tool: { name: "read", input: {} } };

/** The server's own settings with its own key, at the fake. */
const ownKey = (url) => ({ ANTHROPIC_API_KEY: "not-a-secret", ANTHROPIC_BASE_URL: url });

/** A run of Pi's on `provider` under a cap of `capUsd`. `named`, `env`: the model as a run names it and the server's
 *  settings, routed as the server routes it (routeOf). `tier`: a model named for the run's fast tier, which a subagent
 *  asks for. `read`: what the tool answers, told how often it was called. `hand`: once `hand.asked` resolves, the first
 *  runner lets the run go and a second takes it up, its system prompt with `hand.words` added. `sent`: each request's
 *  body on its way from the proxy to the provider, told its number. `counted`: the provider is at Anthropic's own origin,
 *  where the proxy counts each request's tokens, and its counts are checked as its answers are. `readings`: told each
 *  time a conversation's entries are read newest first. `server`: a server between the proxy and the provider: whether it
 *  leaves out the beta value of the n-th request, and `answered`, called with each answer on its way back. `left`: the
 *  field and the header of each request as it left the proxy. */
async function piRun(t, provider, { capUsd = 0.1, read = () => "hello", window, hand, model = MODEL, named = `anthropic/${model}`, env = ownKey(provider.url), tier, thinking = "low", levels, sent: between, counted, readings, server: inBetween } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agentrun-pi-note-"));
  let server, store;
  const runners = [];
  const logged = [];
  harnessLogTo((line) => logged.push(JSON.parse(line)));
  t.after(async () => {
    harnessLogTo(undefined);
    for (const one of runners) await one.close().catch(() => {});
    await store?.close().catch(() => {});
    await server?.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const route = await routeOf(named, env);
  const tierRoute = tier === undefined ? undefined : await routeOf(tier, env, "fast");
  const price = { input: route.cost.input, output: route.cost.output, cacheRead: route.cost.cacheRead, cacheWrite: route.cost.cacheWrite };
  const capModel = { id: route.model, api: "anthropic-messages", price, outputCeiling: route.outputCeiling };
  const counts = [];
  let forwarded = 0;
  const left = [];
  // The proxy's way out, where a row watches or changes what leaves it.
  const out = counted || between || inBetween ? async (url, init) => {
    const at = new URL(url);
    const n = ++forwarded;
    const body = between ? between(String(init.body), n) : init.body;
    if (inBetween) {
      const headers = new Headers(init.headers);
      left.push(asks({ body: JSON.parse(body), headers: Object.fromEntries(headers) }));
      if (inBetween.leavesOutBeta?.(n)) headers.delete("anthropic-beta");
      const answer = await fetch(`${provider.url}${at.pathname}${at.search}`, { ...init, body, headers });
      return inBetween.answered?.(answer, init, server) ?? answer;
    }
    if (counted && at.pathname.endsWith("/count_tokens")) {
      const headers = Object.fromEntries(new Headers(init.headers));
      const verdict = checked({ body: JSON.parse(body), headers }, counted);
      counts.push({ body: JSON.parse(body), headers, status: verdict.error ? 400 : 200 });
      if (verdict.error) return Response.json({ type: "error", error: verdict.error }, { status: 400 });
    }
    return fetch(`${provider.url}${at.pathname}${at.search}`, { ...init, body });
  } : route.fetch;
  server = await openSqliteStore({ dataDir: dir, role: "server" });
  store = await openSqliteStore({ dataDir: dir, role: "runner" });
  await server.agents.create({ id: "agent-1", name: "Cap" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const asked = [];
  let reads = 0;
  const tool = { name: "read", replaySafe: true, run: async () => read(++reads) };
  const counting = (harness) => {
    const open = harness.conversation.bind(harness);
    harness.conversation = async (...args) => {
      const conversation = await open(...args);
      if (!conversation || conversation.counted) return conversation;
      const entries = conversation.entries.bind(conversation);
      return Object.assign(conversation, { counted: true, entries: (query, limit, cursor, context) => {
        if (query.order === "descending" && cursor === undefined) readings();
        return entries(query, limit, cursor, context);
      } });
    };
  };
  const start = (name) => {
    const system = ["Answer briefly.", ...(name === "runner-b" && hand.words ? [hand.words] : [])];
    const loop = createAdapterLoop(async (_claim, run) => (readings && counting(run.harness), {
      adapter: piAdapter({
        run, redact: run.redact, model: route.model, like: { ...route.like, ...(window ? { contextWindow: window } : {}), ...(levels ? { thinkingLevelMap: levels } : {}) }, price: route.price,
        provider: counted ? { ...route.provider, origin: "https://api.anthropic.com" } : route.provider,
        ...(out ? { fetch: out } : {}),
        ...(tierRoute ? { tiers: new Map([["fast", out ? { ...tierRoute, fetch: out } : tierRoute]]), tools: [subagentTool({ granted: [], sessionNames: () => [], tier: () => ({ ref: { provider: tierProvider("fast"), modelId: tierRoute.model } }) })] } : {}),
      }),
      session: { key: "root", label: "root", system, tools: hostTools({ read: tool }), context: "fresh", thinking, ...(window ? { contextWindow: window } : {}) },
      input: "Read the file.",
      hooks: quiet,
      gate: () => "allow",
      cap: specCap(capUsd),
      runCap: { capUsd: () => capUsd, modelOf: () => capModel, judged: (request, answer) => void asked.push({ noted: request.noted === true, holdUsd: answer.holdUsd }) },
    }), { restartLimit: MAX_RESTARTS });
    const one = startRunner({ store, createLoop: loop, name, ...STEADY });
    runners.push(one);
    return one;
  };
  const first = start("runner-a");
  if (hand) {
    await hand.asked;
    await first.close();
    start("runner-b");
  }
  let row;
  for (const from = Date.now(); ; await sleep(20)) {
    row = await server.runs.get("run-1");
    if (row.state !== "running" && row.state !== "queued" && row.runner === null) break;
    assert.ok(Date.now() - from < 90_000, `the run settles: ${JSON.stringify(row)}`);
  }
  const state = await store.runs.get("run-1");
  const harness = await Harness.open(store.journal({ runId: "run-1", runner: "test-reader", epoch: state.epoch, until: 0, from: state.state }), { models: createModels(), registry: createRegistry(), onReport: () => {}, readOnly: true }, ctx);
  let spend, entries;
  try {
    const sessions = journalSessions(harness, ctx, store);
    const [key] = await sessions.keys();
    const spent = sessionSpendOf(await sessions.read(key));
    spend = { total: spent.spentUsd, requests: spent.figures.map((f) => f.usd) };
    const root = await harness.root(ctx);
    entries = [];
    for (let cursor; ; ) {
      const page = await root.entries({ order: "ascending" }, 500, cursor, ctx);
      entries.push(...page.items);
      if (page.next === undefined) break;
      cursor = page.next;
    }
  } finally {
    await harness.close(ctx);
  }
  const sent = provider.messages();
  return {
    route,
    left,
    refused: logged.filter((line) => line.message === REFUSED).map(({ model: of, status }) => ({ model: of, status })),
    logged,
    state: row.state,
    sent,
    counts,
    asked,
    spend,
    price,
    kinds: entries.map((e) => e.kind),
    errors: entries.flatMap((e) => (e.model ?? []).filter((m) => m.stopReason === "error").map((m) => m.errorMessage)),
    said: logged.filter((line) => line.message === "the provider dropped older thinking from a request it answered").map(({ model: of, dropped, why, level }) => ({ model: of, dropped, why, ...(level ? { level } : {}) })),
  };
}

/** The field and the header, as they left the proxy for the provider. */
const asks = (request) => ({ binding: request.body.thinking?.block_binding?.prefix_mismatch_behavior, beta: String(request.headers["anthropic-beta"] ?? "").split(",").includes(BETA) });
const ASKS = { binding: "drop_block", beta: true };
const NEITHER = { binding: undefined, beta: false };
/** The older thinking a request holds, by signature. */
const held = (request) => thoughts(request.messages).map((b) => b.signature);
const noted = (request) => JSON.stringify(request.messages).includes(NOTE);
/** Every request answered, asking for the drop, and the run ended. */
function wentOn(ran) {
  assert.deepEqual(ran.errors, []);
  assert.equal(ran.state, "ended");
  for (const request of ran.sent) {
    assert.equal(request.status, 200);
    assert.deepEqual(asks(request), ASKS);
  }
}
/** `n` calls of the tool, then words. */
const calls = (n) => (k) => (k < n ? call : { text: "All read." });

for (const [name, thinking] of [["with text in the thinking", "I should read first."], ["with empty thinking and a signature", ""]]) {
  test(`the note comes and goes with no shortening between, ${name}: the thinking is sent, dropped, and the run ends`, { timeout: 60_000 }, async (t) => {
    const { provider } = await thinker(t, calls(1), { thinking });
    const ran = await piRun(t, provider);
    wentOn(ran);
    assert.deepEqual(ran.sent.map(noted), [true, false]);
    assert.deepEqual(held(ran.sent[1]), ["sig_fake_1"], "the older thinking is in the request, signed");
    assert.equal(ran.kinds.includes("pi.compaction"), false);
    assert.deepEqual(ran.said, [{ model: MODEL, dropped: 1, why: "note" }]);
    // An answer that dropped blocks is booked from its own usage, once, and nothing stays held for it.
    const each = (2_000 * ran.price.input + 100 * ran.price.output) / 1e6;
    assert.deepEqual(ran.spend.requests, [each, each]);
    assert.equal(ran.spend.total, 2 * each);
    assert.equal(ran.asked.length, 2);
  });
}

test("Pi's own summary: the kept thinking is dropped, its line says summary", { timeout: 120_000 }, async (t) => {
  // Pi writes its summary beside the turn: the model calls the tool until a request holds that summary, then says its last words.
  const summed = (request) => request.text.includes("THE-SUMMARY");
  const { provider } = await thinker(t, (k, request) => (summed(request) || k >= 20 ? { text: "All read." } : call), { usage: (request) => ({ input_tokens: Math.ceil(request.text.length / 4), output_tokens: 100 }) });
  const ran = await piRun(t, provider, { capUsd: 50, window: 60_000, read: (n) => `FILE-${n}. ${"word ".repeat(8_000)}` });
  wentOn(ran);
  const summary = ran.sent.findIndex((request) => request.tools.length === 0);
  assert.ok(summary > 0);
  assert.deepEqual(asks(ran.sent[summary]), ASKS, "the summary request is Pi's too");
  const after = ran.sent.find(summed);
  assert.ok(after, "a request holds the summary");
  assert.ok(held(after).length > 0, "the request after the summary holds older thinking");
  assert.ok(ran.said.length > 0);
  for (const line of ran.said) assert.deepEqual([line.why, line.level], ["summary", undefined]);
});

test("an earlier result that changed: dropped, and the line warns of neither", { timeout: 60_000 }, async (t) => {
  const { provider } = await thinker(t, calls(2));
  // From the third request on, the earlier result's word is another one.
  const ran = await piRun(t, provider, { capUsd: 50, read: () => "read it in the morning", sent: (body, n) => (n < 3 ? body : body.replace("morning", "evening")) });
  wentOn(ran);
  assert.ok(JSON.stringify(ran.sent[1].messages).includes("morning"));
  assert.ok(JSON.stringify(ran.sent[2].messages).includes("evening"));
  assert.deepEqual(ran.said, [{ model: MODEL, dropped: 1, why: "neither", level: "warn" }]);
});

test("a note two answers back explains no later drop: its own line says note, the changed result's says neither and warns", { timeout: 60_000 }, async (t) => {
  const { provider } = await thinker(t, calls(4));
  // The cap's note is in the first request alone. From the fourth on, the first result's word is another one.
  const ran = await piRun(t, provider, { read: (n) => (n === 1 ? "read it in the morning" : "hello"), sent: (body, n) => (n < 4 ? body : body.replace("morning", "evening")) });
  assert.deepEqual([ran.state, ran.errors], ["ended", []]);
  assert.deepEqual(ran.sent.map(noted).slice(0, 4), [true, false, false, false]);
  assert.deepEqual(ran.said, [{ model: MODEL, dropped: 1, why: "note" }, { model: MODEL, dropped: 3, why: "neither", level: "warn" }]);
});

/** A second runner takes the run up with its second request open. */
const handover = (words) => {
  let asked;
  const hand = { words, asked: new Promise((resolve) => (asked = resolve)) };
  let open = false;
  return { hand, onRequest: async (request) => {
    if (open || request.messages.length < 3) return;
    open = true;
    asked();
    await sleep(3_000);
    return { text: "never read" };
  } };
};

test("a second runner adds no words before the thinking: nothing is dropped, no line", { timeout: 60_000 }, async (t) => {
  const { hand, onRequest } = handover();
  const { provider } = await thinker(t, calls(1), { onRequest });
  const ran = await piRun(t, provider, { capUsd: 50, hand });
  wentOn(ran);
  assert.equal(ran.sent.length, 3);
  assert.deepEqual([ran.sent[2].body.system, ran.sent[2].body.messages.length], [ran.sent[1].body.system, 3]);
  assert.deepEqual(ran.said, []);
});

test("words a second runner adds before the thinking: dropped, the run ends, and the line warns of neither", { timeout: 60_000 }, async (t) => {
  const { hand, onRequest } = handover("Your previous turn was interrupted.");
  const { provider } = await thinker(t, calls(1), { onRequest });
  const ran = await piRun(t, provider, { capUsd: 50, hand });
  wentOn(ran);
  assert.ok(JSON.stringify([ran.sent[2].body.system, ran.sent[2].messages]).includes("previous turn was interrupted"));
  assert.deepEqual(ran.said, [{ model: MODEL, dropped: 1, why: "neither", level: "warn" }]);
});

for (const model of [MODEL, "claude-opus-5-6"]) {
  test(`an ordinary turn on ${model}: the field and the header are there, nothing is dropped, no line`, { timeout: 60_000 }, async (t) => {
    const { provider } = await thinker(t, calls(1));
    const ran = await piRun(t, provider, { capUsd: 50, model });
    wentOn(ran);
    // A server that takes both is asked everything once.
    assert.equal(ran.sent.length, 2);
    assert.deepEqual([ran.said, ran.refused], [[], []]);
    // The bytes that left the proxy: the field as written, and the one beta.
    for (const request of ran.sent) {
      assert.deepEqual(request.body.thinking, { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } });
      assert.equal(request.headers["anthropic-beta"], BETA);
    }
  });
}

test("a model not on the list is sent neither the field nor the header", { timeout: 60_000 }, async (t) => {
  const provider = await fakeAnthropic({ reply: () => ({ text: "Done." }) });
  t.after(() => provider.close());
  const ran = await piRun(t, provider, { capUsd: 50, model: "claude-sonnet-4-6" });
  assert.equal(ran.state, "ended");
  assert.deepEqual(ran.sent.map(asks), [NEITHER]);
});

// The catalog lets neither model on the list switch thinking off (Pi raises "off" to low), so a description that does.
test("thinking switched off: neither the field nor the header", { timeout: 60_000 }, async (t) => {
  const provider = await fakeAnthropic({ reply: () => ({ text: "Done." }) });
  t.after(() => provider.close());
  const ran = await piRun(t, provider, { capUsd: 50, thinking: "off", levels: {} });
  assert.equal(ran.state, "ended");
  assert.deepEqual(ran.sent.map((r) => r.body.thinking), [{ type: "disabled" }]);
  assert.deepEqual(ran.sent.map(asks), [NEITHER]);
});

test("counting tokens after a break: the count takes the field and the header, and is answered", { timeout: 60_000 }, async (t) => {
  const { provider, made } = await thinker(t, calls(1));
  const ran = await piRun(t, provider, { counted: made });
  wentOn(ran);
  assert.deepEqual(ran.counts.map((count) => count.status), [200, 200]);
  for (const count of ran.counts) assert.deepEqual(asks(count), ASKS);
  assert.equal(held(ran.counts[1].body).length, 1, "the count after the break holds the older thinking");
  assert.deepEqual(ran.said.map((line) => line.why), ["note"]);
});

/** A provider whose n-th answer says it dropped `drops[n]` blocks: a call until the last, then words. */
async function dropping(t, drops, { onRequest } = {}) {
  let n = 0;
  const provider = await fakeAnthropic({
    reply: async (request) => {
      const early = await onRequest?.(request);
      if (early) return early;
      const inputTransformations = Array.from({ length: drops[n] }, (_, k) => ({ type: "thinking_dropped", path: `messages.${k}.content.0`, reason: "prefix_binding_mismatch" }));
      return { ...(n++ < drops.length - 1 ? call : { text: "All read." }), inputTransformations };
    },
  });
  t.after(() => provider.close());
  return provider;
}

test("the line comes once for a conversation and again only when more blocks are dropped, and only a line reads it", { timeout: 60_000 }, async (t) => {
  let readings = 0;
  const ran = await piRun(t, await dropping(t, [1, 1, 1, 2]), { capUsd: 50, readings: () => readings++ });
  assert.equal(ran.state, "ended");
  assert.deepEqual(ran.said.map((line) => line.dropped), [1, 2]);
  assert.equal(readings, 2);
});

test("a second runner does not say a conversation's line again", { timeout: 60_000 }, async (t) => {
  const { hand, onRequest } = handover();
  const ran = await piRun(t, await dropping(t, [1, 1], { onRequest }), { capUsd: 50, hand });
  assert.equal(ran.state, "ended");
  assert.equal(ran.said.length, 1);
});

/** The nine models that check older thinking, as a person names them on Anthropic's own key. */
const NINE = ["claude-fable-5-2", "claude-mythos-5-2", "claude-mythos-5-1", "claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
/** Where `name` runs here: on the server's own key, or, for one pi-ai's catalog does not list there, on a model gateway
 *  that takes bare ids. */
const namedOn = (name, url) =>
  builtinModels().getModel("anthropic", name)
    ? { named: `anthropic/${name}`, env: ownKey(url) }
    : { named: `anthropic/${name}`, env: { AGENT_MODEL_BASE_URL: "https://gateway.invalid", AGENT_MODEL_API_KEY: "not-a-secret", AGENT_MODEL_GATEWAY_IDS: "bare" } };
/** The proxy's way out to the fake, whatever the route's origin. */
const through = (body) => body;

for (const name of NINE) {
  test(`${name}, as the run's own model and as a tier's: the field and the header are there`, { timeout: 60_000 }, async (t) => {
    const provider = await fakeAnthropic({ reply: (request) => (request.tools.includes("subagent") && request.messages.length === 1 ? { tool: { name: "subagent", input: { prompt: "Say done.", model: "fast" } } } : { text: "Done." }) });
    t.after(() => provider.close());
    const on = namedOn(name, provider.url);
    const own = await piRun(t, provider, { capUsd: 50, ...on, sent: through });
    assert.equal(own.state, "ended");
    assert.deepEqual(own.sent.map((r) => [r.body.model, asks(r)]), [[own.route.model, ASKS]]);
    // The run's effort by name, on a model pi-ai's catalog lists or not.
    assert.deepEqual([own.sent[0].body.thinking.type, own.sent[0].body.output_config], ["adaptive", { effort: "low" }]);
    const before = provider.requests.length;
    // The run's own model is one that is sent neither, so what carries them is the tier's.
    const tiered = await piRun(t, provider, { capUsd: 50, ...on, named: on.named.replace(name, "claude-sonnet-4-6"), tier: on.named, sent: through });
    assert.equal(tiered.state, "ended");
    const sent = tiered.sent.slice(before).map((r) => [r.body.model, asks(r)]);
    assert.deepEqual(sent.filter(([id]) => id === own.route.model), [[own.route.model, ASKS]], "the tier's one request");
    assert.ok(sent.filter(([id]) => id !== own.route.model).every(([, asked]) => asked.binding === undefined && !asked.beta), JSON.stringify(sent));
  });
}

/** The Claude models before the check: neither the field nor the header is for them. */
const BEFORE = ["claude-haiku-4-5", "claude-haiku-4-5-20251001", "claude-opus-4-5", "claude-opus-4-5-20251101", "claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8", "claude-opus-5", "claude-sonnet-4-6", "claude-sonnet-5", "claude-fable-5"];

test("every Claude model the server offers pi on Anthropic's key is on the list or from before the check: a newer, dated or prefixed id is named here first", { timeout: 60_000 }, async () => {
  const env = ownKey("http://127.0.0.1:1");
  const offered = new Set([...builtinModels().getModels("anthropic").map((model) => `anthropic/${model.id}`), ...(await pickerCandidates(env, "pi")).filter((name) => name.includes("claude"))]);
  assert.ok(offered.size > 10);
  const unknown = [];
  for (const named of offered) {
    const { model } = await routeOf(named, env);
    if (!DROPS_OLD_THINKING.has(model) && !BEFORE.includes(model)) unknown.push(`${named} is sent as ${model}`);
  }
  assert.deepEqual(unknown, []);
  // With OpenRouter's key alone the server offers OpenRouter's names, whose route keeps the vendor's prefix and dot and
  // translates the request: each is one of the same models, or from before the check.
  const router = { OPENROUTER_API_KEY: "not-a-secret" };
  const routed = (await pickerCandidates(router, "pi")).filter((name) => name.includes("claude"));
  assert.ok(routed.length > 0);
  for (const named of routed) {
    const route = await routeOf(named, router);
    assert.equal(route.model, named.slice("openrouter/".length));
    assert.notEqual(route.provider.fetch ?? route.fetch, undefined, `${named} is translated`);
    const own = route.model.slice("anthropic/".length).replaceAll(".", "-");
    assert.ok(DROPS_OLD_THINKING.has(own) || BEFORE.includes(own), `${named} is sent as ${route.model}`);
  }
});

test("the route takes a gateway's own prefix off; a gateway that takes ids whole is sent the vendor's, with neither the field nor the header", { timeout: 60_000 }, async (t) => {
  const gateway = { AGENT_MODEL_BASE_URL: "https://gateway.invalid", AGENT_MODEL_API_KEY: "not-a-secret" };
  const provider = await fakeAnthropic({ reply: () => ({ text: "Done." }) });
  t.after(() => provider.close());
  const off = await piRun(t, provider, { capUsd: 50, named: `agent-model/${MODEL}`, env: gateway, sent: through });
  const whole = await piRun(t, provider, { capUsd: 50, named: `anthropic/${MODEL}`, env: gateway, sent: through });
  assert.deepEqual(provider.messages().map((r) => [r.body.model, asks(r)]), [[MODEL, ASKS], [`anthropic/${MODEL}`, NEITHER]]);
  assert.deepEqual([off.state, whole.state], ["ended", "ended"]);
});

test("an answer that dropped blocks and reports cache written and read is booked by its own figures, once", { timeout: 60_000 }, async (t) => {
  const used = { input_tokens: 1_000, output_tokens: 100, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 3_000, cache_creation: { ephemeral_5m_input_tokens: 3_000, ephemeral_1h_input_tokens: 0 } };
  const provider = await fakeAnthropic({ reply: () => ({ text: "Done.", inputTransformations: [{ type: "thinking_dropped", path: "messages.0.content.0", reason: "prefix_binding_mismatch" }] }), usage: () => used });
  t.after(() => provider.close());
  const ran = await piRun(t, provider, { capUsd: 50 });
  const usd = (used.input_tokens * ran.price.input + used.output_tokens * ran.price.output + used.cache_read_input_tokens * ran.price.cacheRead + used.cache_creation_input_tokens * ran.price.cacheWrite) / 1e6;
  assert.ok(ran.price.cacheRead > 0 && ran.price.cacheWrite > 0);
  assert.deepEqual(ran.spend.requests, [usd]);
  assert.equal(ran.spend.total, usd);
  assert.equal(ran.said.length, 1);
});

/** A server between that passes the body on and leaves out the `anthropic-beta` value, from the `from`-th request on. */
const leavesOut = (from = 1) => ({ leavesOutBeta: (n) => n >= from });
const statuses = (ran) => ran.sent.map((request) => request.status);

test("a server that leaves out the beta value: the request goes once more without the field and the value, and so does the conversation from there", { timeout: 60_000 }, async (t) => {
  const { provider } = await thinker(t, calls(2));
  const ran = await piRun(t, provider, { capUsd: 50, server: leavesOut() });
  assert.deepEqual([ran.state, ran.errors], ["ended", []]);
  assert.deepEqual(statuses(ran), [400, 200, 200, 200]);
  assert.deepEqual(ran.left, [ASKS, NEITHER, NEITHER, NEITHER]);
  // Nothing else of the request changed: the thinking stays adaptive.
  const { block_binding, ...kept } = ran.sent[0].body.thinking;
  assert.equal(kept.type, "adaptive");
  assert.deepEqual(ran.sent[1].body, { ...ran.sent[0].body, thinking: kept });
  assert.deepEqual(ran.refused, [{ model: MODEL, status: 400 }]);
  assert.equal(JSON.stringify(ran.logged.filter((line) => line.message === REFUSED)).includes("Read the file"), false);
  // Three turns: three admissions and three bookings, the refused try in the first of them and booked nothing.
  const each = (2_000 * ran.price.input + 100 * ran.price.output) / 1e6;
  assert.equal(ran.asked.length, 3);
  assert.deepEqual(ran.spend.requests, [each, each, each]);
});

test("the same with the process replaced: the next runner is refused no request", { timeout: 60_000 }, async (t) => {
  const { hand, onRequest } = handover();
  const { provider } = await thinker(t, calls(1), { onRequest });
  const ran = await piRun(t, provider, { capUsd: 50, hand, server: leavesOut() });
  assert.deepEqual([ran.state, ran.errors], ["ended", []]);
  // The first runner's refused request, its second try and its open request; then the second runner's one request.
  assert.deepEqual(ran.left, [ASKS, NEITHER, NEITHER, NEITHER]);
  assert.deepEqual(statuses(ran), [400, 200, 200, 200]);
  assert.equal(ran.refused.length, 1);
});

test("a cap that limits the output: the second try goes under the same admission, limited as the first, and is booked once", { timeout: 60_000 }, async (t) => {
  const { provider } = await thinker(t, calls(0));
  const ran = await piRun(t, provider, { capUsd: 0.02, server: leavesOut() });
  assert.deepEqual([ran.state, ran.errors], ["ended", []]);
  assert.deepEqual(statuses(ran), [400, 200]);
  assert.ok(ran.sent[0].body.max_tokens < ran.route.outputCeiling, "the cap limits the answer");
  assert.equal(ran.sent[1].body.max_tokens, ran.sent[0].body.max_tokens);
  assert.equal(ran.asked.length, 1);
  assert.deepEqual(ran.spend.requests, [(2_000 * ran.price.input + 100 * ran.price.output) / 1e6]);
});

test("a 400 about something else is tried no second time", { timeout: 60_000 }, async (t) => {
  const { provider } = await thinker(t, calls(1), { onRequest: () => ({ error: { status: 400, type: "invalid_request_error", message: "messages: at least one message is required" } }) });
  const ran = await piRun(t, provider, { capUsd: 50, server: {} });
  assert.deepEqual(statuses(ran), [400]);
  assert.deepEqual(ran.left, [ASKS]);
  assert.deepEqual(ran.refused, []);
});

test("a signature refusal with the field sent is tried no second time and switches nothing off", { timeout: 60_000 }, async (t) => {
  // As a provider answers a request whose beta value it did not see: it names the field and the value as advice.
  const words = `${boundWords} That setting requires the \`${BETA}\` value in the \`anthropic-beta\` header.`;
  let asked = 0;
  // Worded so that Pi asks again, which is the conversation's next request.
  const { provider } = await thinker(t, calls(0), { onRequest: () => (asked++ > 0 ? undefined : { error: { status: 400, type: "invalid_request_error", message: `${words} (upstream overloaded)` } }) });
  const ran = await piRun(t, provider, { capUsd: 50, server: {} });
  assert.deepEqual(ran.left, [ASKS, ASKS]);
  assert.deepEqual(statuses(ran), [400, 200]);
  assert.deepEqual(ran.refused, []);
});

test("a signature refusal of a request without the field is tried no second time, and ends as it does", { timeout: 60_000 }, async (t) => {
  // The note goes after the first request, and the server takes no drop: the second is refused for its history.
  const { provider } = await thinker(t, calls(1));
  const ran = await piRun(t, provider, { server: leavesOut() });
  assert.deepEqual(ran.left, [ASKS, NEITHER, NEITHER]);
  assert.deepEqual(statuses(ran), [400, 200, 400]);
  assert.equal(ran.state, "failed");
  assert.equal(ran.errors.length, 1);
  assert.ok(ran.errors[0].includes("bound to a different conversation"), ran.errors[0]);
});

test("a second try refused for a changed history ends the request as such a refusal does: no third try", { timeout: 60_000 }, async (t) => {
  // From the second request on, where the note has gone, the server between leaves the value out.
  const { provider } = await thinker(t, calls(1));
  const ran = await piRun(t, provider, { server: leavesOut(2) });
  assert.deepEqual(ran.left, [ASKS, ASKS, NEITHER]);
  assert.deepEqual(statuses(ran), [200, 400, 400]);
  assert.equal(ran.state, "failed");
  assert.equal(ran.errors.length, 1);
  assert.ok(ran.errors[0].includes("bound to a different conversation"), ran.errors[0]);
  assert.equal(ran.refused.length, 1);
});

test("a person stops the turn between the two tries: nothing more is sent, and the stop holds", { timeout: 60_000 }, async (t) => {
  const { provider } = await thinker(t, calls(1));
  const answered = (answer, init, server) => {
    if (answer.status !== 400) return;
    // The refusal reaches the proxy whole, and the stop before its end is read: after the first try, before the second.
    let told = false;
    const body = new ReadableStream({ pull: async (controller) => {
      if (!told) {
        told = true;
        return controller.enqueue(new Uint8Array(await answer.arrayBuffer()));
      }
      await sendCommand(server, "run-1", { kind: "stop", body: {} });
      while (!init.signal.aborted) await sleep(20);
      controller.close();
    } }, { highWaterMark: 0 });
    return new Response(body, { status: answer.status, headers: { "content-type": "application/json" } });
  };
  const ran = await piRun(t, provider, { capUsd: 50, server: { ...leavesOut(), answered } });
  assert.equal(ran.state, "stopped");
  assert.deepEqual(ran.left, [ASKS]);
  assert.equal(ran.sent.length, 1);
  assert.equal(ran.refused.length, 1, "the refusal was read before the stop");
  assert.equal(ran.spend.total, 0);
});
