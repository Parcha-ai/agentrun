// A proxy-billed ACP agent (Goose, agy) whose final answer stopped at the output the run's cap left its request was cut
// by the cap, not by the model's own output limit: its turn ends `stopReason` "length" with the cap's figures (`capCut`:
// the cap, and the least cap that lets the answer finish), as a Claude Agents or Codex turn's does, so the host fails
// the run in the cap's words. A request the cap left at the output it asked, cut there, is the model's own limit: the
// turn ends "length" with no capCut. The fake ACP agent asks its model once through the session's real model proxy
// (gooseProxy, geminiProxy) on the kernel's booking under the cap, then ends its turn max_tokens. No binary, no model:
// the provider is a fake origin on loopback.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { beforeRequestOf } from '@parcha/agentrun-kernel/kernel/cap';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { geminiProxy, gooseProxy } from '@parcha/agentrun-harness-acp';
import { fakeAnthropic } from './fake-anthropic.mjs';
import { fakeEvents, fakeRecipe, openSession, scratch, tool } from './helpers.mjs';

const PROVIDER_KEY = 'provider-key-the-agent-never-holds';
/** A Gemini origin on loopback: every turn request answered as a stream that stops at its length (MAX_TOKENS). */
async function fakeGemini(t) {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      // Only a POST with the provider's credential is the proxy's; anything else is not counted.
      if (req.method !== 'POST' || req.headers.authorization !== `Bearer ${PROVIDER_KEY}`) return void res.writeHead(404).end();
      requests.push(JSON.parse(raw));
      const usage = { promptTokenCount: 1000, candidatesTokenCount: 50 };
      const chunk = (o) => `data: ${JSON.stringify(o)}\r\n\r\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(chunk({ candidates: [{ content: { role: 'model', parts: [{ text: 'The report so far' }] } }] }) + chunk({ candidates: [{ content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'MAX_TOKENS' }], usageMetadata: usage }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

const HARNESSES = {
  goose: {
    style: 'goose-1.59',
    api: 'anthropic',
    model: 'claude-sonnet-5-5',
    // 32,000 output tokens cost $0.48: a $0.10 cap leaves a request less.
    asked: 32_000,
    cap: 0.1,
    capModel: (id) => ({ id, api: 'anthropic-messages', price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, outputCeiling: 128_000, reasoning: true }),
    async proxy(t, model) {
      const origin = await fakeAnthropic({ step: () => ({ text: 'The report so far' }) });
      t.after(() => origin.close());
      const price = (_model, u) => (u.input * 3 + u.output * 15) / 1e6;
      return { proxy: gooseProxy({ model, provider: { origin: origin.url, credential: () => PROVIDER_KEY }, price }), sent: () => origin.messages().map((m) => m.body.max_tokens) };
    },
  },
  agy: {
    style: 'antigravity',
    api: 'gemini',
    model: 'gemini-4-neon',
    // agy asks what the run has left buys, less the 4,096 tokens it keeps back for its title, its least to 65,535 tokens
    // (AGY_OUTPUT_SHARE): 65,535 cost $0.79, so a $0.50 cap leaves a request about 37,000.
    asked: 65_535,
    cap: 0.5,
    capModel: (id) => ({ id, api: 'gemini-generate', price: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 }, outputCeiling: 65_536 }),
    async proxy(t, model) {
      const origin = await fakeGemini(t);
      const price = (_model, u) => (u.input * 2 + u.output * 12) / 1e6;
      return { proxy: geminiProxy({ model, provider: { origin: origin.url, credential: () => PROVIDER_KEY }, price }), sent: () => origin.requests.map((body) => body.generationConfig?.maxOutputTokens), url: origin.url };
    },
  },
};

/** A turn of `harness`'s agent under a `cap` USD run cap: it asks its model once through its proxy, then its answer
 *  stops at its length. Its turn_end, the output its request went out with, and what the fake said it did. `before`:
 *  what happens at the provider's origin (its url, what it was sent) ahead of the turn. */
async function cutTurn(t, harness, cap, before) {
  const { style, api, model, capModel, asked } = HARNESSES[harness];
  const { proxy, sent, url } = await HARNESSES[harness].proxy(t, model);
  await before?.({ url, sent });
  const store = memorySessionStore();
  const writer = await store.open('s1');
  const booking = await modelPortFor(writer, { key: 's1', beforeRequest: beforeRequestOf({ capUsd: () => cap, modelOf: capModel }) });
  const recipe = fakeRecipe(scratch(), { style, script: [{ modelRequest: { api, model, maxTokens: asked, tools: ['echo'] } }, { say: 'The report so far', cut: true }] }, { billing: { kind: 'proxy' } });
  const { session, events } = await openSession(t, recipe, { store, writer, models: booking.models, tools: [tool('echo', () => 'ok')], options: { proxy } });
  await session.send('Write the report.');
  const ended = await session.turnEnd();
  const asks = fakeEvents(recipe).filter((e) => e.type === 'modelRequest');
  assert.deepEqual(asks.map((e) => e.status), [200], `the agent's request was answered through its proxy: ${JSON.stringify(asks)}`);
  return { ended, end: events.find((e) => e.type === 'turn_end'), sent: sent() };
}

for (const harness of Object.keys(HARNESSES)) {
  test(`${harness}: an answer cut at the output its run's cap left its request ends its turn "length" with the cap's figures`, async (t) => {
    const { cap, asked } = HARNESSES[harness];
    const { ended, end, sent } = await cutTurn(t, harness, cap);
    assert.equal(ended.status, 'completed', ended.error);
    assert.ok(sent.length === 1 && sent[0] < asked, `the cap limited the request's output: ${sent}`);
    assert.equal(end?.stopReason, 'length', JSON.stringify(end));
    assert.equal(end?.capCut?.capUsd, cap, `the cap's cut, named with the cap: ${JSON.stringify(end)}`);
    assert.ok(end.capCut.raiseToUsd > cap, `and the least cap that lets it finish: ${JSON.stringify(end)}`);
  });

  test(`${harness}: the same cut on a request the cap left at the output it asked is the model's own limit: "length", no capCut`, async (t) => {
    const { ended, end, sent } = await cutTurn(t, harness, 100);
    const { asked } = HARNESSES[harness];
    assert.equal(ended.status, 'completed', ended.error);
    assert.deepEqual(sent, [asked], 'the cap did not limit the request');
    assert.equal(end?.stopReason, 'length', JSON.stringify(end));
    assert.equal(end?.capCut, undefined, JSON.stringify(end));
  });
}

test("the fake Gemini origin records the proxy's request alone: a GET without its credential is answered 404 and not counted", async (t) => {
  const { sent } = await cutTurn(t, 'agy', 100, async ({ url, sent }) => {
    const { status } = await fetch(`${url}/`);
    assert.deepEqual(sent(), [], 'nothing recorded');
    assert.equal(status, 404);
  });
  assert.deepEqual(sent, [HARNESSES.agy.asked], "the agent's request is recorded");
});
