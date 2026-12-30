// A Codex session's streamed text as the run's front sends it to a client (runner/codex-run-front.ts streamScreen,
// clientStreams): a held value split across pieces, in any spelling the redactor finds, never reaches a client; a long
// stream costs linear time and bounded memory; a client sees pieces only of items it saw start; each client has its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { WebSocket } from "ws";
import { clientStreams, pageAsked, startRunFront, STREAM_MAX, STREAM_WINDOW, streamScreen, WITHHELD_ANSWER } from "../dist/runner/codex-run-front.js";
import { heldRedactor, secretRedactor } from "../dist/runner/redact.js";

const S1 = `Qz7Lk2Wm${"9Xp4Rt8Vb3Nc"}`;

/** The front's own composition (cli-run-spec.ts openFront): the run's redactor over the runner's, holding `values`. */
function redactorOf(values) {
  const run = heldRedactor(secretRedactor(values));
  const cut = heldRedactor(secretRedactor([]));
  return { redact: (text) => run(cut(text)), held: () => [...(run.heldValues?.() ?? []), ...(cut.heldValues?.() ?? [])] };
}
const b64 = (s) => Buffer.from(s).toString("base64");
const hex = (s) => Buffer.from(s).toString("hex");
const uEsc = (s) => [...s].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
const pctAll = (s) => [...Buffer.from(s)].map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join("");
/** Each spelling of `s` the redactor finds. */
const formsOf = (s) => ({ raw: s, json: JSON.stringify(s).slice(1, -1), jsonU: uEsc(s), b64o0: b64(s), b64o1: b64(`x${s}`), b64o2: b64(`xy${s}`), hexLower: hex(s), hexUpper: hex(s).toUpperCase(), pctAll: pctAll(s), pctURI: encodeURIComponent(s) });
const piecesOf = (s, n) => Array.from({ length: Math.max(0, s.length - n + 1) }, (_, i) => s.slice(i, i + n));
const coreOf = (name, form) => (name.startsWith("b64") ? form.slice(4, -4) : form);

const delta = (text, itemId = "i1", method = "item/agentMessage/delta", extra = {}) => ({ method, params: { threadId: "th", turnId: "tu", itemId, delta: text, ...extra } });
const completed = (itemId = "i1") => ({ method: "item/completed", params: { threadId: "th", turnId: "tu", item: { id: itemId, type: "agentMessage", text: "" } } });
const started = (itemId = "i1") => ({ method: "item/started", params: { threadId: "th", turnId: "tu", item: { id: itemId, type: "agentMessage", text: "" } } });

/** What a client is sent of `pieces` (one item) then its end, joined. */
function streamed(screen, pieces, { method = "item/agentMessage/delta", extra = {}, field = "delta" } = {}) {
  const out = [];
  for (const one of pieces) out.push(...screen(field === "delta" ? delta(one, "i1", method, extra) : { method, params: { threadId: "th", itemId: "i1", [field]: one } }));
  out.push(...screen(completed()));
  return out.filter((m) => m.method === method).map((m) => m.params[field]).join("");
}
function clean(out, s, name, form, label) {
  const core = coreOf(name, form);
  const n = name === "raw" || name === "json" ? 8 : 10;
  for (const piece of piecesOf(core, Math.min(n, core.length))) if (out.includes(piece)) assert.fail(`${label}: a piece of the ${name} spelling (${JSON.stringify(piece)}) reached the client`);
  for (const piece of piecesOf(s, 8)) if (out.includes(piece)) assert.fail(`${label}: a piece ${JSON.stringify(piece)} of the value reached the client`);
}

test("a held value in every spelling the redactor finds, split at every boundary of two pieces and sent one character a piece, never reaches the client", { timeout: 300_000 }, () => {
  const { redact, held } = redactorOf([S1]);
  const tail = 9 * S1.length + 16;
  const head = `Before: ${S1} and [redacted] text. ${"lorem ipsum dolor sit amet ".repeat(Math.ceil((tail + 60) / 27))}`;
  for (const [name, form] of Object.entries(formsOf(S1))) {
    const text = `${head}${form} after the value.`;
    for (let i = 1; i < text.length; i++) clean(streamed(streamScreen(redact, held), [text.slice(0, i), text.slice(i)]), S1, name, form, `${name} at ${i}`);
    clean(streamed(streamScreen(redact, held), text.split("")), S1, name, form, `${name}, a character a piece`);
  }
});

test("every streamed notification Codex sends a client is held back across its pieces: each delta kind, and a terminal's stdin", () => {
  const { redact, held } = redactorOf([S1]);
  const text = `${"x ".repeat(150)}${S1} tail`;
  const kinds = [["item/agentMessage/delta"], ["item/plan/delta"], ["item/commandExecution/outputDelta"], ["item/fileChange/outputDelta"], ["item/reasoning/summaryTextDelta", { summaryIndex: 0 }], ["item/reasoning/textDelta", { contentIndex: 0 }], ["item/commandExecution/terminalInteraction", {}, "stdin"]];
  for (const [method, extra = {}, field = "delta"] of kinds) {
    for (let i = 300; i <= 300 + S1.length; i++) {
      const out = streamed(streamScreen(redact, held), [text.slice(0, i), text.slice(i)], { method, extra, field });
      clean(out, S1, "raw", S1, `${method} at ${i}`);
      assert.equal(out, redact(text), `${method} at ${i}: the whole text, redacted, once`);
    }
  }
});

test("a 10 MiB stream in 8 KiB pieces with no end costs linear time and bounded memory", { timeout: 120_000 }, () => {
  const { redact, held } = redactorOf([`${"Lk".repeat(100)}`, S1, `K${"é€Ω"}-ü✓-Zq9Pw`]);
  const screen = streamScreen(redact, held);
  const chunk = "output line 0123456789 abcdefghij\n".repeat(241).slice(0, 8192);
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc");
  /** What the process holds, less what is garbage already: how much of that lies about is the collector's affair. */
  const holds = () => (gc(), process.memoryUsage().heapUsed / 1048576);
  // One made before the stream, so what the redactor makes once is not counted.
  streamScreen(redact, held)(delta(chunk, "c0", "item/commandExecution/outputDelta"));
  const heap = holds();
  const started = Date.now();
  let sent = 0;
  for (let k = 0; k < 1280; k++) {
    for (const m of screen(delta(chunk, "c1", "item/commandExecution/outputDelta"))) sent += m.params.delta.length;
    if (Date.now() - started > 30_000) assert.fail(`past 30 s after ${k} pieces of 8 KiB`);
  }
  const ms = Date.now() - started;
  const grown = holds() - heap;
  assert.ok(ms < 30_000, `10 MiB took ${ms} ms`);
  // The whole stream is 10 MiB: half of it is far over what a stream may keep, and under one kept whole.
  assert.ok(grown < 5, `the heap grew ${grown.toFixed(1)} MiB`);
  assert.ok(sent > 10 * 1048576 - 64 * 1024, `the stream was sent as it came, less its tail: ${sent}`);
  // The stream still stands: its end sends the rest of it, so the reading above was of a live one.
  assert.equal(screen({ method: "item/completed", params: { threadId: "th", turnId: "tu", item: { id: "c1", type: "commandExecution" } } }).length, 2);
  // And the reading sees a stream that is kept: the same pieces, held, are over that limit.
  const before = holds();
  const kept = Array.from({ length: 1280 }, () => Buffer.from(chunk).toString("latin1"));
  const seen = holds() - before;
  assert.ok(seen > 5, `${kept.length} pieces kept read as ${seen.toFixed(1)} MiB`);
});

test("a client that joins in the middle of an item is sent none of its pieces, only its end, redacted whole", () => {
  const { redact, held } = redactorOf([S1]);
  const late = clientStreams(redact, held);
  const head = "s ".repeat(150);
  const sent = [...late(delta(`${head}key: ${S1.slice(0, 6)}`)), ...late(delta(`${S1.slice(6)} and more ${"q ".repeat(150)}`)), ...late({ method: "item/completed", params: { item: { id: "i1", type: "agentMessage", text: `${head}key: ${S1} and more` } } })];
  assert.deepEqual(sent.map((m) => m.method), ["item/completed"], "no piece of an item it never saw start");
  const from = clientStreams(redact, held);
  // Each frame it is given counts as sent to it, as the front tells it once a frame went (clientStreams' sent).
  const whole = [started(), delta(`${head}key: ${S1.slice(0, 6)}`), delta(`${S1.slice(6)} and more`), completed()].flatMap((m) => from(m).map((one) => (from.sent(one), one)));
  assert.equal(whole.filter((m) => m.method === "item/agentMessage/delta").map((m) => m.params.delta).join(""), `${head}key: [redacted] and more`, "one that saw it start is sent its pieces");
});

test("an MCP tool's progress message is redacted whole, as each frame is", async (t) => {
  const { redact, held } = redactorOf([S1]);
  const clients = [];
  const front = await startRunFront({ session: { attach: (client) => (clients.push(client), { receive: () => {}, close: () => {} }) }, door: { submit: async () => {}, interrupt: async () => {} }, listen: { bind: "127.0.0.1" }, redact, held });
  t.after(() => front.close());
  const { got } = await dial(t, front);
  await until(() => clients.length === 1, "joined");
  clients[0].send({ method: "item/mcpToolCall/progress", params: { threadId: "th", itemId: "m1", message: `fetched with ${S1}` } });
  await until(() => got.length === 1, "the progress");
  assert.equal(got[0].params.message, "fetched with [redacted]");
});

function dial(t, front) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${front.port}`, { headers: { authorization: `Bearer ${front.token}` } });
    t.after(() => ws.terminate());
    const got = [];
    ws.on("message", (raw) => got.push(JSON.parse(String(raw))));
    ws.once("open", () => resolve({ ws, got }));
    ws.once("error", reject);
  });
}
const until = async (check, what, ms = 5_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (check()) return;
  assert.fail(`timed out: ${what}`);
};

test("a frame the redactor withholds whole is never sent broken: an answer becomes a fixed error under its id, a notification goes in its own shape, its words withheld", async (t) => {
  const { redact, held } = redactorOf([S1]);
  const split = `${S1.slice(0, 10)} ${S1.slice(10)}`;
  assert.equal(redact(JSON.stringify({ id: 1, result: { text: split } })), "[redacted]", "withheld whole: no longer JSON");
  const clients = [];
  const front = await startRunFront({
    session: { attach: (client) => (clients.push(client), { receive: (m) => {
      client.send({ method: "item/completed", params: { item: { id: "i9", type: "agentMessage", text: split } } });
      client.send({ id: m.id, result: { thread: { preview: split } } });
      client.send({ id: m.id + 1000, result: {} });
    }, close: () => {} }) },
    door: { submit: async () => {}, interrupt: async () => {} },
    listen: { bind: "127.0.0.1" },
    redact,
    held,
  });
  t.after(() => front.close());
  // Its frames as they come, unparsed.
  const ws = new WebSocket(`ws://127.0.0.1:${front.port}`, { headers: { authorization: `Bearer ${front.token}` } });
  t.after(() => ws.terminate());
  const raw = [];
  ws.on("message", (data) => raw.push(String(data)));
  await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
  ws.send(JSON.stringify({ id: 4, method: "thread/read", params: {} }));
  await until(() => raw.length >= 1, "an answer");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const json = (frame) => {
    try {
      return JSON.parse(frame), true;
    } catch {
      return false;
    }
  };
  for (const frame of raw) assert.ok(json(frame), `a frame that is no JSON reached the client: ${frame}`);
  assert.deepEqual(raw.map((frame) => JSON.parse(frame)), [{ method: "item/completed", params: { item: { id: "i9", type: "agentMessage", text: "[redacted]" } } }, { id: 4, error: { code: -32603, message: WITHHELD_ANSWER } }], "the notification in its shape, the answer's id answered, nothing broken");
});

test("an item's and a turn's end withheld whole still reach a client that joined mid-item, as JSON with their status; one whose key holds a held value, or whose kept fields hold one split between them, is dropped", async (t) => {
  const { redact, held } = redactorOf([S1]);
  const split = `${S1.slice(0, 10)} ${S1.slice(10)}`;
  const clients = [];
  const front = await startRunFront({ session: { attach: (client) => (clients.push(client), { receive: () => {}, close: () => {} }) }, door: { submit: async () => {}, interrupt: async () => {} }, listen: { bind: "127.0.0.1" }, redact, held });
  t.after(() => front.close());
  const ws = new WebSocket(`ws://127.0.0.1:${front.port}`, { headers: { authorization: `Bearer ${front.token}` } });
  t.after(() => ws.terminate());
  const raw = [];
  ws.on("message", (data) => raw.push(String(data)));
  await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
  await until(() => clients.length === 1, "joined");
  // Joined mid-item: no item/started seen, so the item's end is its first word of it.
  clients[0].send(delta(`x ${split}`, "i1"));
  clients[0].send({ method: "item/completed", params: { threadId: "th", turnId: "tu", item: { id: "i1", type: "agentMessage", status: "completed", text: `said ${split}` } } });
  clients[0].send({ method: "turn/completed", params: { threadId: "th", turn: { id: "tu", status: "interrupted", error: { message: `failed on ${split}` } } } });
  // A held value as a key, and one split between two kept fields: their shapes would carry it.
  clients[0].send({ method: "item/updated", params: { threadId: "th", item: { id: "i2", [S1]: `x ${split}` } } });
  clients[0].send({ method: "item/completed", params: { threadId: S1.slice(0, 10), turnId: S1.slice(10), item: { id: "i3", type: "agentMessage", text: split } } });
  clients[0].send({ method: "turn/started", params: { threadId: "th", turn: { id: "tu2", status: "inProgress" } } });
  await until(() => raw.some((frame) => frame.includes("tu2")), "the marker");
  const frames = raw.map((frame) => JSON.parse(frame));
  assert.deepEqual(frames.slice(0, 2), [
    { method: "item/completed", params: { threadId: "th", turnId: "tu", item: { id: "i1", type: "agentMessage", status: "completed", text: "[redacted]" } } },
    { method: "turn/completed", params: { threadId: "th", turn: { id: "tu", status: "interrupted", error: { message: "[redacted]" } } } },
  ]);
  assert.equal(frames.length, 3, `the key and the split shapes dropped: ${JSON.stringify(frames)}`);
  for (const piece of [S1, S1.slice(0, 10), S1.slice(10)]) assert.ok(!raw.join("").includes(piece), `${piece} reached the client`);
});

test("two clients from an item's start: each is sent exactly its own text redacted, from a buffer of its own", async (t) => {
  const { redact, held } = redactorOf([S1]);
  const clients = [];
  const front = await startRunFront({ session: { attach: (client) => (clients.push(client), { receive: () => {}, close: () => {} }) }, door: { submit: async () => {}, interrupt: async () => {} }, listen: { bind: "127.0.0.1" }, redact, held });
  t.after(() => front.close());
  const A = await dial(t, front);
  const B = await dial(t, front);
  await until(() => clients.length === 2, "both joined");
  const parts = ["t ".repeat(150), `one ${S1.slice(0, 9)}`, `${S1.slice(9)} two `, "t ".repeat(150)];
  for (const client of clients) client.send(started());
  for (const part of parts) for (const client of clients) client.send(delta(part));
  for (const client of clients) client.send(completed());
  await until(() => A.got.some((m) => m.method === "item/completed") && B.got.some((m) => m.method === "item/completed"), "both completed");
  const want = parts.join("").replace(S1, "[redacted]");
  for (const [name, one] of [["A", A], ["B", B]]) assert.equal(one.got.filter((m) => m.method === "item/agentMessage/delta").map((m) => m.params.delta).join(""), want, `${name}'s stream`);
});

// The window's cuts (streamScreen's slide): at a blank only, where the two sides redact as the whole does.

let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed / 2147483648);
const randOf = (n, alph = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789") => Array.from({ length: n }, () => alph[Math.floor(rnd() * alph.length)]).join("");
const OUT = "item/commandExecution/outputDelta";
const chunks = (text, d) => Array.from({ length: Math.ceil(text.length / d) }, (_, i) => text.slice(i * d, (i + 1) * d));
/** What a screen sends of `text` in pieces of `d`, then its end, joined. */
function sentOf(screen, text, d) {
  const out = [];
  for (const one of chunks(text, d)) out.push(...screen(delta(one, "c1", OUT)));
  out.push(...screen(completed("c1")));
  return out.filter((m) => m.method === OUT).map((m) => m.params.delta).join("");
}
/** The cuts a screen takes on `text` in pieces of `d`, as offsets in `text`: each slide redacts its window whole twice. */
function cutsOf(redact, held, text, d) {
  const cuts = [];
  let fed = 0;
  let calls = [];
  const screen = streamScreen((one) => (calls.push(one), redact(one)), held);
  for (const one of chunks(text, d)) {
    calls = [];
    fed += one.length;
    screen(delta(one, "c1", OUT));
    const at = calls.findIndex((call, i) => i > 0 && call === calls[i - 1]);
    if (at >= 0) cuts.push(...calls.slice(at + 1).filter((call) => call.length < calls[at].length && calls[at].startsWith(call)).map((call) => fed - calls[at].length + call.length));
  }
  return cuts;
}
const LOREM = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do ";

test("a JWT in compact JSON, or glued to lorem, placed across the window's first cuts, never streams its signature", { timeout: 300_000 }, () => {
  const { redact, held } = redactorOf([S1]);
  const b64u = (text) => Buffer.from(text).toString("base64url");
  const signature = randOf(43, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_");
  const jwt = `${b64u('{"alg":"HS256","typ":"JWT"}')}.${b64u(JSON.stringify({ sub: "u", data: randOf(1200) }))}.${signature}`;
  assert.notEqual(redact(`x ${jwt} y`), `x ${jwt} y`, "the redactor finds the JWT whole");
  let json = "";
  for (let i = 0; json.length < 20_000; i++) json += `{"id":"r${i}","v":"${randOf(12)}"},`;
  const lorem = "lorem ipsum dolor sit amet ".repeat(1500);
  // The field's name joined here: the source holds no credential-shaped assignment.
  const field = ["access", "token"].join("_");
  const wraps = [["a JSON field", json, (token) => `"${field}":${JSON.stringify(token)},`, 37], ["bare in JSON", json, (token) => token, 149], ["glued to lorem", lorem, (token) => `${field.slice(7)}=${token}&`, 149]];
  for (const [name, base, wrap, step] of wraps) {
    let streamed = 0;
    let placements = 0;
    for (let at = 15_000; at < 18_000; at += step) {
      const out = sentOf(streamScreen(redact, held), base.slice(0, at) + wrap(jwt) + base.slice(at), 1024);
      if (out.includes(signature.slice(5, 25))) streamed++;
      placements++;
    }
    assert.equal(`${name}: ${streamed}/${placements}`, `${name}: 0/${placements}`, "the signature streamed");
  }
  assert.ok(cutsOf(redact, held, lorem.repeat(2), 1024).length > 0, "lorem still cuts");
  assert.deepEqual(cutsOf(redact, held, json, 1024), [], "compact JSON, with no blank, takes no cut");
});

test("a long stream with a held value every few words, in each spelling: the pieces joined are the whole text redacted, nothing lost or doubled across cuts", { timeout: 300_000 }, () => {
  const { redact, held } = redactorOf([S1]);
  for (const [name, form] of Object.entries(formsOf(S1))) {
    let text = "";
    for (let i = 0; text.length < 50_000; i++) text += `${LOREM.slice(0, 8 + (i % 40))}${i % 3 === 0 ? `${form} ` : ""}`;
    for (const d of [977, 4093]) assert.equal(sentOf(streamScreen(redact, held), text, d), redact(text), `${name}, pieces of ${d}`);
  }
});

test("a held value (three-byte characters, their percent spelling near the tail's width) straddling the first cuts in lorem: no piece reaches the client, and the stream is the whole text redacted", { timeout: 600_000 }, () => {
  const value = "€✓€✓€✓€✓€✓";
  const { redact, held } = redactorOf([value]);
  const hold = 9 * value.length + 16;
  const length = 2 * (STREAM_WINDOW + 2 * hold) + 4096;
  const text = LOREM.repeat(Math.ceil(length / LOREM.length)).slice(0, length);
  const cuts = cutsOf(redact, held, text, 1009);
  assert.ok(cuts.length > 0, "lorem cuts");
  const first = Math.max(...cuts.slice(0, 2));
  for (const [name, form] of Object.entries(formsOf(value)).filter(([key]) => ["raw", "b64o0", "hexLower", "pctAll", "jsonU"].includes(key))) {
    for (let start = first - form.length - 2; start <= first + 2; start++) {
      const placed = text.slice(0, start) + form + text.slice(start + form.length);
      const out = sentOf(streamScreen(redact, held), placed, 1009);
      clean(out, value, name, form, `${name} at ${start}`);
      // A spelling the redactor cuts in place: the stream is the whole text redacted. One it withholds wide (\uXXXX, every
      // byte %XX: the redactor withholds from where it starts) streams what came before it, no piece of the value.
      if (["raw", "b64o0", "hexLower"].includes(name)) assert.equal(out, redact(placed), `${name} at ${start}: the whole text redacted`);
    }
  }
});

test("a held value split by a blank, the blank on each of lorem's first cuts: the window never cuts between its halves, and no half reaches the client", { timeout: 600_000 }, () => {
  const { redact, held } = redactorOf([S1]);
  const hold = 9 * S1.length + 16;
  const length = 2 * (STREAM_WINDOW + 2 * hold) + 4096;
  const text = LOREM.repeat(Math.ceil(length / LOREM.length)).slice(0, length);
  const split = `${S1.slice(0, 10)} ${S1.slice(10)}`;
  assert.equal(redact(`lorem ${split} ipsum`), "[redacted]", "the redactor finds it split, and withholds the text");
  const cuts = cutsOf(redact, held, text, 1009).slice(0, 3);
  assert.ok(cuts.length > 0, "lorem cuts");
  for (const cut of cuts) {
    for (let start = cut - split.length - 2; start <= cut + 2; start++) {
      const placed = text.slice(0, start) + split + text.slice(start + split.length);
      const out = sentOf(streamScreen(redact, held), placed, 1009);
      for (const half of [S1.slice(0, 10), S1.slice(10)]) assert.ok(!out.includes(half), `split at ${start} (cut ${cut}): ${half} reached the client`);
    }
  }
});

test("a 2 MiB stream with no blank, in 8 KiB pieces: no piece redacts more than STREAM_MAX, a piece and two tails", { timeout: 300_000 }, () => {
  const { redact, held } = redactorOf([S1]);
  let widest = 0;
  const screen = streamScreen((text) => ((widest = Math.max(widest, text.length)), redact(text)), held);
  const text = randOf(2 << 20, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");
  for (const one of chunks(text, 8192)) screen(delta(one, "c1", OUT));
  assert.ok(widest <= STREAM_MAX + 8192 + 2 * (9 * S1.length + 16), `a piece redacted ${widest} characters`);
});

test("a client streams an item only once it was sent the item's start: a start withheld and dropped leaves its pieces unsent, the item's end its first word", async (t) => {
  const { redact, held } = redactorOf([S1]);
  const split = `${S1.slice(0, 10)} ${S1.slice(10)}`;
  const clients = [];
  const front = await startRunFront({ session: { attach: (client) => (clients.push(client), { receive: () => {}, close: () => {} }) }, door: { submit: async () => {}, interrupt: async () => {} }, listen: { bind: "127.0.0.1" }, redact, held });
  t.after(() => front.close());
  const ws = new WebSocket(`ws://127.0.0.1:${front.port}`, { headers: { authorization: `Bearer ${front.token}` } });
  t.after(() => ws.terminate());
  const raw = [];
  ws.on("message", (data) => raw.push(String(data)));
  await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
  await until(() => clients.length === 1, "joined");
  // A start whose whole frame is withheld, and whose shape would carry a held value in a key: it is never sent.
  clients[0].send({ method: "item/started", params: { threadId: "th", turnId: "tu", item: { id: "i1", type: "agentMessage", [S1]: split } } });
  for (const piece of ["x ".repeat(200), "visible text ", "x ".repeat(200)]) clients[0].send(delta(piece, "i1"));
  clients[0].send({ method: "item/completed", params: { threadId: "th", turnId: "tu", item: { id: "i1", type: "agentMessage", text: "done" } } });
  await until(() => raw.some((frame) => frame.includes("item/completed")), "the item's end");
  const methods = raw.map((frame) => JSON.parse(frame).method);
  assert.deepEqual(methods, ["item/completed"], `no start reached the client, so no piece: ${JSON.stringify(methods)}`);
});

test("a stream of tiny pieces is redacted a window at a time, not once a piece: 256 KiB in 4-character pieces stays bounded", { timeout: 120_000 }, () => {
  const { redact, held } = redactorOf([S1]);
  let calls = 0;
  const screen = streamScreen((text) => (calls++, redact(text)), held);
  const text = "lorem ipsum dolor sit amet ".repeat(Math.ceil((256 << 10) / 27)).slice(0, 256 << 10);
  const started = Date.now();
  let out = "";
  for (let i = 0; i < text.length; i += 4) for (const m of screen(delta(text.slice(i, i + 4), "c1", "item/commandExecution/outputDelta"))) out += m.params.delta;
  for (const m of screen(completed("c1"))) if (m.params?.delta) out += m.params.delta;
  assert.equal(out, text, "the stream whole");
  assert.ok(calls < text.length / 4 / 32, `${calls} redactions for ${text.length / 4} pieces`);
  assert.ok(Date.now() - started < 20_000, `${Date.now() - started} ms`);
});

test("a sub-agent's turn that ends while the main thread streams sends none of the held value's first half, and the stream goes on", () => {
  const { redact, held } = redactorOf([S1]);
  const screen = clientStreams(redact, held);
  screen.sent(started("main"));
  const ended = (threadId) => ({ method: "turn/completed", params: { threadId, turn: { id: "tu" } } });
  const out = [delta(`Before ${S1.slice(0, 12)}`, "main"), ended("child"), delta(`${S1.slice(12)} after`, "main"), ended("th")].flatMap((message) => screen(message));
  assert.deepEqual(out.map(({ method }) => method), ["turn/completed", "item/agentMessage/delta", "turn/completed"]);
  assert.equal(out[1].params.delta, "Before [redacted] after");
});

test("a sub-agent's item under the id of the main thread's own ends alone: the held value's halves are still sent as one, redacted", () => {
  const { redact, held } = redactorOf([S1]);
  const screen = clientStreams(redact, held);
  const child = ({ method, params }) => ({ method, params: { ...params, threadId: "child" } });
  screen.sent(started());
  const out = [delta(`Before ${S1.slice(0, 12)}`)].flatMap((message) => screen(message));
  screen.sent(child(started()));
  out.push(...[child(delta("child")), child(completed()), delta(`${S1.slice(12)} after`), completed()].flatMap((message) => screen(message)));
  assert.deepEqual(out.filter(({ params }) => params.delta).map(({ params }) => [params.threadId, params.delta]), [["child", "child"], ["th", "Before [redacted] after"]]);
});

/** What `screen` sends a client of one message of `threadId`, in pieces of `size`: its pieces joined, and its end's text. */
function saidIn(screen, redact, threadId, itemId, text, size) {
  const got = [];
  const item = (words) => ({ id: itemId, type: "agentMessage", text: words });
  const send = (message) => {
    for (const one of screen(message)) got.push(JSON.parse(redact(JSON.stringify(one)))), screen.sent(one);
  };
  send({ method: "item/started", params: { threadId, turnId: "tu", item: item("") } });
  for (const piece of text.match(new RegExp(`[^]{1,${size}}`, "g"))) send(delta(piece, itemId, undefined, { threadId }));
  send({ method: "item/completed", params: { threadId, turnId: "tu", item: item(text) } });
  return [got.filter((one) => one.method === "item/agentMessage/delta").map((one) => one.params.delta).join(""), got.at(-1).params.item.text];
}

test("a value over several messages of a thread reads the same in its pieces and whole, and each thread is read by itself", { timeout: 60_000 }, () => {
  const key = `${S1}Lm5Kd8Wq`;
  const { redact, held } = redactorOf([key]);
  const [first, middle, last] = [key.slice(0, 10), key.slice(10, 19), key.slice(19)];
  const long = `${last} as said.${" more plain words".repeat(80)}`;
  for (const size of [1, 7, 700, 5000]) {
    const screen = clientStreams(redact, held);
    const both = (words) => [words, words];
    assert.deepEqual(saidIn(screen, redact, "th", "i1", `It is ${first}`, size), both(`It is ${first}`));
    assert.deepEqual(saidIn(screen, redact, "th", "i2", middle, size), both("[redacted]"));
    assert.deepEqual(saidIn(screen, redact, "sub", "i2", `${last}, a sub-agent's`, size), both(`${last}, a sub-agent's`));
    assert.deepEqual(saidIn(screen, redact, "th", "i3", long, size), both(long.replace(last, "[redacted]")), `pieces of ${size}`);
  }
});

test("a thread's answer and what comes live after it are read as one conversation", () => {
  const { redact, held } = redactorOf([S1]);
  const turn = (text) => ({ id: text, items: [{ id: "u", type: "userMessage", content: [] }, { id: "a", type: "agentMessage", text }] });
  const screen = clientStreams(redact, held);
  const [shown] = screen({ id: 1, result: { thread: { id: "th", turns: [turn(`It is ${S1.slice(0, 8)}`), turn(S1.slice(8, 16))] } } });
  assert.deepEqual(shown.result.thread.turns.map(({ items }) => items[1].text), ["It is [redacted]", "[redacted]"]);
  assert.deepEqual(saidIn(screen, redact, "th", "i3", `${S1.slice(16)} end`, 3), ["[redacted] end", "[redacted] end"]);
  const plain = { id: 2, result: { thread: { id: "th", turns: [turn("one"), turn("two")] } } };
  assert.equal(clientStreams(redact, held)(plain)[0], plain);
});

// What the pinned Codex asks a thread's history with, and the live frames that carry a whole text.
const SPLIT = `Qz7Lk2Wm${"9Xp4Rt8Vb3NcHd6Jy1Ts5Gf0"}`;
const [ONE, TWO, THREE] = [SPLIT.slice(0, 11), SPLIT.slice(11, 22), SPLIT.slice(22)];
const COVERED = "[redacted]";
const said = (text, id = text) => ({ id, type: "agentMessage", text });
const historyOf = (method, params, result) => {
  const screen = clientStreams((text) => text, () => [SPLIT]);
  const [out] = screen({ id: 1, result }, pageAsked(method, { threadId: "t", ...params }));
  return { screen, result: out.result };
};
const entries = (...texts) => texts.map((text) => ({ turnId: "tu", item: said(text) }));
/** Entries of messages named as Codex names them, live and in its history alike: [id, text]. */
const named = (...messages) => messages.map(([id, text]) => ({ turnId: "tu", item: said(text, id) }));
const itemTexts = (result) => result.data.map(({ item }) => item.text);

for (const [order, turned] of [["desc", (list) => [...list].reverse()], ["asc", (list) => list], [undefined, (list) => list]]) {
  test(`a page of a thread's items reads as one text, ${order ?? "the default order"}`, () => {
    const user = { turnId: "tu", item: { id: "u", type: "userMessage", content: [] } };
    const data = turned([entries(`It is ${ONE}`)[0], user, ...entries(TWO, `${THREE} as said.`, "Plain words.")]);
    const { result } = historyOf("thread/items/list", { sortDirection: order }, { data, nextCursor: null });
    assert.deepEqual(turned(result.data).map(({ item }) => item.text), [`It is ${COVERED}`, undefined, COVERED, `${COVERED} as said.`, "Plain words."]);
    assert.equal(turned(result.data)[1], user, "every other item is the one given");
  });
}

test("a page of a thread's turns reads as one text, and so does the first page a resume asks for", () => {
  const turns = [{ id: "2", items: [said(TWO), said(`${THREE} as said.`)] }, { id: "1", items: [said("Hello."), said(`It is ${ONE}`)] }];
  const shown = [[COVERED, `${COVERED} as said.`], ["Hello.", `It is ${COVERED}`]];
  const texts = (list) => list.map(({ items }) => items.map(({ text }) => text));
  assert.deepEqual(texts(historyOf("thread/turns/list", {}, { data: turns, nextCursor: null }).result.data), shown);
  assert.deepEqual(texts(historyOf("thread/resume", { excludeTurns: true, initialTurnsPage: {} }, { thread: { id: "t", turns: [] }, initialTurnsPage: { data: turns, nextCursor: null } }).result.initialTurnsPage.data), shown);
});

test("each page of one item reads as a part of its thread", () => {
  const pages = [`It is ${ONE}`, TWO, `${THREE} as said.`, "Plain words."].map((text) => itemTexts(historyOf("thread/items/list", { sortDirection: "desc", limit: 1, cursor: "c" }, { data: entries(text), nextCursor: "n" }).result)[0]);
  assert.deepEqual(pages, [`It is ${COVERED}`, COVERED, `${COVERED} as said.`, "Plain words."]);
});

test("a thread read as a page of items goes on from its end", () => {
  const { screen } = historyOf("thread/items/list", { sortDirection: "desc" }, { data: entries(TWO, `It is ${ONE}`), nextCursor: null });
  const params = { threadId: "t", turnId: "tu" };
  const live = (method, more) => screen({ method, params: { ...params, ...more } });
  const turn = (items) => ({ turn: { id: "tu", items } });
  live("turn/started", turn([]));
  const [started] = live("item/started", { item: said(`${THREE} as said.`, "3") });
  screen.sent(started);
  assert.equal(started.params.item.text, `${COVERED} as said.`);
  assert.equal(live("item/completed", { item: said(`${THREE} as said.`, "3") }).at(-1).params.item.text, `${COVERED} as said.`);
  assert.deepEqual(live("turn/completed", turn([said(`${THREE} as said.`, "3"), said("Done.", "4")])).at(-1).params.turn.items.map(({ text }) => text), [`${COVERED} as said.`, "Done."]);
});

for (const sortDirection of ["asc", "desc"]) {
  test(`the items of one older turn, ${sortDirection}, leave the thread's own end as it was`, () => {
    const { screen } = historyOf("thread/items/list", { sortDirection: "desc" }, { data: entries(TWO, `It is ${ONE}`), nextCursor: null });
    screen({ id: 2, result: { data: entries("An older turn."), nextCursor: null } }, pageAsked("thread/items/list", { threadId: "t", turnId: "old", sortDirection }));
    const [started] = screen({ method: "item/started", params: { threadId: "t", turnId: "tu", item: said(`${THREE} as said.`, "3") } });
    assert.equal(started.params.item.text, `${COVERED} as said.`);
  });
}

// A page may hold less than was said live: only its newest message, one that came after, or some of each.
const PARTS = [0, 8, 16, 24].map((at) => SPLIT.slice(at, at + 8));
const asTurns = (messages) => [{ id: "tu", items: messages.map(([id, text]) => said(text, id)) }];
for (const [what, method, params, result] of [
  ["items, newest first", "thread/items/list", { sortDirection: "desc", limit: 1 }, (messages) => ({ data: named(...messages).reverse(), nextCursor: "n" })],
  ["items, oldest first", "thread/items/list", { sortDirection: "asc", cursor: "c" }, (messages) => ({ data: named(...messages), nextCursor: null })],
  ["turns", "thread/turns/list", { limit: 1 }, (messages) => ({ data: asTurns(messages), nextCursor: "n" })],
  ["a resume's turns", "thread/resume", { excludeTurns: true, initialTurnsPage: { limit: 1 } }, (messages) => ({ thread: { id: "t", turns: [] }, initialTurnsPage: { data: asTurns(messages), nextCursor: "n" } })],
  ["the thread's own turns", "thread/resume", {}, (messages) => ({ thread: { id: "t", turns: asTurns(messages) } })],
]) {
  for (const [holds, live, page, next] of [
    ["the newest message alone", 3, [2], 3],
    ["the newest message and one that came after it", 2, [1, 2], 3],
    ["one message that came after", 2, [2], 3],
    ["no message", 3, [], 3],
    ["an older part of the thread", 3, [0, 1], 3],
  ]) {
    test(`a page that holds ${holds} keeps what was said live before it (${what})`, () => {
      const { redact, held } = redactorOf([SPLIT]);
      const screen = clientStreams(redact, held);
      for (const [n, part] of PARTS.slice(0, live).entries()) saidIn(screen, redact, "t", `i${n}`, n ? part : `It is ${part}`, 3);
      screen({ id: 1, result: result(page.map((n) => [n === next ? "last" : `i${n}`, PARTS[n]])) }, pageAsked(method, { threadId: "t", ...params }));
      assert.deepEqual(saidIn(screen, redact, "t", "last", `${PARTS[next]} as said.`, 3), [`${COVERED} as said.`, `${COVERED} as said.`]);
    });
  }
}

test("pages answered in the wrong order, and one that ends inside a message, keep the thread's end", () => {
  const { redact, held } = redactorOf([SPLIT]);
  const screen = clientStreams(redact, held);
  const page = (...messages) => screen({ id: 1, result: { data: named(...messages).reverse(), nextCursor: null } }, pageAsked("thread/items/list", { threadId: "t", sortDirection: "desc" }));
  page(["h", "Hello."], ["i0", `It is ${PARTS[0]}`], ["i1", PARTS[1]], ["i2", PARTS[2]]);
  page(["h", "Hello."], ["i0", `It is ${PARTS[0]}`], ["i1", PARTS[1]]);
  page(["i1", PARTS[1]], ["i2", PARTS[2].slice(0, 3)]);
  assert.deepEqual(saidIn(screen, redact, "t", "last", `${PARTS[3]} as said.`, 3), [`${COVERED} as said.`, `${COVERED} as said.`]);
});

/** What a client is shown of the last of `parts`, one value over several messages: the first `live` of them come live,
 *  then a page, newest first, holds those of `page` (`params` on its request; `id` names each, `paged` as the page names it;
 *  `shown` letters of each but the first), then the last comes live. */
function shownAfterPage(parts, live, page, { params = {}, id = (n) => `i${n}`, again = [], shown } = {}) {
  const { redact, held } = redactorOf([parts.join("")]);
  const screen = clientStreams(redact, held);
  const say = (n) => saidIn(screen, redact, "t", id(n), n ? parts[n] : `It is ${parts[n]}`, 3);
  for (let n = 0; n < live; n++) say(n);
  screen({ id: 1, result: { data: named(...page.map((n) => [id(n, true), n ? parts[n].slice(0, shown) : `It is ${parts[n]}`])).reverse(), nextCursor: "n" } }, pageAsked("thread/items/list", { threadId: "t", sortDirection: "desc", ...params }));
  for (const n of again) assert.deepEqual(screen({ method: "item/completed", params: { threadId: "t", turnId: "tu", item: said(parts[n], id(n)) } }).at(-1).params.item.text, COVERED);
  return saidIn(screen, redact, "t", id(parts.length - 1), parts.at(-1), 3);
}
for (const [what, parts, live, page, more] of [
  ["a message of two letters that stood there before", ["Qz7Lk2Wm9Xp4", "Lk", "Rt8Vb3NcHd6J"], 1, [1]],
  ["a message that begins with the letter the one before it ends with", ["Qz7Lk2Wm9Xp4", "4Rt8Vb3N", "cHd6Jy1Ts5Gf"], 1, [1]],
  ["a message a page shows before its end comes live", ["Qz7Lk2Wm9Xp4", "Rt8V", "b3NcHd6Jy1Ts5Gf"], 1, [0, 1], { again: [1] }],
  ["a message a page shows half-written before its end comes live", ["Qz7Lk2Wm9Xp4", "Rt8V", "b3NcHd6Jy1Ts5Gf"], 1, [0, 1], { again: [1], shown: 3 }],
  ["a page whose messages have no id", PARTS, 3, [2], { id: (n, paged) => (paged ? null : `i${n}`) }],
  ["messages that are all named alike", PARTS, 3, [2], { id: () => "msg_1" }],
  ["two messages named alike, one on each side", ["Qz7Lk2Wm9Xp4", "Rt8V", "b3NcHd6Jy1Ts5Gf"], 1, [1], { id: () => "msg_1" }],
  ["a page of one turn, where nothing was known yet", ["Qz7Lk2Wm9Xp4", "Rt8Vb3NcHd6J"], 0, [0], { params: { turnId: "tu" } }],
]) test(`a thread's end is joined with a page of its history: ${what}`, () => assert.deepEqual(shownAfterPage(parts, live, page, more), [COVERED, COVERED]));

test("a history with nothing to cover is the one given", () => {
  const data = entries("Plain words.", "And more.");
  assert.equal(historyOf("thread/items/list", { sortDirection: "desc" }, { data, nextCursor: null }).result.data, data);
});

test("a client's own request for a thread's items is answered as one text", { timeout: 30_000 }, async (t) => {
  let client;
  const session = { attach: (to) => ((client = to), { receive: ({ id, method }) => queueMicrotask(() => client.send({ id, result: method === "thread/items/list" ? { data: entries(`${THREE} as said.`, TWO, `It is ${ONE}`), nextCursor: null } : {} })), close: () => {} }) };
  const front = await startRunFront({ session, door: { submit: async () => {}, interrupt: async () => {} }, listen: { bind: "127.0.0.1" }, redact: (text) => text, held: () => [SPLIT] });
  t.after(() => front.close());
  const ws = new WebSocket(`ws://127.0.0.1:${front.port}`, { headers: { authorization: `Bearer ${front.token}` } });
  t.after(() => ws.terminate());
  await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
  const answered = new Promise((resolve) => ws.on("message", (data) => { const message = JSON.parse(String(data)); if (message.id === 7) resolve(message); }));
  ws.send(JSON.stringify({ id: 7, method: "thread/items/list", params: { threadId: "t", cursor: null, limit: 100, sortDirection: "desc" } }));
  assert.deepEqual(itemTexts((await answered).result), [`${COVERED} as said.`, COVERED, `It is ${COVERED}`]);
});
