import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { raw } from "./store-target.mjs";
import { readFileSync } from "node:fs";
import { follow, serve, withEnv } from "./support.mjs";
import { timelineOf } from "../dist/timeline/index.js";
import { pendingOf, withAsks } from "../dist/run-view.js";
import { summaryOfView } from "../dist/store-view.js";

const options = [{ label: "Move", description: "New" }, { label: "Stay" }];
const one = { question: "Where?", multiSelect: false, options };
const many = { ...one, multiSelect: true, header: "Items" };
const compare = { ...one, options: [{ ...options[0], preview: "a\n" + "z".repeat(3000) }, options[1]] };
const plain = { question: "Why?" };
const shown = { ...plain, multiSelect: false };

function replay(...calls) {
  const content = calls.map((args, i) => ({ type: "toolCall", id: String(i), name: "ask_person", arguments: args }));
  const entries = [{ id: 1, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "tool_use", content }] },
    ...content.toReversed().map(({ id }, i) => ({ id: i + 2, conversationId: 1, kind: "pi.tool-result", model: [{ role: "tool", toolCallId: id, content: "ok" }] }))];
  return withAsks(timelineOf(entries, { calls: { result: 120000 } }));
}

test("a call without usable questions omits the list from its row and full input", () => {
  for (const questions of [[], [null, {}, { question: " " }]]) {
    const content = [{ type: "toolCall", id: "empty", name: "ask_person", arguments: { questions } }];
    const entries = [{ id: 1, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "tool_use", content }] }];
    const row = timelineOf(entries, { calls: { result: 120000 } }).find(r => r.kind === "tool_use");
    assert.ok(!Object.hasOwn(row, "questions"));
    assert.deepEqual(row.tool_input, {});
  }
});

test("1. two plain calls preserve the exact waiting text, without new fields", () => {
  const rows = replay(plain, { question: "How?" });
  assert.deepEqual(pendingOf(rows), { kind: "question", question: "Why?\n\nHow?", asked_at: rows.at(-1).timestamp });
  assert.deepEqual(rows.filter(r => r.kind === "waiting").map(r => r.text), ["Why?", "How?"]);
});

test("7. each call keeps its own places, including places after four", () => {
  for (const [calls, expected] of [
    [[plain, { questions: [one] }], [[shown], [one]]],
    [[{ questions: [one, one, one] }, { questions: [one, one, one] }], [[one, one, one], [one, { ...one, options: undefined }, { ...one, options: undefined }]]],
  ]) {
    const rows = replay(...calls);
    const questions = JSON.parse(JSON.stringify(expected));
    assert.deepEqual(pendingOf(rows).questions, questions.flat());
    assert.deepEqual(rows.filter(r => r.kind === "waiting").map(r => [r.first, r.of, r.questions]),
      questions.map((qs, i) => [i ? questions[0].length : 0, questions.flat().length, qs]));
    assert.deepEqual(rows.filter(r => r.kind === "tool_use").at(-1).tool_input.questions, questions[1]);
  }
});

test("14. a list offers choices only for a single complete single-select question", () => {
  for (const questions of [[one], [many], [compare], [one, one], [shown], [{ ...one, options: [{ ...options[0], preview: "a".repeat(8001) }, options[1]] }]]) {
    const pending = pendingOf(replay({ questions }));
    const item = summaryOfView({ pending }).pending;
    if (questions.length === 1 && questions[0] === one) assert.deepEqual(item.questions, [one]);
    else assert.deepEqual([item.questions, item.question_count], [undefined, questions.length]);
  }
});

test("2. generated clients include the choices, offsets and omission reasons", () => {
  for (const path of ["../client/src/operations.generated.ts", "../../python/agentrun/_generated.py"]) {
    const source = readFileSync(new URL("../" + path, import.meta.url), "utf8");
    for (const name of ["questions", "question_count", "first_question", "multiSelect", "left_out", "first", "of"]) assert.ok(source.includes(name), name);
  }
});

test("2, 3, 10. the file view, store view, full read and stream agree", async t => {
  const held = "held-question-123456789";
  withEnv(t, { FAUX_HELD_API_KEY: held }, ["FAUX_HELD_API_KEY"]);
  const { api } = await serve(t, { faux: new URL("./fixtures/faux-question-choices.mjs", import.meta.url).pathname });
  assert.equal((await api("POST", "/agents", { definition: { id: "forms", name: "Forms", instructions: "Ask.", tools: ["ask_person"] } })).status, 201);
  for (const questions of [[one, many, compare, shown], [
    { ...one, question: "Which HELD_VALUE?", header: "HELD_VALUE", options: [{ label: "A", description: "HELD_VALUE", preview: "HELD_VALUE" }, options[1]] },
    { ...one, options: [{ label: "HELD_VALUE" }, options[1]] },
  ]]) {
    const input = { questions, answers: { picked: "forged" }, annotations: {}, metadata: {} };
    const id = (await api("POST", "/agents/forms/runs", { input: { content: JSON.stringify([input]) } })).body.run_id;
    const { rows } = await follow(api, id, ["input_required"]);
    const view = (await api("GET", "/runs/" + id)).body;
    const full = (await api("GET", "/runs/" + id + "/timeline?calls=whole")).body.rows;
    const expected = questions.length === 4 ? questions : [
      { ...one, question: "Which [redacted]?", header: "[redacted]", options: [{ label: "A", description: "[redacted]", preview: "[redacted]" }, options[1]] },
      { question: one.question, multiSelect: false },
    ];
    assert.ok(!JSON.stringify({ rows, view, full }).includes(held));
    assert.deepEqual(view.pending.questions, expected);
    assert.deepEqual(rows.find(r => r.kind === "waiting").questions, expected);
    assert.deepEqual(full.find(r => r.kind === "tool_use").tool_input, { questions: expected });
    if (questions.length === 4) {
      assert.deepEqual(pendingOf(replay(input)).questions, expected);
      assert.equal(view.pending.question, "1. Where? [Move, Stay]\n\n2. Where? [Move, Stay]\n\n3. Where? [Move, Stay]\n\n4. Why?");
    }
  }
});

test("redaction keeps choice fields at their limits and omits only those that grow past them", async t => {
  withEnv(t, { FAUX_HELD_API_KEY: "test-key" }, ["FAUX_HELD_API_KEY"]);
  const { api } = await serve(t, { faux: new URL("./fixtures/faux-question-choices.mjs", import.meta.url).pathname });
  assert.equal((await api("POST", "/agents", { definition: { id: "forms", name: "Forms", instructions: "Ask.", tools: ["ask_person"] } })).status, 201);
  const form = (suffix, room) => {
    const field = limit => "x".repeat(limit - room) + suffix;
    return { ...one, header: field(60), options: [{ label: "Move", description: field(1000), preview: field(8000) }, options[1]] };
  };
  const questions = [form("HELD_VALUE", 8), form("HELD_VALUE", 10)];
  const id = (await api("POST", "/agents/forms/runs", { input: { content: JSON.stringify([{ questions }]) } })).body.run_id;
  const { rows } = await follow(api, id, ["input_required"]);
  const pending = (await api("GET", "/runs/" + id)).body.pending;
  const call = (await api("GET", "/runs/" + id + "/timeline?calls=whole")).body.rows.find(r => r.kind === "tool_use");
  const expected = [
    { ...one, options: [{ label: "Move", left_out: ["description", "preview"] }, options[1]] },
    form("[redacted]", 10),
  ];
  for (const row of [pending, rows.find(r => r.kind === "waiting"), call, call.tool_input]) assert.deepEqual(row.questions, expected);
});

test("7, 11. the shared limit drops previews then choices across calls and preserves long plain questions", () => {
  const big = { question: "x".repeat(2000) };
  const choices = { ...big, options: ["A","B","C","D"].map(label => ({ label, description: "d".repeat(1000), preview: "p" })) };
  const rows = replay({ questions: Array(4).fill(choices) }, ...Array(13).fill(big));
  const questions = pendingOf(rows).questions;
  assert.equal(questions.length, 17);
  assert.deepEqual(questions.map(q => q.question), Array(17).fill(big.question));
  assert.deepEqual(questions.map(q => Boolean(q.options)), [true, true, true, ...Array(14).fill(false)]);
  assert.ok(questions.slice(0, 3).every(q => q.options.every(o => o.left_out[0] === "preview" && !o.preview)));
  for (const row of rows.filter(r => r.kind === "waiting")) {
    assert.equal(row.of, 17);
    assert.deepEqual(row.questions, questions.slice(row.first, row.first + row.questions.length));
  }
});

test("14. a list shows the first question alone for several questions", () => {
  const pending = pendingOf(replay(plain, { questions: [one] }));
  const item = summaryOfView({ pending }).pending;
  assert.equal(item.question_count, 2);
  assert.equal(item.first_question, "Why?");
  assert.equal(item.question, "1. Why?\n\n2. Where? [Move, Stay]");
});

test("14. a list shows one question's words both with choices and with a count", () => {
  for (const q of [one, many]) {
    const pending = pendingOf(replay({ questions: [q] }));
    const item = summaryOfView({ pending }).pending;
    assert.equal(item.first_question, "Where?");
    assert.equal(item.question, "Where? [Move, Stay]");
    assert.equal(item.question_count, q.multiSelect ? 1 : undefined);
    assert.deepEqual(item.questions, q.multiSelect ? undefined : [one]);
  }
});

test("14. the list cuts held words before shortening and withholds the first question with the run", async t => {
  const held = "held-question-123456789";
  withEnv(t, { FAUX_HELD_API_KEY: held }, ["FAUX_HELD_API_KEY"]);
  const { api, data } = await serve(t, { faux: new URL("./fixtures/faux-question-choices.mjs", import.meta.url).pathname });
  assert.equal((await api("POST", "/agents", { definition: { id: "forms", name: "Forms", instructions: "Ask.", tools: ["ask_person"] } })).status, 201);
  const prefix = "word ".repeat(397);
  const questions = [{ ...one, question: prefix + "HELD_VALUE suffix" }, plain];
  const id = (await api("POST", "/agents/forms/runs", { input: { content: JSON.stringify([{ questions }]) } })).body.run_id;
  await follow(api, id, ["input_required"]);
  const listed = async () => (await api("GET", "/runs")).body.runs.find(r => r.run_id === id);
  const pending = (await listed()).pending;
  assert.equal(pending.first_question, (prefix + "[redacted] suffix").slice(0, 2000));
  assert.equal(pending.first_question, (await api("GET", "/runs/" + id)).body.pending.questions[0].question);
  const db = await raw(join(data, "store.sqlite"));
  try {
    await db.run("UPDATE runs SET sign_in_handed = ?, list_mark = list_mark + 1 WHERE id = ?", "true", id);
  } finally { await db.close(); }
  assert.equal((await api("GET", "/runs/" + id)).body.pending, null);
  const hidden = await listed();
  assert.equal(hidden.pending, null);
  assert.ok(!JSON.stringify(hidden).includes("first_question"));
  const attempt = await api("POST", "/runs/" + id + "/messages", {
    answers: [{ question: 0, picked: ["Move"] }], question_asked_at: pending.asked_at,
  });
  assert.equal(attempt.status, 412);
});

test("the row of a question with choices says the question, without its choices or header", () => {
  const rich = {
    question: "Where?",
    header: "Destination",
    multiSelect: false,
    options: [
      { label: "Move", description: "Relocate files", preview: "mv a b" },
      { label: "Stay", description: "Leave in place", preview: "noop" },
    ],
  };
  const three = [
    rich,
    { question: "When?", header: "Timing", multiSelect: true, options: [{ label: "Now", description: "Right away" }, { label: "Later" }] },
    { question: "Why?", header: "Reason", multiSelect: false, options: [{ label: "Cleanup" }, { label: "Release" }] },
  ];

  // Single question: running and after tool_result (through withAsks).
  const singleRunning = timelineOf([{
    id: 1, conversationId: 1, kind: "pi.assistant",
    model: [{ role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id: "c1", name: "ask_person", arguments: { questions: [rich] } }] }],
  }], { calls: { result: 120000 } }).find(r => r.kind === "tool_use");
  assert.equal(singleRunning.summary, "Asked you: Where?");

  const singleRows = replay({ questions: [rich] });
  const singleUse = singleRows.find(r => r.kind === "tool_use");
  const singleResult = singleRows.find(r => r.kind === "tool_result");
  const singleWaiting = singleRows.find(r => r.kind === "waiting");
  assert.equal(singleUse.summary, "Asked you: Where?");
  assert.equal(singleResult.summary, "Asked you: Where?: ok");
  for (const forbidden of ["Destination", "Move", "Stay", "Relocate", "Leave", "mv a b", "noop"]) {
    assert.ok(!singleUse.summary.includes(forbidden), `single summary shows ${forbidden}`);
  }
  assert.equal(singleWaiting.summary, "Waiting for you: Where? [Move, Stay]");

  // Three questions: running and after tool_result (through withAsks).
  const multiRunning = timelineOf([{
    id: 1, conversationId: 1, kind: "pi.assistant",
    model: [{ role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id: "c3", name: "ask_person", arguments: { questions: three } }] }],
  }], { calls: { result: 120000 } }).find(r => r.kind === "tool_use");
  assert.equal(multiRunning.summary, "Asked you: 1. Where? 2. When? 3. Why?");

  const multiRows = replay({ questions: three });
  const multiUse = multiRows.find(r => r.kind === "tool_use");
  const multiResult = multiRows.find(r => r.kind === "tool_result");
  const multiWaiting = multiRows.find(r => r.kind === "waiting");
  assert.equal(multiUse.summary, "Asked you: 1. Where? 2. When? 3. Why?");
  assert.equal(multiResult.summary, "Asked you: 1. Where? 2. When? 3. Why?: ok");
  for (const forbidden of ["Destination", "Timing", "Reason", "Move", "Stay", "Now", "Later", "Cleanup", "Release", "Relocate", "Right away", "mv a b"]) {
    assert.ok(!multiUse.summary.includes(forbidden), `multi summary shows ${forbidden}`);
  }
  assert.equal(multiWaiting.summary, "Waiting for you: 1. Where? [Move, Stay]\n\n2. When? [Now, Later]\n\n3. Why? [Cleanup, Release]");

  // Plain question and empty questions list stay unchanged.
  assert.equal(replay(plain).find(r => r.kind === "tool_use").summary, "Asked you: Why?");
  const spacedRows = replay({ question: " Why?\n" });
  assert.equal(spacedRows.find(r => r.kind === "tool_use").summary, "Asked you:  Why?\n");
  assert.equal(spacedRows.find(r => r.kind === "waiting").summary, "Waiting for you:  Why?\n");
  assert.equal(spacedRows.find(r => r.kind === "waiting").text, " Why?\n");
  const emptyRows = replay({ questions: [] });
  assert.equal(emptyRows.find(r => r.kind === "tool_use").summary, "Asked you: ");
  assert.equal(emptyRows.find(r => r.kind === "waiting").summary, "Waiting for you: the agent asked you a question");

  // Calls carrying both question and questions keep question first.
  assert.equal(replay({ question: "Why?", questions: [] }).find(r => r.kind === "tool_use").summary, "Asked you: Why?");
  assert.equal(replay({ question: "Why?", questions: [{ question: "Where?" }] }).find(r => r.kind === "tool_use").summary, "Asked you: 1. Why? 2. Where?");
});

test("the question row redacts held words before clipping its summary length", async t => {
  const held = "held-question-123456789";
  withEnv(t, { FAUX_HELD_API_KEY: held }, ["FAUX_HELD_API_KEY"]);
  const { api } = await serve(t, { faux: new URL("./fixtures/faux-question-choices.mjs", import.meta.url).pathname });
  assert.equal((await api("POST", "/agents", { definition: { id: "forms", name: "Forms", instructions: "Ask.", tools: ["ask_person"] } })).status, 201);
  // "Asked you: " (11) + 484 "a"s = 495, so the held value starts at 495 and crosses the 500-character summary cap.
  const prefix = "a".repeat(484);
  const questions = [{ ...one, question: prefix + "HELD_VALUE?" }];
  const id = (await api("POST", "/agents/forms/runs", { input: { content: JSON.stringify([{ questions }]) } })).body.run_id;
  await follow(api, id, ["input_required"]);

  const check = (rows, phase) => {
    const use = rows.find(r => r.kind === "tool_use" && r.tool_name === "ask_person");
    assert.ok(use, `${phase}: tool_use row`);
    assert.ok(use.summary.length <= 500, `${phase}: summary capped at 500`);
    assert.ok(use.summary.endsWith("..."), `${phase}: summary clipped`);
    assert.ok(!use.summary.includes("held"), `${phase}: summary shows held prefix`);
    assert.equal(use.summary, `Asked you: ${prefix}[r...`, `${phase}: redacted before clipping`);
    assert.ok(!use.summary.includes("Move"), `${phase}: no choice label in summary`);
  };

  const waitingRows = (await api("GET", "/runs/" + id + "/timeline")).body.rows;
  check(waitingRows, "while waiting");

  const pending = (await api("GET", "/runs/" + id)).body.pending;
  assert.equal((await api("POST", "/runs/" + id + "/messages", {
    answers: [{ question: 0, picked: ["Move"] }], question_asked_at: pending.asked_at,
  })).status, 202);
  await follow(api, id, ["completed"]);

  const answeredRows = (await api("GET", "/runs/" + id + "/timeline")).body.rows;
  check(answeredRows, "after answer");
});
