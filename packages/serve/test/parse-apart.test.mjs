// A large feed or listing is read in a process of its own (worker-apart.ts), made for that one job: small ones are served
// meanwhile, a job there is no memory for is refused before any process starts, one that outgrows its heap or its time is
// refused and the next is served, the process gets no environment and nothing of the job on its command line, and none is
// left once its job, or the server, has ended.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import { afterEach, beforeEach, test } from "node:test";
import { parentWatchHere } from "@parcha/agentrun-kernel/host";
import { FeedParseUnserved, PARSE_HEAP_MB, PARSE_THREAD_CHARS, PARSED_MOST_CHARS, parseMemory, parseOffLoop } from "../dist/feed/parse-pool.js";
import { LISTING_THREAD_BYTES, listingCheck } from "../dist/mcp-listing-pool.js";
import { unechoedOff } from "../dist/mcp-probe.js";
import { memoryNow } from "../dist/worker-apart.js";
import { envNamesOf, largeFeed, workersOf } from "./parse-apart-support.mjs";
import { until } from "./runner-support.mjs";

const MIB = 1024 * 1024;
const LARGE = largeFeed(4);
const SMALL = largeFeed(0.01);
const TOKEN = ["Zq8VbN3x", "LmT6pR2w", "Yk9H/sD4+f="].join("");
const SENT = [`Bearer ${TOKEN}`];
/** A listing of about `mib` MiB in 16 tools; `last` ends the last one's description. */
const listingOf = (mib, last = "") => ({
  protocol: "2026-07-28",
  server_info: { name: "fake", version: "1" },
  tools: Array.from({ length: 16 }, (_, n) => ({ name: `tool_${n}`, description: `${"Adds a row to a table. ".repeat((mib * MIB) / 16 / 23)}${n === 15 ? last : ""}`, input_schema: { type: "object", properties: {} } })),
});
const room = (free) => () => ({ limitBytes: 8192 * MIB, usedBytes: (8192 - free) * MIB });
const gone = (pid) => !existsSync(`/proc/${pid}`);
const linux = process.platform === "linux" ? false : "reads /proc";
const { ms } = listingCheck;

// A job is answered before its process has ended: each row starts once none of the last one's is left.
beforeEach(() => until(() => workersOf().length === 0, "no worker left"));
afterEach(() => {
  Object.assign(parseMemory, { now: memoryNow, heapMb: PARSE_HEAP_MB, mostChars: PARSED_MOST_CHARS });
  Object.assign(listingCheck, { ms, heapMb: 1024, memory: memoryNow });
});

test("a large feed is read whole in a process of its own, which gets no environment and none of the feed, and is gone after it", { skip: linux }, async () => {
  assert.ok(LARGE.length > PARSE_THREAD_CHARS && SMALL.length < PARSE_THREAD_CHARS);
  const reading = parseOffLoop(LARGE);
  // Past its launcher: the worker's own command line, not setpriv's or the shell's.
  const [worker] = await until(() => { const now = workersOf().filter(({ args }) => args.startsWith(process.execPath)); return now.length && now; });
  assert.deepEqual(envNamesOf(worker.pid).filter((name) => !name.startsWith("NODE_CHANNEL_")), []);
  assert.match(worker.args, /^\S+ --max-old-space-size=512 --max-semi-space-size=4 \S+parse-worker\.js$/);
  const feed = await reading;
  assert.equal(feed.items.length, LARGE.split("<item>").length - 1);
  await until(() => gone(worker.pid));
  assert.deepEqual(workersOf(), []);
});

test("a date that names no zone reads the same in a large feed as in a small one, whatever zone the server is in", async (t) => {
  const zone = process.env.TZ;
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  process.env.TZ = "America/New_York";
  const dated = (xml) => xml.replace("<item>", "<item><pubDate>Mon, 05 Jan 2026 10:00:00</pubDate>");
  const { items } = await parseOffLoop(dated(LARGE));
  assert.equal(items[0].published, Date.parse("2026-01-05T15:00:00Z"));
});

test("small feeds are read while large ones wait for their process", async () => {
  await parseOffLoop(SMALL);
  const order = [];
  const large = [1, 2, 3].map((n) => parseOffLoop(LARGE).then(() => order.push(`large ${n}`)));
  for (let n = 1; n <= 3; n++) await parseOffLoop(SMALL).then(() => order.push(`small ${n}`));
  await Promise.all(large);
  assert.deepEqual(order, ["small 1", "small 2", "small 3", "large 1", "large 2", "large 3"]);
});

test("a large feed is refused, no process started, while the memory left holds none; with room again it is read", async () => {
  parseMemory.now = room(500);
  const refused = parseOffLoop(LARGE);
  assert.deepEqual(workersOf(), []);
  await assert.rejects(refused, (error) => error instanceof FeedParseUnserved && error.message === "its worker could not take the parse (NoMemory)");
  assert.ok((await parseOffLoop(SMALL)).items.length > 0, "a small one is read all the same");
  parseMemory.now = room(1024);
  assert.ok((await parseOffLoop(LARGE)).items.length > 0);
});

test("a feed past its process's heap, and one past its time, are refused, each process gone, and the next is read", async () => {
  parseMemory.heapMb = 8;
  await assert.rejects(parseOffLoop(LARGE), (error) => error instanceof FeedParseUnserved && error.message === "its worker stopped");
  parseMemory.heapMb = PARSE_HEAP_MB;
  await assert.rejects(parseOffLoop(LARGE, {}, 20), (error) => error instanceof FeedParseUnserved && error.message === "the parse did not finish within 20 ms");
  assert.ok((await parseOffLoop(LARGE)).items.length > 0);
  await until(() => workersOf().length === 0);
});

test("a feed that comes to more than the server takes back is refused, large or small, and the next is read", async () => {
  assert.equal(PARSED_MOST_CHARS, 24 * 1024 * 1024);
  const whole = JSON.stringify(await parseOffLoop(LARGE)).length;
  const refused = (error) => error instanceof FeedParseUnserved && error.message === "the parse failed (TooLarge)";
  parseMemory.mostChars = whole - 1;
  await assert.rejects(parseOffLoop(LARGE), refused);
  parseMemory.mostChars = whole;
  assert.ok((await parseOffLoop(LARGE)).items.length > 0);
  parseMemory.mostChars = 100;
  await assert.rejects(parseOffLoop(SMALL), refused);
  parseMemory.mostChars = PARSED_MOST_CHARS;
  assert.ok((await parseOffLoop(SMALL)).items.length > 0);
});

test("a large listing is checked in a process of its own: a clean one is answered, one that holds a value sent is not", async () => {
  listingCheck.ms = 20_000;
  const clean = listingOf(2);
  assert.ok(Buffer.byteLength(JSON.stringify(clean)) > LISTING_THREAD_BYTES);
  const checking = unechoedOff(clean, SENT);
  if (!linux) await until(() => workersOf().some(({ args }) => args.includes("mcp-listing-worker.js") && !args.includes(TOKEN)));
  assert.equal(await checking, clean);
  const held = await unechoedOff(listingOf(2, TOKEN), SENT);
  assert.equal(JSON.stringify(held).includes(TOKEN), false);
  await until(() => workersOf().length === 0);
});

test("a large listing its process can't be made for, or that outgrows it, is refused, never answered unchecked; the next is checked", async () => {
  listingCheck.ms = 20_000;
  const refusal = (why) => (error) => error.code === "upstream_failed" && error.message === `The MCP server's listing could not be checked: ${why}. Try again.`;
  listingCheck.memory = room(500);
  await assert.rejects(unechoedOff(listingOf(2), SENT), refusal("its worker could not take the check of the listing (NoMemory)"));
  const small = listingOf(0.1);
  assert.equal(await unechoedOff(small, SENT), small);
  Object.assign(listingCheck, { memory: memoryNow, heapMb: 8 });
  await assert.rejects(unechoedOff(listingOf(2), SENT), refusal("its worker stopped"));
  listingCheck.heapMb = 1024;
  const clean = listingOf(2);
  assert.equal(await unechoedOff(clean, SENT), clean);
});

test("a server that is killed leaves no such process behind", { skip: linux || (parentWatchHere() === "pdeathsig" ? false : "no parent-death signal here") }, async (t) => {
  const server = fork(new URL("./fixtures/parse-apart-parent.mjs", import.meta.url));
  t.after(() => server.kill("SIGKILL"));
  const [worker] = await until(() => { const now = workersOf(server.pid).filter(({ args }) => args.startsWith(process.execPath)); return now.length && now; });
  process.kill(worker.pid, "SIGSTOP"); // held mid-job, so its end is the kernel's signal, never its own
  server.kill("SIGKILL");
  await until(() => gone(worker.pid));
});
