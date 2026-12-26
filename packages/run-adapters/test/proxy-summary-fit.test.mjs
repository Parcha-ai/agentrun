// A request for a summary on its way through the session's model proxy, its answer's opening read for a refusal
// (summaryFit): the request is kept, stopped, cut and booked as one whose opening is not read. The provider is a fetch the
// test drives. No network.
import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { responsesContentBytes, responsesContentTokens, startModelProxy, summaryFit } from "@parcha/agentrun-kernel/host";

const KEY = "session-key-for-tests";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const event = (data) => `data: ${JSON.stringify(data)}\n\n`;
const CREATED = event({ type: "response.created", response: { id: "r1" } });
const GOING = event({ type: "response.in_progress", response: { id: "r1" } });
const ANSWER = event({ type: "response.output_text.delta", delta: "THE-SUMMARY" }) + event({ type: "response.completed", response: { usage: { input_tokens: 1_000, output_tokens: 10 } } });
const usageOf = (text) => {
  const usage = text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)).response?.usage).findLast(Boolean);
  return usage ? { input: usage.input_tokens, output: usage.output_tokens, cacheRead: 0 } : undefined;
};

/** One request for a summary, sent through a proxy that reads its opening (`fits`) or not. `provider(stream)`: what the
 *  provider sends; `client(req, told)`: what the client does once it is sent. What the host was told, in order, and the client. */
async function asked(t, fits, { provider, client = () => {}, stallMs, openingMs }) {
  const told = [];
  const summaries = summaryFit({ window: 100_000, isSummary: () => true, of: () => ({ conversation: "one", turn: "t" }), isEarlier: () => false, again: { error: { code: "ask_again" } }, ...(openingMs ? { openingMs } : {}) });
  const proxy = await startModelProxy({
    policy: {
      id: "test", routes: [{ method: "POST", path: "/v1/test" }], usageOf, modelOf: (body) => body.model, contentBytesOf: responsesContentBytes, contentTokensOf: responsesContentTokens,
      keyOf: (headers) => String(headers.authorization ?? "").replace(/^Bearer /, ""),
      authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
      apply: (body, _route, context) => (fits ? summaries.fit(body, body, context) : body),
      ...(fits ? { answered: summaries.answered, settled: summaries.settled } : {}),
    },
    model: "main-model", origin: "https://provider.invalid", credential: () => "provider-secret", log: () => {},
    price: (_model, usage) => (usage.input * 5 + usage.output * 30) / 1e6,
    ...(stallMs ? { stallMs } : {}),
    hooks: {
      beforeRequest: async () => "ticket",
      responded: async (ids, ticket) => void told.push(["responded", ids, ticket]),
      afterRequest: async (usage, ticket, ended) => void told.push(["booked", usage, ticket, ended]),
    },
    fetch: async (_url, init) => {
      let stream;
      const answer = new Response(new ReadableStream({ start: (controller) => void (stream = controller) }), { status: 200, headers: { "content-type": "text/event-stream", "x-request-id": "req_at_the_provider" } });
      init.signal.addEventListener("abort", () => { try { stream.error(init.signal.reason); } catch {} }, { once: true });
      void provider({ say: (text) => { try { stream.enqueue(new TextEncoder().encode(text)); } catch {} }, end: () => stream.close(), cut: () => stream.error(new Error("the connection was reset")) });
      return answer;
    },
  }, KEY);
  t.after(() => proxy.close());
  const got = { text: "", at: undefined };
  await new Promise((resolve) => {
    const req = request(`${proxy.url}/v1/test`, { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" } }, (res) => {
      got.status = res.statusCode;
      got.at = performance.now();
      res.on("data", (chunk) => { got.text += chunk; });
      res.on("close", resolve);
      res.on("error", () => {});
    });
    req.on("error", resolve);
    req.end(JSON.stringify({ model: "main-model", input: [{ role: "user", content: "TASK" }, { role: "user", content: "SUMMARIZE" }] }));
    void client(req, told);
  });
  for (let i = 0; i < 100 && !told.some(([what]) => what === "booked"); i++) await wait(10);
  await wait(30);
  return { told, got };
}

/** The same request with its opening read and not read: the host is told the same, with the ids, and booked once. */
async function same(t, options) {
  const [read, plain] = [await asked(t, true, options), await asked(t, false, options)];
  assert.deepEqual(read.told, plain.told);
  assert.deepEqual(read.told.map(([what]) => what), ["responded", "booked"]);
  assert.equal(read.told[0][1]["x-request-id"], "req_at_the_provider");
  assert.equal(read.told[1][1].providerIds["x-request-id"], "req_at_the_provider");
  return read;
}

test("stopped while the model still reads its input: the ids are kept, and it is booked once, as ever", async (t) => {
  const before = [];
  await same(t, { provider: async ({ say }) => say(CREATED), client: async (req, told) => {
    await wait(150);
    // On the host's books while the opening is read: a host lost here knows what it asked.
    before.push(told.map(([what]) => what));
    req.destroy();
  } });
  assert.deepEqual(before, [["responded"], ["responded"]]);
});

test("cut by its provider before a word: the same", async (t) => {
  await same(t, { provider: async ({ say, cut }) => { say(CREATED); await wait(100); cut(); } });
});

test("an opening longer than the stall bound, a piece at a time, is not stopped", async (t) => {
  const { got, told } = await same(t, { stallMs: 400, provider: async ({ say, end }) => {
    say(CREATED);
    for (let i = 0; i < 10; i++) { await wait(100); say(i % 2 ? GOING : ": keepalive\n\n"); }
    say(ANSWER);
    end();
  } });
  assert.equal(got.status, 200);
  assert.match(got.text, /THE-SUMMARY/);
  assert.ok(told[1][1].usd > 0);
});

test("a silent provider is still stopped at the bound", async (t) => {
  const { told } = await same(t, { stallMs: 200, provider: async ({ say }) => say(CREATED) });
  assert.equal(told.length, 2);
});

test("the client waits no longer for the answer's start than the opening is read", async (t) => {
  let answeredAt;
  const { got } = await asked(t, true, { openingMs: 100, provider: async ({ say, end }) => { say(CREATED); await wait(600); answeredAt = performance.now(); say(ANSWER); end(); } });
  assert.ok(got.at < answeredAt - 200);
  assert.equal(got.text.replaceAll(/^:.*\n\n/gm, ""), CREATED + ANSWER);
});

test("refused inside the stream: booked by what the provider said, at nothing or at the usage it reported", async (t) => {
  const refusal = (usage) => async ({ say, end }) => { say(CREATED + event({ type: "response.failed", response: { usage, error: { code: "context_length_exceeded", message: "too long" } } })); end(); };
  for (const [usage, usd] of [[null, 0], [{ input_tokens: 2_000, output_tokens: 0 }, 0.01]]) {
    const { got, told } = await same(t, { provider: refusal(usage) });
    assert.equal(got.status, 400);
    assert.equal(JSON.parse(got.text).error.code, "ask_again");
    assert.equal(told[1][1].usd, usd);
  }
});
