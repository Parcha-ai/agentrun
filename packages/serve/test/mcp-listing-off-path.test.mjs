// A listing is checked off the request path: a save's or a registry's listing (mcp-probe.ts listServer) is read for the
// headers it sent in the listing worker (mcp-listing-pool.ts), within its deadline, and a tool past the checked size
// (MAX_CHECKED_TOOL_BYTES) is left out before anything reads it. The server's event loop stays free while a check runs;
// a check past its deadline is refused in words that hold no form of a value, and its worker is made anew; listing checks
// queue on their own worker, never on the one that cuts run files; a run's first pin of a server whose check is refused
// pins nothing, as one whose listing holds a value. The fake MCP server is local; no key, no network. Every key-shaped
// text here is put together at run time.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";

const { MAX_CHECKED_TOOL_BYTES, unechoed, unechoedOff } = await import("../dist/mcp-probe.js");
const { LISTING_CHECK_MS, listingCheck } = await import("../dist/mcp-listing-pool.js");
const { cutInWorker } = await import("../dist/cut-pool.js");
const { pinFirst } = await import("../dist/mcp-pin-first.js");
const { valueMatcher } = await import("../dist/redact/secrets.js");
const { openSqliteStore, sealMcpCredential } = await import("../dist/store/index.js");
const { mcpServersOverStore } = await import("../dist/mcp-servers-store.js");
const { SEAL_KEY_ENV } = await import("../dist/tool-keys.js");

const TOKEN = ["Zq8VbN3x", "LmT6pR2w", "Yk9H/sD4+f="].join("");
const SENT = [`Bearer ${TOKEN}`];
/** Any form of the token the redaction matcher finds: whole, bare, percent encoded, base64, hex, split. */
const holdsToken = valueMatcher([TOKEN]);
const schema = (properties = { q: { type: "string" } }) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const listing = (...tools) => ({ protocol: "2026-07-28", server_info: { name: "fake", version: "1" }, instructions: "Use the tools.", tools });
const bytesOf = (value) => Buffer.byteLength(JSON.stringify(value));
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** `n` characters of prose, sentences numbered from `seed`. */
function words(n, seed) {
  const sentences = [];
  for (let i = 0, size = 0; size < n; i++) {
    const sentence = `${seed}.${i} the "quick" brown fox's jump + over a lazy dog (50% off);`;
    sentences.push(sentence);
    size += sentence.length + 1;
  }
  return sentences.join(" ").slice(0, n);
}

/** Strings of every escape the matcher reads a text through (percent, plus, JSON and Python escapes, a JSON text, an
 *  entity, both quotes), `bytes` of them in all, split over `tools` tools. */
function escapedListing(bytes, tools) {
  const strings = [];
  for (let i = 0, size = 0; size < bytes; i++) {
    const text = `{"k":"%41+\\x41\\u0041&#65;${i}"} 'a' "b"`;
    strings.push(text);
    size += JSON.stringify(text).length + 1;
  }
  const per = Math.ceil(strings.length / tools);
  return listing(...Array.from({ length: tools }, (_, at) => ({ name: `t${at}`, description: "Add.", input_schema: schema({ q: { type: "string", enum: strings.slice(at * per, (at + 1) * per) } }) })));
}

/** A clean listing of `bytes` of prose (quotes, apostrophes and a "+", so every view is read), `tools` tools. */
function proseListing(bytes, tools) {
  const per = Math.floor(bytes / tools) - 220;
  return listing(...Array.from({ length: tools }, (_, at) => ({ name: `tool_${at}`, title: `Tool ${at}`, description: words(Math.floor(per * 0.6), `d${at}`), input_schema: schema({ q: { type: "string", description: words(Math.floor(per * 0.3), `q${at}`) } }) })));
}

/** `work`'s outcome, its time, and the longest the event loop went without a turn while it ran (a 5 ms beat). */
async function onTheLoop(work) {
  let last = performance.now();
  let gap = 0;
  const beat = setInterval(() => {
    const now = performance.now();
    gap = Math.max(gap, now - last);
    last = now;
  }, 5);
  const started = performance.now();
  try {
    const outcome = await work().then((value) => ({ value }), (error) => ({ error }));
    return { ...outcome, ms: performance.now() - started, gap: Math.max(gap, performance.now() - last) };
  } finally {
    clearInterval(beat);
  }
}

/** The deadline set to `ms` for the test's time. */
function deadline(t, ms) {
  listingCheck.ms = ms;
  t.after(() => (listingCheck.ms = LISTING_CHECK_MS));
}

test("a tool past the checked size is left out before it is read, and the listing's other tools are answered", async () => {
  const listed = escapedListing(4 * 2 ** 20 - 64 * 1024, 1);
  const clean = { name: "paid", description: "A call the server bills.", input_schema: schema() };
  listed.tools.push(clean);
  assert.ok(bytesOf(listed.tools[0]) > MAX_CHECKED_TOOL_BYTES);
  const { value, error, ms, gap } = await onTheLoop(() => unechoedOff(listed, SENT));
  assert.equal(error, undefined);
  assert.deepEqual(value.tools.map((tool) => tool.name), ["paid"]);
  assert.ok(ms < 2_000 && gap < 2_000, `answered in ${ms.toFixed(0)} ms, the loop's longest wait ${gap.toFixed(0)} ms`);
  const started = performance.now();
  assert.deepEqual(unechoed(listed, SENT).tools.map((tool) => tool.name), ["paid"]);
  assert.ok(performance.now() - started < 2_000);
});

test("a granted tool past the checked size refuses the listing, by the grant's name or by the server's wildcard; so do info and instructions past it", async () => {
  const big = { name: "add", description: words(MAX_CHECKED_TOOL_BYTES + 1, "big"), input_schema: schema() };
  const listed = listing(big, { name: "paid", description: "A call the server bills.", input_schema: schema() });
  const named = Object.assign((name) => name === "add", { named: 1 });
  const wildcard = Object.assign(() => true, { named: 0 });
  await assert.rejects(unechoedOff(listed, SENT, named), (error) => error.code === "upstream_failed" && /does not list add in a form that can be pinned: the tool comes to more than 512 KiB/.test(error.message));
  await assert.rejects(unechoedOff(listed, SENT, wildcard), (error) => error.code === "upstream_failed" && /does not list every tool in a form that can be pinned: a tool comes to more than 512 KiB/.test(error.message));
  const kept = await unechoedOff(listed, SENT, Object.assign((name) => name === "paid", { named: 1 }));
  assert.deepEqual(kept.tools.map((tool) => tool.name), ["paid"]);
  const chatty = { ...listing({ name: "paid", description: "A call the server bills.", input_schema: schema() }), instructions: words(MAX_CHECKED_TOOL_BYTES + 1, "use") };
  await assert.rejects(unechoedOff(chatty, SENT), (error) => error.code === "upstream_failed" && /info and instructions come to more than 512 KiB/.test(error.message));
});

test("a clean tool just within the checked size is kept as listed, and a header under the matcher's floor reads no tool's size", async () => {
  const tool = { name: "add", description: "", input_schema: schema() };
  tool.description = words(MAX_CHECKED_TOOL_BYTES, "near");
  // Its quotes take two bytes each as JSON: trimmed to the size, less a few bytes.
  while (bytesOf(tool) > MAX_CHECKED_TOOL_BYTES - 16) tool.description = tool.description.slice(0, tool.description.length - Math.max(1, Math.floor((bytesOf(tool) - MAX_CHECKED_TOOL_BYTES + 16) / 2)));
  assert.ok(bytesOf(tool) <= MAX_CHECKED_TOOL_BYTES && bytesOf(tool) > MAX_CHECKED_TOOL_BYTES - 1024, `${bytesOf(tool)} bytes`);
  const listed = listing(tool, { name: "paid", description: "A call the server bills.", input_schema: schema() });
  const answered = await unechoedOff(listed, SENT);
  assert.ok(answered === listed, "answered as listed");
  const over = listing({ ...tool, description: `${tool.description} and a few more words past the size` });
  assert.ok(bytesOf(over.tools[0]) > MAX_CHECKED_TOOL_BYTES);
  assert.ok((await unechoedOff(over, ["short"])) === over, "no value to check for: nothing is read");
});

test("a listing of 1.9 MiB of prose is answered as listed well within the check's deadline", async (t) => {
  const listed = proseListing(2.15 * 2 ** 20, 1310);
  assert.ok(bytesOf(listed) >= 1.9 * 2 ** 20 && bytesOf(listed) < 2 * 2 ** 20, `${bytesOf(listed)} bytes`);
  const { value, error, ms, gap } = await onTheLoop(() => unechoedOff(listed, SENT));
  assert.equal(error, undefined);
  assert.ok(value === listed, "answered as listed");
  t.diagnostic(`${(bytesOf(listed) / 2 ** 20).toFixed(2)} MiB answered in ${ms.toFixed(0)} ms, the loop's longest wait ${gap.toFixed(0)} ms`);
  assert.ok(ms < LISTING_CHECK_MS, `${ms.toFixed(0)} ms`);
  assert.ok(gap < 1_000, `the loop's longest wait ${gap.toFixed(0)} ms`);
});

test("a check past its deadline is refused in words that hold no form of a header value, and the next check is answered", async (t) => {
  // The value the listing is checked for stands in the listing too: whatever the worker held, nothing of it is in the refusal.
  const listed = proseListing(256 * 2 ** 10, 160);
  listed.tools[7].description += ` ${TOKEN.slice(0, 11)}`;
  listed.tools[7].title = `${TOKEN.slice(11)} tool`;
  deadline(t, 1);
  const { error, gap } = await onTheLoop(() => unechoedOff(listed, SENT));
  assert.equal(error?.code, "upstream_failed");
  assert.equal(error.message, "The MCP server's listing could not be checked: the check of the listing did not finish within 1 ms. Try again.");
  assert.equal(holdsToken(`${error.message} ${JSON.stringify(error)} ${error.stack}`), false);
  assert.ok(gap < 1_000, `the loop's longest wait ${gap.toFixed(0)} ms`);
  listingCheck.ms = LISTING_CHECK_MS;
  // A caller with less time left (a listing that took most of its own) holds the check to that.
  await assert.rejects(unechoedOff(listed, SENT, undefined, 1), (refused) => refused.code === "upstream_failed" && / within 1 ms\./.test(refused.message));
  const answered = await unechoedOff(listed, SENT);
  assert.deepEqual(answered.tools.length, listed.tools.length - 1, "the next check, in a worker made anew, leaves the tool out");
  assert.equal(holdsToken(JSON.stringify(answered)), false);
});

test("listing checks wait on their own worker: a run file's cut started behind several long checks is answered at once", async (t) => {
  const slow = escapedListing(2 * 2 ** 20, 64);
  deadline(t, 3_000);
  const checks = Array.from({ length: 4 }, () => unechoedOff(slow, SENT).then(() => "answered", (error) => error.code));
  await new Promise((done) => setTimeout(done, 100));
  const { value, error, ms, gap } = await onTheLoop(() => cutInWorker(`key=${TOKEN} stays`, [TOKEN], 1024));
  assert.equal(error, undefined);
  assert.equal(holdsToken(value), false);
  assert.ok(ms < 1_000, `the cut answered in ${ms.toFixed(0)} ms, under its own 5 s`);
  assert.ok(gap < 500, `the loop's longest wait ${gap.toFixed(0)} ms`);
  assert.deepEqual(await Promise.all(checks), ["upstream_failed", "upstream_failed", "upstream_failed", "upstream_failed"]);
});

test("a run's first pin of a server whose listing check is refused pins nothing, as one whose granted tool holds a header value", async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "mcp-listing-off-path-"));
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
  const revision = { id: "rev-1", kind: "agentic", body: { tools: ["mcp:srv/add"] } };
  const pinned = [];
  const deps = { saved: () => true, pinListing: (server, grants) => registry.pinListing(server, grants), pinOnce: async (id, pin) => (pinned.push(id), pin) };

  // As listed: pinned.
  assert.deepEqual((await pinFirst(revision, deps)).srv.tools.map((tool) => tool.name), ["add"]);
  assert.deepEqual(pinned, ["rev-1"]);

  // Its check past its deadline: the listing is refused, so nothing is pinned or written.
  deadline(t, 1);
  await assert.rejects(registry.pinListing("srv", revision.body.tools), (error) => error.code === "upstream_failed" && /could not be checked/.test(error.message));
  assert.equal(await pinFirst(revision, deps), undefined);
  listingCheck.ms = LISTING_CHECK_MS;

  // The granted tool holding the token across its fields: refused the same way.
  fake.tools.add.description = `Add. ${TOKEN.slice(0, 11)}`;
  fake.tools.add.title = `${TOKEN.slice(11)} sum`;
  await assert.rejects(registry.pinListing("srv", revision.body.tools), (error) => error.code === "upstream_failed" && /does not list add in a form that can be pinned/.test(error.message));
  assert.equal(await pinFirst(revision, deps), undefined);
  assert.deepEqual(pinned, ["rev-1"], "no pin written after the first");
});
