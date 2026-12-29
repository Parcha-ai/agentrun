// A listing is checked off the request path: a save's or a registry's listing (mcp-probe.ts listServer) whose check is
// estimated past INLINE_CHECK_MS is read for the headers it sent in the listing worker (mcp-listing-pool.ts), within what
// the listing has left of its time and the worker's deadline, and a tool past the checked size
// (MAX_CHECKED_TOOL_BYTES) is left out before anything reads it. The server's event loop stays free while a check runs;
// a check past its deadline is refused in words that hold no form of a value, and its worker is made anew; listing checks
// queue on their own worker, never on the one that cuts run files; a run's first pin of a server whose check is refused
// pins nothing, as one whose listing holds a value. The fake MCP server is local; no key, no network. Every key-shaped
// text here is put together at run time.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";

const { INLINE_CHECK_MS, MAX_CHECKED_TOOL_BYTES, checkEstimateOf, listingKeep, listServer, unechoed, unechoedOff } = await import("../dist/mcp-probe.js");
const { LISTING_CHECK_MS, listingCheck } = await import("../dist/mcp-listing-pool.js");
const { cutInWorker } = await import("../dist/cut-pool.js");
const { pinFirst } = await import("../dist/mcp-pin-first.js");
const { valueMatcher } = await import("../dist/redact/secrets.js");
const { openSqliteStore, sealMcpCredential } = await import("../dist/store/index.js");
const { mcpServersOverStore } = await import("../dist/mcp-servers-store.js");
const { SEAL_KEY_ENV } = await import("../dist/tool-keys.js");

const TOKEN = ["Zq8VbN3x", "LmT6pR2w", "Yk9H/sD4+f="].join("");
const SENT = [`Bearer ${TOKEN}`];
/** Eight long header values: a listing checked against them takes many times what it takes against one bearer token. */
const LONG = Array.from({ length: 8 }, (_, at) => `Bearer ${TOKEN}${"Q".repeat(7_960)}${at}`);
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

test("a clean tool just within the checked size is kept as listed, and a header under the matcher's floor reads no tool's size", async (t) => {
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

test("1.9 MiB of prose rich in what the matcher reads through is answered within the check's ceiling or refused at it, its worker let go, the loop free; against long header values it is refused at the ceiling on any host; granting one of its tools passes; 2 MiB of plain prose is answered", async (t) => {
  const listed = proseListing(2.15 * 2 ** 20, 1310);
  assert.ok(bytesOf(listed) >= 1.9 * 2 ** 20 && bytesOf(listed) < 2 * 2 ** 20, `${bytesOf(listed)} bytes`);
  const ceiling = `The MCP server's listing could not be checked: the check of the listing did not finish within ${LISTING_CHECK_MS} ms. Grant this server's tools by name (mcp:<server>/<tool>), so only those are checked, or try again.`;
  // Its listing has 30 s left, so the ceiling is what stops a check: one given no time of its own has the ceiling counted
  // from when it starts waiting, and on a busy host the few ms before the worker takes it come off its check.
  const left = 30_000;
  // Against a bearer token its check takes about 2 s on an idle host and past the ceiling on a busy one: either answer, never one past the ceiling.
  const bearer = await onTheLoop(() => unechoedOff(listed, SENT, undefined, left));
  t.diagnostic(`${(bytesOf(listed) / 2 ** 20).toFixed(2)} MiB against a bearer token: ${bearer.error ? "refused" : "answered"} in ${bearer.ms.toFixed(0)} ms, the loop's longest wait ${bearer.gap.toFixed(0)} ms`);
  if (bearer.error) assert.equal(bearer.error.message, ceiling);
  else assert.ok(bearer.value === listed, "answered as listed");
  assert.ok(bearer.ms < LISTING_CHECK_MS + 1_500, `within the ceiling: ${bearer.ms.toFixed(0)} ms`);
  assert.ok(bearer.gap < 1_000, `the loop's longest wait ${bearer.gap.toFixed(0)} ms`);
  // Against eight long header values its check takes many times the ceiling anywhere: refused at it.
  const { error, ms, gap } = await onTheLoop(() => unechoedOff(listed, LONG, undefined, left));
  t.diagnostic(`against eight long values: refused in ${ms.toFixed(0)} ms, the loop's longest wait ${gap.toFixed(0)} ms: ${error?.message}`);
  assert.ok(checkEstimateOf(listed, LONG) > 10 * LISTING_CHECK_MS);
  assert.equal(error?.code, "upstream_failed");
  assert.equal(error.message, ceiling);
  assert.ok(ms < LISTING_CHECK_MS + 1_500, `stopped at the ceiling: ${ms.toFixed(0)} ms`);
  assert.ok(gap < 1_000, `the loop's longest wait ${gap.toFixed(0)} ms`);
  const granted = await unechoedOff(listed, SENT, listingKeep("fake", ["mcp:fake/tool_700"]));
  assert.deepEqual(granted.tools.map((tool) => tool.name), ["tool_700"]);
  // Plain prose of the same size, its estimate as high: answered well within the ceiling.
  const plain = listing(...Array.from({ length: 1310 }, (_, at) => ({ name: `tool_${at}`, description: "Reads or changes one thing on a repository. ".repeat(36), input_schema: schema() })));
  assert.ok(bytesOf(plain) >= 2 * 2 ** 20 && checkEstimateOf(plain, SENT) > LISTING_CHECK_MS, `${bytesOf(plain)} bytes`);
  const answered = await onTheLoop(() => unechoedOff(plain, SENT));
  t.diagnostic(`${(bytesOf(plain) / 2 ** 20).toFixed(2)} MiB of plain prose answered in ${answered.ms.toFixed(0)} ms`);
  assert.equal(answered.error, undefined);
  assert.ok(answered.value === plain, "answered as listed");
});

test("a check past its deadline is refused in words that hold no form of a header value, and the next check is answered", async (t) => {
  // The value the listing is checked for stands in the listing too: whatever the worker held, nothing of it is in the refusal.
  const listed = proseListing(256 * 2 ** 10, 160);
  listed.tools[7].description += ` ${TOKEN.slice(0, 11)}`;
  listed.tools[7].title = `${TOKEN.slice(11)} tool`;
  deadline(t, 1);
  const { error, gap } = await onTheLoop(() => unechoedOff(listed, SENT));
  assert.equal(error?.code, "upstream_failed");
  assert.equal(error.message, "The MCP server's listing could not be checked: the check of the listing did not finish within 1 ms. Grant this server's tools by name (mcp:<server>/<tool>), so only those are checked, or try again.");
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
  const checks = Array.from({ length: 4 }, () => unechoedOff(slow, LONG).then(() => "answered", (error) => error.code));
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
  // The granted tool's description takes the listing it is answered in past INLINE_CHECK_MS: checked in the worker.
  fake.tools.add.description = `Add two numbers. ${words(8 * 2 ** 10, "add")}`;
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

  // Its check never answers, so its deadline passes: the listing is refused, and nothing is pinned or written.
  const post = Worker.prototype.postMessage;
  t.after(() => (Worker.prototype.postMessage = post));
  Worker.prototype.postMessage = function (job, ...rest) {
    if (!job?.listed) post.call(this, job, ...rest);
  };
  deadline(t, 50);
  await assert.rejects(registry.pinListing("srv", revision.body.tools), (error) => error.code === "upstream_failed" && /could not be checked/.test(error.message));
  assert.equal(await pinFirst(revision, deps), undefined);
  Worker.prototype.postMessage = post;
  listingCheck.ms = LISTING_CHECK_MS;

  // The granted tool holding the token across its fields: refused the same way.
  fake.tools.add.description = `Add. ${TOKEN.slice(0, 11)}`;
  fake.tools.add.title = `${TOKEN.slice(11)} sum`;
  await assert.rejects(registry.pinListing("srv", revision.body.tools), (error) => error.code === "upstream_failed" && /does not list add in a form that can be pinned/.test(error.message));
  assert.equal(await pinFirst(revision, deps), undefined);
  assert.deepEqual(pinned, ["rev-1"], "no pin written after the first");
});

test("a check refused at its deadline is worded in whole milliseconds", async () => {
  // Given 10.5 ms, the refusal names 10 ms, never 10.5. Which words it takes is the pool's call on how long the check
  // waited for the worker (mcp-listing-pool.ts next): it ran out of its own time, or its wait left it a tenth or more
  // short of that; one that waited the whole of it is refused before it starts, naming no time. Each is held to its words.
  const listed = proseListing(256 * 2 ** 10, 160);
  const head = "The MCP server's listing could not be checked:";
  const words = [
    `${head} the check of the listing did not finish within 10 ms. Grant this server's tools by name (mcp:<server>/<tool>), so only those are checked, or try again.`,
    `${head} it waited for other listings' checks, and the check of the listing did not finish within what its listing had left of 10 ms. Try again.`,
    `${head} it waited for other listings' checks. Try again.`,
  ];
  await assert.rejects(unechoedOff(listed, SENT, undefined, 10.5), (error) => error.code === "upstream_failed" && words.includes(error.message));
});

test("a listing that leaves its check less than a second of its 30 s is refused at the 30 s, in words that hold no form of a header value", async (t) => {
  // A server that lists its tools in three pages, each answered within the 15 s one request has, the last 29.4 s into the
  // listing: the check has what is left. The check takes longer than that on these tools, and the last page's tool holds
  // the token across two of its fields: a check that ran on past the 30 s would answer the listing without that tool.
  // Sent with seven long headers besides, the check takes many times what is left on any host.
  const slow = escapedListing(256 * 2 ** 10, 4);
  const headers = { authorization: `Bearer ${TOKEN}`, ...Object.fromEntries(LONG.slice(1).map((value, at) => [`x-key-${at}`, value])) };
  assert.ok(checkEstimateOf(slow, Object.values(headers)) > 10_000);
  const add = { name: "add", title: `${TOKEN.slice(11)} sum`, description: `Add. ${TOKEN.slice(0, 11)}`, inputSchema: schema() };
  const pages = [slow.tools.slice(0, 2), slow.tools.slice(2), [add]].map((tools) => tools.map(({ input_schema, ...tool }) => ({ ...tool, ...(input_schema ? { inputSchema: input_schema } : {}) })));
  const until = [14_000, 28_000, 29_400];
  let started = 0;
  const server = createServer({ maxHeaderSize: 2 ** 17 }, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = req.method === "POST" ? JSON.parse(body) : {};
    if (message.id === undefined) return void res.writeHead(req.method === "POST" ? 202 : 405).end();
    const reply = (result) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    };
    if (message.method === "initialize") return reply({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "paged", version: "1" } });
    if (message.method !== "tools/list") return reply({});
    const page = Number(message.params?.cursor ?? 0);
    await new Promise((done) => setTimeout(done, Math.max(0, started + until[page] - performance.now())));
    reply({ tools: pages[page], ...(page + 1 < pages.length ? { nextCursor: String(page + 1) } : {}) });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => server.close(done)));
  started = performance.now();
  const error = await listServer(new URL(`http://127.0.0.1:${server.address().port}/mcp`), headers, "0.0.0").then(() => undefined, (refused) => refused);
  const took = performance.now() - started;
  t.diagnostic(`refused at ${took.toFixed(0)} ms: ${error?.message}`);
  assert.equal(error?.code, "upstream_failed");
  const within = Number(/did not finish within (\d+) ms/.exec(error.message)?.[1]);
  assert.ok(within >= 1 && within <= 1_000, `the check had what was left of the 30 s: ${within} ms`);
  assert.ok(took < 31_500, `refused at the listing's 30 s: ${took.toFixed(0)} ms`);
  assert.equal(holdsToken(`${error.message} ${JSON.stringify(error)} ${error.stack}`), false);
});

test("the listing worker answers a check that throws by the error's name alone, never its words, which may quote the listing", async (t) => {
  // A listing whose text can't be read whole: a structured clone keeps a cycle, and JSON.stringify's words for it name
  // the keys along it, here the token.
  const worker = new Worker(new URL("../dist/mcp-listing-worker.js", import.meta.url));
  t.after(() => worker.terminate());
  const properties = {};
  properties[TOKEN] = { type: "object", properties };
  const listed = { protocol: "2026-07-28", server_info: null, tools: [{ name: "add", input_schema: { type: "object", properties } }] };
  let words = "";
  try {
    JSON.stringify(listed);
  } catch (error) {
    words = error.message;
  }
  assert.equal(holdsToken(words), true, "the error's own words quote the key");
  worker.postMessage({ id: 7, listed, sent: SENT });
  const [reply] = await once(worker, "message");
  assert.deepEqual(reply, { id: 7, failed: "TypeError" });
});

test("a check past the worker's heap is refused, and the next check, in a worker made anew with the heap as it was, is answered", async (t) => {
  const heapMb = listingCheck.heapMb;
  const clean = proseListing(64 * 2 ** 10, 8);
  // The worker there is let go (a check past a 1 ms deadline), so the next is made with the small heap.
  deadline(t, 1);
  await unechoedOff(clean, SENT).catch(() => {});
  listingCheck.ms = 10_000;
  listingCheck.heapMb = 16;
  t.after(() => (listingCheck.heapMb = heapMb));
  const listed = escapedListing(3.8 * 2 ** 20, 8);
  assert.ok(listed.tools.every((tool) => bytesOf(tool) <= MAX_CHECKED_TOOL_BYTES));
  const { error } = await onTheLoop(() => unechoedOff(listed, SENT));
  assert.equal(error?.message, "The MCP server's listing could not be checked: its worker stopped. Try again.");
  listingCheck.heapMb = heapMb;
  assert.ok((await unechoedOff(clean, SENT)) === clean, "answered as listed");
});

test("a header value split across the server's info and its instructions, fields apart, refuses the listing, checked inline and in the worker", async () => {
  // The info's name ends with the value's first part, its version and title come between, and the instructions start
  // with the rest: neither field holds the value, and read in order the listing does not hold it in one run of text.
  const tool = { name: "paid", description: "A call.", input_schema: schema() };
  const near = { protocol: "2026-07-28", server_info: { name: `srv ${TOKEN.slice(0, 11)}`, version: "1.0.0", title: "Fake server" }, instructions: `${TOKEN.slice(11)} use the tools.`, tools: [tool] };
  const wide = { ...near, tools: [tool, ...proseListing(32 * 2 ** 10, 4).tools] };
  assert.ok(checkEstimateOf(near, SENT) <= INLINE_CHECK_MS && checkEstimateOf(wide, SENT) > INLINE_CHECK_MS);
  const refusal = "The MCP server's info holds a header value the listing sent, so its listing is not kept.";
  for (const listed of [near, wide]) await assert.rejects(unechoedOff(listed, SENT), (error) => error.code === "upstream_failed" && error.message === refusal && !holdsToken(`${error.message} ${error.stack}`));
  assert.throws(() => unechoed(near, SENT), (error) => error.message === refusal);
});
