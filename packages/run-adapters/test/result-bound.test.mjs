// The kernel's bound on one tool result (process/tools.ts boundResult), the one place every bridged harness's results
// pass on their way to its model. With no budget it is the host's fixed bound (HOST_RESULT_MAX_CHARS) as it always was;
// with the model's context window it is the smaller of that and a fixed share of the window (resultMaxChars), so a
// small-window model is never handed a result that fills its context. Past the bound a result keeps its start, never
// splits a character written as a surrogate pair, and ends with a note counted inside the bound; where even a minimal cut
// cannot fit, the result is refused in words. The original oversized text is never returned.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HOST_RESULT_MAX_CHARS } from '@parcha/agentrun-kernel';
import { hostToolDefs, openDrive } from '@parcha/agentrun-kernel/kernel';
import { boundResult, RESULT_ALWAYS_WHOLE_CHARS, RESULT_CHARS_PER_TOKEN, RESULT_WINDOW_SHARE, resultMaxChars, toolBridge } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';

const SMALL = { contextWindow: 16_384 };
/** The per-model bound of a 16,384-token window: a quarter of it at three characters a token. */
const SMALL_MAX = 12_288;
const HOST_NOTE = /\n\[cut at (\d+) of (\d+) characters\]$/;
const WINDOW_NOTE = /\n\[kept (\d+) of (\d+) characters: the result was cut to fit this model's context window\. Ask for less, or read on from character \1 where the tool takes an offset\.\]$/;

/** `out` as a cut of `whole` with `note`: its start is whole's start, and the note says how much it kept of how much. */
function cutOf(out, whole, note) {
  const m = note.exec(out);
  assert.ok(m, `ends with its note: ${JSON.stringify(out.slice(-160))}`);
  const kept = Number(m[1]);
  assert.equal(Number(m[2]), whole.length, 'the note names the whole length');
  assert.equal(out.slice(0, m.index), whole.slice(0, kept), 'the kept part is the start of the whole');
  return kept;
}

test('the constants: a tool result may take a quarter of the window, at three characters a token', () => {
  assert.equal(RESULT_WINDOW_SHARE, 0.25);
  assert.equal(RESULT_CHARS_PER_TOKEN, 3);
  assert.equal(resultMaxChars(SMALL), SMALL_MAX);
  assert.equal(resultMaxChars({ contextWindow: 16_384, baseInputTokens: 4_096 }), 9_216, 'the base input comes off the window first');
  assert.equal(resultMaxChars({ contextWindow: 1_000_000 }), HOST_RESULT_MAX_CHARS, 'never above the host bound');
  assert.equal(resultMaxChars(), HOST_RESULT_MAX_CHARS, 'no budget: the host bound');
});

test('no budget: exactly the host bound as before, its note and length unchanged', () => {
  const whole = 'h'.repeat(200_000);
  const { text, truncated } = boundResult(whole);
  assert.equal(truncated, true);
  assert.ok(text.length <= HOST_RESULT_MAX_CHARS, `${text.length}`);
  const kept = cutOf(text, whole, HOST_NOTE);
  assert.equal(text, `${whole.slice(0, kept)}\n[cut at ${kept} of ${whole.length} characters]`);
  assert.equal(kept, HOST_RESULT_MAX_CHARS - `\n[cut at ${HOST_RESULT_MAX_CHARS} of ${whole.length} characters]`.length, 'today\'s cut, character for character');
  assert.deepEqual(boundResult('h'.repeat(HOST_RESULT_MAX_CHARS)), { text: 'h'.repeat(HOST_RESULT_MAX_CHARS) }, 'at the bound: whole');
});

test('a window too large to bind, or none that reads as one, is the host bound exactly', () => {
  const whole = 'w'.repeat(300_000);
  const host = boundResult(whole);
  for (const budget of [undefined, {}, { contextWindow: 1_000_000 }, { contextWindow: 0 }, { contextWindow: Number.NaN }, { contextWindow: -5 }, { contextWindow: Number.POSITIVE_INFINITY }]) {
    assert.deepEqual(boundResult(whole, budget), host, JSON.stringify(budget));
  }
});

test('a 16k window: a 50k result is cut to the per-model bound, not the host one, saying why', () => {
  const whole = 'm'.repeat(50_000);
  const { text, truncated } = boundResult(whole, SMALL);
  assert.equal(truncated, true);
  assert.ok(text.length <= SMALL_MAX, `${text.length} characters, past ${SMALL_MAX}`);
  const kept = cutOf(text, whole, WINDOW_NOTE);
  assert.ok(kept > SMALL_MAX - 300, `keeps nearly all the bound allows: ${kept}`);
});

test('exact boundaries: a result at the bound is whole; one character past it is cut, its note counted inside the bound', () => {
  assert.deepEqual(boundResult('e'.repeat(SMALL_MAX), SMALL), { text: 'e'.repeat(SMALL_MAX) });
  const over = 'e'.repeat(SMALL_MAX + 1);
  const { text, truncated } = boundResult(over, SMALL);
  assert.equal(truncated, true);
  assert.ok(text.length <= SMALL_MAX, `${text.length}`);
  cutOf(text, over, WINDOW_NOTE);
  for (const size of [SMALL_MAX + 2, SMALL_MAX * 2, 999_999, 2_000_000]) {
    assert.ok(boundResult('e'.repeat(size), SMALL).text.length <= SMALL_MAX, `${size}`);
    assert.ok(boundResult('e'.repeat(size)).text.length <= HOST_RESULT_MAX_CHARS, `${size}, no budget`);
  }
});

test('a character written as a surrogate pair is never split at the cut, with a budget or without', () => {
  // Every offset of the pairs against the cut, so one of them straddles it.
  for (const budget of [undefined, SMALL, { contextWindow: 9_999 }]) {
    for (let lead = 0; lead < 4; lead += 1) {
      const whole = `${'a'.repeat(lead)}${'😀'.repeat(150_000)}`;
      const { text } = boundResult(whole, budget);
      const note = budget ? WINDOW_NOTE : HOST_NOTE;
      const kept = cutOf(text, whole, note);
      assert.ok(!/[\uD800-\uDBFF]$/.test(whole.slice(0, kept)), `no lone high surrogate at the cut (lead ${lead}, ${JSON.stringify(budget)})`);
      assert.ok(text.length <= resultMaxChars(budget));
    }
  }
});

test('a window too small for even a minimal cut refuses the result in words, never passing it through', () => {
  const whole = `SECRET-START ${'q'.repeat(10_000)}`;
  for (const budget of [{ contextWindow: 100 }, { contextWindow: 16_384, baseInputTokens: 16_384 }, { contextWindow: 8_000, baseInputTokens: 9_000 }]) {
    const { text, truncated } = boundResult(whole, budget);
    assert.equal(truncated, true, JSON.stringify(budget));
    assert.ok(!text.includes('SECRET-START') && !text.includes('qqqq'), `none of the result: ${text}`);
    assert.match(text, /context window/);
    assert.match(text, new RegExp(`${whole.length} characters`));
    assert.ok(text.length < 400, `a short refusal: ${text.length}`);
  }
  assert.deepEqual(boundResult('ok', { contextWindow: 100 }), { text: 'ok' }, 'a result that fits is whole, however small the window');
});

test('bounding a bound changes nothing: a cut or a refusal, bound again under its budget, stands as it is', () => {
  const whole = `START ${'i'.repeat(300_000)}`;
  for (const budget of [undefined, SMALL, { contextWindow: 9_999 }, { contextWindow: 100 }, { contextWindow: 16_384, baseInputTokens: 16_384 }]) {
    const once = boundResult(whole, budget);
    assert.deepEqual(boundResult(once.text, budget), { text: once.text }, JSON.stringify(budget));
    assert.match(boundResult(once.text, budget).text, new RegExp(`${whole.length}`), 'the note still names the whole length');
  }
  assert.ok(boundResult('r'.repeat(RESULT_ALWAYS_WHOLE_CHARS + 1), { contextWindow: 100 }).truncated, 'past the floor a tiny window still refuses');
  assert.deepEqual(boundResult('r'.repeat(RESULT_ALWAYS_WHOLE_CHARS), { contextWindow: 100 }), { text: 'r'.repeat(RESULT_ALWAYS_WHOLE_CHARS) }, 'a result no longer than a refusal is whole');
});

/** A drive on a fresh session. */
const driveOf = async (key) => openDrive({ writer: await memorySessionStore().open(key), signal: new AbortController().signal });
const bigTool = (size) => ({ name: 'big', description: 'Big.', inputSchema: { type: 'object' }, replay: 'safe', execute: async () => 'r'.repeat(size) });

test("the bridge holds a call's result to its budget: the model's window, when the harness passes one", async () => {
  // MUTATION: a bridge that drops `budget` (back to the host bound alone) hands this 50k result whole and fails here.
  const bounded = await toolBridge(await driveOf('bridge-small'), [bigTool(50_000)], { budget: SMALL }).call('big', {}, 'c1');
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.text.length <= SMALL_MAX, `${bounded.text.length}`);
  cutOf(bounded.text, 'r'.repeat(50_000), WINDOW_NOTE);
  const whole = await toolBridge(await driveOf('bridge-none'), [bigTool(50_000)]).call('big', {}, 'c2');
  assert.deepEqual(whole, { text: 'r'.repeat(50_000), isError: false }, 'no budget: whole within the host bound');
  const refused = await toolBridge(await driveOf('bridge-tiny'), [bigTool(50_000)], { budget: { contextWindow: 100 } }).call('big', {}, 'c3');
  assert.ok(!refused.text.includes('rrrr') && refused.truncated === true, refused.text);
});

const lines = Array.from({ length: 750 }, (_, i) => String(i + 1).padEnd(63, '.'));
const file = lines.join('\n');
const budget = { contextWindow: 36_667 }; // 27,500 characters
const definitions = hostToolDefs({ shell: 'local', maxExecS: 60 });
const fileTool = (name, text) => ({ ...bigTool(0), name, inputSchema: definitions.find((tool) => tool.name === name).parameters, execute: async () => text });

test('a custom read with a byte offset keeps its character cut', async () => {
  const tool = { ...fileTool('read', file), inputSchema: { type: 'object', properties: { offset: { type: 'number', description: 'Byte offset' } } } };
  const { text } = await toolBridge(await driveOf('bytes'), [tool], { budget }).call('read', { offset: 431 }, 'bytes');
  cutOf(text, file, WINDOW_NOTE);
  assert.equal(text, boundResult(file, budget).text);
});
const lineNote = /\n\[kept lines (\d+)-(\d+): the rest was cut to fit this model's context window\. Use offset=(\d+) to continue\.\]$/;

for (const offset of [undefined, 431]) {
  test(`read keeps the last complete line within 27,500 characters starting at ${offset ?? 1}`, async () => {
    const bridge = toolBridge(await driveOf('lines'), [fileTool('read', file)], { budget });
    const { text, truncated } = await bridge.call('read', offset ? { offset } : {}, 'page');
    assert.equal(truncated, true);
    assert.ok(text.length <= 27_500);
    const start = offset ?? 1;
    assert.equal(text.slice(428 * 64 - 1), `\n[kept lines ${start}-${start + 427}: the rest was cut to fit this model's context window. Use offset=${start + 428} to continue.]`);
    assert.equal(text.slice(0, 428 * 64 - 1), lines.slice(0, 428).join('\n'));
  });
}

test('following read offsets returns every line exactly once', async () => {
  const tool = { ...fileTool('read', file), execute: async ({ offset }) => lines.slice(offset - 1).join('\n') };
  const bridge = toolBridge(await driveOf('pages'), [tool], { budget: SMALL });
  const seen = [];
  for (let offset = 1; offset <= lines.length;) {
    const { text, truncated } = await bridge.call('read', { offset }, String(offset));
    const note = lineNote.exec(text);
    assert.equal(Boolean(note), Boolean(truncated));
    seen.push(...text.slice(0, note?.index).split('\n'));
    if (!note) break;
    assert.equal(Number(note[1]), offset);
    assert.equal(Number(note[2]), seen.length);
    assert.ok(Number(note[3]) > offset);
    offset = Number(note[3]);
  }
  assert.deepEqual(seen, lines);
});

test('read keeps the character cut for one oversized line', async () => {
  const whole = 'x'.repeat(file.length);
  const { text } = await toolBridge(await driveOf('read'), [fileTool('read', whole)], { budget }).call('read', {}, 'cut');
  cutOf(text, whole, WINDOW_NOTE);
  assert.equal(text, boundResult(whole, budget).text);
});

// A command's answer as bash gives it: the last of its output, then where the whole is saved.
const saved = '\n\nFull output: /workspace/.agentrun/output/0123456789abcdef.log';
const shellNote = /^\[the last (\d+) of (\d+) characters: the start was cut( to fit this model's context window\. Ask for less\.)?\]\n/;
/** `out` as `whole` cut at its start: its end is whole's end, and the note says how much. */
function endOf(out, whole) {
  const m = shellNote.exec(out);
  assert.ok(m, `begins with its note: ${JSON.stringify(out.slice(0, 160))}`);
  assert.equal(Number(m[2]), whole.length, 'the note names the whole length');
  assert.equal(out.slice(m[0].length), whole.slice(-Number(m[1])), 'the kept part is the end of the whole');
  return m;
}

for (const [name, shown, budget, most] of [
  ['the window', file, { contextWindow: 36_667 }, 27_500],
  ['bytes', 'l'.repeat(51_200), { contextWindow: 200_000, maxBytes: 40_000 }, 40_000],
  ['bytes of longer characters', '€𝕏é'.repeat(9_000), { contextWindow: 200_000, maxBytes: 40_000 }, 40_000],
  ['the host', 'h'.repeat(HOST_RESULT_MAX_CHARS + 1), undefined, HOST_RESULT_MAX_CHARS],
]) {
  test(`a command's output cut by ${name} keeps its last lines and the path of the whole`, async () => {
    const whole = `${shown}${saved}`;
    const { text, truncated } = await toolBridge(await driveOf(name), [fileTool('bash', whole)], { budget }).call('bash', {}, 'cut');
    assert.equal(truncated, true);
    assert.ok(text.endsWith(saved), text.slice(-200));
    endOf(text, whole);
    assert.ok(text.isWellFormed(), 'no character is split');
    if (shown === file) assert.match(text.split('\n')[1], /^\d+\.+$/, 'the first line kept is a whole one');
    const size = budget?.maxBytes ? Buffer.byteLength(text) : text.length;
    assert.ok(size <= most && size > most - 200, `${size} of ${most}`);
  });
}

test("a failed command's long output keeps its end too", async () => {
  const whole = `${file}${saved}\n\nCommand exited with code 1`;
  const failing = { ...fileTool('bash', ''), execute: async () => { throw new Error(whole); } };
  const { text, isError } = await toolBridge(await driveOf('failed'), [failing], { budget }).call('bash', {}, 'cut');
  assert.equal(isError, true);
  assert.ok(text.endsWith('Command exited with code 1'), text.slice(-200));
  endOf(text, whole);
});

test("a command's cut is made again from its record, and one recorded before keeps its start", async () => {
  const drive = await driveOf('bash-replay');
  const tools = [fileTool('bash', file)];
  const cut = await toolBridge(drive, tools, { budget }).call('bash', {}, 'new');
  const replay = toolBridge(drive, tools);
  assert.deepEqual(await replay.call('bash', {}, 'new'), cut);
  const old = boundResult(file, budget).text;
  await drive.effect('bound:old', { name: 'bound', replay: 'safe', input: null }, async () => ({ max: 27_500, kept: cutOf(old, file, WINDOW_NOTE), whole: file.length }));
  assert.equal((await replay.call('bash', {}, 'old')).text, old);
});

test('read replays the recorded first line and preserves legacy character cuts', async () => {
  const drive = await driveOf('replay');
  const tools = [fileTool('read', file)];
  const page = await toolBridge(drive, tools, { budget }).call('read', { offset: 431 }, 'new');
  assert.ok(lineNote.test(page.text));
  const replay = toolBridge(drive, tools);
  assert.deepEqual(await replay.call('read', {}, 'new'), page);
  const old = boundResult(file, budget).text;
  await drive.effect('bound:old', { name: 'bound', replay: 'safe', input: null }, async () =>
    ({ max: 27_500, kept: cutOf(old, file, WINDOW_NOTE), whole: file.length }));
  assert.equal((await replay.call('read', {}, 'old')).text, old);
});

test('read at the host limit gives the next line without naming a window', async () => {
  const { text } = await toolBridge(await driveOf('host'), [fileTool('read', (file + '\n').repeat(3))]).call('read', {}, 'host');
  assert.ok(text.length <= HOST_RESULT_MAX_CHARS);
  assert.match(text.slice(-80), /\n\[kept lines 1-1873: the rest was cut\. Use offset=1874 to continue\.\]$/);
});
