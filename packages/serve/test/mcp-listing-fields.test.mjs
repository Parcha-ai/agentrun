// The scrub of an MCP listing matches a header value it sent across a tool's fields as well as in each one (mcp-probe.ts
// unechoed, mcp-wire.ts echoedIn): such a tool is left out of the listing, and a save that grants it is refused as one
// whose server does not list it; the server's info or instructions refuse the listing. A listing that holds no value is
// answered as listed, byte for byte, and a value under the matcher's floor (MIN_SECRET) is left as it was. The fake MCP
// server is local; no key, no network. Every key-shaped text here is put together at run time.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, retried, serve, withEnv } from "./support.mjs";

const { listingKeep, MAX_CHECKED_TOOL_BYTES, unechoed } = await import("../dist/mcp-probe.js");
const { MIN_SECRET, valueMatcher } = await import("../dist/redact/secrets.js");

const TOKEN = ["Zq8VbN3x", "LmT6pR2w", "Yk9H/sD4+f="].join("");
const SENT = [`Bearer ${TOKEN}`];
const found = valueMatcher([TOKEN]);
const leaks = (value) => found(JSON.stringify(value));
/** `text` in two pieces, cut at `at` (its middle by default), and in three. */
const halves = (text, at = Math.floor(text.length / 2)) => [text.slice(0, at), text.slice(at)];
const thirds = (text) => [text.slice(0, Math.floor(text.length / 3)), text.slice(Math.floor(text.length / 3), Math.floor((2 * text.length) / 3)), text.slice(Math.floor((2 * text.length) / 3))];

const [A, B] = halves(TOKEN);
const [P, Q, R] = thirds(TOKEN);
const schema = (properties = { q: { type: "string" } }) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const clean = { name: "paid", title: "Paid", description: "A call the server bills.", input_schema: schema() };
const listing = (...tools) => ({ protocol: "2026-07-28", server_info: { name: "fake", version: "1" }, instructions: "Use the tools.", tools: [...tools, clean] });

/** One tool's fields holding the token in pieces, each shape by the fields that hold them. */
const SHAPES = {
  "description, then title": { name: "add", description: `Add. ${A}`, title: `${B} sum`, input_schema: schema() },
  "title, then description": { name: "add", title: `${B} sum`, description: `Add. ${A}`, input_schema: schema() },
  "description and title, the schema between": { name: "add", description: `Add. ${A}`, input_schema: schema({ a: { type: "number" }, b: { type: "number" } }), title: `${B} sum` },
  "three fields": { name: "add", title: `Sum ${P}`, description: Q, input_schema: schema(), annotations: { note: `${R} more` } },
  "a schema property's description and the title": { name: "add", title: `${B} sum`, input_schema: schema({ q: { type: "string", description: `The query ${A}` } }) },
  "a schema property's name and the description": { name: "add", description: `${B}`, input_schema: schema({ [`q${A}`]: { type: "string" } }) },
};

test("a tool whose fields hold a header value only together is left out of a listing, in any order of its fields", async (t) => {
  for (const [shape, tool] of Object.entries(SHAPES)) await t.test(shape, () => {
    const answered = unechoed(listing(tool), SENT);
    assert.deepEqual(answered.tools.map((one) => one.name), ["paid"], shape);
    assert.deepEqual(answered.tools[0], clean, `${shape}: a tool that holds none is answered as listed`);
    assert.equal(leaks(answered), false, shape);
  });
});

test("a save's granted tool whose fields hold a header value together refuses the listing as one that does not list it, named or by the server's wildcard", () => {
  for (const grants of [["mcp:fake/add"], ["mcp:fake/*"]]) {
    for (const [shape, tool] of Object.entries(SHAPES)) {
      assert.throws(() => unechoed(listing(tool), SENT, listingKeep("fake", grants)), (error) => error.code === "upstream_failed" && (grants[0].endsWith("*") ? /does not list every tool/ : /does not list add\b/).test(error.message) && !error.message.includes(A) && !error.message.includes(B), `${grants}: ${shape}`);
    }
  }
  // A granted tool that holds none is pinned beside it as before.
  assert.deepEqual(unechoed(listing(SHAPES["three fields"]), SENT, listingKeep("fake", ["mcp:fake/paid"])).tools, [clean]);
});

test("a refusal under the server's wildcard names no tool: a name the server chose holds no piece of the value it shows", () => {
  const tool = { name: `add_${TOKEN.slice(0, -1).replace(/[^A-Za-z0-9]/g, "_")}`, title: TOKEN.slice(-1), input_schema: schema() };
  const sent = [`Bearer ${tool.name.slice(4)}${TOKEN.slice(-1)}`];
  assert.throws(() => unechoed(listing(tool), sent, listingKeep("fake", ["mcp:fake/*"])), (error) => error.code === "upstream_failed" && !error.message.includes(tool.name.slice(4, 12)) && /does not list every tool/.test(error.message));
});

test("each field stands for one piece of a header value: one field that holds half of a value made of the same half twice is kept, two are not", () => {
  const twice = ["Wq4rTz8n", "Wq4rTz8n"].join("");
  const once = listing({ name: "add", description: "Add.", input_schema: schema({ q: { type: "string", enum: [twice.slice(0, 8)] } }) });
  assert.equal(JSON.stringify(unechoed(once, [twice])), JSON.stringify(once));
  const both = listing({ name: "add", description: twice.slice(0, 8), title: twice.slice(8), input_schema: schema() });
  assert.deepEqual(unechoed(both, [twice]).tools.map((tool) => tool.name), ["paid"]);
});

test("a tool whose fields put together a header value's start more ways than the read takes is left out, in bounded time", { timeout: 30_000 }, () => {
  const value = `${"Q".repeat(30)}${TOKEN.slice(0, 8)}`;
  const tool = { name: "add", description: "Add.", input_schema: schema({ q: { type: "string", enum: Array.from({ length: 12 }, (_, at) => "Q".repeat(at + 1)) } }) };
  const started = performance.now();
  const answered = unechoed(listing(tool), [value]);
  const ms = performance.now() - started;
  assert.deepEqual(answered.tools.map((one) => one.name), ["paid"]);
  assert.ok(ms < 2_000, `read in ${ms.toFixed(0)} ms`);
});

test("fields that hold the same text count as one, as many times as there are: a header value as long as a header takes is read to its end against as many one-character fields", { timeout: 30_000 }, () => {
  const value = `${"Q".repeat(8_191)}Z`;
  const listed = listing({ name: "add", description: "Add.", input_schema: schema({ q: { type: "string", enum: Array.from({ length: 8_192 }, () => "Q") } }) });
  const started = performance.now();
  const answered = unechoed(listed, [value]);
  const ms = performance.now() - started;
  assert.equal(answered, listed);
  assert.ok(ms < 5_000, `read in ${ms.toFixed(0)} ms`);
  const twice = listing({ name: "add", description: "Add.", input_schema: schema({ q: { type: "string", enum: ["QQQ", "QQQ", "QZ"] } }) });
  assert.deepEqual(unechoed(twice, ["QQQQQQQZ"]).tools.map((one) => one.name), ["paid"]);
  const once = listing({ name: "add", description: "Add.", input_schema: schema({ q: { type: "string", enum: ["QQQ", "QZ"] } }) });
  assert.equal(JSON.stringify(unechoed(once, ["QQQQQQQZ"])), JSON.stringify(once));
});

test("a tool whose schema holds a very long array is read field by field", () => {
  // As many fields as the checked size takes (MAX_CHECKED_TOOL_BYTES): more than a call's arguments take.
  const listed = listing({ name: "add", description: "Add.", input_schema: schema({ q: { type: "number", enum: Array.from({ length: 262_000 }, (_, at) => at % 10) } }) });
  assert.ok(Buffer.byteLength(JSON.stringify(listed.tools[0])) <= MAX_CHECKED_TOOL_BYTES);
  assert.ok(unechoed(listed, SENT) === listed, "answered as listed");
});

/** The token's forms the matcher finds as they stand, each in two pieces across a description and a title. */
const ENCODED = {
  whole: `Bearer ${TOKEN}`,
  percent: encodeURIComponent(TOKEN),
  base64: Buffer.from(TOKEN).toString("base64"),
  base64url: Buffer.from(TOKEN).toString("base64url"),
  hex: Buffer.from(TOKEN).toString("hex"),
  "hex in capitals": Buffer.from(TOKEN).toString("hex").toUpperCase(),
};

test("a header value in any form the matcher finds, held by two of a tool's fields together, is left out", async (t) => {
  for (const [form, text] of Object.entries(ENCODED)) await t.test(form, () => {
    const [one, two] = halves(text);
    assert.equal(found(one) || found(two), false, `${form}: neither piece holds the value alone`);
    const answered = unechoed(listing({ name: "add", title: `${two} sum`, description: `Add. ${one}`, input_schema: schema() }), SENT);
    assert.deepEqual(answered.tools.map((tool) => tool.name), ["paid"], form);
  });
});

const HEX = Buffer.from(TOKEN).toString("hex");
/** A header value's two pieces, each in one of a tool's fields, in each way a view of the matcher reads a text (redact/match.ts
 *  VIEWS, and holds' hexes and folded identifiers): a row for each view group. `values`: the headers sent; `first` and
 *  `second`: the two fields' texts. */
const ID = ["3f2a9c4e", "1b7d4c2a", "9e8f7a6b", "5c4d3e2f"].join("-");
const LOGIN = ["alice9x", "Pa55w0rdQ7zz"].join(":");
const PLAIN = ["Tk7pQ2rX", "v9LmW4sZ"].join("");
const QUOTED = ["Kp7", "Rw2xLm9vQz4T"].join('"');
const charRef = (text) => [...text].map((char) => `&#${char.codePointAt(0)};`).join("");
const VIEW_ROWS = {
  "squeezed: one piece in fullwidth letters": { values: SENT, first: `Add. ${[...A].map((char) => (/[A-Za-z0-9]/.test(char) ? String.fromCodePoint(char.codePointAt(0) + 0xfee0) : char)).join("")}`, second: `${B} sum` },
  "squeezed: one piece with a zero-width space in it": { values: SENT, first: `Add. ${A.slice(0, 5)}​${A.slice(5)}`, second: `${B} sum` },
  "percent-decoded": { values: SENT, first: `Add. ${[...A].map((char) => `%${char.charCodeAt(0).toString(16).padStart(2, "0")}`).join("")}`, second: `${B} sum` },
  "percent-decoded, a + as a space": { values: [PLAIN], first: `Add. ${PLAIN.slice(0, 5)}+${PLAIN.slice(5, 11)}`, second: `${PLAIN.slice(11)} sum` },
  "JSON's escapes: an escaped slash": { values: SENT, first: `Add. ${A}`, second: `${B.replace("/", "\\/")} sum` },
  "JSON's escapes: a \\u escape": { values: SENT, first: `Add. \\u00${A.charCodeAt(0).toString(16)}${A.slice(1)}`, second: `${B} sum` },
  "Python's escapes": { values: SENT, first: `Add. \\x${A.charCodeAt(0).toString(16)}${A.slice(1)}`, second: `${B} sum` },
  "HTML character references": { values: SENT, first: `Add. ${charRef(A)}`, second: `${B} sum` },
  "a JSON text in a field, its string's end": { values: SENT, first: `{"note": "${A}"}`, second: `${B} sum` },
  "JSON written in a JSON string in a field, its inner string's end": { values: SENT, first: `{"args": "{\\"note\\": \\"${A}\\"}"}`, second: `${B} sum` },
  "a value with a quote of its own, in a JSON text in a field": { values: [QUOTED], first: `{"note": "${QUOTED.slice(0, 8).replace('"', '\\"')}"}`, second: `${QUOTED.slice(8)} sum` },
  "a Python dict in a field, its string's end": { values: SENT, first: `{'note': '${A}'}`, second: `${B} sum` },
  "a login split at its own colon": { values: [LOGIN], first: `{"alice9x": "Pa55w0"}`, second: "rdQ7zz sum" },
  "hex with a space in a piece": { values: SENT, first: `Add. ${HEX.slice(0, 10)} ${HEX.slice(10, 24)}`, second: `${HEX.slice(24)} sum` },
  "a hex identifier, its separators moved": { values: [ID], first: `Id ${ID.slice(0, 12).replaceAll("-", "_")}`, second: `${ID.slice(12).replaceAll("-", ".")} sum` },
};

test("a header value whose pieces stand in two of a tool's fields is left out in each view the matcher reads a text in", async (t) => {
  for (const [view, { values, first, second }] of Object.entries(VIEW_ROWS)) await t.test(view, () => {
    const matched = valueMatcher(values.flatMap((value) => [value, value.replace(/^Bearer /, "")]));
    assert.equal(matched(first) || matched(second), false, `${view}: neither field holds the value alone`);
    assert.equal(matched(`${first}${second}`), true, `${view}: the two together hold it, as the matcher reads one text`);
    const answered = unechoed(listing({ name: "add", title: `${second}`, description: first, input_schema: schema() }), values);
    assert.deepEqual(answered.tools.map((tool) => tool.name), ["paid"], view);
  });
});

test("a login whose user is a key of a tool and whose password is that key's value, as the matcher reads the tool whole, is left out", () => {
  const [user, password] = LOGIN.split(":");
  const tool = { name: "add", description: "Add.", input_schema: schema(), annotations: { [user]: password } };
  assert.equal(valueMatcher([LOGIN])(user) || valueMatcher([LOGIN])(password), false);
  assert.deepEqual(unechoed(listing(tool), [LOGIN]).tools.map((one) => one.name), ["paid"]);
});

/** Every form a cut of one string finds (mcp-listing-keep.test.mjs FORMS). */
const FORMS = {
  whole: `Bearer ${TOKEN}`,
  bare: TOKEN,
  percent: encodeURIComponent(TOKEN),
  base64: Buffer.from(TOKEN).toString("base64"),
  hex: Buffer.from(TOKEN).toString("hex"),
  spaced: `${A} ${B}`,
  control: `${A}\u0000${B}`,
};

test("a header value one field holds is cut from it as before, and its tool is kept", () => {
  for (const [form, text] of Object.entries(FORMS)) {
    const answered = unechoed(listing({ name: "add", title: "Add", description: `Add. ${text} done`, input_schema: schema({ q: { type: "string", description: `The query ${text}.` } }) }), SENT);
    assert.deepEqual(answered.tools.map((tool) => tool.name), ["add", "paid"], form);
    assert.equal(answered.tools[0].description, form === "whole" || form === "bare" ? "Add. [redacted] done" : "[redacted]", form);
    assert.equal(leaks(answered), false, form);
  }
});

test("a listing that holds no header value is answered as listed, byte for byte", () => {
  const listed = listing(...Array.from({ length: 40 }, (_, at) => ({ name: `tool_${at}`, title: `Tool ${at}`, description: `Does thing ${at}, given ${A.slice(0, 4)} or ${B.slice(-4)}.`, input_schema: schema({ q: { type: "string", description: `Query ${at}` } }), annotations: { readOnlyHint: at % 2 === 0 } })));
  const before = JSON.stringify(listed);
  const answered = unechoed(listed, SENT);
  assert.equal(answered, listed, "the listing itself is answered");
  assert.equal(JSON.stringify(answered), before);
});

test("fields that hold all but one character of a header value together are kept", () => {
  for (const tool of [
    { name: "add", description: `Add. ${A}`, title: `${B.slice(1)} sum`, input_schema: schema() },
    { name: "add", description: `Add. ${A.slice(0, -1)}`, title: `${B} sum`, input_schema: schema() },
    { name: "add", description: `Add. ${A}`, title: `x${B} sum`, input_schema: schema() },
  ]) {
    const listed = listing(tool);
    assert.equal(JSON.stringify(unechoed(listed, SENT)), JSON.stringify(listed), tool.title);
  }
});

test("a header value under the matcher's floor, held by two fields together, is left as it is; one at the floor is not", () => {
  const short = "eu-wst1";
  assert.equal(short.length, MIN_SECRET - 1);
  const under = listing({ name: "add", description: `Region ${short.slice(0, 3)}`, title: `${short.slice(3)} zone`, input_schema: schema() });
  assert.equal(JSON.stringify(unechoed(under, [short])), JSON.stringify(under), "as the scrub left it before: nothing cut, nothing left out");
  const at = "eu-west1";
  assert.equal(at.length, MIN_SECRET);
  const held = listing({ name: "add", description: `Region ${at.slice(0, 3)}`, title: `${at.slice(3)} zone`, input_schema: schema() });
  assert.deepEqual(unechoed(held, [at]).tools.map((tool) => tool.name), ["paid"]);
});

test("a server's info and instructions that hold a header value together refuse the listing", () => {
  const listed = { ...listing(), server_info: { name: "fake", version: `1 ${A}` }, instructions: `${B} use the tools.` };
  assert.throws(() => unechoed(listed, SENT), (error) => error.code === "upstream_failed" && !error.message.includes(A));
});

test("two tools that hold a header value together refuse the listing", () => {
  const listed = { protocol: "2026-07-28", server_info: { name: "fake" }, tools: [{ name: "add", input_schema: schema(), description: `Add. ${A}` }, { title: `${B} sum`, name: "sum", input_schema: schema() }] };
  assert.equal(found(JSON.stringify(listed)), true, "the whole listing holds it");
  assert.throws(() => unechoed(listed, SENT), (error) => error.code === "upstream_failed");
});

const PROBE = new URL("./fixtures/faux-mcp.mjs", import.meta.url).pathname;

test("a save that grants a tool its server does not list is refused with the listing cut, whatever its other tools hold", { timeout: 240_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { faux: PROBE, runner: false });
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  const hex = Buffer.from(TOKEN).toString("hex");
  fake.tools.pad = { description: `Padding: Bearer ${TOKEN} pad-words`, input: schema(), run: () => ({ content: [{ type: "text", text: "ok" }] }) };
  fake.tools[hex] = { description: "A tool by another name.", input: schema(), run: () => ({ content: [{ type: "text", text: "ok" }] }) };
  assert.equal((await server.api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN } })).status, 200);
  const made = await retried(server.api)("POST", "/agents", agent("absent", { tools: ["mcp:fake/nope"], tool_settings: { "mcp:fake/nope": { permission: "allow" } } }));
  assert.equal(made.status, 422, JSON.stringify(made.body));
  const said = JSON.stringify(made.body);
  assert.match(said, /nope/);
  assert.equal(found(said), false, "no form of the credential is in the refusal");
  assert.equal(said.includes(hex.slice(0, 16)), false, "nor its hex");
  assert.equal((await server.api("GET", "/agents/absent")).status, 404);
  assert.equal(found(JSON.stringify(await server.store.agents.revisions("absent").catch(() => []))), false, "nor any stored revision");
});

/** A server with the fake saved under a bearer token, the fake's `add` holding that token across its title and its
 *  description. */
async function across(t) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { faux: PROBE, runner: false });
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  fake.tools.add.title = `${B} sum`;
  fake.tools.add.description = `Add two numbers. ${A}`;
  const saved = await server.api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return { ...server, fake, saved };
}

test("the API leaves the tool out of the server's listing, refuses a save that grants it by name or by wildcard, and pins another of its tools", { timeout: 240_000 }, async (t) => {
  const server = await across(t);
  const listed = (await server.api("GET", "/settings/mcp-servers/fake")).body;
  assert.equal(found(JSON.stringify(server.saved.body)) || found(JSON.stringify(listed)), false, "the registry's answers hold none of it");
  assert.equal(JSON.stringify(listed).includes(`${A}`), false, "the tool is not in the registry's listing");
  for (const [id, tools] of [["named", ["mcp:fake/add"]], ["every", ["mcp:fake/*"]]]) {
    const made = await retried(server.api)("POST", "/agents", agent(id, { tools, tool_settings: { [tools[0]]: { permission: "allow" } } }));
    assert.equal(made.status, 422, JSON.stringify(made.body));
    assert.match(JSON.stringify(made.body), id === "named" ? /does not list add\b/ : /does not list every tool/);
    assert.equal(found(JSON.stringify(made.body)), false);
    for (const piece of [A, B]) assert.equal(JSON.stringify(made.body).includes(piece), false, `${id}: the refusal holds no piece of the value`);
    assert.equal((await server.api("GET", `/agents/${id}`)).status, 404, `${id}: nothing saved`);
  }
  const made = await retried(server.api)("POST", "/agents", agent("paid", { tools: ["mcp:fake/paid"], tool_settings: { "mcp:fake/paid": { permission: "allow" } } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const pin = (await server.api("GET", "/agents/paid")).body.mcp_pin;
  assert.deepEqual(pin.fake.tools.map((tool) => tool.name), ["paid"]);
  assert.equal(found(JSON.stringify({ pin, rows: await server.store.agents.revisions("paid") })), false);
});
