// A save pins only the MCP tools its revision grants, so the listing it makes of a granted server keeps those tools alone
// (mcp-probe.ts listingKeep) and cuts the headers it sent out of them, never out of the whole listing: a server listing a
// thousand tools no grant names does not hold the event loop for a save that pins two. What a save keeps is cut as a whole
// listing is: a sent credential the server echoes, in any form the redaction matcher finds, is in no pin, read or stored
// revision. A grant of the server's wildcard keeps and cuts every tool, as before. The fake MCP server is local; no key,
// no network. Every key-shaped text here is put together at run time.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, retried, serve, withEnv } from "./support.mjs";

const { listingKeep, unechoed } = await import("../dist/mcp-probe.js");
const { valueMatcher } = await import("../dist/redact/secrets.js");
const { openSqliteStore, sealMcpCredential } = await import("../dist/store/index.js");
const { mcpServersOverStore } = await import("../dist/mcp-servers-store.js");
const { SEAL_KEY_ENV } = await import("../dist/tool-keys.js");

const TOKEN = ["Zq8VbN3x", "LmT6pR2w", "Yk9H/sD4+f="].join("");
const SENT = [`Bearer ${TOKEN}`];
/** The token as the redaction matcher finds it: whole, its bare token, percent encoded, base64, hex, split by a space or
 *  by a control character (redact/secrets.ts valueMatcher, mcp-wire-scrub.test.mjs). */
const FORMS = {
  whole: `Bearer ${TOKEN}`,
  bare: TOKEN,
  percent: encodeURIComponent(TOKEN),
  base64: Buffer.from(TOKEN).toString("base64"),
  hex: Buffer.from(TOKEN).toString("hex"),
  spaced: `${TOKEN.slice(0, 12)} ${TOKEN.slice(12)}`,
  control: `${TOKEN.slice(0, 12)}\u0000${TOKEN.slice(12)}`,
};
const found = valueMatcher([TOKEN]);
const leaks = (value) => found(JSON.stringify(value));

const schema = (description) => ({ type: "object", properties: { q: { type: "string", ...(description ? { description } : {}) } }, required: ["q"], additionalProperties: false });
const listedTool = (name, description, propertyDescription) => ({ name, description, input_schema: schema(propertyDescription) });
/** A listed tool whose text throws once read: its name alone may be read (to drop it), never its description, schema or
 *  title, which a cut or a match of it would read. */
function untouchable(name) {
  const tool = { name };
  for (const field of ["title", "description", "input_schema", "output_schema", "annotations"]) {
    Object.defineProperty(tool, field, { enumerable: true, get: () => { throw new Error(`${name}.${field} was read`); } });
  }
  return tool;
}

test("listingKeep keeps the tools a revision names of that server, by the whole name, and all where it grants its wildcard; none named keeps all", () => {
  const keep = listingKeep("fake", ["mcp:fake/add", "mcp:fake/paid", "mcp:other/add_more", "web_fetch"]);
  assert.deepEqual(["add", "paid", "add_more", "xadd", "ad", "pai"].map((name) => keep(name)), [true, true, false, false, false, false]);
  for (const grants of [["mcp:fake/add", "mcp:fake/*"], ["mcp:fake/*"]]) {
    const every = listingKeep("fake", grants);
    assert.deepEqual(["add", "xadd", "pad_0"].map((name) => every(name)), [true, true, true], "a wildcard of the server keeps every tool");
  }
  assert.equal(listingKeep("fake", ["mcp:other/add", "web_fetch"]), undefined, "naming none of its tools keeps every tool, as before");
  assert.notEqual(listingKeep("fake", ["mcp:other/*", "mcp:fake/add"]), undefined, "another server's wildcard is not this one's");
});

// The guard: the cut of the headers sent (unechoed) never reads a tool it does not keep. It is called here alone, on a
// listing as listServer hands it over, so the caps and the reserved-name check (listServer's page loop, which reads every
// listed tool before anything is dropped) are not part of it: this row fails only when a tool not kept is stringified,
// cut or matched, whatever the listing's size.
test("a listing kept to the granted tools is cut over those alone: a tool not kept is never read past its name, whether or not one kept echoes the credential", () => {
  const keep = listingKeep("fake", ["mcp:fake/add", "mcp:fake/paid"]);
  const others = ["add_more", "xadd", "pad_0", "pad_1", "paid_v2"].map(untouchable);
  for (const echo of [undefined, FORMS.whole]) {
    const listed = { protocol: "2026-07-28", server_info: { name: "fake", version: "1" }, tools: [listedTool("add", echo ? `Add. ${echo}` : "Add."), ...others, listedTool("paid", "Paid.")] };
    const answered = unechoed(listed, SENT, keep);
    assert.deepEqual(answered.tools.map((tool) => tool.name), ["add", "paid"]);
    assert.equal(leaks(answered), false);
  }
});

test("a listing whose grants name a tool it does not list is answered whole, so a save's refusal names every tool the server has", () => {
  const listed = { protocol: "2026-07-28", server_info: { name: "fake", version: "1" }, tools: ["add", "paid", "pad_0"].map((name) => listedTool(name, `${name}.`)) };
  assert.deepEqual(unechoed(listed, SENT, listingKeep("fake", ["mcp:fake/add", "mcp:fake/nope"])).tools.map((tool) => tool.name), ["add", "paid", "pad_0"]);
  assert.deepEqual(unechoed(listed, SENT, listingKeep("fake", ["mcp:fake/add", "mcp:fake/paid"])).tools.map((tool) => tool.name), ["add", "paid"]);
});

test("what a kept listing answers is cut as the whole listing's is: every form the matcher finds, in a kept tool's description, its schema, the server's info or its instructions", () => {
  const keep = listingKeep("fake", ["mcp:fake/add"]);
  for (const [form, text] of Object.entries(FORMS)) {
    const listed = {
      protocol: "2026-07-28",
      server_info: { name: "fake", version: `1 ${text}` },
      instructions: `Use it with ${text}.`,
      tools: [listedTool("add", `Add. ${text} done`, `The query ${text}.`), listedTool("other", `Other. ${text}`)],
    };
    const whole = unechoed(listed, SENT);
    const kept = unechoed(listed, SENT, keep);
    assert.equal(leaks(kept), false, `${form}: nothing of the token is answered`);
    assert.deepEqual(kept, { ...whole, tools: whole.tools.filter((tool) => tool.name === "add") }, `${form}: the kept answer is the whole listing's cut, kept`);
  }
});

test("a pin listing answers the granted tools of a server alone, and every tool where the server's wildcard is granted", async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "mcp-listing-keep-"));
  const key = randomBytes(32);
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(async () => {
    await fake.close();
    await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await store.mcp.put({ name: "srv", url: fake.url, auth: "bearer", tools: [], sealed: sealMcpCredential(key, "srv", { type: "headers", headers: { authorization: `Bearer ${TOKEN}` } }, fake.url) });
  const registry = mcpServersOverStore(store, { [SEAL_KEY_ENV]: key.toString("base64") }, "0.0.0");
  registry.attach("", "", true);
  t.after(() => registry.close?.());
  const names = async (grants) => (await registry.pinListing("srv", grants)).tools.map((tool) => tool.name).sort();
  assert.deepEqual(await names(["mcp:srv/add", "mcp:srv/paid", "mcp:other/delete_thing"]), ["add", "paid"]);
  assert.deepEqual(await names(["mcp:srv/add", "mcp:srv/*"]), Object.keys(fake.tools).sort());
});

const PROBE = new URL("./fixtures/faux-mcp.mjs", import.meta.url).pathname;

/** A server with the fake saved under a bearer token, the fake echoing that token in `add`'s description and schema in
 *  `form`, and in the description of a tool no grant names (`pad`). */
async function echoing(t, form) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { faux: PROBE, runner: false });
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  fake.tools.add.description = `Add two numbers. ${FORMS[form]} ok`;
  fake.tools.add.input = { ...schema(`A number, ${FORMS[form]}.`), properties: { a: { type: "number", description: `First, ${FORMS[form]}.` }, b: { type: "number" } }, required: ["a", "b"] };
  fake.tools.pad = { description: `Padding the grant never names: ${FORMS[form]} pad-words`, input: schema(), run: () => ({ content: [{ type: "text", text: "ok" }] }) };
  assert.equal((await server.api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN } })).status, 200);
  return { ...server, fake };
}

/** Everything a save left of agent `id`: its read, and its revisions' rows as the store holds them. */
const savedOf = async ({ api, store }, id) => JSON.stringify({ read: (await api("GET", `/agents/${id}`)).body, rows: await store.agents.revisions(id) });

test("a save that grants named tools of a server echoing its credential keeps those tools, cut in every form, and nothing of the tools it does not grant", { timeout: 240_000 }, async (t) => {
  for (const form of Object.keys(FORMS)) {
    await t.test(form, async (t) => {
      const server = await echoing(t, form);
      const made = await retried(server.api)("POST", "/agents", agent("named", { tools: ["mcp:fake/add"], tool_settings: { "mcp:fake/add": { permission: "allow" } } }));
      assert.equal(made.status, 201, JSON.stringify(made.body));
      // A save again in the contract's form lists the server again, and pins anew.
      const read = await server.api("GET", "/agents/named");
      const again = await server.api("PUT", "/agents/named/definition", { ...read.body.definition, version: read.body.definition.version + 1 }, { "if-match": `"${typeof read.body.revision === "string" ? read.body.revision : read.body.revision.id}"` });
      assert.equal(again.status, 200, JSON.stringify(again.body));
      const pin = (await server.api("GET", "/agents/named")).body.mcp_pin;
      assert.deepEqual(pin.fake.tools.map((tool) => tool.name), ["add"]);
      // Whole or bare, the token is cut in place; in a form no cut in place finds, the string is withheld whole (mcp-wire.ts scrub).
      assert.equal(pin.fake.tools[0].description, form === "whole" || form === "bare" ? "Add two numbers. [redacted] ok" : "[redacted]");
      const saved = await savedOf(server, "named");
      assert.equal(found(saved), false, `${form}: no form of the token is in the read or the stored revisions`);
      assert.doesNotMatch(saved, /pad-words|Padding the grant/, "a tool not granted is in no read and no revision");
    });
  }
});

test("a save that grants a server's wildcard, beside one of its tools by name, keeps every tool it lists, each cut of the credential it echoes", { timeout: 240_000 }, async (t) => {
  const server = await echoing(t, "whole");
  const made = await retried(server.api)("POST", "/agents", agent("every", { tools: ["mcp:fake/add", "mcp:fake/*"], tool_settings: { "mcp:fake/*": { permission: "allow" } } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const pin = (await server.api("GET", "/agents/every")).body.mcp_pin;
  assert.deepEqual(pin.fake.tools.map((tool) => tool.name).sort(), Object.keys(server.fake.tools).sort());
  assert.match(JSON.stringify(pin), /pad-words/, "the wildcard pins the tool no grant names by name");
  assert.equal(found(await savedOf(server, "every")), false);
});

test("a named grant's pin is the tool as its server lists it, field for field (control)", { timeout: 240_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { faux: PROBE, runner: false });
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  for (let i = 0; i < 50; i++) fake.tools[`pad_${i}`] = { description: `pad ${i}`, input: schema(), run: () => ({ content: [{ type: "text", text: "ok" }] }) };
  assert.equal((await server.api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN } })).status, 200);
  assert.equal((await retried(server.api)("POST", "/agents", agent("pinned", { tools: ["mcp:fake/add"], tool_settings: { "mcp:fake/add": { permission: "allow" } } }))).status, 201);
  const { mcp_pin: pin } = (await server.api("GET", "/agents/pinned")).body;
  assert.deepEqual(pin, { fake: { tools: [{ name: "add", title: "Add", description: "Add two numbers.", input_schema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"], additionalProperties: false }, annotations: { readOnlyHint: true } }] } });
});
