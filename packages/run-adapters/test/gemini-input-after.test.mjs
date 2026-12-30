// A Gemini request that carries the session's last request its provider billed, whole, is bounded by that bill and the
// bytes of the contents it adds (geminiInputAfter): the two must be alike, byte for byte, in every field that bills input
// (the system instruction, the tools, the tool config, any but generationConfig and safetySettings), and every earlier
// content must come first in the later one, unchanged. Anything else keeps the byte bound. The bodies here are shaped as
// agy (the pinned build) sends a session: each step and each next prompt is the last request with its answer and the new
// turn appended, its thought text and thought signatures in place. No network, no model.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GEMINI_VISIBLE_MARGIN, geminiAfterParts, geminiConversation, geminiInputAfter, geminiInputAfterMark, geminiInputMark, LOCAL_COUNT_MARGIN, o200kTokens } from '@parcha/agentrun-kernel/host';

const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const margin = (added) => LOCAL_COUNT_MARGIN.perItem * added + LOCAL_COUNT_MARGIN.perRequest;
const signature = (seed, size = 600) => Buffer.from(`${seed}:`.repeat(Math.ceil(size / (seed.length + 1))).slice(0, size)).toString('base64');

/** A turn of agy's as its pane sends it: the pane's tools, its system instruction, HIGH thinking. */
const systemInstruction = { role: 'user', parts: [{ text: 'You are a coding agent in a terminal, working on the agent\'s workspace.\n'.repeat(12) }] };
const tools = [{ functionDeclarations: ['read', 'write', 'edit', 'bash'].map((name) => ({ name: `mcp_agentrun_files_${name}`, description: `${name} a file.`, parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } }, required: ['path'] } })) }];
const generationConfig = { maxOutputTokens: 65_536, thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' } };
const ask = (text) => ({ role: 'user', parts: [{ text: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` }] });
const call = (n) => ({ role: 'model', parts: [{ functionCall: { name: 'mcp_agentrun_files_read', args: { path: `notes-${n}.txt` } }, thoughtSignature: signature(`call-${n}`) }] });
const response = (n) => ({ role: 'model', parts: [{ functionResponse: { name: 'mcp_agentrun_files_read', response: { output: `figures ${n}: 12, 15, 19\n` } } }] });
const answer = (n, words = 'The figures are 12, 15 and 19. ') => ({ role: 'model', parts: [{ text: 'Reading the figures first. '.repeat(20), thought: true }, { text: words.repeat(8), thoughtSignature: signature(`answer-${n}`, 2_000) }] });
const body = (contents, extra = {}) => ({ contents, systemInstruction, tools, generationConfig, ...extra });
/** `contents` as Gemini reads them for a prompt: no thought signature, and a thought part's text empty. */
const visible = (contents) => contents.map((c) => ({ ...c, parts: c.parts.map(({ thoughtSignature: _s, ...p }) => (p.thought === true ? { ...p, text: '' } : p)) }));
const tight = (bill, added) => Math.ceil(GEMINI_VISIBLE_MARGIN * (bill + bytes(visible(added)) + margin(added.length)));
/** The figure for `added` after a bill: every byte, or what Gemini reads of it a quarter more, the lesser. */
const after = (bill, added) => Math.min(bill + bytes(added) + margin(added.length), tight(bill, added));

const step1 = body([ask('Read notes.txt and tell me the figures.')]);
const step2 = body([...step1.contents, call(1), response(1)]);
const step3 = body([...step2.contents, answer(1), ask('Now add them up.')]);

test("a later step is its earlier one's billed prompt and the bytes of the contents it adds, with the local count's margin, or what Gemini reads of them a quarter more where that is less: a step's tool call and its result, and the next prompt after an answer", () => {
  assert.equal(geminiInputAfter({ body: step1, inputTokens: 7_800 }, step2), 7_800 + bytes([call(1), response(1)]) + margin(2));
  assert.equal(geminiInputAfter({ body: step2, inputTokens: 8_100 }, step3), after(8_100, [answer(1), ask('Now add them up.')]));
  // From further back too: every content between is added, at its bytes.
  assert.equal(geminiInputAfter({ body: step1, inputTokens: 7_800 }, step3), after(7_800, step3.contents.slice(1)));
  // What bills no input may differ: the output a cap limited the earlier request to, its thinking, its safety settings.
  const limited = { ...step2, generationConfig: { ...generationConfig, maxOutputTokens: 17_408 }, safetySettings: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' }] };
  assert.equal(geminiInputAfter({ body: limited, inputTokens: 8_100 }, step3), after(8_100, step3.contents.slice(3)));
  // A body that adds nothing (asked again as it was) is its bill and the request's margin.
  assert.equal(geminiInputAfter({ body: step3, inputTokens: 9_000 }, step3), 9_000 + bytes([]) + margin(0));
});


test("a later step whose thought text and thought signatures are most of what it adds is bounded by the bill and what Gemini reads of the rest, a quarter more: a prompt after a cut answer that carried a 207,826-byte signature", () => {
  assert.equal(GEMINI_VISIBLE_MARGIN, 1.25);
  // A cut essay's answer, as agy carries it back: its thought text, its words, and its signature.
  const cut = { role: 'model', parts: [{ text: 'Planning the essay. '.repeat(310), thought: true }, { text: 'Lighthouses were first lit with open fires. '.repeat(1_500), thoughtSignature: signature('cut', 155_000) }] };
  const asked = ask('Say just the word alive.');
  const after = body([...step3.contents, cut, asked]);
  const earlier = { body: step3, inputTokens: 21_150 };
  const every = 21_150 + bytes([cut, asked]) + margin(2);
  const figure = geminiInputAfter(earlier, after);
  assert.equal(figure, tight(21_150, [cut, asked]));
  assert.ok(figure < every / 2, `${figure} against ${every} counting every byte`);
  // Gemini reads the words and the prompt, never the thought or the signature: the figure is above that, a quarter more.
  assert.ok(figure >= 1.25 * (21_150 + bytes(cut.parts[1].text) + bytes(asked)), String(figure));
});

test("a step whose every byte is below the bill and its visible bytes a quarter more keeps every byte: the bound is never looser than counting them all", () => {
  // A tool step: a call with its signature, and its result; the quarter on the bill is more than the signature.
  const earlier = { body: step1, inputTokens: 24_824 };
  assert.equal(geminiInputAfter(earlier, step2), 24_824 + bytes([call(1), response(1)]) + margin(2));
  assert.ok(tight(24_824, [call(1), response(1)]) > geminiInputAfter(earlier, step2));
  // On every step of the shapes above, the figure is the lesser of the two.
  for (const [from, to, bill] of [[step1, step2, 7_800], [step2, step3, 8_100], [step1, step3, 7_800]]) {
    const added = to.contents.slice(from.contents.length);
    assert.equal(geminiInputAfter({ body: from, inputTokens: bill }, to), Math.min(bill + bytes(added) + margin(added.length), tight(bill, added)));
  }
});

test('a later request that differs from the earlier one in anything that bills input, or that edits, drops or moves an earlier content, keeps its byte bound', () => {
  const earlier = { body: step2, inputTokens: 8_100 };
  const edited = structuredClone(step3);
  edited.contents[0].parts[0].text = edited.contents[0].parts[0].text.replace('figures', 'numbers');
  const cases = {
    'an earlier message edited': edited,
    'an earlier thought signature dropped': body([step3.contents[0], { role: 'model', parts: [{ functionCall: call(1).parts[0].functionCall }] }, ...step3.contents.slice(2)]),
    'an earlier content dropped': body([step3.contents[0], ...step3.contents.slice(2)]),
    'two earlier contents moved': body([step3.contents[0], step3.contents[2], step3.contents[1], ...step3.contents.slice(3)]),
    'fewer contents than the earlier request': body(step2.contents.slice(0, 2)),
    'its system instruction': { ...step3, systemInstruction: { role: 'user', parts: [{ text: 'You write titles.' }] } },
    'no system instruction': (({ systemInstruction: _s, ...rest }) => rest)(step3),
    'its tools': { ...step3, tools: [{ functionDeclarations: tools[0].functionDeclarations.slice(1) }] },
    'a tool config': { ...step3, toolConfig: { functionCallingConfig: { mode: 'NONE' } } },
    'a field of its own': { ...step3, cachedContent: 'cachedContents/abc' },
  };
  for (const [what, later] of Object.entries(cases)) assert.equal(geminiInputAfter(earlier, later), undefined, what);
});

test('an added content with an image or a file, in its parts or a tool result\'s, keeps the byte bound (Gemini bills it by its size), as do an earlier figure that is no count and a body that is no Gemini body', () => {
  const earlier = { body: step2, inputTokens: 8_100 };
  const image = { role: 'user', parts: [{ text: 'And this one?' }, { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }] };
  const file = { role: 'user', parts: [{ fileData: { mimeType: 'application/pdf', fileUri: 'https://files.invalid/f' } }] };
  assert.equal(geminiInputAfter(earlier, body([...step2.contents, image])), undefined);
  assert.equal(geminiInputAfter(earlier, body([...step2.contents, file])), undefined);
  // An image a tool returns, inside its result's own parts.
  const shot = { role: 'user', parts: [{ functionResponse: { name: 'mcp_agentrun_files_read', response: { output: 'shot.png' }, parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }] } }] };
  const linked = { role: 'user', parts: [{ functionResponse: { name: 'mcp_agentrun_files_read', response: { output: 'f.pdf' }, parts: [{ fileData: { mimeType: 'application/pdf', fileUri: 'https://files.invalid/f' } }] } }] };
  assert.equal(geminiInputAfter(earlier, body([...step2.contents, call(2), shot])), undefined, 'an image in a tool result');
  assert.equal(geminiInputAfter(earlier, body([...step2.contents, call(2), linked])), undefined, 'a file in a tool result');
  assert.equal(geminiAfterParts(earlier, body([...step2.contents, call(2), shot])), undefined);
  // A tool's own arguments and result are text to Gemini, whatever keys they hold: they keep the figure.
  const asks = { role: 'model', parts: [{ functionCall: { name: 'mcp_agentrun_files_write', args: { path: 'req.json', content: { inlineData: { mimeType: 'image/png', data: 'x' } } } }, thoughtSignature: signature('w') }] };
  const says = { role: 'user', parts: [{ functionResponse: { name: 'mcp_agentrun_files_read', response: { output: { fileData: { fileUri: 'https://files.invalid/f' } } } } }] };
  assert.equal(geminiInputAfter(earlier, body([...step2.contents, asks, says])), 8_100 + bytes([asks, says]) + margin(2), 'tool data named like media');
  for (const inputTokens of [0, -1, 1.5, Number.NaN, undefined]) assert.equal(geminiInputAfter({ body: step2, inputTokens }, step3), undefined, String(inputTokens));
  assert.equal(geminiInputAfter({ body: { ...step2, contents: 'x' }, inputTokens: 8_100 }, step3), undefined);
  assert.equal(geminiInputAfter({ body: step2, inputTokens: 8_100 }, { ...step3, contents: undefined }), undefined);
  assert.equal(geminiInputAfter(undefined, step3), undefined);
});

test("where the host placed a note in the earlier request, the later one is compared with the client's own body: the bill counted the note too", () => {
  const noted = body([...step2.contents, { role: 'user', parts: [{ text: '<system-reminder>Wrap up: the run is near its cap.</system-reminder>' }] }]);
  // agy's next step carries its own body, never the note.
  assert.equal(geminiInputAfter({ body: noted, clientBody: step2, inputTokens: 8_150 }, step3), after(8_150, step3.contents.slice(3)));
  assert.equal(geminiInputAfter({ body: noted, inputTokens: 8_150 }, step3), undefined, 'without the client body, the noted one is no prefix');
});

// A stand-in for Gemini's count: a byte-level BPE (o200k_base) over each piece a request bills apart, its system
// instruction, its tools and each of its contents as Gemini reads them (no thought text, no thought signature, which it
// does not bill when a request carries them back), summed. The figure is checked never to be under it on sessions of
// random length and text (ASCII, accented, CJK, emoji, code), each step billed at that count.
const pieces = (b) => [JSON.stringify(b.systemInstruction ?? ''), JSON.stringify(b.tools ?? []), ...visible(b.contents).map((c) => JSON.stringify(c))];
const billed = async (b) => (await Promise.all(pieces(b).map((piece) => o200kTokens(piece)))).reduce((a, n) => a + n, 0);
const TEXTS = ['The figures are 12, 15 and 19. ', 'Résumé de la réunion: les chiffres sont bons. ', '数字は十二、十五、十九です。', 'Done 🎉🚀 ', 'const total = xs.reduce((a, b) => a + b, 0);\n', '{"path":"/srv/x","ok":true}'];

test("on random sessions shaped as agy's, the figure is never under a byte-level BPE's count of the later request", async () => {
  let seed = 7;
  const next = (n) => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31), seed % n);
  for (let session = 0; session < 40; session++) {
    let contents = [ask(TEXTS[next(TEXTS.length)].repeat(1 + next(20)))];
    let earlier = { body: body(contents), inputTokens: await billed(body(contents)) };
    for (let step = 0; step < 6; step++) {
      const added = next(3) === 0
        ? [{ role: 'model', parts: [{ text: TEXTS[next(TEXTS.length)].repeat(1 + next(40)), thought: true }, { text: TEXTS[next(TEXTS.length)].repeat(1 + next(200)), thoughtSignature: signature(`s${session}-${step}`, 100 + next(4_000)) }] }, ask(TEXTS[next(TEXTS.length)].repeat(1 + next(10)))]
        : [call(`${session}-${step}`), { role: 'model', parts: [{ functionResponse: { name: 'mcp_agentrun_files_read', response: { output: TEXTS[next(TEXTS.length)].repeat(1 + next(300)) } } }] }];
      contents = [...contents, ...added];
      const later = body(contents);
      const figure = geminiInputAfter(earlier, later);
      const count = await billed(later);
      assert.ok(figure !== undefined && figure >= count, `session ${session} step ${step}: figure ${figure}, count ${count}`);
      earlier = { body: later, inputTokens: count };
    }
  }
});

test("a request's conversation is its fields that bill input but its contents: every step and prompt of agy's turn share one, its title and its tool rater each have their own", () => {
  const turn = geminiConversation(step1);
  assert.match(turn, /^[0-9a-f]{32}$/);
  assert.equal(geminiConversation(step3), turn, 'a later step');
  assert.equal(geminiConversation({ ...step3, generationConfig: { ...generationConfig, maxOutputTokens: 17_408 } }), turn, 'what bills no input');
  const title = { contents: [ask('Say just the word alive.')], systemInstruction: { role: 'user', parts: [{ text: 'You write a short title for a conversation.' }] }, generationConfig: { thinkingConfig: { thinkingLevel: 'LOW' } } };
  const rater = { ...title, systemInstruction: { role: 'user', parts: [{ text: 'You are a safety and security rater.' }] } };
  assert.notEqual(geminiConversation(title), turn);
  assert.notEqual(geminiConversation(rater), geminiConversation(title));
  assert.notEqual(geminiConversation({ ...step3, toolConfig: { functionCallingConfig: { mode: 'NONE' } } }), turn);
});

test("of what a later step adds, the bytes of its thought text and of its thought signatures, for the bound's log line; none where it takes no figure from the earlier one", () => {
  const added = answer(1).parts;
  assert.deepEqual(geminiAfterParts({ body: step2, inputTokens: 8_100 }, step3), { thoughtBytes: bytes(added[0].text), signatureBytes: bytes(added[1].thoughtSignature) });
  assert.deepEqual(geminiAfterParts({ body: step1, inputTokens: 7_800 }, step2), { thoughtBytes: 0, signatureBytes: bytes(call(1).parts[0].thoughtSignature) });
  assert.equal(geminiAfterParts({ body: step2, inputTokens: 8_100 }, { ...step3, systemInstruction: { parts: [{ text: 'other' }] } }), undefined);
});

// A new process has no earlier body, only its record: a count of its contents and a hash of them and of the fields
// that bill input (geminiInputMark), read back with its bill.
const recordedOf = (of, inputTokens) => JSON.parse(JSON.stringify({ mark: geminiInputMark(of), inputTokens }));

test('the mark is a count and a hash, never text; a body with no contents has none', () => {
  const mark = geminiInputMark(step2);
  assert.deepEqual(Object.keys(mark).sort(), ['hash', 'items']);
  assert.equal(mark.items, step2.contents.length);
  assert.match(mark.hash, /^[A-Za-z0-9+/]{43}=$/);
  assert.equal(geminiInputMark(body([])), undefined);
  assert.equal(geminiInputMark({ ...step2, contents: 'x' }), undefined);
});

test('a later request that carries the recorded one whole is bounded as in the process that sent it: the same margins, and what Gemini reads of what it adds', () => {
  const cut = { role: 'model', parts: [{ text: 'Planning. '.repeat(300), thought: true }, { text: 'Words. '.repeat(100), thoughtSignature: signature('cut', 90_000) }] };
  for (const [from, to, bill] of [[step1, step2, 7_800], [step2, step3, 8_100], [step1, step3, 7_800], [step3, step3, 9_000], [step3, body([...step3.contents, cut, ask('Go on.')]), 21_150]]) {
    const figure = geminiInputAfterMark(recordedOf(from, bill), to);
    assert.equal(figure, geminiInputAfter({ body: from, inputTokens: bill }, to));
    assert.ok(figure >= bill);
  }
  // The order the fields are written in, and those that bill no input, say nothing of what it is billed.
  const moved = Object.fromEntries(Object.entries({ ...step3, generationConfig: { maxOutputTokens: 7 }, safetySettings: [] }).reverse());
  assert.equal(geminiInputAfterMark(recordedOf(step2, 8_100), moved), geminiInputAfter({ body: step2, inputTokens: 8_100 }, step3));
  // An image or a file the recorded contents held is in their bill: the figure stands.
  const seen = body([...step1.contents, { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }] }]);
  assert.equal(geminiInputAfterMark(recordedOf(seen, 9_000), body([...seen.contents, answer(1)])), after(9_000, [answer(1)]));
});

test('a history cut, edited or moved since, another field that bills input, an added image or file, or no figure says nothing', () => {
  const recorded = recordedOf(step2, 8_100);
  const edited = structuredClone(step3);
  edited.contents[0].parts[0].text = edited.contents[0].parts[0].text.replace('figures', 'numbers');
  const image = { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }] };
  const file = { role: 'user', parts: [{ fileData: { mimeType: 'application/pdf', fileUri: 'https://files.invalid/f' } }] };
  const cases = {
    'an earlier message edited': edited,
    'an earlier content dropped': body([step3.contents[0], ...step3.contents.slice(2)]),
    'two earlier contents moved': body([step3.contents[0], step3.contents[2], step3.contents[1], ...step3.contents.slice(3)]),
    'fewer contents': body(step2.contents.slice(0, 2)),
    'its system instruction': { ...step3, systemInstruction: { role: 'user', parts: [{ text: 'You write titles.' }] } },
    'its tools': { ...step3, tools: [{ functionDeclarations: tools[0].functionDeclarations.slice(1) }] },
    'a tool config': { ...step3, toolConfig: { functionCallingConfig: { mode: 'NONE' } } },
    'a field of its own': { ...step3, cachedContent: 'cachedContents/abc' },
    'an added image': body([...step2.contents, image]),
    'an added file': body([...step2.contents, file]),
    'no contents': { ...step3, contents: undefined },
  };
  for (const [what, later] of Object.entries(cases)) assert.equal(geminiInputAfterMark(recorded, later), undefined, what);
  for (const inputTokens of [0, -1, 1.5, null]) assert.equal(geminiInputAfterMark({ ...recorded, inputTokens }, step3), undefined, String(inputTokens));
});
