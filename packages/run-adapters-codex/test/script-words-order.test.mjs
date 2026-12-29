// The words a model says before a code-mode script stand before the script's call, on the live events and on the host's
// record, however late Codex tells of them. The two come by separate paths: the words by the app-server's notifications,
// the script by the model proxy or the rollout.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const UNWAITED = "codex: an exec's row did not wait for the words before it";

const say = (id, text) => ({ type: 'message', id, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
const exec = (id, calls = []) => ({ type: 'custom_tool_call', id: `ctc_${id}`, call_id: id, name: 'exec', input: JSON.stringify(calls), status: 'completed' });
const call = (id) => ({ type: 'function_call', id: `fc_${id}`, call_id: id, name: 'lookup', arguments: '{}', status: 'completed' });
/** An answer the provider ends early: Codex drops it and asks again. */
const early = (...items) => Object.assign(items, { early: true });
/** An answer of the model's, as the provider streams it. */
const sse = (items) =>
  [
    ...items.flatMap((item, i) => [
      ...(item.type === 'message' ? [{ type: 'response.output_text.delta', item_id: item.id, output_index: i, content_index: 0, delta: item.content[0].text }] : []),
      { type: 'response.output_item.done', output_index: i, item },
    ]),
    items.early ? { type: 'response.incomplete', response: { id: 'r', object: 'response', status: 'incomplete', incomplete_details: { reason: 'other' }, output: [], usage: { input_tokens: 10, output_tokens: 10 } } } :
    { type: 'response.completed', response: { id: 'r', object: 'response', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 10 } } },
  ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');

/** One turn whose model gives `answers` in turn: the words and the rows' opens in the one order they came. */
async function turn(answers, env = {}, stopped = false, rows = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-codex-script-words-'));
  const seen = [];
  const logs = [];
  let asked = 0;
  const stop = new AbortController();
  const text = (delta) => (typeof seen.at(-1) === 'object' ? (seen.at(-1).text += delta) : seen.push({ text: delta }));
  const lookup = { name: 'lookup', description: 'lookup', inputSchema: { type: 'object', properties: {} }, replay: 'safe', call: async () => ({ text: 'found' }) };
  const session = await codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_MODEL: 'responses', ...env } },
    fetch: async () => {
      if (stopped && asked === answers.length) return (setTimeout(() => stop.abort(new Error('stopped')), 200), new Promise(() => {}));
      const answer = answers[asked++] ?? [];
      // The stop comes once the model was asked for its last answer, however long this machine takes to ask.
      if (rows.stop && asked === answers.length) setTimeout(() => stop.abort(new Error('stopped')), 200);
      return new Response(sse(answer), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    log: (message) => logs.push(message),
  }).open(
    { key: 'step:script-words', label: 'script', system: [], tools: [lookup], context: 'fresh' },
    {
      writer: await memorySessionStore().open('step:script-words'),
      models: { beforeRequest: async () => {}, afterRequest: async () => {} },
      signal: stop.signal,
      onEvent: (e) => void (e.type === 'text' && text(e.delta)),
      ownCalls: {
        opened: async (id) => {
          seen.push(`row ${id}`);
          if (rows.slow) await delay(1500);
        },
        nestedIn: () => {},
        ended: async (id) => {
          if (rows.reject) throw new Error('end write failed');
          if (rows.stop) return new Promise(() => {});
          seen.push(`ended ${id}`);
        },
      },
    }
  );
  await session.send('Run it.');
  const end = await session.turnEnd().catch((error) => ({ status: `stopped: ${error.message}` }));
  const endedAtTurnEnd = seen.filter((x) => typeof x === 'string' && x.startsWith('ended '));
  await session.close();
  assert.equal(asked, answers.length, 'setup: the model was asked once for each answer');
  return { end, logs, endedAtTurnEnd, seen: seen.map((x) => (typeof x === 'object' ? x.text : x)).filter((x) => !x.startsWith('ended ')), ended: seen.filter((x) => typeof x === 'string' && x.startsWith('ended ')) };
}

// Late: past the model's next answers too, so a later script is there while the words before the first are still to come.
for (const late of [0, 1500]) {
  const env = late ? { FAKE_CODEX_TELL_MS: String(late) } : {};
  const when = late ? 'told late' : 'told in time';
  const rows = {
    'an answer after the script': [[[say('m1', 'Let me run it.'), exec('a')], [say('m2', 'It ran.')]], ['Let me run it.', 'row a', 'It ran.']],
    'nothing after the script': [[[say('m1', 'Let me run it.'), exec('a')], []], ['Let me run it.', 'row a']],
    'two scripts, each after its own words': [[[say('m1', 'One.'), exec('a')], [say('m2', 'Two.'), exec('b')], []], ['One.', 'row a', 'Two.', 'row b']],
    'a script with no words before it': [[[exec('a')], [say('m2', 'It ran.')]], ['row a', 'It ran.']],
    'a second script with no words of its own': [[[say('m1', 'One.'), exec('a')], [exec('b')], [say('m3', 'Both ran.')]], ['One.', 'row a', 'row b', 'Both ran.']],
    'words before another call, then a script': [[[say('m1', 'One.'), call('c')], [say('m2', 'Two.'), exec('a')], []], ['One.Two.', 'row a']],
    'a script that calls a tool': [[[say('m1', 'Let me look.'), exec('a', [{ tool: 'lookup', args: {} }])], []], ['Let me look.', 'row a']],
  };
  for (const [name, [answers, want]] of Object.entries(rows))
    test(`words before a script, ${when}: ${name}`, { timeout: 30_000 }, async () => {
      const { end, seen, ended, logs } = await turn(answers, env);
      assert.equal(end.status, 'completed');
      assert.deepEqual(seen, want);
      assert.equal(ended.length, want.filter((x) => x.startsWith('row ')).length, "each script's call ended");
      assert.ok(!logs.includes(UNWAITED));
    });
}

test('words Codex never tells of hold nothing: the turn ends, with its script on the record', { timeout: 30_000 }, async () => {
  const { end, seen, ended, logs } = await turn([[say('m1', 'Let me run it.'), exec('a')], []], { FAKE_CODEX_WORDS: 'untold' });
  assert.equal(end.status, 'completed');
  assert.deepEqual([seen, ended], [['row a'], ['ended a']]);
  assert.ok(logs.includes(UNWAITED));
});

test("words told under another id hold nothing: the script's call opens at the next message, before the answer", { timeout: 30_000 }, async () => {
  const { end, seen, ended } = await turn([[say('m1', 'Let me run it.'), exec('a')], [say('m2', 'It ran.')]], { FAKE_CODEX_WORDS: 'own', FAKE_CODEX_TELL_MS: '1500' });
  assert.equal(end.status, 'completed');
  assert.ok(seen.indexOf('row a') >= 0 && seen.join(' ').indexOf('row a') < seen.join(' ').indexOf('It ran.'), JSON.stringify(seen));
  assert.deepEqual(ended, ['ended a']);
});

test('a Stop while the words are still to come: the script is on the record', { timeout: 30_000 }, async () => {
  const { end, seen } = await turn([[say('m1', 'Let me run it.'), exec('a')]], { FAKE_CODEX_WORDS: 'untold' }, true);
  assert.notEqual(end.status, 'completed');
  assert.deepEqual(seen, ['row a']);
});

for (const late of [0, 1500])
  test(`an answer Codex dropped holds nothing past the next message, ${late ? 'told late' : 'told in time'}`, { timeout: 30_000 }, async () => {
    const { end, seen } = await turn([early(say('m0', 'Let')), [say('m1', 'Let me run it.'), exec('a')], [say('m2', 'It ran.')]], late ? { FAKE_CODEX_TELL_MS: String(late) } : {});
    assert.equal(end.status, 'completed');
    assert.deepEqual(seen.slice(-2), ['row a', 'It ran.']);
    assert.ok(seen[0].endsWith('Let me run it.'), JSON.stringify(seen));
  });

const scriptThenWords = [[exec('a')], [say('m', 'It ran.')]];

test('a script whose row opens slowly has ended once by turn end', async () => {
  const { end, endedAtTurnEnd } = await turn(scriptThenWords, {}, false, { slow: true });
  assert.equal(end.status, 'completed');
  assert.deepEqual(endedAtTurnEnd, ['ended a']);
});

test('a rejected script end is logged and the turn completes', async () => {
  const { end, logs } = await turn(scriptThenWords, {}, false, { slow: true, reject: true });
  assert.equal(end.status, 'completed');
  assert.ok(logs.includes("codex: an exec's end was not written"));
});

test('a stop releases a turn waiting for a script end', { timeout: 5000 }, async () => {
  const { end } = await turn(scriptThenWords, {}, false, { stop: true });
  assert.notEqual(end.status, 'completed');
});
