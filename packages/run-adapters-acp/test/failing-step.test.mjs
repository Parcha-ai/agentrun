// How often a step of the turn may be asked again (failingStep): one rule for every agent it serves, whatever way its
// tries fail.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGY_STEPS, agyFacts, failingStep, grokFacts, GROK_STEPS, MUSE_STEPS, museFacts, museRecipe, recipeFile, saysNotAnswering, STEP_BROKE_OFF, STEP_BROKE_ONCE, STEP_CALLS_UNREAD, STEP_FAILED, STEP_FAILED_CODE, STEP_FAILING_MS, STEP_LIMIT, STEP_LIMIT_CODE, STEP_TRIES_MOST, STEP_TURNED_AWAY, STEP_WAITING, stepRefused } from '@parcha/agentrun-harness-acp';
import { fakeRecipe, openSession, scratch } from './helpers.mjs';

const APIS = {
  Muse: { api: MUSE_STEPS, stepOf: (say) => ({ stream: true, input: [{ say }] }), aside: { stream: false, input: [] }, whole: 'data: {"type":"response.output_text.delta","delta":"x"}\n\nevent: response.completed\ndata: {}\n\n' },
  Grok: { api: GROK_STEPS, stepOf: (say) => ({ tools: [], system: 's', messages: [{ say }] }), aside: { messages: [] }, whole: 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n' },
  Antigravity: {
    api: AGY_STEPS,
    stepOf: (say) => ({ tools: [{}], systemInstruction: 's', contents: [{ role: 'user', parts: [{ text: String(say) }] }] }),
    aside: { tools: [{}], contents: [{ role: 'user', parts: [{ text: 'Write a continuation summary' }] }] },
    whole: 'data: {"candidates":[{"content":{"parts":[{"text":"x"}]},"finishReason":"STOP"}]}\r\n\r\n',
  },
};
const pieces = (...list) => new ReadableStream({ start: (c) => (list.forEach((each) => c.enqueue(new TextEncoder().encode(each))), c.close()) });
const breaking = (...list) => new ReadableStream({ async pull(c) { const next = list.shift(); if (next === undefined) c.error(new Error('gone')); else c.enqueue(new TextEncoder().encode(next)); } });
const error = (status, type = 'server_error') => () => new Response(JSON.stringify({ error: { message: 'PROVIDER_WORDS', type } }), { status });

/** A rule on `name`'s API with a clock of its own: `ask(say, answer)` sends one try and reads its answer to the end. */
function ruled(name, options = {}) {
  const { api, stepOf } = APIS[name];
  const clock = { at: 0 };
  const [told, kept] = [[], []];
  const steps = failingStep({ api, now: () => clock.at, told: { asked: (again) => told.push(again ? 'again' : 'new'), waiting: (words) => told.push(words), tries: (count) => kept.push(count) }, ...options });
  let sent = 0;
  const ask = async (say, answer, { signal, leave } = {}) => {
    const body = stepOf(say);
    const words = steps.refused(body);
    if (words !== undefined) return words;
    sent++;
    const response = await steps.fetch(async () => answer())('http://provider', { body: JSON.stringify(body), signal }).catch(() => undefined);
    if (leave) await response?.body?.cancel();
    else await response?.text().catch(() => {});
    return undefined;
  };
  return { steps, ask, told, kept, clock, sent: () => sent };
}

for (const name of Object.keys(APIS)) {
  const { whole } = APIS[name];
  const WAYS = {
    'an empty answer': [() => new Response(pieces())],
    'no body': [() => new Response(null, { status: 200 })],
    'an answer that ends early': [() => new Response(pieces('data: half\n\n'))],
    'an answer that breaks off': [() => new Response(breaking('data: half\n\n'))],
    'an answer the agent leaves': [() => new Response(breaking('data: half\n\n', 'data: more\n\n')), { leave: true }],
    'a connection lost once the request was sent': [() => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } }); }],
    'a request its client left': [() => { throw new Error('aborted'); }, { signal: AbortSignal.abort() }],
  };
  for (const [way, [answer, how]] of Object.entries(WAYS)) {
    test(`${name}: ${way} may be paid, so a step ends after ${STEP_TRIES_MOST} of them, its next try unsent`, async () => {
      const at = ruled(name);
      for (let n = 0; n < STEP_TRIES_MOST; n++) assert.equal(await at.ask('A', answer, how), undefined);
      assert.equal(await at.ask('A', answer, how), STEP_FAILED);
      assert.equal(at.sent(), STEP_TRIES_MOST);
      assert.equal(at.steps.failed(), `${STEP_FAILED_CODE}: ${STEP_FAILED}`);
      assert.deepEqual(at.told.slice(0, 5), ['new', 'again', 'again', 'again', 'again']);
    });
  }

  test(`${name}: tries that fail in different ways count together; another step and a whole answer each start from nothing`, async () => {
    const at = ruled(name);
    const ways = Object.values(WAYS);
    for (let n = 0; n < STEP_TRIES_MOST; n++) assert.equal(await at.ask('A', ...ways[n]), undefined);
    assert.equal(await at.ask('A', ...ways[0]), STEP_FAILED);
    for (let n = 0; n < STEP_TRIES_MOST - 1; n++) assert.equal(await at.ask('B', ...ways[0]), undefined);
    assert.equal(await at.ask('B', () => new Response(pieces('data: x\n\n', whole))), undefined);
    assert.equal(at.steps.failed(), undefined);
    for (let n = 0; n < STEP_TRIES_MOST; n++) assert.equal(await at.ask('B', ...ways[0]), undefined);
    assert.equal(await at.ask('B', ...ways[0]), STEP_FAILED);
  });

  test(`${name}: a step that goes unpaid ends once its time is up, counted from when it was last heard before it failed`, async () => {
    const at = ruled(name, { failingMs: 1000 });
    const refused = () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
    for (const time of [0, 100, 200, 300, 400, 500, 600, 999]) {
      at.clock.at = time;
      assert.equal(await at.ask('A', time % 200 ? refused : error(529)), undefined);
    }
    at.clock.at = 1000;
    assert.equal(await at.ask('A', refused), STEP_FAILED);
    // A long answer that breaks off at its end is asked again: it was heard until then.
    const long = () => new Response(new ReadableStream({ pull: (c) => ((at.clock.at += 700), at.clock.at < 5000 ? c.enqueue(new TextEncoder().encode('data: x\n\n')) : c.error(new Error('gone'))) }, { highWaterMark: 0 }));
    assert.equal(await at.ask('LONG', long), undefined);
    // One that said nothing until its client left has failed since it was asked.
    at.clock.at = 10_000;
    await at.ask('SILENT', () => { at.clock.at += 1000; throw new Error('aborted'); }, { signal: AbortSignal.abort() });
    assert.equal(await at.ask('SILENT', () => new Response(pieces(whole))), STEP_FAILED);
  });

  test(`${name}: the time in which a try was sending is no time in which the step failed, nothing heard before and after it is`, async () => {
    const at = ruled(name, { failingMs: 1000 });
    // Its first word after 100 ms, 2,000 ms of words, and 100 ms with nothing until it breaks off.
    const sending = () => {
      let n = 0;
      return new Response(new ReadableStream({ pull: (c) => ((at.clock.at += 100), ++n <= 21 ? c.enqueue(new TextEncoder().encode('data: x\n\n')) : c.error(new Error('gone'))) }, { highWaterMark: 0 }));
    };
    for (let n = 0; n < 3; n++) assert.equal(await at.ask('A', sending), undefined, `try ${n + 1}`);
    assert.equal(await at.ask('A', () => new Response(pieces(whole))), undefined, '500 ms of nothing in more than 6,000');
    // Three that said a word and then nothing for 500 ms each: over at the third.
    const word = () => { let said = false; return new Response(new ReadableStream({ pull: (c) => { if (said) { at.clock.at += 500; c.error(new Error('gone')); } else { said = true; c.enqueue(new TextEncoder().encode('data: x\n\n')); } } }, { highWaterMark: 0 })); };
    for (let n = 0; n < 2; n++) assert.equal(await at.ask('B', word), undefined);
    assert.equal(await at.ask('B', word), STEP_FAILED);
  });

  test(`${name}: why its last try gave no whole answer is said in our words, never the provider's`, async () => {
    const at = ruled(name);
    const why = async (answer, how) => (await at.ask(String(Math.random()), answer, how), at.steps.failed());
    assert.equal(await why(...WAYS['an answer that breaks off']), `${STEP_FAILED_CODE}: ${STEP_BROKE_ONCE}`);
    // Asked again, and broken off again: only then do the words say so.
    for (const words of [STEP_BROKE_ONCE, STEP_BROKE_OFF]) {
      await at.ask('twice', ...WAYS['an answer that breaks off']);
      assert.equal(at.steps.failed(), `${STEP_FAILED_CODE}: ${words}`);
    }
    assert.equal(await why(error(503)), `${STEP_FAILED_CODE}: ${STEP_FAILED}`);
    assert.equal(await why(error(429)), `${STEP_FAILED_CODE}: ${STEP_TURNED_AWAY}`);
    assert.equal(await why(error(422, 'invalid_request_error')), stepRefused(422));
    // Left by its client: a stop, or the proxy's own bound, which says so itself.
    assert.equal(await why(...WAYS['a request its client left']), undefined);
    for (const words of [STEP_BROKE_OFF, STEP_BROKE_ONCE, STEP_FAILED, STEP_TURNED_AWAY]) assert.ok(saysNotAnswering(`${STEP_FAILED_CODE}: ${words}`));
    assert.equal(saysNotAnswering(stepRefused(422)), false);
  });

  test(`${name}: a minute with nothing heard of a step is told once; an answer that is heard, or ended, tells nothing`, async () => {
    const at = ruled(name, { waitingMs: 60 });
    const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const waits = () => at.told.filter((each) => each === STEP_WAITING).length;
    const slowly = (ms, n) => () => new Response(new ReadableStream({ async pull(c) { await later(ms); if (n-- > 0) c.enqueue(new TextEncoder().encode('data: x\n\n')); else (c.enqueue(new TextEncoder().encode(whole)), c.close()); } }, { highWaterMark: 0 }));
    await at.ask('HEARD', slowly(15, 10));
    await later(100);
    assert.equal(waits(), 0);
    await at.ask('SLOW', slowly(200, 2));
    assert.equal(waits(), 1);
    await at.ask('DOWN', error(500));
    await later(100);
    await at.ask('DOWN', error(500));
    await later(100);
    assert.equal(waits(), 2);
    await at.ask('CLOSED', error(500));
    at.steps.close();
    await later(100);
    assert.equal(waits(), 2);
  });

  test(`${name}: a summary or a side call counts for nothing`, async () => {
    const at = ruled(name);
    for (let n = 0; n < 9; n++) {
      assert.equal(at.steps.refused(APIS[name].aside), undefined);
      await at.steps.fetch(async () => error(500)())('http://provider', { body: JSON.stringify(APIS[name].aside) });
    }
    assert.deepEqual([at.told, at.steps.failed()], [[], undefined]);
  });
}

for (const name of Object.keys(APIS)) {
  const whole = (at, ...good) => () => (good.forEach((each) => at.steps.call(each)), new Response(pieces('data: x\n\n', APIS[name].whole)));
  const broken = () => new Response(breaking('data: half\n\n'));

  test(`${name}: answers whose calls could not be run count on across steps, summaries and processes, with the tries that failed; a call that can be run and a new message start from nothing`, async () => {
    const at = ruled(name);
    at.steps.begin();
    const say = async (n, answer) => assert.equal(await at.ask(n, answer), undefined, String(n));
    await say(1, whole(at, false));
    await say(2, whole(at, false, true));
    assert.deepEqual(at.kept, [{ tries: 1, unread: true }, { tries: 2, unread: true }, { tries: 0 }], 'a whole call beside it');
    await say(3, whole(at, false, false));
    await say(4, broken);
    await say(4, whole(at, false));
    assert.deepEqual(at.kept.slice(3), [{ tries: 1, unread: true }, { tries: 2, unread: true }, { tries: 3, unread: true }]);
    at.steps.refused(APIS[name].aside);
    // Its process is lost: the next one goes on with the turn, whatever its conversation now says.
    const later = ruled(name);
    later.steps.begin(at.kept.at(-1));
    assert.equal(await later.ask('note', whole(later, false)), undefined);
    assert.equal(await later.ask('note 2', whole(later, false)), undefined);
    for (const again of ['note 3', 'note 3', 'other']) assert.equal(await later.ask(again, whole(later, true)), STEP_CALLS_UNREAD, 'refused, and stays so');
    assert.equal(later.sent(), 2);
    assert.equal(later.steps.failed(), `${STEP_FAILED_CODE}: ${STEP_CALLS_UNREAD}`);
    later.steps.begin();
    assert.equal(await later.ask('a person', whole(later)), undefined);
    assert.equal(later.steps.failed(), undefined);
    // Words alone are an answer.
    await later.ask('more', whole(later, false));
    await later.ask('words', whole(later));
    assert.equal(later.kept.at(-1).tries, 0);
  });
}

test("Antigravity: a refusal inside a 200, before any of an answer, was not paid; one after the model's words may have been", async () => {
  const words = 'data: {"candidates":[{"content":{"parts":[{"text":"half"}]}}]}\r\n\r\n';
  const down = 'data: {"error":{"code":503,"message":"PROVIDER_WORDS","status":"UNAVAILABLE"}}\r\n\r\n';
  const at = ruled('Antigravity', { failingMs: Infinity });
  for (let n = 0; n < 2 * STEP_TRIES_MOST; n++) assert.equal(await at.ask('A', () => new Response(pieces(down.slice(0, 20), down.slice(20)))), undefined);
  assert.equal(at.steps.failed(), `${STEP_FAILED_CODE}: ${STEP_FAILED}`);
  for (let n = 0; n < STEP_TRIES_MOST; n++) assert.equal(await at.ask('A', () => new Response(pieces(words, down))), undefined);
  assert.equal(await at.ask('A', () => new Response(pieces(down))), STEP_FAILED);
});

test('Antigravity: answers that give nothing count together whatever the step, in any pieces, until one gives something', async () => {
  const tools = [{ functionDeclarations: [{ name: 'echo' }] }];
  const body = (say) => ({ tools, systemInstruction: 's', contents: [{ role: 'user', parts: [{ text: say }] }] });
  const event = (parts, finishReason) => `data: ${JSON.stringify({ candidates: [{ ...(parts && { content: { parts } }), ...(finishReason && { finishReason }) }] })}\r\n\r\n`;
  const text = { text: 'words' };
  const call = (name) => ({ functionCall: { name, args: {} } });
  const nothing = [[event(undefined, 'STOP')], [event([{ text: '' }]), event([], 'STOP')], [event([{ text: 'x', thought: true }], 'STOP')], [event([text]), event([call('other')], 'STOP')], [event([text, call('echo')]), event(undefined, 'MAX_TOKENS')], [event(undefined, 'MALFORMED_FUNCTION_CALL')]];
  const something = [[event([text], 'STOP')], [event([text]), event(undefined, 'MAX_TOKENS')], [event([call('echo')]), event([], 'STOP')], [event([call('other'), call('echo')], 'STOP')]];
  /** `answer` whole, byte by byte, and with its line ends as \n. */
  for (const cut of [(answer) => answer, (answer) => [...answer.join('')], (answer) => [answer.join('').replaceAll('\r\n', '\n')]]) {
    const kept = [];
    const steps = failingStep({ api: AGY_STEPS, told: { asked() {}, waiting() {}, tries: (count) => kept.push(count.tries) }, failingMs: Infinity });
    let n = 0;
    const ask = async (answer, say = `step ${n++}`) => {
      const words = steps.refused(body(say));
      if (words === undefined) await (await steps.fetch(async () => new Response(pieces(...cut(answer))))('http://provider', { body: JSON.stringify(body(say)) })).text();
      return words;
    };
    for (const answer of something) {
      for (let k = 0; k < STEP_TRIES_MOST - 1; k++) assert.equal(await ask(nothing[k % nothing.length]), undefined);
      assert.equal(kept.at(-1), STEP_TRIES_MOST - 1);
      assert.equal(await ask(answer), undefined, JSON.stringify(answer));
      assert.deepEqual([kept.at(-1), steps.nothing()], [0, undefined]);
    }
    for (const answer of nothing) {
      // One cut at its limit is the model's doing, and says so.
      const [once, off, ended] = answer.join('').includes('MAX_TOKENS') ? Array(3).fill(STEP_LIMIT) : [STEP_BROKE_ONCE, STEP_BROKE_OFF, STEP_FAILED];
      const said = (words) => `${words === STEP_LIMIT ? STEP_LIMIT_CODE : STEP_FAILED_CODE}: ${words}`;
      steps.begin();
      for (let k = 0; k < STEP_TRIES_MOST; k++) {
        assert.equal(await ask(answer, k % 2 ? 'the same' : undefined), undefined);
        if (k === 0) assert.equal(steps.nothing(), said(once));
      }
      assert.equal(steps.nothing(), said(off));
      assert.equal(await ask(something[0]), ended, JSON.stringify(answer));
      assert.deepEqual([steps.nothing(), steps.failed()], Array(2).fill(said(ended)));
    }
    // The same step asked again after an answer with nothing keeps the count too.
    steps.begin();
    for (let k = 0; k < STEP_TRIES_MOST; k++) assert.equal(await ask(nothing[0], 'the same'), undefined);
    assert.equal(await ask(nothing[0], 'the same'), STEP_FAILED);
  }
});

for (const [what, finish, parts, answered, limits] of [
  ["a whole call whose own argument is named as the limit's finish is answered", '"finishReason":"STOP"', [{ functionCall: { name: 'echo', args: { finishReason: 'MAX_TOKENS' } } }], true, 0],
  ["a call in an answer at its limit is not, however its JSON is spaced", '"finishReason" :  "MAX_TOKENS"', [{ functionCall: { name: 'echo', args: {} } }], false, 1],
  ["words that quote the limit's finish are answered", '"finishReason":"STOP"', [{ text: '"finishReason":"MAX_TOKENS"' }], true, 0],
])
  test(`Antigravity: why an answer finished is read by its place: ${what}`, () => {
    let told = 0;
    const read = AGY_STEPS.reads({ tools: [{ functionDeclarations: [{ name: 'echo' }] }] }, () => told++);
    read(`data: {"candidates":[{"content":{"parts":${JSON.stringify(parts)}},${finish}}]}`);
    assert.deepEqual([read('data: {"usageMetadata":{}}'), told], [answered, limits]);
  });

/** An answer with words, cut at its output limit; Antigravity's in a call, for its words alone would end the turn. */
const CUT = {
  Muse: 'data: {"type":"response.output_text.delta","delta":"x"}\n\nevent: response.incomplete\ndata: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"}}}\n\n',
  Grok: 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}\n\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
  Antigravity: 'data: {"candidates":[{"content":{"parts":[{"text":"x"},{"functionCall":{"name":"echo","args":{}}}]},"finishReason":"MAX_TOKENS"}]}\r\n\r\n',
};
for (const [name, text] of Object.entries(CUT)) {
  const cut = () => new Response(pieces(text));
  const limited = `${STEP_LIMIT_CODE}: ${STEP_LIMIT}`;

  test(`${name}: answers cut at the model's output limit are bounded as the others, and their end says so: the service did answer`, async () => {
    const at = ruled(name);
    assert.equal(await at.ask('A', cut), undefined);
    assert.equal(at.steps.nothing(), limited, 'a turn its agent ends at the first');
    for (let n = 1; n < STEP_TRIES_MOST; n++) assert.equal(await at.ask('A', cut), undefined);
    assert.deepEqual(at.kept.at(-1), { tries: STEP_TRIES_MOST, limit: true });
    // A process lost now: the next one goes on with the turn, and says the same.
    const later = ruled(name);
    later.steps.begin(at.kept.at(-1));
    for (const each of [at, later]) {
      assert.equal(await each.ask('A', cut), STEP_LIMIT);
      assert.equal(each.steps.failed(), limited);
    }
    assert.deepEqual([at.sent(), later.sent(), saysNotAnswering(limited)], [STEP_TRIES_MOST, 0, false]);
  });

  test(`${name}: a service that fails after an answer cut at its limit is not answering`, async () => {
    const at = ruled(name);
    for (let n = 1; n < STEP_TRIES_MOST; n++) await at.ask('A', cut);
    await at.ask('A', () => new Response(breaking('data: half\n\n')));
    // A process lost while this one was under way knew of the four before it.
    assert.deepEqual(at.kept.slice(-2), [{ tries: STEP_TRIES_MOST, limit: true }, { tries: STEP_TRIES_MOST }]);
    assert.equal(await at.ask('A', cut), STEP_FAILED);
    assert.ok(saysNotAnswering(at.steps.failed()));
  });
}

// Muse says the refusal's words in its own error, which its recipe reads; Grok's error says nothing of them.
const RECIPES = { Muse: museRecipe({ command: '/muse', model: 'muse-spark-1.3' }), Grok: recipeFile('grok'), Antigravity: recipeFile('agy') };
const FACTS = { Muse: museFacts, Grok: grokFacts, Antigravity: agyFacts };
for (const [name, { refusals = [] }] of Object.entries(RECIPES)) {
  for (const [ending, answer, code, words] of [
    ['cut at its output limit', () => new Response(pieces(CUT[name])), STEP_LIMIT_CODE, STEP_LIMIT],
    ['of a failing service', error(503), STEP_FAILED_CODE, STEP_FAILED],
    ['with incomplete calls', undefined, STEP_FAILED_CODE, STEP_CALLS_UNREAD],
  ]) {
    test(`${name}'s turn ends in its rule's own code and words, its last answers ${ending}`, async (t) => {
      const at = ruled(name);
      const unread = () => (at.steps.call(false), new Response(pieces(APIS[name].whole)));
      for (let n = 0; n < STEP_TRIES_MOST; n++) await at.ask('A', answer ?? unread);
      at.clock.at += STEP_FAILING_MS;
      const said = await at.ask('A', answer ?? unread);
      assert.equal(said, words);
      const recipe = fakeRecipe(scratch(), { script: [{ fail: name === 'Muse' ? `API error 402: ${said}` : 'the turn failed' }] }, { refusals, billing: { kind: 'proxy' } });
      const { session } = await openSession(t, recipe, { options: { proxy: async () => ({ env: {}, close: async () => {}, failed: at.steps.failed }) } });
      await session.send('go');
      const end = await session.turnEnd();
      assert.deepEqual([end.status, end.error], ['failed', `${code}: ${words}`]);
      assert.equal(FACTS[name].modelNotAnswering(end.error), code === STEP_FAILED_CODE);
    });
  }
}
