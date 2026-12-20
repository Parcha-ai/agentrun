// A Codex session's streamed text as the run's front sends it to a client (runner/codex-run-front.ts streamScreen,
// clientStreams): a held value split across pieces, in any spelling the redactor finds, never reaches a client; a long
// stream costs linear time and bounded memory; a client sees pieces only of items it saw start; each client has its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WebSocket } from "ws";
import { clientStreams, startRunFront, streamScreen } from "../dist/runner/codex-run-front.js";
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
  global.gc?.();
  const heap = process.memoryUsage().heapUsed;
  const started = Date.now();
  let sent = 0;
  for (let k = 0; k < 1280; k++) {
    for (const m of screen(delta(chunk, "c1", "item/commandExecution/outputDelta"))) sent += m.params.delta.length;
    if (Date.now() - started > 30_000) assert.fail(`past 30 s after ${k} pieces of 8 KiB`);
  }
  const ms = Date.now() - started;
  const grown = (process.memoryUsage().heapUsed - heap) / 1048576;
  assert.ok(ms < 30_000, `10 MiB took ${ms} ms`);
  assert.ok(grown < 64, `the heap grew ${grown.toFixed(0)} MiB`);
  assert.ok(sent > 10 * 1048576 - 64 * 1024, `the stream was sent as it came, less its tail: ${sent}`);
});

test("a client that joins in the middle of an item is sent none of its pieces, only its end, redacted whole", () => {
  const { redact, held } = redactorOf([S1]);
  const late = clientStreams(redact, held);
  const head = "s ".repeat(150);
  const sent = [...late(delta(`${head}key: ${S1.slice(0, 6)}`)), ...late(delta(`${S1.slice(6)} and more ${"q ".repeat(150)}`)), ...late({ method: "item/completed", params: { item: { id: "i1", type: "agentMessage", text: `${head}key: ${S1} and more` } } })];
  assert.deepEqual(sent.map((m) => m.method), ["item/completed"], "no piece of an item it never saw start");
  const from = clientStreams(redact, held);
  const whole = [started(), delta(`${head}key: ${S1.slice(0, 6)}`), delta(`${S1.slice(6)} and more`), completed()].flatMap((m) => from(m));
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
