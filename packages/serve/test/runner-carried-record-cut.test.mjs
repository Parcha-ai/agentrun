// A run's native journals cut what the run carries before they name a record (redact.ts carriedRecordCut), and the
// runner cuts every commit of the run's journal again as it writes it (runner.ts carriedOut, cutCarriedWrites), a blob's
// pieces as the one record they hold. The second cut must find nothing in what the first one cut, wherever the journal
// split it into pieces: else the pieces no longer join to the name. A value split across two texts has the piece of it
// at each text's end cut (endsCut). A run's own process learns which of its keys the run carries by their names alone
// (carriedNamesOf, carryNamed), and refuses every write when one of them was not handed to it.
// Keys are made at run time, never real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

const { CARRIED_NAMES_ENV, carriedNamesOf, carriedRecordCut, carryNamed, cutCarriedWrites, FRAGMENT_MIN, heldRedactor, PERCENT_CAP, secretRedactor } = await import("../dist/runner/redact.js");
const { NativeJournal } = await import("@parcha/agentrun-kernel/process");
const { openDrive } = await import("@parcha/agentrun-kernel/kernel");
const { memorySessionStore } = await import("@parcha/agentrun-kernel/testing");

/** A commit as the runner is handed one: a blob's pieces of `size` characters of `text`, then an inline entry. */
const commitOf = (text, size) => [[...Array.from({ length: Math.ceil(text.length / size) }, (_, piece) => ({ type: "entry", value: { kind: "kernel.blob", data: { hash: "h", piece, count: Math.ceil(text.length / size), text: text.slice(piece * size, (piece + 1) * size) } } })), { type: "entry", value: { kind: "codex.rollout", data: { line: "inline" } } }]];
const textOf = (commit) => commit[0].filter((write) => write.value.kind === "kernel.blob").map((write) => write.value.data.text).join("");

/** The longest run of `key`'s characters `text` holds. */
const leak = (text, key) => {
  let best = 0;
  for (let i = 0; i < key.length; i++) for (let j = i + best + 1; j <= key.length && text.includes(key.slice(i, j)); j++) best = j - i;
  return best;
};

const madeKey = (hex = randomBytes(6).toString("hex")) => ["not-a-secret", "carried", hex].join("-");
const rows = (n) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ id: i, url: `https://example.com/item/${i}`, title: `item-${i}` })));

test("the runner's cut of a run's journal finds nothing in a record its native journal already cut, at any piece boundary", () => {
  const key = madeKey();
  const redact = heldRedactor(secretRedactor([]));
  redact.carry("run-1", [key]);
  const first = carriedRecordCut(redact, "run-1");
  const runner = redact.carried("run-1");
  const records = {
    "compact JSON, no key": { type: "function_call_output", output: rows(600) },
    "a tool error echoing its URL with the key": { type: "function_call_output", output: `${rows(400)} GET https://api.example.com/search?q=x&key=${key} 403` },
    "the key as base64 and JSON-escaped": { output: JSON.stringify({ k: key, b: Buffer.from(key).toString("base64") }) + rows(300) },
    "the key as a JSON name": { [key]: rows(300) },
    "encrypted_content": { type: "reasoning", encrypted_content: randomBytes(30_000).toString("base64") },
    "past the read bound": { output: `${"%41".repeat(PERCENT_CAP + 1)}` },
  };
  for (const [what, data] of Object.entries(records)) {
    const text = JSON.stringify(first(data));
    assert.ok(!text.includes(key), `${what}: the first cut leaves no key`);
    for (const size of [997, 4096, 32_768, 2 * 1024 * 1024]) {
      const commit = commitOf(text, size);
      assert.deepEqual(cutCarriedWrites(commit, runner), commit, `${what}: pieces of ${size} characters stay as they are`);
    }
  }
});

test("the runner cuts a blob's pieces as the record they hold: a key across a piece boundary is found whole, and a piece's end is no text's end", () => {
  const key = madeKey();
  const redact = heldRedactor(secretRedactor([]));
  redact.carry("run-1", [key]);
  const runner = redact.carried("run-1");
  const line = `${rows(400)} GET https://api.example.com/search?q=x&key=${key} 403`;
  const text = JSON.stringify(line);
  const at = text.indexOf(key) + 11;
  const cut = cutCarriedWrites(commitOf(text, at), runner);
  assert.ok(!textOf(cut).includes(key) && leak(textOf(cut), key) < FRAGMENT_MIN, "no piece holds the key, nor a piece of it as long as the shortest cut");
  assert.equal(JSON.parse(textOf(cut)), line.replace(key, "[redacted]"), "cut as the record: the key put as [redacted] in place");
  assert.equal(cut[0].at(-1).value.data.line, "inline", "the commit's other writes are cut as before");
  // A piece that ends in a key's head where the record holds no key (prose that names the vendor's prefix) is kept.
  const named = JSON.stringify(`${rows(200)} keys look like ${key.slice(0, FRAGMENT_MIN + 4)}... and more`);
  const boundary = named.indexOf(key.slice(0, FRAGMENT_MIN + 4)) + FRAGMENT_MIN + 4;
  const commit = commitOf(named, boundary);
  assert.deepEqual(cutCarriedWrites(commit, runner), commit, "a piece boundary after a key's head in text that holds no key cuts nothing");
});

function checkSplitCarriedValue(key) {
  const redact = heldRedactor(secretRedactor([]));
  redact.carry("run-1", [key]);
  const cut = redact.carried("run-1");
  for (const share of [0.6, 0.5, 0.3]) {
    const at = Math.floor(key.length * share);
    const [head, tail] = [`tail of a text ...${key.slice(0, at)}`, `${key.slice(at)} and the next text`];
    const out = [head, tail].map((text) => cut(text));
    // The exact output accounts for both key fragments, even when they share letters with the replacement text.
    assert.deepEqual(out, ["tail of a text ...[redacted]", "[redacted] and the next text"], `split at ${at}`);
    for (const text of out) assert.equal(cut(text), text);
  }
  // Shorter than FRAGMENT_MIN: left, as a vendor's fixed prefix is text.
  const short = key.slice(0, FRAGMENT_MIN - 1);
  assert.equal(cut(`prefix ${short}`), `prefix ${short}`);
  assert.equal(cut(`prefix ${key.slice(0, FRAGMENT_MIN)}`), "prefix [redacted]");
  // Inside a text, a piece of a key is no end: the in-place cut is for whole values.
  assert.equal(cut(`a ${key.slice(0, 20)} b`), `a ${key.slice(0, 20)} b`);
  // A second pass changes nothing.
  for (const text of ["tail ...[redacted]", "[redacted] head", "[redacted]"]) assert.equal(cut(text), text);
}

test("a value split across two texts has the piece of it at each text's end cut, from FRAGMENT_MIN characters on", () => {
  checkSplitCarriedValue(madeKey());
});

test("a split value can share letters with the replacement text", () => {
  checkSplitCarriedValue(madeKey("eda012345678"));
});

test("a percent-encoded carried fragment is cut at the end of a query value", () => {
  const key = `${madeKey("0123456789ab")}/suffix`;
  const fragment = encodeURIComponent(key.slice(0, -3));
  assert.match(fragment, /%2F/);

  const redact = heldRedactor(secretRedactor([]));
  redact.carry("run-1", [key]);
  assert.equal(redact.carried("run-1")(`?q=${fragment}`), "?q=[redacted]");
});

test("a run whose process lacks a carried name refuses every write of its native journals: nothing is written", async () => {
  const key = madeKey();
  const redact = heldRedactor(secretRedactor([key]));
  const env = { EXA_API_KEY: key, [CARRIED_NAMES_ENV]: "EXA_API_KEY,TAVILY_API_KEY" };
  assert.deepEqual(carryNamed(redact, "run-1", env, (name) => env[name]), ["TAVILY_API_KEY"]);
  const cut = carriedRecordCut(redact, "run-1");
  assert.throws(() => cut({ line: "anything" }), /run run-1 carries TAVILY_API_KEY, which its process was not handed, so its journal cannot be cut of it: nothing more is written/);
  // Through a native journal: the write is refused, the journal poisoned, and the store holds none of it.
  const store = memorySessionStore();
  const writer = await store.open("run-1");
  const halted = [];
  const journal = new NativeJournal(await openDrive({ writer, signal: new AbortController().signal }), { cut, onPoison: (error) => halted.push(error) });
  journal.append("rollout:t", { line: `q=${key}` });
  await assert.rejects(journal.flush(), /was not handed/);
  assert.equal(halted.length, 1, "the drive is halted");
  assert.ok(!JSON.stringify(await writer.read()).includes(key), "nothing of the record reached the store");
  // Another run of the same process is not refused.
  assert.deepEqual(carriedRecordCut(redact, "run-2")({ line: "x" }), { line: "x" });
});

test("a CLI's own line stays a line of JSON with its number and its kind, whatever form a carried key has in it", () => {
  const key = madeKey();
  const redact = heldRedactor(secretRedactor([]));
  redact.carry("run-1", [key]);
  const first = carriedRecordCut(redact, "run-1");
  const encoded = (text, times) => (times ? encoded(Buffer.from(text).toString("base64"), times - 1) : text);
  const outputs = {
    "as written": [`A=1\n"${key}"\n`, `A=1\n"[redacted]"\n`],
    "encoded twice": [`B ${encoded(`x:${key}`, 2)}`, "[redacted]"],
    "past the read bound": ["%41".repeat(PERCENT_CAP + 1), "[redacted]"],
  };
  for (const [what, [output, left]] of Object.entries(outputs)) {
    const line = { ordinal: 7, type: "response_item", payload: { type: "custom_tool_call_output", call_id: "call_1", output } };
    const cut = first(JSON.stringify(line));
    assert.deepEqual(JSON.parse(cut), { ...line, payload: { ...line.payload, output: left } }, what);
    const commit = [[{ type: "entry", value: { kind: "kernel.start", data: { input: { streams: { "rollout:t": { from: 0, entries: [{ data: cut }] } } } } } }]];
    assert.deepEqual(cutCarriedWrites(commit, redact.carried("run-1")), commit, `${what}: a second cut changes nothing`);
  }
  const line = JSON.stringify({ ordinal: 8, output: rows(300) });
  assert.equal(first(line), line);
  // The runner's cut alone, with more to cut than the journal had.
  const batch = (data) => [[{ type: "entry", value: { kind: "kernel.start", data: { input: { streams: { "rollout:t": { from: 0, entries: [{ data }] } } } } } }]];
  const numbered = { ordinal: 9, type: "response_item", payload: { output: encoded(`x:${key}`, 2) } };
  const [[{ value }]] = cutCarriedWrites(batch(JSON.stringify(numbered)), redact.carried("run-1"));
  assert.deepEqual(JSON.parse(value.data.input.streams["rollout:t"].entries[0].data), { ...numbered, payload: { output: "[redacted]" } });
});

test("a CLI's line whose value no string of it holds alone keeps its number, and what is left of it holds none", () => {
  const key = madeKey();
  const redact = heldRedactor(secretRedactor([]));
  redact.carry("run-1", [key]);
  const cut = carriedRecordCut(redact, "run-1");
  const parts = key.match(/.{1,3}/g);
  const line = { ordinal: 7, type: "response_item", payload: { type: "function_call", call_id: "call_1", arguments: { parts } } };
  assert.deepEqual(JSON.parse(cut(JSON.stringify(line))), { ...line, payload: { ...line.payload, arguments: { parts: parts.map(() => "[redacted]") } } });
  // Split over the names that say what the line is.
  const spread = { ordinal: 8, type: "response_item", payload: parts.map((type) => ({ type })) };
  const left = JSON.parse(cut(JSON.stringify(spread)));
  assert.equal(left.ordinal, 8);
  assert.equal(typeof left.type, "string");
  assert.ok(leak(JSON.stringify(left.payload ?? ""), key) < 4);
});

test("a run that carries nothing has its records written as they come", () => {
  const redact = heldRedactor(secretRedactor([]));
  const data = { output: `${rows(600)} ghp_${"A1b2C3d4".repeat(5)}` };
  assert.equal(carriedRecordCut(redact, "run-1")(data), data);
});

test("a run's own process carries the values of the names its runner lists, and only those", () => {
  const key = madeKey();
  const other = madeKey();
  const redact = heldRedactor(secretRedactor([]));
  redact.carry("run-1", [key]);
  const handed = [["EXA_API_KEY", key], ["OPENAI_API_KEY", other]];
  const names = carriedNamesOf(redact, "run-1", handed);
  assert.deepEqual(names, ["EXA_API_KEY"]);
  assert.deepEqual(carriedNamesOf(redact, "run-2", handed), [], "another run carries none of them");

  const env = { EXA_API_KEY: key, OPENAI_API_KEY: other, [CARRIED_NAMES_ENV]: names.join(",") };
  const child = heldRedactor(secretRedactor([key, other]));
  assert.deepEqual(carryNamed(child, "run-1", env, (name) => env[name]), [], "every name found");
  assert.equal(env[CARRIED_NAMES_ENV], undefined, "the variable is taken off the environment");
  const cut = child.carried("run-1");
  assert.equal(cut(`q=${key}&other=${other}`), `q=[redacted]&other=${other}`, "only the carried value is cut from the run's journal");

  const none = heldRedactor(secretRedactor([]));
  carryNamed(none, "run-1", { EXA_API_KEY: key }, () => key);
  assert.equal(none.carried("run-1"), undefined, "no names, nothing carried");
});
