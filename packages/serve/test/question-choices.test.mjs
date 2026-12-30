import assert from "node:assert/strict";
import { test } from "node:test";
import { answerText } from "../dist/question-answers.js";
import { pendingOf } from "../dist/run-view.js";
import { prepareAsk, questionsOf } from "../dist/questions.js";
import { askPerson } from "../dist/tools.js";

const options = [{ label: "Move" }, { label: "Stay" }];
const one = { question: "Where?", options };
const ask = async (...questions) => (await askPerson.execute({ questions })).details.questions;
const bad = async (change) => (await ask({ ...one, ...change }))[0];

test("1. a plain ask keeps its result", async () => {
  assert.deepEqual(await askPerson.execute({ question: "Where?" }), {
    details: { question: "Where?" }, control: { terminate: true },
    output: [{ type: "text", text: "Asked the person: Where?. Waiting for their answer." }],
  });
});

const plain = question => ({ question, multiSelect: false });
const choice = { ...one, multiSelect: false };
const introduction = "The person answered the agent's questions:";

async function checkAsk(input, questions, text) {
  const { details } = await askPerson.execute(input);
  const pending = pendingOf([{ kind: "waiting", text: details.question, questions: details.questions }]);
  assert.deepEqual(details.questions, questions);
  assert.deepEqual(pending.questions, questions);
  assert.equal(details.question, text);
  assert.equal(pending.question, text);
}

for (const question of ["Where?", "  Where? "]) {
  test(`draw only the choices for ${JSON.stringify(question)} and keep both places`, async () => {
    await checkAsk({ question, questions: [one] }, [plain(question), choice], "Where? [Move, Stay]");
  });

  test(`report the pick at place 1 once for ${JSON.stringify(question)}`, () => {
    assert.equal(answerText([plain(question), choice], [{ question: 1, picked: ["Stay"] }]),
      [introduction, 'Question 1: "Where?"', 'Picked: "Stay"'].join("\n"));
  });
}

test("the third question keeps place 2 when drawn second", async () => {
  const questions = [plain("Where?"), choice, plain("Why?")];
  await checkAsk({ question: "Where?", questions: [one, { question: "Why?" }] }, questions,
    "1. Where? [Move, Stay]\n\n2. Why?");
  assert.equal(answerText(questions, [{ question: 2, text: "Nearer" }, { question: 1, picked: ["Move"] }]),
    [introduction, 'Question 1: "Where?"', 'Picked: "Move"', 'Question 2: "Why?"', 'Text: "Nearer"'].join("\n"));
});

test("report a reply at the plain place, including when both places were answered", () => {
  const questions = [plain("Where?"), choice];
  const first = { question: 0, text: "Here" };
  const said = [introduction, 'Question 1: "Where?"', 'Text: "Here"'];
  assert.equal(answerText(questions, [first]), said.join("\n"));
  assert.equal(answerText(questions, [first, { question: 1, picked: ["Stay"] }]),
    [...said, 'Question 2: "Where?"', 'Picked: "Stay"'].join("\n"));
});

test("a reply at the plain place stands for the next copy alone: a further set of choices reads as not answered", () => {
  const letters = (...labels) => ({ ...choice, options: labels.map((label) => ({ label })) });
  assert.equal(answerText([plain("Where?"), letters("A", "B"), letters("C", "D")], [{ question: 0, text: "Here" }]),
    [introduction, 'Question 1: "Where?"', 'Text: "Here"', 'Question 2: "Where?"', "not answered"].join("\n"));
});

test("keep single questions, distinct wording, headers and separate sets of choices", async () => {
  await checkAsk({ question: "Where?" }, undefined, "Where?");
  await checkAsk({ questions: [one] }, [choice], "Where? [Move, Stay]");
  for (const question of ["Why?", "where?", "Where", "Whe re?"]) {
    await checkAsk({ question, questions: [one] }, [plain(question), choice], `1. ${question}\n\n2. Where? [Move, Stay]`);
  }
  for (const first of [{ ...plain("Where?"), header: "Start" }, { ...choice, options: [{ label: "A" }, { label: "B" }] }]) {
    await checkAsk({ questions: [first, one] }, [first, choice],
      `1. Where?${first.options ? " [A, B]" : ""}\n\n2. Where? [Move, Stay]`);
  }
});

test("3. ask_person takes either form, ignores answers and keeps the first four places", async () => {
  const schema = askPerson.parameters;
  assert.ok(schema.properties.questions);
  assert.ok(!schema.required?.length && !schema.oneOf && !schema.anyOf && !schema.allOf);
  await assert.rejects(askPerson.execute({}));
  const result = await askPerson.execute({ question: "First?", questions: [one, one, one, one], answers: ["Stay"], metadata: {}, annotations: {} });
  assert.equal(result.control.terminate, true);
  assert.deepEqual(result.details.questions, [
    { question: "First?", multiSelect: false }, ...[one, one].map(q => ({ ...q, multiSelect: false })),
    { question: "Where?\nWhere?", multiSelect: false },
  ]);
  assert.deepEqual(await bad({ options: [...options, { label: "Other" }] }), { ...one, multiSelect: false });
});

test("3. a broken list leaves the question, a bad optional field goes alone", async () => {
  for (const list of [null, {}, [], options.slice(1), [...options, ...options, ...options], [null, ...options],
    ...[undefined, 1, "Move", "", " ", "a\nb", "a\rb", "a\u2028b", "a\u200bb", "a\u202eb", "a\tb", " a", "a ", "!?", "x".repeat(121)].map(label => [options[0], { label }])]) {
    assert.deepEqual(await bad({ options: list }), { question: "Where?", multiSelect: false });
  }
  const cut = await bad({ question: "x".repeat(2001) });
  assert.equal(cut.question.length, 2000);
  assert.equal(cut.options, undefined);
  for (const header of [5, "h".repeat(61)]) assert.deepEqual(await bad({ header }), { ...one, multiSelect: false });
  const cleaned = await bad({ header: "a\u202eb", question: "a\u200bb", options: [{ label: "A", description: "a\n\tb", preview: "a\n\0b" }, options[1]] });
  assert.deepEqual(cleaned, { header: "ab", question: "ab", options: [{ label: "A", description: "a\nb", preview: "a\nb" }, options[1]], multiSelect: false });
});

test("words on two lines, or on both sides of a tab, stay apart in a question and its header, by one space", async () => {
  for (const [question, shown] of [
    ["Pay these?\n10\n20 euros", "Pay these? 10 20 euros"], ["Send it to:\r\n\r\nAda\u2028Ben\n", "Send it to: Ada Ben"], ["\tBoxes: \t 10", "Boxes: 10"],
    ["Two  spaces stay", "Two  spaces stay"], ["Pay 1\u200b0 euros?", "Pay 10 euros?"], ["Pay\n\u200b\n10", "Pay 10"],
  ]) {
    // A harness reads them once, pi twice: what it was given, and what came of that.
    const read = prepareAsk({ questions: [{ ...one, question, header: "To\nwhom", options: [{ label: "A", description: "one\ttwo\n\tthree" }, options[1]] }] });
    for (const input of [read, { questions: [{ ...one, question, header: "To\nwhom", options: [{ label: "A", description: "one\ttwo\n\tthree" }, options[1]] }] }]) {
      const [q] = questionsOf(input);
      assert.deepEqual([q.question, q.header, q.options[0].description], [shown, "To whom", "one two\nthree"]);
    }
  }
  const long = (n) => questionsOf({ questions: [{ ...one, question: `${"x".repeat(n)}\ny`, options }] })[0];
  assert.deepEqual([long(1_998).options?.length, long(1_999).options], [2, undefined]);
});

test("a held value written over two lines stays covered, in one reading and in two", () => {
  const redact = text => text.replaceAll("held-answer-123", "[hidden]"), split = "Use held-answer\n-123 now?\nYes";
  const raw = { questions: [{ question: split, header: "held-answer\t-123", options: [{ label: "A", description: "held-answer\t-123" }, { label: "B" }] }] };
  for (const input of [raw, prepareAsk(raw)]) {
    const shown = JSON.stringify(questionsOf(input, redact));
    assert.ok(!shown.includes("-123") && shown.includes("[hidden]"), shown);
  }
});

test("11. dropped fields and a shared limit, last preview first", async () => {
  for (const [multiSelect, description, preview, left_out] of [
    [true, "ok", "x", ["preview"]], [false, 1, 2, ["description", "preview"]],
    [false, "d".repeat(1001), "ok", ["description"]], [false, "ok", "p".repeat(8001), ["preview"]],
  ]) {
    const [first] = (await bad({ multiSelect, options: [{ label: "Move", description, preview }, options[1]] })).options;
    assert.deepEqual(first.left_out, left_out);
    for (const key of left_out) assert.ok(!(key in first));
  }
  const big = { ...one, options: options.map(o => ({ ...o, preview: "x".repeat(8000) })) };
  const all = await ask(big, big, big, big);
  assert.deepEqual(all.flatMap(q => q.options.map(o => o.preview?.length ?? o.left_out)), [8000,8000,8000,8000,8000,["preview"],["preview"],["preview"]]);
});

test("a fourth question that a fifth was added to offers no choices: one press would answer two", () => {
  const ask = (question, more) => ({ question, multiSelect: false, options: [{ label: "Green" }, { label: "Blue" }], ...more });
  const four = ["Lid?", "Box?", "Label?", "Ribbon?"].map((question) => ask(question));
  assert.deepEqual(questionsOf({ questions: four }).map((q) => q.options?.length), [2, 2, 2, 2]);
  for (const more of [[ask("Bag?")], [{ question: "Bag?" }], [ask("Bag?", { multiSelect: true }), ask("Card?")]]) for (const args of [{ questions: [...four, ...more] }, prepareAsk({ questions: [...four, ...more] })]) {
    const read = questionsOf(args);
    assert.deepEqual(read.map((q) => q.options?.length), [2, 2, 2, undefined]);
    // Both are read, and answered in words.
    assert.equal(read[3].question, ["Ribbon?", ...more.map((q) => q.question)].join("\n"));
  }
});
