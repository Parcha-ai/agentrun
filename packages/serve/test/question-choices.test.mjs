import assert from "node:assert/strict";
import { test } from "node:test";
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

test("3. ask_person takes either form, ignores answers and keeps the first four places", async () => {
  const schema = askPerson.parameters;
  assert.ok(schema.properties.questions);
  assert.ok(!schema.required?.length && !schema.oneOf && !schema.anyOf && !schema.allOf);
  await assert.rejects(askPerson.execute({}));
  const result = await askPerson.execute({ question: "First?", questions: [one, one, one, one], answers: ["Stay"], metadata: {}, annotations: {} });
  assert.equal(result.control.terminate, true);
  assert.deepEqual(result.details.questions, [
    { question: "First?", multiSelect: false }, ...[one, one].map(q => ({ ...q, multiSelect: false })),
    { ...one, question: "Where?\nWhere?", multiSelect: false },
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
