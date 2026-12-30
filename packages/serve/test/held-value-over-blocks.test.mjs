// A value a run holds is covered where a message says it over several of its text blocks (redact.ts coveredAcross): in the
// run's journal and on an attached terminal. Keys are made at run time, never real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

const { carriedRecordCut, coveredAcross, cutCarriedWrites, cutDeep, heldRedactor, messageRecords, secretRedactor } = await import("../dist/runner/redact.js");
const { CLAUDE_SCREEN, claudeFrameOut, screenClient } = await import("../dist/runner/claude-run-screen.js");
const { PI_SCREEN, piFrameOut } = await import("../dist/runner/pi-run-screen.js");

const COVER = "[redacted]";
const madeKey = () => ["not-a-secret", "blocks", randomBytes(12).toString("hex")].join("-");
const held = (...keys) => {
  const redact = heldRedactor(secretRedactor([]));
  redact.hold(keys);
  return redact;
};
const text = (words) => ({ type: "text", text: words });
const call = { type: "tool_use", id: "t1", name: "Bash", input: { command: "echo hi", description: "says hi" } };
const answer = (...content) => ({ role: "assistant", content });
/** `key` in pieces, cut at each of `at`. */
const split = (key, ...at) => [0, ...at].map((from, i) => key.slice(from, at[i] ?? key.length));
const textsOf = (message) => message.content.filter((block) => block.type === "text").map((block) => block.text);

test("a held value over 2, 3 and 4 text blocks is covered in each, wherever it is split, and nothing else changes", () => {
  const key = madeKey();
  const redact = held(key);
  const n = key.length;
  for (const at of [[1], [n - 1], [n >> 1], [1, n - 1], [9, 20], [5, 12, 30]]) {
    const pieces = split(key, ...at);
    const said = answer(...pieces.map((piece, i) => text(`${i === 0 ? "It is " : ""}${piece}${i === pieces.length - 1 ? " as said." : ""}`)));
    const cut = cutDeep(said, redact, true);
    const want = pieces.map((_, i) => `${i === 0 ? "It is " : ""}${COVER}${i === pieces.length - 1 ? " as said." : ""}`);
    assert.deepEqual(cut, answer(...want.map(text)), `split at ${at}`);
    assert.deepEqual(cutDeep(cut, redact, true), cut, "cut twice is cut once");
  }
});

test("a tool call or thinking between the blocks hides no value, and both stay as their own cut leaves them", () => {
  const key = madeKey();
  const [head, tail] = split(key, 14);
  const redact = held(key);
  const thinking = { type: "thinking", thinking: `it begins ${head}, ends ${tail}`, signature: "s" };
  const own = cutDeep([call, thinking], redact, true);
  const cut = cutDeep(answer(text(`a ${head}`), call, thinking, text(`${tail} b`)), redact, true);
  assert.deepEqual(cut, answer(text(`a ${COVER}`), ...own, text(`${COVER} b`)));
});

test("two values in one message, one begun twice and whole once, and one that overlaps another are covered", () => {
  const [one, two] = [madeKey(), madeKey()];
  const redact = held(one, two);
  const both = cutDeep(answer(text(one.slice(0, 20)), text(`${one.slice(20)} and ${two.slice(0, 7)}`), text(two.slice(7))), redact, true);
  assert.deepEqual(textsOf(both), [COVER, `${COVER} and ${COVER}`, COVER]);
  const twice = cutDeep(answer(text(`${one.slice(0, 20)}${one.slice(0, 20)}`), text(one.slice(20))), redact, true);
  assert.deepEqual(textsOf(twice), [`${one.slice(0, 20)}${COVER}`, COVER]);
  // The second value begins inside the first, which stands whole in one block.
  const over = `${one.slice(-10)}${two}`;
  assert.deepEqual(textsOf(cutDeep(answer(text(`x ${one}${two.slice(0, 8)}`), text(`${two.slice(8)} y`)), held(one, over), true)), [`x ${COVER}`, `${COVER} y`]);
});

test("finds of one value that overlap over an edge are covered as one, and a long text of one letter takes no longer than another", () => {
  // Made of a repeated piece, so the value fits at every step of it.
  const step = randomBytes(4).toString("hex");
  const value = step.repeat(3);
  const redact = () => [value];
  assert.deepEqual(textsOf(coveredAcross(answer(text(`a ${step.repeat(3)}${step.slice(0, 5)}`), text(`${step.slice(5)}${step} b`)), redact)), [`a ${COVER}`, `${COVER} b`]);
  const letters = "a".repeat(100_000);
  const nearly = `${"a".repeat(9_000)}b${"a".repeat(8_999)}`;
  const began = performance.now();
  for (const value of ["a".repeat(8), "a".repeat(30_000)]) assert.deepEqual(textsOf(coveredAcross(answer(text(letters), text(letters)), () => [value])), [COVER, COVER]);
  const none = answer(text(letters), text(letters));
  assert.equal(coveredAcross(none, () => [nearly]), none);
  assert.ok(performance.now() - began < 2_000, "well under two seconds");
});

test("two messages are never read as one, and a message with nothing over its blocks is the very one given", () => {
  const key = madeKey();
  const [head, tail] = split(key, 16);
  const apart = [answer(text(head)), answer(text(tail))];
  assert.equal(coveredAcross(apart, () => [key]), apart);
  for (const same of [answer(text(`no key, ${head}`)), answer(text("one"), call, text("two")), { role: "user", content: "words" }, answer()]) {
    assert.equal(coveredAcross(same, () => [key]), same);
  }
  // Held values are read only for a message of two text blocks or more.
  coveredAcross([answer(text(key)), answer(text("one"), call)], () => assert.fail("read"));
});

test("a run's journal: the native record is cut before it is named, and the runner's cut of the commit finds nothing left", () => {
  const key = madeKey();
  const redact = heldRedactor(secretRedactor([]));
  redact.carry("run-1", [key]);
  const pieces = split(key, 3, 22);
  const record = { type: "assistant", message: { id: "m1", ...answer(...pieces.map(text)) }, rest: "kept" };
  const first = carriedRecordCut(redact, "run-1")(record);
  assert.deepEqual(first, { ...record, message: { ...record.message, content: pieces.map(() => text(COVER)) } });
  const body = JSON.stringify(first);
  const commit = [[0, 1].map((piece) => ({ type: "entry", value: { kind: "kernel.blob", data: { hash: "h", piece, count: 2, text: body.slice(piece * 60, piece ? undefined : 60) } } }))];
  assert.deepEqual(cutCarriedWrites(commit, redact.carried("run-1")), commit);
});

test("an attached terminal: a live message and a history, on Claude Code's screen and pi's", () => {
  const key = madeKey();
  const redact = held(key);
  const pieces = split(key, 12, 25);
  const claude = { type: "assistant", uuid: "u1", session_id: "s1", message: { id: "m1", ...answer(...pieces.map(text)) } };
  const pi = { type: "message_end", message: answer(...pieces.map(text)) };
  for (const [out, live, past] of [[claudeFrameOut, claude, claude], [piFrameOut, pi, answer(...pieces.map(text))]]) {
    for (const frame of [{ message: live }, { history: [past], open: true }]) {
      const sent = out(frame, redact, "withheld", redact.heldValues);
      assert.ok(sent, "sent");
      assert.equal(sent.split(COVER).length - 1, 3, "a cover in each block");
      assert.ok(pieces.every((piece) => !sent.includes(piece)), "no piece in view");
    }
  }
});

/** A client of `rules` on a hub: what it is sent, parsed. */
function attached(rules, redact) {
  const sent = [];
  let hub;
  screenClient({
    rules,
    session: { attach: (client) => ((hub = client), { receive() {}, close() {} }) },
    door: { submit: async () => {}, interrupt: async () => {} },
    redact,
    held: redact.heldValues,
    sendMax: 1 << 20,
    over: () => assert.fail("over"),
    askedMax: 8,
    withheld: "withheld",
    send: (words) => (sent.push(JSON.parse(words)), true),
    used: () => {},
  });
  return { sent, piece: (at, words, id = "m1") => { for (let from = 0; from < words.length; from += 7) hub.send({ live: { id, at, text: words.slice(from, from + 7) } }); }, frame: (frame) => hub.send(frame) };
}
const WORDS = "some words of an answer ".repeat(12);
const shownOf = (sent, at) => sent.flatMap(({ live }) => (live?.at === at ? [live.text] : [])).join("");

for (const [name, rules] of [["Claude Code's", CLAUDE_SCREEN], ["pi's", PI_SCREEN]]) {
  test(`an answer being written, on ${name} screen: a value over two or three blocks, others between them or not, cut anywhere, is in no piece`, () => {
    const key = madeKey();
    for (const [cuts, places] of [[[16], [0, 1]], [[16], [0, 2]], [[1], [0, 1]], [[key.length - 1], [0, 3]], [[10, 24], [0, 1, 2]], [[7, 14], [0, 2, 4]]]) {
      const { sent, piece } = attached(rules, held(key));
      const pieces = split(key, ...cuts);
      pieces.forEach((part, n) => piece(places[n], `${n === 0 ? WORDS : ""}${part}${n === pieces.length - 1 ? ` ${WORDS}` : ""}`));
      places.slice(0, -1).forEach((at, n) => assert.equal(shownOf(sent, at), `${n === 0 ? WORDS : ""}${COVER}`, `cut at ${cuts}, block ${at}`));
      const last = shownOf(sent, places.at(-1));
      assert.ok(`${COVER} ${WORDS}`.startsWith(last) && last.length > WORDS.length / 3, last);
    }
  });

  test(`an answer being written, on ${name} screen: a block's end that only looks like a value's beginning comes whole, once, before the next block`, () => {
    const key = madeKey();
    const { sent, piece } = attached(rules, held(key));
    piece(0, `${WORDS}${key.slice(0, 16)}`);
    assert.ok(!shownOf(sent, 0).includes(key.slice(0, 8)), "it waits");
    piece(2, WORDS);
    assert.equal(shownOf(sent, 0), `${WORDS}${key.slice(0, 16)}`);
    assert.ok(WORDS.startsWith(shownOf(sent, 2)) && shownOf(sent, 2));
    const order = sent.map(({ live }) => live.at);
    assert.deepEqual(order, [...order].sort());
  });

  test(`an answer being written, on ${name} screen: stopped or lost while a value's beginning waits, nothing of it is shown, then or with the next answer`, () => {
    const key = madeKey();
    for (const next of ["", key.slice(16, 24)]) {
      const { sent, piece } = attached(rules, held(key));
      piece(0, `${WORDS}${key.slice(0, 16)}`);
      if (next) piece(1, next);
      piece(0, `${key.slice(16)} ${WORDS}`, "m2");
      assert.ok(!sent.some(({ live }) => live.id === "m1" && (live.at === 1 || live.text.includes(key.slice(0, 8)))));
    }
  });
}

test("a block Claude Code has said whole in a message of its own gets no late piece, which its terminal would draw again", () => {
  const key = madeKey();
  const { sent, piece, frame } = attached(CLAUDE_SCREEN, held(key));
  piece(0, `${WORDS}the end`);
  const before = sent.length;
  frame({ message: { type: "assistant", uuid: "u1", session_id: "s1", parent_tool_use_id: null, message: { id: "m1", ...answer(text(`${WORDS}the end`)) } } });
  piece(1, WORDS);
  assert.deepEqual(sent.slice(before).map((one) => one.live?.at ?? one.message?.type).filter((one, n, all) => one !== all[n - 1]), ["assistant", 1]);
});

/** A record as Claude Code writes them: one block, under its message's id. */
let lines = 0;
const recordOf = (id, block) => ({ type: "assistant", uuid: `u-${++lines}`, session_id: "s1", parent_tool_use_id: null, message: { id, type: "message", model: "m", ...answer(block) } });
const resultLine = { type: "user", uuid: "u-r", session_id: "s1", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "hi" }] } };
const said = (records) => records.flatMap((record) => (record.message?.role === "assistant" ? textsOf(record.message) : []));

test("a message in several records, one to a block: a value over them is covered in all that come together, and from the second on in those that come later", () => {
  const key = madeKey();
  const [head, middle, tail] = split(key, 12, 25);
  const thinking = { type: "thinking", thinking: "so", signature: "s" };
  const given = [recordOf("m1", text(`It is ${head}`)), recordOf("m1", thinking), recordOf("m1", text(middle)), recordOf("m1", call), resultLine, { ...recordOf("sub", text("a sub-agent's words")), agentId: "a1" }, recordOf("m1", text(`${tail} as said.`))];
  const together = messageRecords(() => [key])(given);
  assert.deepEqual(said(together), [`It is ${COVER}`, COVER, "a sub-agent's words", `${COVER} as said.`]);
  for (const at of [1, 3, 4, 5]) assert.equal(together[at], given[at], "the very one given");
  assert.deepEqual({ ...together[0], message: 0 }, { ...given[0], message: 0 });
  const apart = messageRecords(() => [key]);
  assert.deepEqual(said(given.flatMap((record) => apart([record]))), [`It is ${head}`, COVER, "a sub-agent's words", `${COVER} as said.`]);
  // A keeper that was not there for the first (another runner took the run over) has nothing to go on.
  assert.deepEqual(said(messageRecords(() => [key])([given[6]])), [`${tail} as said.`]);
});

test("a value over two, three or four messages of one conversation is covered, read together or one after another", () => {
  const key = madeKey();
  const person = { type: "user", message: { id: "m1", role: "user", content: [text("go on")] } };
  for (const cuts of [[16], [12, 25], [10, 19, 28]]) {
    const pieces = split(key, ...cuts);
    const given = pieces.flatMap((piece, n) => [recordOf(`m${n}`, text(n ? piece : `It is ${piece}`)), n % 2 ? person : resultLine]);
    const rest = pieces.slice(1).map(() => COVER);
    assert.deepEqual(said(messageRecords(() => [key])(given)), [`It is ${COVER}`, ...rest], `${pieces.length} pieces together`);
    const apart = messageRecords(() => [key]);
    assert.deepEqual(said(given.flatMap((record) => apart([record]))), [`It is ${pieces[0]}`, ...rest], `${pieces.length} pieces apart`);
    // With no id, as pi's own messages are.
    const bare = messageRecords(() => [key]);
    assert.deepEqual(pieces.flatMap((piece) => bare([answer(text(piece))])).flatMap(textsOf), [pieces[0], ...rest]);
  }
});

test("two conversations, a person's words, and thinking and spoken words are each read by themselves", () => {
  const key = madeKey();
  const [head, tail] = split(key, 16);
  const of = (child, words) => ({ ...recordOf("m", text(words)), parent_tool_use_id: child });
  const person = (words) => ({ type: "user", message: { role: "user", content: [text(words)] } });
  const thought = (words) => recordOf("m", { type: "thinking", thinking: words, signature: "s" });
  const both = ["text", "thinking"];
  for (const given of [[of(null, head), of("t1", tail)], [of("t1", head), of("t2", tail)], [person(head), person(tail)], [thought(head), of(null, tail)], [of(null, head), thought(tail)], [of(null, head), of(null, "no")], [null, "words", resultLine]]) {
    assert.equal(messageRecords(() => [key], both)(given), given);
    assert.equal(messageRecords(() => undefined, both)(given), given);
  }
  // Both at the same time, each with its own end.
  const live = messageRecords(() => [key]);
  assert.deepEqual([of(null, head), of("t1", head), of(null, tail), of("t1", `${tail}.`)].flatMap((one) => said(live([one]))), [head, head, COVER, `${COVER}.`]);
  const thoughts = [thought(`so ${head}`), recordOf("m", call), thought(`${tail} it is`)];
  assert.deepEqual(messageRecords(() => [key], both)(thoughts).map((one) => one.message.content[0].thinking), [`so ${COVER}`, undefined, `${COVER} it is`]);
  assert.equal(messageRecords(() => [key])(thoughts), thoughts);
});

test("a turn's result reads as its last text does", () => {
  const key = madeKey();
  const [head, tail] = split(key, 16);
  const result = (words) => ({ type: "result", subtype: "success", result: words });
  const live = messageRecords(() => [key]);
  live([recordOf("m1", text(head))]);
  live([recordOf("m2", text(`${tail} as said.`))]);
  assert.equal(live([result(`${tail} as said.`)])[0].result, `${COVER} as said.`);
  const other = [result("done")];
  assert.equal(live(other), other);
  assert.equal(live.end().endsWith(" as said."), true);
});

test("a value said over a message's records, wherever it is split and however they come: its rest opens the record it ends in covered, and one it runs through is all covered", () => {
  let seed = 7;
  const roll = (n) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), Math.floor((seed / 2 ** 31) * n));
  const letters = (n) => Array.from({ length: n }, () => "ab"[roll(2)]).join("");
  let [ended, through] = [0, 0];
  for (let round = 0; round < 3000; round++) {
    const values = Array.from({ length: 1 + roll(2) }, () => letters(10 + roll(20)));
    const whole = `${letters(roll(6))}${values[0]}${letters(roll(6))}${values.at(-1)}${letters(roll(6))}`;
    const cuts = [...new Set(Array.from({ length: 1 + roll(4) }, () => 1 + roll(whole.length - 1)))].sort((a, b) => a - b);
    const starts = [0, ...cuts];
    const texts = starts.map((from, n) => whole.slice(from, starts[n + 1]));
    const given = texts.map((words) => recordOf("m1", text(words)));
    const keep = messageRecords(() => values);
    const apart = said(given.flatMap((record) => keep([record])));
    const together = said(messageRecords(() => values)(given));
    assert.equal(apart[0], texts[0], "the first is out before there is a second");
    for (const value of values) {
      for (let at = whole.indexOf(value); at >= 0; at = whole.indexOf(value, at + 1)) {
        starts.forEach((from, n) => {
          const end = from + texts[n].length;
          if (n === 0 || at >= from || at + value.length <= from) return;
          if (at + value.length <= end) {
            ended++;
            for (const words of [apart[n], together[n]]) assert.ok(words.startsWith(COVER), `round ${round}`);
          } else if (end - at >= 8) {
            through++;
            for (const words of [apart[n], together[n]]) assert.equal(words, COVER, `round ${round}`);
          }
        });
      }
    }
  }
  assert.ok(ended > 1000 && through > 300, `${ended} ended, ${through} ran through`);
});

test("Claude Code's terminal, sent its real records: the history covers a value over them in each, a message that comes after it from the second on, the pieces between them too", () => {
  const key = madeKey();
  const [head, tail] = split(key, 16);
  const first = recordOf("m1", text(`${WORDS}${head}`));
  const second = recordOf("m1", text(`${tail} ${WORDS}`));
  const whole = attached(CLAUDE_SCREEN, held(key));
  whole.frame({ history: [first, recordOf("m1", call), second], open: true });
  assert.deepEqual(said(whole.sent[0].history), [`${WORDS}${COVER}`, `${COVER} ${WORDS}`]);
  // As it is written: the pieces, then the record, of one block and the next.
  const live = attached(CLAUDE_SCREEN, held(key));
  live.piece(0, `${WORDS}${head}`);
  live.frame({ message: first });
  live.piece(1, `${tail} ${WORDS}`);
  live.frame({ message: second });
  const out = said(live.sent.flatMap((one) => (one.message ? [one.message] : [])));
  assert.deepEqual(out, [`${WORDS}${head}`, `${COVER} ${WORDS}`], "the first went out before the second began");
  assert.ok(`${COVER} ${WORDS}`.startsWith(shownOf(live.sent, 1)) && shownOf(live.sent, 1));
  // A terminal that joined between the two.
  const joined = attached(CLAUDE_SCREEN, held(key));
  joined.frame({ history: [first], open: true });
  joined.frame({ message: second });
  assert.deepEqual(said([joined.sent[1].message]), [`${COVER} ${WORDS}`]);
});
