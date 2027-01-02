// A run on a person's OpenCode Go plan (src/opencode-go.ts, src/harness-opencode/host/go.ts): the opencode harness's own
// adapter as this server builds it (opencodeOf), the stand-in for `opencode serve`, and a fake Go over HTTP that speaks the
// Responses API and the usage endpoint. The key is a made-up marker. No network beyond loopback, no OpenCode binary.
import { wholeLines } from "./whole-lines.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { CredentialUnavailable, startModelProxy } from "@parcha/agentrun-kernel/host";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { opencodeOf, OPENCODE_STANDIN_ENV } from "../dist/adapters.js";
import { FETCH_USER_AGENT } from "../dist/fetch-user-agent.js";
import { openCodeAdapter } from "../dist/harness-opencode/index.js";
import { openCodePolicy } from "../dist/harness-opencode/host/policy.js";
import { goFetch, goLimitIn } from "../dist/harness-opencode/host/go.js";
import { harnessOf } from "../dist/harness-table.js";
import { GO_DEFAULT_MODEL, GO_LOGIN_PROVIDER, GO_MODELS, goLimits, withGoPlan } from "../dist/opencode-go.js";
import { providerFor } from "../dist/provider.js";

process.env.AGENTRUN_OPENCODE_STANDIN = "1";
const ROOT = mkdtempSync(join(tmpdir(), "agentrun-opencode-go-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));
/** The stand-in, which first writes down all it was started with: its environment, its command line and its config. */
const FAKE = join(ROOT, "started.mjs");
writeFileSync(FAKE, `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(process.env.FAKE_OPENCODE_TRACE, JSON.stringify({ started: { env: process.env, argv: process.argv, config: JSON.parse(readFileSync(process.env.OPENCODE_CONFIG, "utf8")) } }) + "\\n");
await import(${JSON.stringify(new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url).href)});
`);

const KEY = "marker-first";
const RENEWED = "marker-second";
const RESET = Date.UTC(2030, 0, 2, 3, 4, 5);
const LATER = Date.UTC(2030, 0, 20);
const meters = (over = {}) => ({ usage: { rolling: { status: "ok", percent: 12, resetsAt: new Date(RESET).toISOString() }, weekly: { status: "ok", percent: 40, resetsAt: new Date(LATER).toISOString() }, monthly: { status: "ok", percent: 5, resetsAt: new Date(LATER).toISOString() }, ...over } });
const used = (at = RESET) => ({ status: "rate-limited", percent: 100, resetsAt: new Date(at).toISOString() });

/** An answer in Go's shape, paid from `source`. */
function answer(step, i) {
  const events = step.call
    ? [{ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: `fc_${i}`, call_id: `call_${i}`, name: step.call, arguments: "{}", status: "completed" } }]
    : [{ type: "response.output_text.delta", item_id: `m_${i}`, output_index: 0, content_index: 0, delta: step.text ?? "done" }];
  events.push({ type: "response.completed", response: { id: `resp_${i}`, object: "response", status: "completed", usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 40 }, cost: 0.25, opencode: { billing_source: step.source ?? "go" } } } });
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

/** A fake Go: model request i gets `script[i]` (`{status, body}`, or an answer), and the usage endpoint gets `usage`. */
async function fakeGo(t, script, usage = { body: meters() }) {
  const asked = [];
  const read = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === "GET" && req.url === "/v1/usage") {
      read.push(req.headers);
      return void res.writeHead(usage.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(usage.body ?? {}));
    }
    const i = asked.length;
    asked.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
    const step = script[i] ?? { text: "done" };
    if (step.status) return void res.writeHead(step.status, { "content-type": "application/json" }).end(JSON.stringify(step.body ?? { type: "error", error: { type: "RefusedError", message: "said by the provider" } }));
    res.writeHead(200, { "content-type": "text/event-stream" }).end(answer(step, i));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
  return { asked, read, base: `http://127.0.0.1:${server.address().port}` };
}

/** A session of the adapter this server builds for a run on `go`'s plan. */
async function onGo(t, go, { model = GO_DEFAULT_MODEL, tools = [], refused = async () => undefined, planRefused, contextWindow } = {}) {
  const dir = mkdtempSync(join(ROOT, "t-"));
  const trace = join(dir, "trace.jsonl");
  const lines = [];
  const env = withGoPlan({ [OPENCODE_STANDIN_ENV]: JSON.stringify({ command: process.execPath, args: [FAKE], env: { FAKE_OPENCODE_TRACE: trace } }) }, { token: async () => KEY, refused, hostLogin: { testBaseUrl: go.base, ...(planRefused ? { planRefused } : {}) } });
  let options;
  const adapter = await opencodeOf(env, { model: { provider: "opencode-go", modelId: model }, models: { getModel: () => ({ cost: { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 } }) } }, async () => ({ openCodeAdapter: (given) => openCodeAdapter((options = { ...given, log: (...line) => void lines.push(line) })) }));
  const store = memorySessionStore();
  const [events, booked] = [[], []];
  const spec = { key: "run-example/task", label: "task", system: ["You answer."], tools, context: "fresh", ...(contextWindow ? { contextWindow } : {}) };
  const open = async () => adapter.open(spec, { dir: join(dir, "session"), writer: await store.open(spec.key), models: { beforeRequest: async () => ({}), afterRequest: async (usage) => void booked.push(usage) }, signal: new AbortController().signal, onEvent: (event) => void events.push(event) });
  const session = await open();
  t.after(() => session.close());
  const ends = () => events.filter((event) => event.type === "turn_end");
  /** Every byte this session left in its directory, its log, its events and its bookings. */
  const left = () => [...readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8")), JSON.stringify([lines, events, booked])].join("\n");
  const started = () => wholeLines(readFileSync(trace, "utf8")).flatMap((line) => JSON.parse(line).started ?? []);
  return { session, open, booked, ends, left, started, options: () => options, turn: async (text, s = session) => (await s.send(text), s.turnEnd()) };
}

test("a turn on Go: its requests go to Go's Responses path on the person's key, name one session on every process, in our own user agent, and are booked as the plan's", async (t) => {
  const go = await fakeGo(t, [{ call: "hands_look" }, { text: "Found." }, { text: "Again." }]);
  const look = { name: "look", description: "Look.", inputSchema: { type: "object", properties: {} }, replay: "safe", call: async () => ({ content: [{ type: "text", text: "seen" }] }) };
  const run = await onGo(t, go, { tools: [look] });
  assert.equal((await run.turn("Look.")).status, "completed");
  await run.session.close();
  const again = await run.open();
  t.after(() => again.close());
  assert.equal((await run.turn("And again?", again)).status, "completed");

  assert.equal(go.asked.length, 3);
  for (const { method, url, headers, body } of go.asked) {
    assert.deepEqual([method, url, headers.authorization, headers["user-agent"], body.model], ["POST", "/openai/v1/responses", `Bearer ${KEY}`, FETCH_USER_AGENT, "glm-5.3"]);
    assert.match(headers["x-opencode-session"], /^[0-9a-f]{32}$/, "an id that says nothing of the run");
    assert.equal(headers["x-opencode-session"], go.asked[0].headers["x-opencode-session"]);
  }
  assert.equal(go.read.length, 0, "the usage endpoint is asked only after a refusal");
  assert.deepEqual(run.booked.map(({ billing, input, output, cacheRead, usd }) => ({ billing, input, output, cacheRead, usd })), Array(3).fill({ billing: "plan", input: 60, output: 10, cacheRead: 40, usd: null }));
  assert.ok(run.ends().every((end) => end.planLimit === undefined));
  assert.equal(run.started().length, 2);
  assert.ok(run.started().every(({ config }) => config.provider.openai.options.baseURL.startsWith("http://127.0.0.1:") && !JSON.stringify(config).includes(go.base)), "OpenCode has the proxy's address alone");
  assert.ok(!run.left().includes(KEY), "the key is in nothing the session wrote, nor in what OpenCode was started with");
});

test("401: the reader is asked once, and its new key has the request sent again; with none, the turn fails", async (t) => {
  const renewed = await fakeGo(t, [{ status: 401 }, { text: "Hello." }]);
  const told = [];
  const run = await onGo(t, renewed, { refused: async (sent, refusal) => (told.push([sent, refusal.again]), RENEWED) });
  assert.equal((await run.turn("Hello?")).status, "completed");
  assert.deepEqual(renewed.asked.map(({ headers }) => headers.authorization), [`Bearer ${KEY}`, `Bearer ${RENEWED}`]);
  assert.deepEqual(told, [[KEY, false]]);

  const refused = await fakeGo(t, [{ status: 401 }, { status: 401 }, { status: 401 }]);
  const words = "the login was refused";
  const other = await onGo(t, refused, { refused: async (_sent, { again }) => { if (again) throw new Error(words); return RENEWED; } });
  assert.equal((await other.turn("Hello?")).status, "failed");
  assert.equal(refused.asked.length, 2, "asked once more, and never again");
  for (const { left } of [run, other]) assert.ok(!left().includes(KEY) && !left().includes(RENEWED));
});

test("403: the turn ends at once, in the host's words or our own, and in nothing of Go's", async (t) => {
  const entitlement = { status: 403, body: { type: "error", error: { type: "EntitlementError", message: "said by the provider" } } };
  for (const planRefused of [undefined, (refusal) => `host: ${refusal.why}`]) {
    const go = await fakeGo(t, [entitlement, entitlement]);
    const run = await onGo(t, go, { planRefused });
    const end = await run.turn("Hello?");
    assert.equal(end.status, "failed");
    assert.match(end.error, planRefused ? /host: forbidden/ : /OpenCode Go refused the request \(HTTP 403\)/);
    assert.equal(go.asked.length, 1);
    assert.equal(run.ends()[0].planLimit, undefined, "a refusal of the key is no limit");
    assert.doesNotMatch(run.left(), /said by the provider/);
  }
});

const LIMITED = [
  ["429, a meter used up", 429, meters({ rolling: used() }), { limit: "rolling", status: "rejected", usedPercent: 100, resetsAt: RESET }, /5-hour limit is reached, and resets at 2030-01-02T03:04:05\.000Z/],
  ["429, two meters used up: the one that resets last", 429, meters({ rolling: used(), weekly: used(LATER) }), { limit: "weekly", status: "rejected", usedPercent: 100, resetsAt: LATER }, /weekly limit is reached/],
  ["402, a meter used up", 402, meters({ monthly: used(LATER) }), { limit: "monthly", status: "rejected", usedPercent: 100, resetsAt: LATER }, /monthly limit is reached/],
  ["402, no meter used up", 402, meters(), { status: "rejected" }, /OpenCode Go's limit is reached/],
];
for (const [what, status, usage, planLimit, words] of LIMITED) {
  test(`${what}: the turn ends on the plan's limit, after one request`, async (t) => {
    const go = await fakeGo(t, [{ status }, { status }], { body: usage });
    const run = await onGo(t, go);
    const end = await run.turn("Hello?");
    assert.equal(end.status, "failed");
    assert.match(end.error, words);
    assert.deepEqual(run.ends()[0].planLimit, planLimit);
    assert.deepEqual([go.asked.length, go.read.length], [1, 1]);
    assert.deepEqual([go.read[0].authorization, go.read[0]["user-agent"]], [`Bearer ${KEY}`, FETCH_USER_AGENT]);
    assert.doesNotMatch(run.left(), new RegExp(`said by the provider|${KEY}`));
  });
}

const LOOK = (calls = []) => ({ name: "look", description: "Look.", inputSchema: { type: "object", properties: {} }, replay: "never", call: async (_args, { callId }) => (calls.push(callId), { content: [{ type: "text", text: "seen" }] }) });
/** The text of each user message in a request's input, in order. */
const said = ({ body }) => body.input.filter((item) => item.role === "user").flatMap((item) => item.content.map((part) => part.text));
// Every way the plan ends a turn, and how many model requests that turn makes.
for (const [what, refusal, usage, requests] of [
  ["a used-up limit (429)", { status: 429 }, meters({ rolling: used() }), 1],
  ["a 402", { status: 402 }, meters(), 1],
  ["a 403", { status: 403 }, meters(), 1],
  ["a model the key has not", { status: 404, body: { error: { type: "invalid_request_error", code: "model_not_found", message: "The model `glm-5.3` does not exist" } } }, meters(), 1],
  ["a login its host ended", { status: 401 }, meters(), 1],
  ["an answer the balance paid for", { text: "Half", source: "balance" }, meters(), 1],
  ["an answer the balance paid for, after a tool call the plan paid for", { call: "hands_look" }, meters(), 2],
]) for (const reopened of [false, true]) {
  test(`${what}, then a new message ${reopened ? "after a reopen in a new process" : "in the same session"}: it is a turn of its own, the ended one is never taken up again, and nothing is booked twice`, async (t) => {
    const go = await fakeGo(t, [refusal, ...(requests === 2 ? [{ call: "hands_look", source: "balance" }] : []), { text: "Hello." }], { body: usage });
    const calls = [];
    const run = await onGo(t, go, { tools: [LOOK(calls)], refused: async () => { throw new CredentialUnavailable("the login ended", { endsTurn: true }); } });
    assert.equal((await run.turn("FIRST")).status, "failed");
    assert.equal(run.session.state, "idle", "the ended turn is not open");
    const ranBefore = calls.length;
    const bookedBefore = run.booked.length;
    let session = run.session;
    if (reopened) {
      await session.close();
      session = await run.open();
      t.after(() => session.close());
      assert.equal(session.state, "idle", "nor is it once the session is opened again");
      assert.equal(go.asked.length, requests, "opening the session asks nothing");
    }
    assert.deepEqual(await run.turn("SECOND", session), { status: "completed" });
    assert.equal(go.asked.length, requests + 1, "the new message is one request");
    assert.deepEqual(said(go.asked.at(-1)), ["FIRST", "SECOND"], "each message once, and no recovery note");
    assert.equal(calls.length, ranBefore, "no tool ran again");
    assert.equal(run.booked.length, bookedBefore + 1, "the new answer alone is booked");
    assert.deepEqual(run.ends().map(({ status }) => status), ["failed", "completed"]);
    assert.equal(run.ends()[1].planLimit, undefined);
  });
}

test("402 whose usage cannot be read still ends the turn on the limit, with none named", async (t) => {
  const go = await fakeGo(t, [{ status: 402 }], { status: 500 });
  const run = await onGo(t, go);
  assert.equal((await run.turn("Hello?")).status, "failed");
  assert.deepEqual(run.ends()[0].planLimit, { status: "rejected" });
});

test("429 with no meter used up, or whose usage cannot be read, is a limit on the rate: OpenCode has it as it came, and no plan limit is said", async (t) => {
  for (const usage of [{ body: meters() }, { status: 500 }, { body: { usage: "?" } }]) {
    const go = await fakeGo(t, [{ status: 429, body: { type: "error", error: { type: "RateLimitError", message: "slow down" } } }], usage);
    const run = await onGo(t, go);
    const end = await run.turn("Hello?");
    assert.match(end.error, /slow down/);
    assert.equal(run.ends()[0].planLimit, undefined);
  }
});

test("an answer paid from the person's balance ends the turn: nothing more is asked, and the answer is booked", async (t) => {
  const go = await fakeGo(t, [{ call: "hands_look" }, { call: "hands_look", source: "balance" }, { text: "never asked for" }]);
  const look = { name: "look", description: "Look.", inputSchema: { type: "object", properties: {} }, replay: "safe", call: async () => ({ content: [{ type: "text", text: "seen" }] }) };
  const run = await onGo(t, go, { tools: [look] });
  const end = await run.turn("Look.");
  assert.equal(end.status, "failed");
  assert.match(end.error, /paid from your OpenCode balance/);
  assert.deepEqual(run.ends()[0].planLimit, { status: "rejected", paidFrom: "balance" });
  await run.session.close();
  assert.equal(go.asked.length, 2);
  assert.deepEqual(run.booked.map(({ billing, output, usd }) => ({ billing, output, usd })), Array(2).fill({ billing: "plan", output: 10, usd: null }));
});

test("an answer paid by Go Plus, free, or by the person's own provider key is no limit: the run goes on", async (t) => {
  const go = await fakeGo(t, [{ text: "a", source: "go-plus" }, { text: "b", source: "free" }, { text: "c", source: "byok" }]);
  const run = await onGo(t, go);
  for (const text of ["One.", "Two.", "Three."]) assert.equal((await run.turn(text)).status, "completed");
});

test("a listed model runs with its own limits, and a session's window never raises them", async (t) => {
  const go = await fakeGo(t, []);
  for (const [model, { contextWindow, maxOutputTokens }] of Object.entries(GO_MODELS)) {
    const run = await onGo(t, go, { model });
    assert.deepEqual([run.options().contextWindow, run.options().maxOutputTokens], [contextWindow, Math.min(maxOutputTokens, 64_000)]);
  }
  assert.ok(GO_MODELS[GO_DEFAULT_MODEL]);
  assert.deepEqual(goLimits("no-such-model"), {});
  assert.deepEqual(goLimits("constructor"), {});
  for (const [asked, given] of [[5_000_000, 1_000_000], [200_000, 200_000]]) {
    const run = await onGo(t, go, { contextWindow: asked });
    await run.turn("Hello?");
    const [model] = Object.values(run.started()[0].config.provider.openai.models);
    assert.deepEqual([model.limit.context, model.limit.output, go.asked.at(-1).body.max_output_tokens], [given, 64_000, 64_000]);
  }
});

test("only a claim that carries a reader is on the plan, and it runs a listed Go model on the opencode harness alone", () => {
  const model = { provider: "opencode-go", modelId: "glm-5.3" };
  const plan = { token: async () => KEY, refused: async () => undefined };
  // As on a server today, with a key of OpenCode's or none: no route of this one's.
  for (const env of [{}, { OPENCODE_API_KEY: "example" }]) assert.throws(() => providerFor("openai-responses", env, model, "opencode"));
  const env = withGoPlan({ OPENAI_API_KEY: "example", AGENT_MODEL_BASE_URL: "https://gateway.invalid", AGENT_MODEL_API_KEY: "example" }, plan);
  const { origin, priceModel, billing, modelId } = providerFor("openai-responses", env, model, "opencode");
  assert.deepEqual({ origin, priceModel, billing, modelId }, { origin: "https://opencode.ai/inference/go/openai", priceModel: { provider: GO_LOGIN_PROVIDER, modelId: "glm-5.3" }, billing: "plan", modelId: "glm-5.3" });
  for (const [other, who] of [[model, "codex"], [{ ...model, modelId: "glm-0" }, "opencode"], [{ provider: "openai", modelId: "gpt-6.1-sol" }, "opencode"]]) {
    assert.throws(() => providerFor("openai-responses", env, other, who), /A run on an OpenCode Go plan runs opencode-go\/glm-5\.3/);
  }
  assert.ok(!JSON.stringify(env).includes(KEY) && Object.keys(env).every((name) => !/go/i.test(name)), "a spawn or a JSON of the environment carries no reader");
});

test("a request of the server's own never goes on a person's plan", async () => {
  const env = withGoPlan({}, { token: async () => KEY, refused: async () => undefined });
  await assert.rejects(harnessOf(env, "opencode").route(env, { model: { provider: "opencode-go", modelId: "glm-5.3" }, models: { getModel: () => undefined } }), /a person's OpenCode Go plan, which only its session uses/);
});

const completed = (source) => ({ type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 3, output_tokens: 1, opencode: { billing_source: source } } } });
const SAID = `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "m", delta: "Six \"billing_source\":\"balance\"" })}\n\n`;
const event = (data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
/** What a client of a proxy on `policy` receives of an answer that comes `size` bytes at a time. */
async function received(t, text, size, { go = true, contentType = "text/event-stream" } = {}) {
  const finals = [];
  const bytes = new TextEncoder().encode(text);
  const fetch = async () => new Response(new ReadableStream({ start(c) { for (let at = 0; at < bytes.length; at += size) c.enqueue(bytes.subarray(at, at + size)); c.close(); } }), { status: 200, headers: { "content-type": contentType } });
  const proxy = await startModelProxy({ policy: openCodePolicy({ model: "glm-5.3", tools: [], ...(go ? { go } : {}) }), model: "glm-5.3", origin: "https://provider.invalid", credential: () => "example", hooks: { beforeRequest: async () => undefined, afterRequest: async () => {} }, price: () => null, fetch, keepAlive: false, log: () => {}, onFinal: (...final) => void finals.push(final), planRefused: () => "our words" }, "session-key-for-tests");
  t.after(() => proxy.close());
  const response = await globalThis.fetch(`${proxy.url}/v1/responses`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer session-key-for-tests" }, body: JSON.stringify({ model: "glm-5.3", input: [], stream: true }) });
  return { text: await response.text().catch(() => "cut"), finals };
}

test("an answer the balance paid for is cut before its last event, however it is split, and one that only quotes the words is passed on whole", async (t) => {
  const balance = completed("balance");
  const escaped = JSON.stringify(balance).replace("billing_source", "billing_sourc\\u0065");
  for (const size of [7, 100_000]) {
    for (const last of [event(balance), `data: ${escaped}\n\n`, `data: ${JSON.stringify(balance)}`]) {
      const { text, finals } = await received(t, SAID + last, size);
      assert.ok(text.startsWith(SAID), text);
      assert.equal(JSON.parse(text.slice(SAID.length).split("\n")[1].slice(6)).error.message, "our words");
      assert.ok(!text.includes("resp_1"));
      assert.deepEqual(finals, [["our words", "plan_limit_reached"]]);
    }
    const plan = SAID + event(completed("go"));
    assert.deepEqual(await received(t, plan, size), { text: plan, finals: [] });
    // Off Go, the same answer is passed on as it came: the rule is this route's alone.
    assert.deepEqual(await received(t, SAID + event(balance), size, { go: false }), { text: SAID + event(balance), finals: [] });
  }
});

test("a usage answer with no end is read to its bound and let go, and the 429 is passed on as it came", { timeout: 20_000 }, async () => {
  let [sent, left] = [0, false];
  const endless = () => new ReadableStream({ pull(c) { if (++sent > 100) c.close(); else c.enqueue(new Uint8Array(16 * 1024)); }, cancel() { left = true; } });
  const forward = async (url) => (String(url).endsWith("/v1/usage") ? new Response(endless()) : new Response("slow down", { status: 429 }));
  const answer = await goFetch("https://provider.invalid/openai", forward)("https://provider.invalid/openai/v1/responses", { method: "POST" });
  assert.deepEqual([answer.status, await answer.text()], [429, "slow down"]);
  assert.ok(left && sent < 10, `${sent} pieces read`);
});

test("a usage answer of another shape names no limit", () => {
  for (const answer of [undefined, null, [], "x", {}, { usage: null }, { usage: { rolling: "rate-limited" } }, { usage: { rolling: { status: "ok" } } }]) assert.equal(goLimitIn(answer), undefined);
  assert.deepEqual(goLimitIn({ usage: { weekly: { status: "rate-limited", percent: 400, resetsAt: "soon" } } }), { limit: "weekly", status: "rejected" });
});
