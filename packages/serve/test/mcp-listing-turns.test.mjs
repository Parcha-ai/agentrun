// The listing worker (mcp-listing-pool.ts) is shared by every workspace, and takes its checks in turns by workspace: a
// workspace's slow listings delay another workspace's save by at most the one check the worker holds, a listing small
// enough to check in milliseconds never waits for the worker at all, and a workspace with LISTING_CHECKS_PER_WORKSPACE
// checks waiting or running has one more refused at once. Listings are checked as listServer has them checked, with what
// the listing has left of its 30 s; no network. Every key-shaped text here is put together at run time.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";

const { INLINE_CHECK_BYTES, unechoedOff } = await import("../dist/mcp-probe.js");
const { LISTING_CHECK_MS, LISTING_CHECKS_PER_WORKSPACE, listingCheck } = await import("../dist/mcp-listing-pool.js");
const { inWorkspace } = await import("../dist/workspace-scope.js");
const { valueMatcher } = await import("../dist/redact/secrets.js");

const TOKEN = ["Zq8VbN3x", "LmT6pR2w", "Yk9H/sD4+f="].join("");
const SENT = [`Bearer ${TOKEN}`];
const holdsToken = valueMatcher([TOKEN]);
/** What a listing has left of its 30 s for its check, as listServer passes it, when it was listed at once. */
const LEFT = 30_000;
const schema = (properties = { q: { type: "string" } }) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const listing = (...tools) => ({ protocol: "2026-07-28", server_info: { name: "fake", version: "1" }, instructions: "Use the tools.", tools });
const bytesOf = (value) => Buffer.byteLength(JSON.stringify(value));

/** Strings of every escape the matcher reads a text through, `bytes` of them in all, split over `tools` tools: the
 *  slowest listing to check per byte. */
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

/** A clean listing of `tools` tools, each of about `bytes` of prose. */
function proseListing(bytes, tools) {
  const sentence = (seed, i) => `${seed}.${i} the "quick" brown fox's jump + over a lazy dog (50% off);`;
  const words = (n, seed) => Array.from({ length: Math.ceil(n / 60) }, (_, i) => sentence(seed, i)).join(" ").slice(0, n);
  return listing(...Array.from({ length: tools }, (_, at) => ({ name: `tool_${at}`, description: words(bytes, `d${at}`), input_schema: schema() })));
}

/** A whole MCP server's listing of the size the tests' fake server lists: 4 small tools. */
const small = listing(...["add", "echo", "paid", "slow"].map((name) => ({ name, title: name, description: `The ${name} tool.`, input_schema: schema({ a: { type: "number" }, b: { type: "number" } }) })));

const outcome = (work) => {
  const started = performance.now();
  return work().then(
    (value) => ({ ok: true, ms: performance.now() - started, value }),
    (error) => ({ ok: false, ms: performance.now() - started, code: error.code, message: error.message }),
  );
};

test("a slow listing does not delay another workspace's save: six slow checks of one workspace, and the saves of another started with them are answered", async (t) => {
  const slow = escapedListing(128 * 2 ** 10, 2);
  const wide = proseListing(6 * 2 ** 10, 4);
  assert.ok(bytesOf(small) <= INLINE_CHECK_BYTES, `${bytesOf(small)} bytes: checked on the caller's thread`);
  assert.ok(bytesOf(wide) > INLINE_CHECK_BYTES && bytesOf(slow) > INLINE_CHECK_BYTES, "checked in the worker");
  // One slow check alone, for its time here (the second, in a worker already made); the longest one check runs is set past
  // twice that, so a slow check is answered in its time, and six of them hold the worker well past it.
  assert.ok((await outcome(() => inWorkspace("ws-a", () => unechoedOff(slow, SENT, undefined, LEFT)))).ok);
  const alone = await outcome(() => inWorkspace("ws-a", () => unechoedOff(slow, SENT, undefined, LEFT)));
  assert.ok(alone.ok, alone.message);
  listingCheck.ms = Math.max(1_000, Math.round(2.5 * alone.ms));
  t.after(() => (listingCheck.ms = LISTING_CHECK_MS));
  t.diagnostic(`one slow check alone: ${alone.ms.toFixed(0)} ms; the longest one check runs: ${listingCheck.ms} ms`);

  const a = Array.from({ length: 6 }, () => outcome(() => inWorkspace("ws-a", () => unechoedOff(slow, SENT, undefined, LEFT))));
  const b = [small, wide].map((listed) => outcome(() => inWorkspace("ws-b", () => unechoedOff(listed, SENT, undefined, LEFT))));
  const [smallSave, wideSave] = await Promise.all(b);
  const slowSaves = await Promise.all(a);
  t.diagnostic(`ws-b: ${smallSave.ms.toFixed(0)} / ${wideSave.ms.toFixed(0)} ms; ws-a: ${slowSaves.map((one) => `${one.ok ? "ok" : one.code} ${one.ms.toFixed(0)}`).join(", ")} ms`);
  for (const save of [smallSave, wideSave]) {
    assert.ok(save.ok, `answered, not refused: ${save.message}`);
    assert.ok(save.value === (save === smallSave ? small : wide), "answered as listed");
  }
  assert.ok(smallSave.ms < 1_000, `the small listing, checked on the caller's thread, answered in ${smallSave.ms.toFixed(0)} ms`);
  assert.ok(wideSave.ms < listingCheck.ms + 1_000, `the other listing waited for one slow check at most: ${wideSave.ms.toFixed(0)} ms`);
  // Each slow check, in its turn, still had its own time: none was refused for its wait.
  assert.deepEqual(slowSaves.filter((one) => /waited/.test(one.message ?? "")), []);
});

test("a workspace with LISTING_CHECKS_PER_WORKSPACE checks waiting or running has one more refused at once, in words with no value; another workspace's is answered", async () => {
  const slow = escapedListing(16 * 2 ** 10, 2);
  assert.ok(bytesOf(slow) > INLINE_CHECK_BYTES);
  const held = Array.from({ length: LISTING_CHECKS_PER_WORKSPACE }, () => outcome(() => inWorkspace("ws-c", () => unechoedOff(slow, SENT, undefined, LEFT))));
  const one = await outcome(() => inWorkspace("ws-c", () => unechoedOff(slow, SENT, undefined, LEFT)));
  assert.equal(one.ok, false);
  assert.equal(one.code, "upstream_failed");
  assert.equal(one.message, `The MCP server's listing could not be checked: ${LISTING_CHECKS_PER_WORKSPACE} other listings are already waiting for theirs. Try again.`);
  assert.equal(holdsToken(one.message), false);
  assert.ok(one.ms < 500, `refused at once: ${one.ms.toFixed(0)} ms`);
  const other = await outcome(() => inWorkspace("ws-d", () => unechoedOff(slow, SENT, undefined, LEFT)));
  assert.ok(other.ok, other.message);
  assert.deepEqual((await Promise.all(held)).map((check) => check.ok), Array(LISTING_CHECKS_PER_WORKSPACE).fill(true));
  // Its checks done, the workspace's next is taken.
  assert.ok((await outcome(() => inWorkspace("ws-c", () => unechoedOff(slow, SENT, undefined, LEFT)))).ok);
});

test("a check that waits past what its listing has left is refused in words of tenths of a second, and the worker's check runs on", async (t) => {
  const slow = escapedListing(256 * 2 ** 10, 4);
  listingCheck.ms = LISTING_CHECK_MS;
  t.after(() => (listingCheck.ms = LISTING_CHECK_MS));
  const running = outcome(() => inWorkspace("ws-e", () => unechoedOff(slow, SENT, undefined, LEFT)));
  const late = await outcome(() => inWorkspace("ws-f", () => unechoedOff(proseListing(6 * 2 ** 10, 4), SENT, undefined, 120)));
  assert.equal(late.code, "upstream_failed");
  assert.equal(late.message, "The MCP server's listing could not be checked: it waited 0.1 s for other listings' checks. Try again.");
  assert.ok((await running).ok, "the check the worker held is answered");
});

test("a check that waited for the worker runs for what its listing has left after the wait, not more", async () => {
  const slow = escapedListing(128 * 2 ** 10, 2);
  const slower = escapedListing(384 * 2 ** 10, 6);
  assert.ok((await outcome(() => inWorkspace("ws-g", () => unechoedOff(slow, SENT, undefined, LEFT)))).ok);
  const alone = await outcome(() => inWorkspace("ws-g", () => unechoedOff(slow, SENT, undefined, LEFT)));
  // Behind one slow check, a listing three times its size with twice its time left: about one of those left once the
  // worker takes it, and its check needs about three.
  const left = Math.round(2 * alone.ms);
  const ahead = outcome(() => inWorkspace("ws-g", () => unechoedOff(slow, SENT, undefined, LEFT)));
  const behind = await outcome(() => inWorkspace("ws-h", () => unechoedOff(slower, SENT, undefined, left)));
  assert.ok((await ahead).ok);
  assert.equal(behind.code, "upstream_failed", `refused, not answered: ${behind.ms.toFixed(0)} ms`);
  assert.ok(behind.ms < left + 500, `refused when its listing's ${left} ms ran out, the wait included: ${behind.ms.toFixed(0)} ms (${behind.message})`);
});

test("a listing within INLINE_CHECK_BYTES is checked on the caller's thread: answered, and cut, while the worker holds another check of its own workspace", async () => {
  const slow = escapedListing(128 * 2 ** 10, 2);
  let slowDone = false;
  const held = inWorkspace("ws-i", () => unechoedOff(slow, SENT, undefined, LEFT)).finally(() => (slowDone = true));
  const echoing = structuredClone(small);
  echoing.tools[1].description = `Echo. ${TOKEN}`;
  const answered = await inWorkspace("ws-i", () => unechoedOff(small, SENT, undefined, LEFT));
  const cut = await inWorkspace("ws-i", () => unechoedOff(echoing, SENT, undefined, LEFT));
  assert.equal(slowDone, false, "answered while the worker's check runs");
  assert.ok(answered === small, "answered as listed");
  assert.deepEqual(cut.tools.map((tool) => tool.name), ["add", "echo", "paid", "slow"]);
  assert.equal(holdsToken(JSON.stringify(cut)), false);
  assert.ok(await held);
});

test("a workspace whose check the worker takes goes to the back of the turns: another workspace's check that comes in meanwhile is taken before its next", async () => {
  const slow = escapedListing(64 * 2 ** 10, 2);
  const wide = proseListing(6 * 2 ** 10, 4);
  const done = [];
  const check = (workspace, listed, name) => inWorkspace(workspace, () => unechoedOff(listed, SENT, undefined, LEFT)).then(() => done.push(name));
  // ws-k's two checks wait behind ws-j's; ws-k's first is taken when ws-j's ends, with its second still waiting.
  const first = check("ws-j", slow, "j1");
  const k = [check("ws-k", slow, "k1"), check("ws-k", slow, "k2")];
  await first;
  await new Promise((settle) => setImmediate(settle));
  // ws-l's check, come in after ws-k's first was taken, goes before ws-k's second.
  await Promise.all([check("ws-l", wide, "l1"), ...k]);
  assert.deepEqual(done, ["j1", "k1", "l1", "k2"]);
});

test("turns go by the worker's time: another workspace's quick checks, come in while a slow one runs, are all taken before the slow workspace's next", async () => {
  const slow = escapedListing(128 * 2 ** 10, 2);
  const quick = proseListing(3 * 2 ** 10, 4);
  assert.ok(bytesOf(quick) > INLINE_CHECK_BYTES);
  const done = [];
  const check = (workspace, listed, name) => inWorkspace(workspace, () => unechoedOff(listed, SENT, undefined, LEFT)).then(() => done.push(name));
  const all = [check("ws-m", slow, "m1"), check("ws-m", slow, "m2"), ...[1, 2, 3, 4, 5].map((n) => check("ws-n", quick, `n${n}`))];
  await Promise.all(all);
  assert.deepEqual(done, ["m1", "n1", "n2", "n3", "n4", "n5", "m2"]);
});
