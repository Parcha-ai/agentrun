// An MCP tool whose answers the agent's tool setting files (`mcp:<server>/<tool>: {file: {folder, show}}`): the gateway
// writes the answer's text, scrubbed and whole, at <folder>/<tool>-<time>-<id>.json in the run's files before it answers,
// and the model reads only a summary: the bytes, where it is filed, the values of the paths the setting shows, and the
// answer's shape (keys and types to depth 2, the keys that read as plain names, array lengths), never another value. The
// file is for the skill's code, and the summary says so. An answer that is an error, and a server's protocol error, is
// filed the same way and answers an error, with a last line of what its structure says (an HTTP status, a JSON-RPC code,
// a retry time from a known field or the Retry-After header), never its words. A write that fails shows nothing and is an
// error. A stored setting that no longer reads refuses every call of
// its tool. A tool with no setting is answered as before, a long one spilled at the clip. Never through the clip: an
// answer past it is filed whole and none of it is shown.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { filedBy, UNREADABLE } from "../dist/filed-tool.js";
import { MCP_CLIP, mcpGateway } from "../dist/mcp-gateway.js";
import { keepText } from "../dist/runner/redact.js";
import { localWorkspace, WORKSPACE_ERRORS } from "../dist/workspace/index.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";

const TOKEN = `not-a-secret-${"filed-results-bearer-0123"}`;
const schema = { type: "object" };
/** A customer's words in every description: none of them may reach the model's text. */
const description = (i) => `Track Day Pass for Marisol Quintero, order ${i}`;
/** A page of a balance-transactions list as Composio answers it: its envelope, 100 items, a cursor at the last. */
const page = (count, pad = "") => ({ successful: true, error: null, data: { object: "list", data: Array.from({ length: count }, (_, i) => ({ id: `txn_${String(i).padStart(4, "0")}`, amount: 1000 + i, currency: "usd", created: 1763337600 + i, description: `${description(i)}${pad}`, metadata: { customer: `cus_${i}` } })), has_more: true, url: "/v1/balance_transactions" } });
const PAGE = JSON.stringify(page(100));
/** A page past the clip (MCP_CLIP characters). */
const BIG = JSON.stringify(page(400, " ".padEnd(120, "x")));
/** Composio's pagination: what the template names so the model asks for the next page and stops, never a description. */
const SHOW = ["successful", "error", "data.has_more", "data.data.-1.id", "data.data.-1.created"];
const SETTING = { folder: "stripe", show: SHOW };

/** Every string value in `value`, keys left out. */
const stringsOf = (value) => (typeof value === "string" ? [value] : Array.isArray(value) ? value.flatMap(stringsOf) : value && typeof value === "object" ? Object.values(value).flatMap(stringsOf) : []);
/** Every key in `value`, at any depth. */
const keysOf = (value) => (Array.isArray(value) ? value.flatMap(keysOf) : value && typeof value === "object" ? Object.entries(value).flatMap(([key, one]) => [key, ...keysOf(one)]) : []);
/** A card_error as a payments server passes it on: its payment intent, a customer's description included. */
const DECLINED = { error: { type: "card_error", code: "card_declined", decline_code: "insufficient_funds", message: "Your card was declined.", payment_intent: { id: "pi_3Q0001", amount: 4900, currency: "usd", description: description(7), metadata: { order_ref: "ord_x41" } } } };
/** An answer keyed by data: emails (and a person's name, and a long key) as keys, a few short names beside them. */
/** An answer keyed by ids: Stripe-style ids, a key with digits, an all-capitals key, beside plain names. */
const BY_ID = { data: { cus_NffrFeUfNV2Hib: { total: 1 }, txn_1Q0001: { total: 2 }, pi_3Qabc: 1, has_more: false, pageInfo: {}, _id: "x" }, acct2: 1, ID: 2 };
/** A JSON error answer that names a retry time in a known field, a customer's words beside it. */
const BUSY = { error: { type: "rate_limit_error", message: `Too many requests for ${description(3)}`, retry_after: 3 } };
const BY_EMAIL = { results: { "jane@acme.com": { orders: 2 }, "raj@acme.com": { orders: 1 }, total_orders: 3 }, owners: { "lee@acme.com": "admin" }, count: 2, "Jane Doe": "vip", a_key_name_that_runs_well_past_32_chars: 1 };

/** An answer of exactly the characters result moderation reads of one (RESULT_CHARS). */
const EXACT = JSON.stringify({ successful: true, pad: "x".repeat(64_000 - JSON.stringify({ successful: true, pad: "" }).length) });
/** A structured body beside the text of a mixed answer. */
const BESIDE = { note: "Invoice for Ines Aldana", ref: "ref_7788" };

async function setup(t, { filed, work: workOf, gate, fetch: send, resultGuard, resultMaxBytes } = {}) {
  const fake = await startFakeMcp({ token: TOKEN, ...(gate ? { gate } : {}) });
  t.after(() => fake.close());
  const answers = {
    page: () => ({ content: [{ type: "text", text: PAGE }] }),
    big: () => ({ content: [{ type: "text", text: BIG }] }),
    shapes: () => ({ content: [{ type: "text", text: JSON.stringify(SHAPES) }] }),
    words: () => ({ content: [{ type: "text", text: "not JSON: Marisol Quintero paid" }] }),
    refused: () => ({ content: [{ type: "text", text: "Stripe refused: rate limited, try again in 2 s" }], isError: true }),
    declined: () => ({ content: [{ type: "text", text: JSON.stringify(DECLINED) }], isError: true }),
    by_email: () => ({ content: [{ type: "text", text: JSON.stringify(BY_EMAIL) }] }),
    by_id: () => ({ content: [{ type: "text", text: JSON.stringify(BY_ID) }] }),
    busy: () => ({ content: [{ type: "text", text: JSON.stringify(BUSY) }], isError: true }),
    long: () => ({ content: [{ type: "text", text: BIG }] }),
    long_error: () => ({ content: [{ type: "text", text: BIG }], isError: true }),
    long_mixed: () => ({ content: [{ type: "text", text: BIG }, { type: "image", data: "aGVsbG8=", mimeType: "image/png" }], structuredContent: BESIDE }),
    link: () => ({ content: [{ type: "resource_link", uri: "https://files.example/one", name: "one", description: "d".repeat(70_000) }] }),
    short_mixed: () => ({ content: [{ type: "text", text: "Two files." }, { type: "resource_link", uri: "https://files.example/one", name: "one", description: "d".repeat(70_000) }] }),
    exact: () => ({ content: [{ type: "text", text: EXACT }] }),
    echo: () => ({ content: [{ type: "text", text: JSON.stringify({ seen: `Bearer ${TOKEN}` }) }] }),
  };
  for (const [name, run] of Object.entries(answers)) fake.tools[name] = { description: name, input: { type: "object", properties: {} }, run };
  const tools = Object.keys(answers).map((name) => ({ name, inputSchema: schema }));
  const work = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "mcp-filed-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const gateway = mcpGateway({
    resultGuard,
    redact: keepText,
    pin: { fake: { url: fake.url, tools } },
    credentials: { fake: { url: fake.url, headers: { authorization: `Bearer ${TOKEN}` } } },
    work: workOf ?? (() => localWorkspace(work)),
    ...(filed ? { filed } : {}),
    ...(resultMaxBytes ? { resultMaxBytes } : {}),
    ...(send ? { fetch: send } : {}),
  });
  const call = (tool, callId) => gateway.call("fake", tool, {}, { signal: new AbortController().signal, ...(callId ? { callId } : {}) });
  return { fake, gateway, work, call };
}
const textOf = (result) => result.content.map((block) => block.text).join("");
/** The names filed under `folder` of the run's files. */
const filedIn = async (work, folder) => readdir(join(work, folder)).catch(() => []);

test("a tool the setting files: its answer is filed byte for byte, and the model reads the bytes, the path, the shown values and the shape, no other string of it", async (t) => {
  const { call, work } = await setup(t, { filed: (server, tool) => (server === "fake" && tool === "page" ? SETTING : undefined) });
  const result = await call("page");
  assert.equal(result.isError, undefined, textOf(result));
  const [name, ...more] = await filedIn(work, "stripe");
  assert.deepEqual(more, [], "one file for one call");
  assert.match(name, /^page-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[0-9a-f]{8}\.json$/);
  assert.equal(await readFile(join(work, "stripe", name), "utf8"), PAGE, "the answer's text, whole and unchanged");
  const bytes = Buffer.byteLength(PAGE).toLocaleString("en-US");
  assert.equal(textOf(result), [
    `page answered ${bytes} bytes, filed whole at stripe/${name} for the skill's code; its values are not shown here (the agent's setting files this tool's answers); only these are:`,
    '{"successful": true, "error": null, "data.has_more": true, "data.data.-1.id": "txn_0099", "data.data.-1.created": 1763337699}',
    'Shape: {"successful": boolean, "error": null, "data": {"object": string, "data": [100 objects], "has_more": boolean, "url": string}}',
  ].join("\n"));
  const shown = stringsOf(JSON.parse(PAGE)).filter((value) => textOf(result).includes(value));
  assert.deepEqual(shown, ["txn_0099"], "no string of the answer but the shown cursor");
  assert.ok(!/Marisol|Track Day|cus_/.test(textOf(result)), "no customer's word, no metadata");
  assert.deepEqual(await readdir(work), ["stripe"], "nothing spilled at evidence/");
});

test("the shape: keys to depth 2, each array's length and what it holds, never a value or a key below; a shown path reaches a scalar or is null, a string cut at 200", async (t) => {
  const { call, work } = await setup(t, { filed: (_server, tool) => (tool === "shapes" ? { folder: "out/shapes", show: ["list.0.name", "list.-1", "nested.deep", "nested.text", "missing.path", "rows.2", "count"] } : undefined) });
  const result = await call("shapes");
  const [name] = await filedIn(work, "out/shapes");
  assert.equal(await readFile(join(work, "out", "shapes", name), "utf8"), JSON.stringify(SHAPES));
  const [, shown, shape] = textOf(result).split("\n");
  assert.equal(shown, `{"list.0.name": "first", "list.-1": null, "nested.deep": null, "nested.text": "${"y".repeat(200)}…", "missing.path": null, "rows.2": "c", "count": 3}`);
  assert.equal(shape, 'Shape: {"list": [2 objects], "nested": {"deep": object, "text": string, "none": [0 items], "mixed": [3 items], "grid": [1 array]}, "rows": [3 strings], "count": number, "on": boolean, "nothing": null}');
  assert.ok(!textOf(result).includes("hidden"), "no key below depth 2");
});

/** An answer of every kind of value, at every depth. */
const SHAPES = { list: [{ name: "first" }, { name: "second" }], nested: { deep: { hidden: "a value two levels down" }, text: "y".repeat(300), none: [], mixed: [1, "two", null], grid: [[1, 2]] }, rows: ["a", "b", "c"], count: 3, on: true, nothing: null };

test("an answer that is not JSON is filed whole; the model reads its bytes and that it is text, and no path is shown", async (t) => {
  const { call, work } = await setup(t, { filed: () => ({ folder: "notes", show: ["a"] }) });
  const result = await call("words");
  const [name] = await filedIn(work, "notes");
  assert.equal(await readFile(join(work, "notes", name), "utf8"), "not JSON: Marisol Quintero paid");
  assert.ok(!textOf(result).includes("Marisol"), textOf(result));
  assert.match(textOf(result), /\n\{"a": null\}\nShape: text, not JSON$/);
});

test("an answer past the clip is filed whole and none of it is shown: it never reaches the clip or the spill", async (t) => {
  assert.ok(BIG.length > MCP_CLIP, "the answer is past the clip");
  const { call, work } = await setup(t, { filed: (_server, tool) => (tool === "big" ? SETTING : undefined) });
  const result = await call("big");
  const [name] = await filedIn(work, "stripe");
  assert.equal(await readFile(join(work, "stripe", name), "utf8"), BIG, "the whole answer");
  assert.ok(textOf(result).length < 1_000, `a summary: ${textOf(result).length} characters`);
  assert.ok(!/Marisol|cut at/.test(textOf(result)), textOf(result));
  assert.match(textOf(result), /"data": \[400 objects\]/);
  assert.deepEqual(await readdir(work), ["stripe"], "nothing at evidence/mcp");
});

test("a write that fails shows nothing of the answer and is an error, in the Workspace's words; so does a Workspace that cannot open", async (t) => {
  const elsewhere = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "mcp-filed-elsewhere-"));
  t.after(() => rm(elsewhere, { recursive: true, force: true }));
  const { call, work } = await setup(t, { filed: () => SETTING });
  await symlink(elsewhere, join(work, "stripe"));
  const result = await call("page");
  assert.equal(result.isError, true);
  assert.ok(textOf(result).includes(WORKSPACE_ERRORS.ESCAPE), textOf(result));
  assert.ok(!stringsOf(JSON.parse(PAGE)).some((value) => textOf(result).includes(value)), `no value of the answer: ${textOf(result)}`);
  assert.deepEqual(await readdir(elsewhere), [], "never through the link");

  const closed = await setup(t, { filed: () => SETTING, work: () => Promise.reject(Object.assign(new Error("/mnt/run-disk is gone"), { code: "UNAVAILABLE" })) });
  const unopened = await closed.call("page");
  assert.equal(unopened.isError, true);
  assert.ok(!/Marisol|txn_|\/mnt\/run-disk/.test(textOf(unopened)), textOf(unopened));
  assert.match(textOf(unopened), /could not be filed/);
});

test("with a setting, an answer that is an error is filed the same way and answers an error: nothing of it is shown but the show paths", async (t) => {
  const show = ["error.type", "error.code", "error.decline_code"];
  const { call, work } = await setup(t, { filed: (_server, tool) => (tool === "declined" ? { folder: "stripe", show } : undefined) });
  const result = await call("declined");
  assert.equal(result.isError, true, "the model still reads it as an error");
  const [name, ...more] = await filedIn(work, "stripe");
  assert.deepEqual(more, []);
  assert.equal(await readFile(join(work, "stripe", name), "utf8"), JSON.stringify(DECLINED), "the error answer, whole");
  const bytes = Buffer.byteLength(JSON.stringify(DECLINED)).toLocaleString("en-US");
  assert.equal(textOf(result), [
    `declined answered ${bytes} bytes, filed whole at stripe/${name} for the skill's code; its values are not shown here (the agent's setting files this tool's answers); only these are:`,
    '{"error.type": "card_error", "error.code": "card_declined", "error.decline_code": "insufficient_funds"}',
    'Shape: {"error": {"type": string, "code": string, "decline_code": string, "message": string, "payment_intent": object}}',
    "Error: no status or retry time given.",
  ].join("\n"));
  const shown = stringsOf(DECLINED).filter((value) => textOf(result).includes(value));
  assert.deepEqual(shown, ["card_error", "card_declined", "insufficient_funds"], "no string of the error but the shown ones");
  assert.ok(!/Marisol|Track Day|pi_3Q|declined\./.test(textOf(result)), textOf(result));
  assert.deepEqual(await readdir(work), ["stripe"], "nothing at evidence/");
});

test("the shape names a key only when it reads as a short name; the rest are counted, so a map keyed by emails shows none of them", async (t) => {
  const { call, work } = await setup(t, { filed: () => ({ folder: "people", show: ["count"] }) });
  const result = await call("by_email");
  const [name] = await filedIn(work, "people");
  assert.equal(await readFile(join(work, "people", name), "utf8"), JSON.stringify(BY_EMAIL));
  const [, shown, shape] = textOf(result).split("\n");
  assert.equal(shown, '{"count": 2}');
  assert.equal(shape, 'Shape: {"results": {"total_orders": number, … 2 more keys}, "owners": {… 1 key}, "count": number, … 2 more keys}');
  const named = [...stringsOf(BY_EMAIL), ...keysOf(BY_EMAIL)].filter((value) => !/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(value) && textOf(result).includes(value));
  assert.deepEqual(named, [], `no key or value that is not a short name: ${textOf(result)}`);
  assert.ok(!/@|Jane|runs_well_past/.test(textOf(result)), textOf(result));
});

test("the shape never names an id-like key (digits, capitals after a prefix, all capitals): only plain lowercase or camelCase names", async (t) => {
  const { call } = await setup(t, { filed: () => ({ folder: "ids", show: [] }) });
  const result = await call("by_id");
  const [, , shape] = textOf(result).split("\n");
  assert.equal(shape, 'Shape: {"data": {"has_more": boolean, "pageInfo": object, "_id": string, … 3 more keys}, … 2 more keys}');
  assert.ok(!/cus_|txn_|pi_3|acct2|"ID"/.test(textOf(result)), textOf(result));
});

test("a plain-text error answer is filed and answers an error with no word of it shown; its last line says no retry time is known", async (t) => {
  const { call, work } = await setup(t, { filed: (_server, tool) => (tool === "refused" ? { folder: "stripe", show: ["error"] } : undefined) });
  const result = await call("refused");
  assert.equal(result.isError, true);
  const [name] = await filedIn(work, "stripe");
  assert.equal(await readFile(join(work, "stripe", name), "utf8"), "Stripe refused: rate limited, try again in 2 s");
  const lines = textOf(result).split("\n");
  assert.deepEqual(lines.slice(1), ['{"error": null}', "Shape: text, not JSON", "Error: no status or retry time given."]);
  assert.ok(!/rate limited|2 s|Stripe refused/.test(textOf(result)), textOf(result));
});

test("a JSON error answer with a retry time in a known field: the last line gives the wait, no word of the error", async (t) => {
  const { call, work } = await setup(t, { filed: (_server, tool) => (tool === "busy" ? { folder: "stripe", show: ["error.type"] } : undefined) });
  const result = await call("busy");
  assert.equal(result.isError, true);
  const [name] = await filedIn(work, "stripe");
  assert.equal(await readFile(join(work, "stripe", name), "utf8"), JSON.stringify(BUSY));
  const lines = textOf(result).split("\n");
  assert.deepEqual(lines.slice(1), ['{"error.type": "rate_limit_error"}', 'Shape: {"error": {"type": string, "message": string, "retry_after": number}}', "Error: retry after 3 s."]);
  assert.ok(!/Marisol|Too many/.test(textOf(result)), textOf(result));
});

test("a protocol error (a JSON-RPC error) of a filed tool is filed too and answers an error: its JSON-RPC code, never its words", async (t) => {
  const gate = (_url, message) => (message?.method === "tools/call" ? { status: 200, body: { jsonrpc: "2.0", id: message.id, error: { code: -32603, message: `Internal error for ${description(5)}` } } } : undefined);
  const { call, work, fake } = await setup(t, { filed: (_server, tool) => (tool === "page" ? SETTING : undefined), gate });
  const result = await call("page");
  assert.equal(result.isError, true, textOf(result));
  assert.equal(fake.log.filter((entry) => entry.method === "tools/call").length, 1, "the call went once");
  const [name, ...more] = await filedIn(work, "stripe");
  assert.deepEqual(more, []);
  const filed = JSON.parse(await readFile(join(work, "stripe", name), "utf8"));
  assert.equal(filed.error.code, -32603);
  assert.match(filed.error.message, /Marisol Quintero, order 5/, "the error's words, filed whole");
  assert.match(textOf(result), new RegExp(`^page answered [\\d,]+ bytes, filed whole at stripe/${name.replace(/\./g, "\\.")} for the skill's code; `));
  assert.match(textOf(result), /\nShape: \{"error": \{"code": number, "message": string\}\}\nError: JSON-RPC error -32603\.$/);
  assert.ok(!/Marisol|Internal error/.test(textOf(result)), textOf(result));
});

test("a protocol error whose JSON-RPC data names a retry time in a known field: the code and the wait, no word of the error", async (t) => {
  for (const [data, wait] of [[{ retry_after: 3 }, 3], [{ retryAfterMs: 1500, reason: `busy with ${description(4)}` }, 2]]) {
    const gate = (_url, message) => (message?.method === "tools/call" ? { status: 200, body: { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: `Rate limited for ${description(6)}`, data } } } : undefined);
    const { call, work } = await setup(t, { filed: (_server, tool) => (tool === "page" ? SETTING : undefined), gate });
    const result = await call("page");
    assert.equal(result.isError, true, textOf(result));
    const [name] = await filedIn(work, "stripe");
    assert.deepEqual(JSON.parse(await readFile(join(work, "stripe", name), "utf8")).error.data, data, "the error's data, filed whole");
    assert.match(textOf(result), new RegExp(`\\nError: JSON-RPC error -32000, retry after ${wait} s\\.$`), textOf(result));
    assert.ok(!/Marisol|Rate limited|busy/.test(textOf(result)), textOf(result));
  }
});

test("a protocol error with HTTP 429 and Retry-After: filed, an error, the status and the wait from the header, no word of the body", async (t) => {
  const gate = (_url, message) => (message?.method === "tools/call" ? { status: 429, headers: { "retry-after": "2" }, body: { error: { message: `rate limited while listing ${description(9)}` } } } : undefined);
  const { call, work } = await setup(t, { filed: (_server, tool) => (tool === "page" ? SETTING : undefined), gate });
  const result = await call("page");
  assert.equal(result.isError, true, textOf(result));
  const [name] = await filedIn(work, "stripe");
  assert.match(await readFile(join(work, "stripe", name), "utf8"), /Marisol Quintero, order 9/, "the error's words, filed");
  assert.match(textOf(result), /\nError: HTTP 429, retry after 2 s\.$/);
  assert.ok(!/Marisol|rate limited/.test(textOf(result)), textOf(result));
});

test("an error answer over HTTP 200 with a Retry-After header and no retry field: filed, an error, the header's wait, no word of the answer", async (t) => {
  const gate = (_url, message) => (message?.method === "tools/call" ? { status: 200, headers: { "retry-after": "4" }, body: { jsonrpc: "2.0", id: message.id, result: { resultType: "complete", content: [{ type: "text", text: JSON.stringify({ error: { message: `slow down for ${description(11)}` } }) }], isError: true } } } : undefined);
  const { call, work } = await setup(t, { filed: (_server, tool) => (tool === "page" ? SETTING : undefined), gate });
  const result = await call("page");
  assert.equal(result.isError, true, textOf(result));
  const [name] = await filedIn(work, "stripe");
  assert.match(await readFile(join(work, "stripe", name), "utf8"), /Marisol Quintero, order 11/, "the answer's words, filed");
  assert.match(textOf(result), /\nError: retry after 4 s\.$/, textOf(result));
  assert.ok(!/Marisol|slow down/.test(textOf(result)), textOf(result));
});

// Two calls of one server at once: the first's 429 reaches the gateway, and its body is held until the second call has
// its own answer (a 200, or a 429 with another wait), which lands in between. Each summary says its own response's
// status and wait, never the other call's.
for (const [second, secondLine] of [[undefined, undefined], [{ status: 429, headers: { "retry-after": "7" }, body: { error: { message: "busy" } } }, "Error: HTTP 429, retry after 7 s."]]) {
  test(`two calls at once: the first's 429 with Retry-After 2 keeps its own wait while the other's ${second ? "429 with Retry-After 7" : "200"} lands in between`, async (t) => {
    let calls = 0;
    const gate = (_url, message) => {
      if (message?.method !== "tools/call") return undefined;
      calls += 1;
      return calls === 1 ? { status: 429, headers: { "retry-after": "2" }, body: { error: { message: `rate limited while listing ${description(9)}` } } } : second;
    };
    let release;
    const released = new Promise((resolve) => (release = resolve));
    let held;
    const firstHeld = new Promise((resolve) => (held = resolve));
    let tools = 0;
    // The first tools/call's response comes back at once, its status and headers with it; its body waits for `released`.
    const send = async (input, init) => {
      const response = await fetch(input, init);
      const isCall = typeof init?.body === "string" && [JSON.parse(init.body)].flat().some((one) => one?.method === "tools/call");
      if (!isCall || ++tools !== 1) return response;
      const bytes = new Uint8Array(await response.arrayBuffer());
      held();
      return new Response(new ReadableStream({ async start(controller) { await released; controller.enqueue(bytes); controller.close(); } }), { status: response.status, headers: response.headers });
    };
    const { call } = await setup(t, { filed: (_server, tool) => (tool === "page" ? SETTING : undefined), gate, fetch: send });
    const first = call("page");
    await firstHeld;
    const other = await call("page");
    release();
    const mine = await first;
    assert.equal(mine.isError, true, textOf(mine));
    assert.match(textOf(mine), /\nError: HTTP 429, retry after 2 s\.$/, textOf(mine));
    if (secondLine) assert.ok(textOf(other).endsWith(`\n${secondLine}`), textOf(other));
    else assert.notEqual(other.isError, true, textOf(other));
  });
}

test("with no setting, a protocol error is shown as before: the server's words, cut at 300", async (t) => {
  const gate = (_url, message) => (message?.method === "tools/call" ? { status: 200, body: { jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "Internal error: try again" } } } : undefined);
  const { call, work } = await setup(t, { gate });
  const result = await call("page");
  assert.equal(result.isError, true);
  assert.match(textOf(result), /^The MCP server fake failed: .*Internal error: try again/);
  assert.deepEqual(await readdir(work), [], "nothing filed");
});

test("a stored file setting that no longer reads refuses every call of its tool in words naming the setting: nothing is sent, filed or shown", async (t) => {
  for (const file of [{ folder: "../x", show: [] }, { folder: "stripe", show: "data.has_more" }, { folder: "stripe" }, { folder: "stripe", show: [], more: 1 }, null, "stripe"]) {
    const { call, fake, work } = await setup(t, { filed: filedBy({ "mcp:fake/page": { file } }) });
    const result = await call("page");
    assert.equal(result.isError, true, `${JSON.stringify(file)}: ${textOf(result)}`);
    assert.match(textOf(result), /mcp:fake\/page/, "names the tool");
    assert.match(textOf(result), /file setting/, "names the setting");
    assert.match(textOf(result), /Nothing was sent/);
    assert.ok(!/txn_|Marisol/.test(textOf(result)), textOf(result));
    assert.deepEqual(fake.log.filter((entry) => entry.method === "tools/call"), [], `${JSON.stringify(file)}: no call reached the server`);
    assert.deepEqual(await readdir(work), [], "nothing filed");
    assert.deepEqual(await call("words"), { content: [{ type: "text", text: "not JSON: Marisol Quintero paid" }] }, "the server's other tools answer as before");
  }
});

test("with no setting, or the setting on another tool, the answer is the model's as before, an error answer too, and a long one spills at the clip", async (t) => {
  for (const filed of [undefined, (_server, tool) => (tool === "other" ? SETTING : undefined)]) {
    const { call, work } = await setup(t, { filed });
    assert.deepEqual(await call("page"), { content: [{ type: "text", text: PAGE }] });
    assert.deepEqual(await call("declined"), { content: [{ type: "text", text: JSON.stringify(DECLINED) }], isError: true }, "an error answer, unchanged");
    assert.deepEqual(await call("refused"), { content: [{ type: "text", text: "Stripe refused: rate limited, try again in 2 s" }], isError: true });
    assert.deepEqual(await readdir(work), [], "nothing filed");
    const long = textOf(await call("big"));
    assert.match(long, /the whole answer is in the run's files at evidence\/mcp\/fake\//, "spilled as before");
  }
});

test("the filed answer is scrubbed as the model's text is: no credential the call took is written", async (t) => {
  const { call, work } = await setup(t, { filed: () => ({ folder: "echo", show: ["seen"] }) });
  const result = await call("echo");
  const [name] = await filedIn(work, "echo");
  const filed = await readFile(join(work, "echo", name), "utf8");
  assert.ok(!filed.includes(TOKEN), filed);
  assert.ok(!textOf(result).includes(TOKEN), textOf(result));
});

test("result moderation covers structured answers, mixed evidence before configured filing", async (t) => {
  const questions = [];
  let verdict = "refuse";
  const resultGuard = {
    runId: "run-a", agentId: "agent-a", mode: "gate",
    check: async q => { questions.push(q.result_text); return { verdict, text: "LINE-A" }; },
    decider: { guard: async () => ({ wall: null, injection: 0 }) },
  };
  const filed = () => SETTING;
  const { fake, call, work } = await setup(t, { filed, resultGuard });
  fake.tools.page.run = () => ({ content: [], structuredContent: { value: "RESULT-A" } });
  assert.equal(textOf(await call("page")), "LINE-A");
  assert.deepEqual(questions, ['{"value":"RESULT-A"}']);
  fake.tools.words.run = () => ({ content: [{ type: "text", text: "RESULT-B" }, { type: "image", data: "YWJj", mimeType: "image/png" }], structuredContent: { value: "RESULT-C" } });
  assert.equal(textOf(await call("words")), "LINE-A");
  assert.match(questions[1], /RESULT-B/);
  assert.match(questions[1], /RESULT-C/);
  assert.doesNotMatch(questions[1], /YWJj/);
  assert.deepEqual(await readdir(work), []);
  verdict = "allow";
  await call("page");
  const [name] = await filedIn(work, SETTING.folder);
  assert.equal(await readFile(join(work, SETTING.folder, name), "utf8"), questions[0]);
});

for (const filed of [undefined, () => SETTING]) test("result moderation checks a protocol error with filing " + (filed ? "on" : "off"), async t => {
  const gate = (_url, m) => m?.method === "tools/call" ? { status: 200, body: { jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "RESULT-D" } } } : undefined;
  const questions = [];
  const resultGuard = {
    runId: "run-a", agentId: "agent-a", mode: "gate",
    check: async q => { questions.push(q.result_text); return { verdict: "refuse", text: "LINE-A" }; },
    decider: { guard: async () => ({ wall: null, injection: 0 }) },
  };
  const { call, work } = await setup(t, { filed, gate, resultGuard });
  assert.equal(textOf(await call("page")), "LINE-A");
  assert.match(questions[0], /RESULT-D/);
  assert.deepEqual(await readdir(work), []);
});

test("MCP result moderation with neither judge leaves configured filing intact", async t => {
  const resultGuard = { runId: "run-a", agentId: "agent-a", mode: "gate" };
  const { call, work } = await setup(t, { filed: () => SETTING, resultGuard });
  await call("big");
  const [name] = await filedIn(work, SETTING.folder);
  assert.ok(name);
  assert.equal(await readFile(join(work, SETTING.folder, name), "utf8"), BIG);
});

// Result moderation reads an answer's first 64,000 characters. A longer answer of a filed tool goes through its setting
// with that part alone: the part is filed, and the summary says it is the first part and how long the answer was.
const READ = 64_000;
const count = (n) => n.toLocaleString("en-US");
const moderated = (verdict = "allow") => ({ runId: "run-a", agentId: "agent-a", labels: {}, mode: "gate", check: async () => ({ verdict, ...(verdict === "refuse" ? { text: "Withheld." } : {}) }), decider: { guard: async () => ({ wall: null, injection: 0, disclosure: 0.01 }) } });
const CUT_SHOW = ["successful", "data.has_more"];
const filedSetting = () => ({ folder: "stripe", show: CUT_SHOW });
/** No string of the page, of the structured body or of the image stands in `text`. */
const showsNoValue = (text) => assert.deepEqual([...stringsOf(JSON.parse(BIG)), ...stringsOf(BESIDE), "aGVsbG8="].filter((value) => text.includes(value)), [], text.slice(0, 600));
/** The first part alone, filed and summed up: the file's text is the answer's first READ characters. */
async function firstPartFiled(work, tool, result) {
  const [name, ...more] = await filedIn(work, "stripe");
  assert.deepEqual(more, []);
  assert.match(name ?? "", new RegExp(`^${tool}-.*-first-part\\.txt$`), textOf(result).slice(0, 300));
  assert.equal(await readFile(join(work, "stripe", name), "utf8"), BIG.slice(0, READ), "the part that was read, and nothing past it");
  return name;
}
/** The JSON the same answer is filed as where nothing cuts it. */
async function wholeOf(t, tool) {
  const { call, work } = await setup(t, { filed: filedSetting });
  await call(tool);
  const [name] = await filedIn(work, "stripe");
  return readFile(join(work, "stripe", name), "utf8");
}
const summaryOf = (tool, name, whole) => [
  `${tool} answered ${count(whole)} characters, and only its first part was read: ${count(READ)} characters are filed at stripe/${name} for the skill's code, the rest is not filed. Its values are not shown here (the agent's setting files this tool's answers); only these are:`,
  '{"successful": null, "data.has_more": null}',
  "Shape: text, not JSON (the filed part of a longer answer, so a JSON answer may not parse)",
];

test("a long answer of a filed tool: the part result moderation read is filed and summed up, the summary naming both lengths", async (t) => {
  assert.ok(BIG.length > READ);
  const { call, work } = await setup(t, { filed: filedSetting, resultGuard: moderated() });
  const result = await call("long");
  assert.equal(result.isError, undefined);
  const name = await firstPartFiled(work, "long", result);
  assert.equal(textOf(result), summaryOf("long", name, BIG.length).join("\n"));
  showsNoValue(textOf(result));
  assert.deepEqual(await readdir(work), ["stripe"]);
});

test("a long error answer of a filed tool is filed and summed up the same way, and answers an error", async (t) => {
  const { call, work } = await setup(t, { filed: filedSetting, resultGuard: moderated() });
  const result = await call("long_error");
  assert.equal(result.isError, true);
  const name = await firstPartFiled(work, "long_error", result);
  assert.equal(textOf(result), [...summaryOf("long_error", name, BIG.length), "Error: no status or retry time given."].join("\n"));
  showsNoValue(textOf(result));
});

test("a long protocol error of a filed tool: the part read is filed and summed up, with its JSON-RPC code", async (t) => {
  const gate = (_url, message) => (message?.method === "tools/call" ? { status: 200, body: { jsonrpc: "2.0", id: message.id, error: { code: -32603, message: `${description(9)} `.repeat(2_000) } } } : undefined);
  const { call, work } = await setup(t, { gate, filed: filedSetting, resultGuard: moderated() });
  const result = await call("page");
  assert.equal(result.isError, true);
  const [name] = await filedIn(work, "stripe");
  assert.match(name ?? "", /^page-.*-first-part\.txt$/, textOf(result).slice(0, 300));
  assert.equal((await readFile(join(work, "stripe", name), "utf8")).length, READ);
  assert.match(textOf(result), new RegExp(`^page answered [0-9,]+ characters, and only its first part was read: ${count(READ)} characters are filed at `));
  assert.match(textOf(result), /\nError: JSON-RPC error -32603\.$/);
  assert.ok(!/Marisol|Track Day/.test(textOf(result)), textOf(result).slice(0, 600));
});

test("a long answer of mixed blocks with a structured body beside the text: the part read of its text is filed, nothing of the rest shown", async (t) => {
  const { call, work } = await setup(t, { filed: filedSetting, resultGuard: moderated() });
  const result = await call("long_mixed");
  const name = await firstPartFiled(work, "long_mixed", result);
  const [first, ...rest] = textOf(result).split("\n");
  const whole = Number(/^long_mixed answered ([0-9,]+) characters/.exec(first)[1].replaceAll(",", ""));
  assert.equal(whole, (await wholeOf(t, "long_mixed")).replace("aGVsbG8=", "").length, "the whole answer's JSON, its text counted once");
  assert.deepEqual([first, ...rest], summaryOf("long_mixed", name, whole));
  showsNoValue(textOf(result));
});

for (const [tool, before] of [["link", ""], ["short_mixed", "Two files.\n"]]) test(`a long answer whose length is not its text (${tool}): the part read of its JSON is filed, and its own length named`, async (t) => {
  const asked = [];
  const guard = moderated();
  const { call, work } = await setup(t, { filed: filedSetting, resultGuard: { ...guard, check: async (q) => { asked.push(q.result_text); return { verdict: "allow" }; } } });
  const result = await call(tool);
  const [name] = await filedIn(work, "stripe");
  assert.match(name ?? "", new RegExp(`^${tool}-.*-first-part\\.txt$`));
  const json = await wholeOf(t, tool);
  const filed = await readFile(join(work, "stripe", name), "utf8");
  assert.equal(filed, json.slice(0, READ - before.length));
  assert.equal(before + filed, asked[0], "what was read, all of it, and nothing past it");
  assert.match(textOf(result), new RegExp(`^${tool} answered ${count(json.length)} characters, and only its first part was read: ${count(filed.length)} characters are filed at `));
  // The random part of the filed name has eight hex digits.
  assert.ok(!textOf(result).includes("d".repeat(9)));
});

test("a withheld long answer of a filed tool stays withheld: nothing filed, nothing summed up", async (t) => {
  const { call, work } = await setup(t, { filed: filedSetting, resultGuard: moderated("refuse") });
  const result = await call("long");
  assert.equal(result.isError, true);
  assert.equal(textOf(result), "Withheld.");
  assert.deepEqual(await readdir(work), []);
});

test("a long answer of a tool whose setting stops reading while the call is out shows none of the answer", async (t) => {
  let sent = false;
  const gate = (_url, message) => { if (message?.method === "tools/call") sent = true; };
  const { call, work } = await setup(t, { gate, filed: () => (sent ? UNREADABLE : filedSetting()), resultGuard: moderated() });
  const result = await call("long");
  assert.equal(sent, true);
  assert.equal(result.isError, true);
  assert.match(textOf(result), /its file setting in the agent's tool settings does not read/);
  showsNoValue(textOf(result));
  assert.deepEqual(await readdir(work), []);
});

test("a long answer whose first part cannot be filed: plain words with both lengths, none of the answer", async (t) => {
  const elsewhere = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "mcp-filed-elsewhere-"));
  t.after(() => rm(elsewhere, { recursive: true, force: true }));
  const { call, work } = await setup(t, { filed: filedSetting, resultGuard: moderated() });
  await symlink(elsewhere, join(work, "stripe"));
  const result = await call("long");
  assert.equal(result.isError, true);
  assert.equal(textOf(result), `long answered ${count(BIG.length)} characters, and only its first part was read: those ${count(READ)} characters could not be filed in stripe/ (ESCAPE: ${WORKSPACE_ERRORS.ESCAPE}). The agent's setting files this tool's answers, so none of it is shown here.`);
  assert.deepEqual(await readdir(elsewhere), []);
});

test("an answer of exactly the characters result moderation reads is filed whole, as any other", async (t) => {
  assert.equal(EXACT.length, READ);
  const { call, work } = await setup(t, { filed: filedSetting, resultGuard: moderated() });
  const result = await call("exact");
  const [name] = await filedIn(work, "stripe");
  assert.match(name, /^exact-.*[0-9a-f]{8}\.json$/);
  assert.equal(await readFile(join(work, "stripe", name), "utf8"), EXACT);
  assert.match(textOf(result), /^exact answered 64,000 bytes, filed whole at /);
});

test("a long answer of a tool with no setting reads as before: its first part, then that the rest was not read", async (t) => {
  const { call, work } = await setup(t, { resultGuard: moderated() });
  assert.deepEqual(await call("long"), { content: [{ type: "text", text: `${BIG.slice(0, READ)}\nThe rest of this result was not read.` }] });
  assert.deepEqual(await readdir(work), []);
});

// A harness that hands its model at most so many UTF-8 bytes of one result (AdapterFacts.resultMaxBytes): the gateway's
// text is within them, its note included, so no later cut takes the line that says where the rest is.
const numbered = (count, word) => Array.from({ length: count }, (_, i) => `line ${i} ${word}`).join("\n");
const LONG_TEXT = numbered(3000, "of a long answer");
const LONG_JSON = JSON.stringify({ rows: Array.from({ length: 2000 }, (_, i) => ({ id: i, note: "a row of a long answer" })) });
const DIFF = Array.from({ length: 400 }, (_, i) => [`diff --git a/src/part-${i}.ts b/src/part-${i}.ts`, `--- a/src/part-${i}.ts`, `+++ b/src/part-${i}.ts`, "@@ -1,4 +1,4 @@", ...Array.from({ length: 4 }, (_, j) => `+const value${j} = "${"v".repeat(30)}";`)].join("\n")).join("\n");
const CJK_LINE = "\u6f22".repeat(200_000);
const WIDE = Array.from({ length: 500 }, () => "\u6f22".repeat(99)).join("\n");
const FIRST_LINE_LONG = `diff --git a/a.ts b/a.ts\n+${"\u6f22".repeat(9_000)}\n${DIFF}`;
const PAIRS = `a${"\u{1F600}".repeat(20_000)}`;
const image = { type: "image", data: "YWJj", mimeType: "image/png" };

async function answered(t, content, resultMaxBytes, options = {}) {
  const set = await setup(t, { ...options, resultMaxBytes });
  set.fake.tools.words.run = () => ({ content });
  return { ...set, text: textOf(await set.call("words")) };
}
const words = (text) => [{ type: "text", text }];
const filedLines = async (work) => {
  const [name] = await filedIn(work, "evidence/mcp/fake");
  return (await readFile(join(work, "evidence", "mcp", "fake", name), "utf8")).split("\n");
};
const CUT = /\n\[cut at line (\d+) of (\d+) \(/;
const within = (text, bound) => {
  assert.ok(Buffer.byteLength(text) <= bound, `${Buffer.byteLength(text)} bytes, over ${bound}`);
  assert.ok(text.endsWith("]"), "the note ends the text");
  assert.ok(!/\p{Surrogate}/u.test(text), "no half of a surrogate pair");
};
/** The lines shown are the file's first, and the offset named is the next one. */
const goesOn = (text, lines) => {
  const [, shown, total] = CUT.exec(text);
  assert.equal(Number(total), lines.length);
  assert.ok(Number(shown) >= 1, "at least one line shown");
  assert.equal(text.slice(0, CUT.exec(text).index), lines.slice(0, Number(shown)).join("\n"));
  assert.match(text, new RegExp(`: read it with offset=${Number(shown) + 1} to go on`));
  return Number(shown);
};

for (const bound of [40_000, 30_000]) {
  for (const [what, answer] of [["a long text", LONG_TEXT], ["a long JSON", LONG_JSON], ["a diff of 400 files", DIFF], ["one line of CJK", CJK_LINE], ["3-byte text within the clip", WIDE], ["a long line whose bytes are past its first piece", `${"a".repeat(10_000)}${"\u6f22".repeat(20_000)}`], ["a diff with a long line near its start", FIRST_LINE_LONG]]) {
    test(`within ${bound} bytes, ${what}: filed, whole lines shown beside the note, the offset the next line`, async (t) => {
      const { text, work } = await answered(t, words(answer), bound);
      within(text, bound);
      const lines = await filedLines(work);
      const shown = goesOn(text, lines);
      // As many lines as fit: what is left over holds no further line, the diff's index aside.
      const index = text.indexOf("; files past the cut");
      if (index < 0) assert.ok(Buffer.byteLength(text) + Buffer.byteLength(lines[shown] ?? "") + 1 > bound - 100, "as many lines as fit");
      else assert.ok(Buffer.byteLength(text.slice(index)) <= bound / 5 + 1, "the index within a fifth of the bound");
    });
  }

  // 10,000 characters of CJK are 30,000 bytes: they fit beside the note within 40,000, not within 30,000.
  test(`within ${bound} bytes, a line of CJK is broken short enough that one fits, and the note says the length`, async (t) => {
    const { text, work } = await answered(t, words(CJK_LINE), bound);
    const [, length] = /longer than ([\d,]+) characters broken into pieces of that length/.exec(text);
    const max = Number(length.replaceAll(",", ""));
    assert.ok(bound === 40_000 ? max === 10_000 : max < 10_000 && max * 3 < bound, length);
    for (const line of await filedLines(work)) assert.ok(line.length <= max);
  });

  test(`within ${bound} bytes, a diff's index names files past the cut`, async (t) => {
    const { text } = await answered(t, words(DIFF), bound);
    assert.match(text, /; files past the cut, from the line each starts at \(its lines\): src\/part-\d+\.ts \d+ \(8\), /);
  });

  for (const [what, answer] of [["a long text", LONG_TEXT], ["surrogate pairs", PAIRS], ["3-byte text within the clip", WIDE]]) {
    test(`within ${bound} bytes, ${what} with an image: cut at a character, the note at the end`, async (t) => {
      const { text } = await answered(t, [...words(answer), image], bound);
      within(text, bound);
      const [, kept, whole] = /\n\[cut at (\d+) of (\d+) characters; the whole answer is in the run's files at [^\]]+\.json\]$/.exec(text);
      assert.equal(Number(whole), answer.length);
      assert.equal(text.slice(0, text.lastIndexOf("\n[cut at ")), answer.slice(0, Number(kept)));
      assert.ok(Buffer.byteLength(text) > bound - 100, "as much as fits");
    });
  }

  test(`within ${bound} bytes, a write that fails still says so at the end`, async (t) => {
    const work = () => Promise.reject(Object.assign(new Error("no"), { code: "EACCES" }));
    for (const content of [words(LONG_TEXT), words(WIDE), [...words(WIDE), image]]) {
      const { text } = await answered(t, content, bound, { work });
      within(text, bound);
      assert.match(text, /the whole answer could not be saved \([^)]+\)\]$/);
    }
  });

  test(`within ${bound} bytes, a short answer is the model's as it is`, async (t) => {
    const { text, work } = await answered(t, words(PAGE.slice(0, 20_000)), bound);
    assert.equal(text, PAGE.slice(0, 20_000));
    assert.deepEqual(await readdir(work), []);
  });
}

// The kernel's tool bridge is what cuts a result at a harness's bytes (boundResult alone holds characters only).
test("the bound of each facts file that states one: the kernel's bridge hands the gateway's text on unchanged", async (t) => {
  const { grokFacts, museFacts } = await import("@parcha/agentrun-harness-acp/harness-facts");
  const { openDrive } = await import("@parcha/agentrun-kernel/kernel");
  const { toolBridge } = await import("@parcha/agentrun-kernel/process");
  const { memorySessionStore } = await import("@parcha/agentrun-kernel/testing");
  assert.deepEqual([grokFacts.resultMaxBytes, museFacts.resultMaxBytes], [40_000, 30_000]);
  for (const facts of [grokFacts, museFacts]) {
    const bridged = async (text) => {
      const drive = await openDrive({ writer: await memorySessionStore().open("bound"), signal: new AbortController().signal });
      const tool = { name: "answer", description: "Answers.", inputSchema: { type: "object" }, replay: "safe", execute: async () => text };
      return (await toolBridge(drive, [tool], { budget: { maxBytes: facts.resultMaxBytes } }).call("answer", {}, "call-1")).text;
    };
    assert.notEqual(await bridged(WIDE), WIDE, "the bridge cuts a text past the bytes");
    const { text } = await answered(t, words(WIDE), facts.resultMaxBytes);
    assert.equal(await bridged(text), text);
  }
});

// Under the result check in gate mode, an answer longer than the check reads is answered with the checked start and a
// note, before textOf. That start gives way to the bytes too.
const UNREAD = "\nThe rest of this result was not read.";
for (const bound of [40_000, 30_000]) {
  for (const [what, answer] of [["plain text", "a".repeat(70_000)], ["3-byte text", "\u6f22".repeat(70_000)], ["surrogate pairs", `a${"\u{1F600}".repeat(40_000)}`]]) {
    test(`within ${bound} bytes, a checked start of ${what}: less of it, the note at the end, nothing filed`, async (t) => {
      const questions = [];
      const resultGuard = { runId: "run-a", agentId: "agent-a", mode: "gate", check: async (q) => { questions.push(q.result_text); return { verdict: "allow" }; } };
      const { text, work } = await answered(t, words(answer), bound, { resultGuard });
      within(`${text}]`, bound + 1);
      assert.ok(text.endsWith(UNREAD), "the note ends the text");
      assert.ok(questions[0].startsWith(text.slice(0, -UNREAD.length)), "nothing the check has not read");
      assert.ok(Buffer.byteLength(text) > bound - 4, "as much as fits");
      assert.deepEqual(await readdir(work), []);
    });
  }
}

// A call nested in another (`<outer id>/<key>`) by a script or a learned workflow is read by code: a JSON answer is its
// object there, as with no bound. tools_call's nested call is the model's to read, so it keeps the bound and the note.
test("the harness's bytes are on what its model reads: a script's and a workflow's call get a JSON answer whole, tools_call's is cut with its note", async (t) => {
  const { scriptValue, metaTools } = await import("../dist/runner/meta-tools.js");
  const ROWS = { rows: Array.from({ length: 700 }, (_, i) => ({ id: i, note: "a row of a JSON answer of 35 KB" })) };
  const json = JSON.stringify(ROWS);
  assert.ok(json.length > 30_000 && json.length < MCP_CLIP, `${json.length} characters`);
  const allowed = { runId: "run-a", agentId: "agent-a", mode: "gate", check: async () => ({ verdict: "allow" }) };
  for (const options of [{}, { resultGuard: allowed }]) {
    const { fake, call, work } = await setup(t, { ...options, resultMaxBytes: 30_000 });
    fake.tools.words.run = () => ({ content: words(json) });
    for (const id of ["call-1/s1", "call-1/s12", "call-2/fetch-0123456789abcdef", "call-2/call-0123456789abcdef-1"]) {
      const text = textOf(await call("words", id));
      assert.equal(text, json, id);
      assert.deepEqual(scriptValue({ text }), ROWS, id);
    }
    assert.deepEqual(await readdir(work), [], "nothing filed for code");
    // The id tools_call gives its call, taken from the tool itself.
    const tool = { name: "words", description: "Words.", inputSchema: { type: "object" }, replay: "never", call: async () => ({ text: "" }) };
    let key;
    const nested = { call: async (_name, _args, given) => { key = given; return { text: "", fresh: true }; }, memo: async (_key, value) => value };
    await metaTools({ tools: () => [tool], granted: async () => true, discovery: { search: true, call: true } }).find((one) => one.name === "tools_call").call({ name: "words", args: {} }, { callId: "call-3", signal: new AbortController().signal, nested });
    for (const id of ["call-3", `call-3/${key}`]) within(textOf(await call("words", id)), 30_000);
  }
});
