import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { geminiPolicy } from '@parcha/agentrun-harness-acp';
import { LOCAL_COUNT_MARGIN, startModelProxy } from '@parcha/agentrun-kernel/host';

test('a Gemini cap cut with a retained note prices the original prompt for retry', { timeout: 8_000 }, async (t) => {
  const key = randomBytes(24).toString('base64url');
  const model = 'gemini-4-neon';
  const path = `/v1beta/models/${model}:generateContent`;
  const prompt = { role: 'user', parts: [{ text: 'Écris la suite. '.repeat(32) }] };
  const body = { contents: [prompt], generationConfig: { maxOutputTokens: 12_000 }, tools: [] };
  const modelContent = { role: 'model', parts: [{ text: 'Answer so far.' }] };
  const upstream = { candidates: [{ content: modelContent, finishReason: 'MAX_TOKENS' }], usageMetadata: { promptTokenCount: 180, candidatesTokenCount: 100 } };
  const note = 'Finish the answer under the cap.';
  const grown = [];
  const named = [];
  const forwarded = [];
  const policy = geminiPolicy({
    model, tools: [], auth: 'x-goog-api-key',
    capCutWords: (cut) => { named.push(cut.raiseToUsd); return `Raise to ${cut.raiseToUsd}.`; },
  });
  const proxy = await startModelProxy({
    model, policy, origin: 'https://provider.invalid', credential: () => 'fixture-provider', price: () => 0.009,
    hooks: {
      note: () => note,
      beforeRequest: async (request) => {
        assert.equal(request.noted, true, 'admitted carrying the note');
        return { outputTokensMax: 100, capCut: { capUsd: 1, raiseToUsd: 1.1, again: (tokens) => {
          grown.push(tokens);
          return 1.1 + tokens / 1000;
        } } };
      },
      afterRequest: async () => {},
    },
    fetch: async (_url, init) => {
      forwarded.push(JSON.parse(init.body));
      return Response.json(upstream);
    },
  }, key);
  t.after(() => proxy.close());
  const response = await fetch(new URL(path, proxy.url), {
    method: 'POST', headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  const answer = await response.json();
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].generationConfig.maxOutputTokens, 100);
  assert.equal(forwarded[0].contents[0].parts.at(-1).text, `<system-reminder>${note}</system-reminder>`);
  const tokens = Buffer.byteLength(JSON.stringify(modelContent)) + Buffer.byteLength(JSON.stringify(prompt)) + 2 * LOCAL_COUNT_MARGIN.perItem;
  assert.deepEqual(grown, [tokens], 'the retry quote includes the original user prompt and the cut answer, without the note');
  const raise = Math.ceil((1.1 + tokens / 1000) * 100) / 100;
  assert.deepEqual(named, [raise]);
  assert.equal(answer.candidates[0].finishReason, 'STOP');
  assert.equal(answer.candidates[0].content.parts.at(-1).text.trim(), `Raise to ${raise}.`);
});
