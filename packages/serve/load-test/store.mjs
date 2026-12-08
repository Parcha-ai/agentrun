// The load test's runs, written through a build's own store (as a runner writes them), in a process of its own:
//   node store.mjs seed  <package dir> <options json>   writes the data set, then exits
//   node store.mjs write <package dir> <options json>   commits to the working runs until its parent disconnects
// The store is the one AGENTRUN_STORE_URL names. Every id, word and size comes from the options, so two seeds are the same.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [, , action, packageDir, json] = process.argv;
const options = JSON.parse(json);
// Read before the package loads: it takes its secrets out of the environment.
const url = process.env.AGENTRUN_STORE_URL;
/** A dependency as the package measured resolves it, so its store gets its own journal writer (run.mjs passes the flag the
 *  second argument needs). */
const own = (name) => import(import.meta.resolve(name, pathToFileURL(join(packageDir, "package.json")).href));
const load = (file) => import(pathToFileURL(file).href);
/** The build's store module: its own file in a checkout, or in a published package (one bundle in chunks) the chunk that
 *  exports it. */
function storeFile() {
  const built = join(packageDir, "dist/store/index.js");
  if (existsSync(built)) return built;
  const chunks = join(packageDir, "dist/chunks");
  const chunk = readdirSync(chunks).find((name) => name.endsWith(".js") && /^export \{[^}]*\bopenPostgresStore\b[^}]*\}/m.test(readFileSync(join(chunks, name), "utf8")));
  if (!chunk) throw new Error(`${packageDir} has no store this test can open`);
  return join(chunks, chunk);
}
const { openPostgresStore } = await load(storeFile());
const { BACKGROUND_CONTEXT } = await own("@earendil-works/chord/context");
const { commitWrites } = await own("@earendil-works/pi-durable/testing");

const AGENT = "load-agent";
const LEASE_MS = 24 * 3_600_000;
const WORDS = ["widget", "part", "supplier", "price", "report", "market", "filing", "review", "café", "\"quoted\"", "https://example.com/widgets?page=2&sort=price"];
/** `bytes` characters of made-up lines with links in them, as a search's or a page's answer has, different for each `seed`. */
function text(bytes, seed) {
  let line = "";
  for (let i = 0; line.length < 4_096; i++) line += `${WORDS[(i * 7 + seed) % WORDS.length]}${i % 12 === 11 ? "\n" : " "}`;
  return line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes);
}
const id = (kind, n) => `load-${kind}-${String(n).padStart(5, "0")}`;

const entryOf = async (journal, kind, model) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, model: [{ ...model, timestamp: 0 }] } });
/** One tool call and its result of `bytes`. */
const call = async (journal, n, bytes) => [
  await entryOf(journal, "pi.assistant", { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: `c${n}`, name: "web_search", arguments: { query: `widgets ${n}` } }], usage: { cost: { total: 0.001 } } }),
  await entryOf(journal, "pi.tool-result", { role: "toolResult", toolCallId: `c${n}`, toolName: "web_search", content: [{ type: "text", text: text(bytes, n) }], isError: false }),
];

/** A run claimed by this process, its journal `calls` tool calls with results of `bytes` and, last, one of `bigBytes`. */
async function run(store, runId, { calls, bytes, bigBytes = 0, ended = false }) {
  await store.runs.create({ id: runId, agentId: AGENT, revisionId: "load-rev" }, { body: { input: { content: "Research the widget market." }, title: `Widgets ${runId}`, place: { mode: "runner" } } });
  const claim = await store.claim(runId, "load-writer", { leaseMs: LEASE_MS });
  const journal = store.journal(claim);
  let writes = [{ type: "conversation", value: { id: 1 } }, await entryOf(journal, "pi.user", { role: "user", content: "Research the widget market." })];
  for (let n = 1; n <= calls; n++) {
    writes.push(...(await call(journal, n, bytes)));
    if (writes.length >= 200) await commitWrites(journal, writes, BACKGROUND_CONTEXT), (writes = []);
  }
  if (bigBytes) writes.push(...(await call(journal, calls + 1, bigBytes)));
  writes.push(await entryOf(journal, "pi.assistant", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: text(2_000, 1) }], usage: { cost: { total: 0.001 } } }));
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  if (ended) await store.runs.update(claim, { state: "ended" });
  return { journal, n: calls + 2 };
}

const store = await openPostgresStore({ url, schema: options.schema, role: action === "seed" ? "server" : "runner", poolSize: 5 });
try {
  if (action === "seed") {
    await store.agents.create({ id: AGENT, name: "Load agent" }, { id: "load-rev", kind: "agentic", body: { instructions: "Answer." } });
    // Most ended runs are short and a few are long, as a history is: one in 10 has 4 times the calls, one in 50 has 15.
    const calls = (n) => options.calls * (n % 50 === 0 ? 15 : n % 10 === 0 ? 4 : 1);
    for (let n = 1; n <= options.ended; n++) await run(store, id("ended", n), { calls: calls(n), bytes: options.resultBytes, ended: true });
    for (let n = 1; n <= options.big; n++) await run(store, id("big", n), { calls: options.calls, bytes: options.resultBytes, bigBytes: options.bigBytes, ended: true });
  } else {
    const working = [];
    for (let n = 1; n <= options.working; n++) working.push({ every: options.everyMs, ...(await run(store, id("working", n), { calls: options.calls * 4, bytes: options.resultBytes })) });
    for (let n = 1; n <= options.bigWorking; n++) working.push({ every: options.everyMs, ...(await run(store, id("bigworking", n), { calls: options.calls, bytes: options.resultBytes, bigBytes: options.bigBytes })) });
    for (let n = 1; n <= options.busy; n++) working.push({ every: options.busyEveryMs, ...(await run(store, id("busy", n), { calls: options.busyCalls, bytes: options.resultBytes })) });
    process.send({ ready: true });
    let stopping = false;
    let commits = 0;
    process.on("message", () => process.send({ commits }));
    const stopped = new Promise((resolve) => process.once("disconnect", resolve));
    const writers = working.map(async (one, at) => {
      await new Promise((resolve) => setTimeout(resolve, (one.every * at) / working.length));
      while (!stopping) {
        const next = new Promise((resolve) => setTimeout(resolve, one.every));
        await commitWrites(one.journal, await call(one.journal, one.n++, options.resultBytes), BACKGROUND_CONTEXT);
        commits++;
        await next;
      }
    });
    // A commit the store refused ends the writer, and the cell with it. With no working runs it only waits.
    await Promise.race([stopped, ...writers]);
    stopping = true;
    await Promise.all(writers);
  }
} finally {
  await store.close();
}
if (process.connected) process.disconnect();
