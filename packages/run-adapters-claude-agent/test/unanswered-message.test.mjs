// A turn the model's provider refuses fails, and with another message waiting the run goes on to it: the host is told in
// one notice (its timeline's line) which message was not answered and why, before the next answer. With no message waiting
// the run ends failed and its error says it; a stopped turn says nothing. The scripted Agent SDK (./testing), its first
// result held until the second message has reached it: no key, no network, no Claude Agent CLI.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic, fakeSdk } from '@parcha/agentrun-harness-claude/testing';

process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = '1';
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-unanswered-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const REFUSED = 'API Error: 400 the request was refused';
const LINE = `This message was not answered: ${REFUSED}. The run goes on with the next one.`;

/** The scripted SDK, whose first turn's result waits for `until`; with `waiting`, it says a message waits behind it. */
function held(script, until, waiting) {
  const sdk = fakeSdk({ script });
  return {
    ...sdk,
    query({ prompt, options }) {
      // Read ahead of the fake, which takes a message only between turns: the second one has arrived once it is read.
      const taken = [];
      let more = Promise.withResolvers();
      let ended = false;
      void (async () => {
        for await (const message of prompt) {
          taken.push(message);
          if (taken.length === 2) until.second.resolve();
          more.resolve();
        }
        ended = true;
        more.resolve();
      })();
      let at = 0;
      const input = (async function* () {
        for (;;) {
          while (at < taken.length) yield taken[at++];
          if (ended) return;
          await more.promise;
          more = Promise.withResolvers();
        }
      })();
      const q = sdk.query({ prompt: input, options });
      let results = 0;
      const out = (async function* () {
        for await (const message of q) {
          if (message.type === 'result' && ++results === 1) {
            until.first.resolve();
            await until.release;
            yield { ...message, queued_turn_count: waiting ? 1 : 0 };
          } else yield message;
        }
      })();
      return Object.assign(out, { close: () => q.close?.(), interrupt: async () => q.interrupt?.() });
    },
  };
}

/** Runs `script`, a second message sent (as `mode`) while the first turn runs, or none; with `stop`, the turn is stopped then. */
async function run(t, { script, mode, stop = false }) {
  const provider = await fakeAnthropic({ reply: () => ({ text: 'ok' }) });
  t.after(() => provider.close());
  const release = Promise.withResolvers();
  const until = { first: Promise.withResolvers(), second: Promise.withResolvers(), release: release.promise };
  const adapter = claudeAgentAdapter({ model: 'claude-test', provider: { origin: provider.url, credential: () => 'provider-secret' }, price: () => 0, standIn: { command: process.execPath }, sdk: held(script, until, mode === 'steer') });
  const store = memorySessionStore();
  const events = [];
  const io = { writer: await store.open('s1'), models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} }, signal: new AbortController().signal, dir: mkdtempSync(join(ROOT, 't-')), onEvent: (event) => events.push(event) };
  const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [], context: 'fresh' }, io);
  t.after(() => session.close());
  await session.send('The first message.');
  await until.first.promise;
  let second;
  if (mode) {
    second = session.steer('The second message.', 'm2', mode);
    // A follow-up reaches the CLI only once the turn is over: only a steer is waited for here.
    if (mode === 'steer') await until.second.promise;
    else await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const stopped = stop ? session.interrupt() : undefined;
  release.resolve();
  await stopped;
  await second;
  const end = await session.turnEnd();
  const notices = events.filter((event) => event.type === 'notice').map((event) => event.text);
  const said = events.filter((event) => event.type === 'notice' || event.type === 'text').map((event) => event.text ?? event.delta);
  return { end, notices, said, lines: notices.filter((text) => text.startsWith('This message was not answered')) };
}

const options = { timeout: 60_000 };

for (const mode of ['steer', 'followUp']) test(`a refused turn with a message waiting (${mode}): one line says so, before that message's answer`, options, async (t) => {
  const { end, said, notices } = await run(t, { script: [`refuse-local ${REFUSED}`], mode });
  assert.deepEqual(notices, [LINE]);
  assert.equal(said[0], LINE, 'before anything said of the second message');
  assert.match(said.slice(1).join(''), /The second message\./, 'which is answered');
  assert.equal(end.status, 'completed');
});

test('a refused turn with no message waiting ends failed in its error, with no line', options, async (t) => {
  const { end, notices } = await run(t, { script: [`refuse-local ${REFUSED}`] });
  assert.deepEqual([end.status, end.error, notices], ['failed', REFUSED, []]);
});

test('the next message refused too, with nothing behind it: one line for the first, the run\'s error for the second', options, async (t) => {
  const { end, notices } = await run(t, { script: [`refuse-local ${REFUSED}`, 'refuse-local API Error: 400 refused again'], mode: 'steer' });
  assert.deepEqual([end.status, end.error, notices], ['failed', 'API Error: 400 refused again', [LINE]]);
});

for (const mode of ['steer', 'followUp']) test(`a stopped turn with a message waiting (${mode}) gives no line`, options, async (t) => {
  const { end, lines } = await run(t, { script: [`refuse-local ${REFUSED}`], mode, stop: true });
  assert.deepEqual([end.status, lines], ['interrupted', []]);
});

test('long words are cut to what a timeline line holds, at a word, and the line still says the run goes on', options, async (t) => {
  const long = `API Error: 400 ${'word '.repeat(200)}\nsecond line`;
  const { notices } = await run(t, { script: [`refuse-local ${long}`], mode: 'steer' });
  assert.equal(notices.length, 1);
  assert.ok(notices[0].length <= 500, String(notices[0].length));
  assert.match(notices[0], /^This message was not answered: API Error: 400 (word )+word\.\.\. The run goes on with the next one\.$/);
});
