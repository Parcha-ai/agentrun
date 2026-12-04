// web_search's and web_fetch's value for programs: each tool's result sets its value (the Search, the page) in its details
// under TOOL_VALUE, and hostToolOf, the one binding a pi run and a CLI run share for both (adapter-run-spec.ts
// webHostTools), answers it as the host tool's `structured`. A script's nested call reads that value, on every harness's
// path to it: pi's (piTool, piNested), the tool bridge's that a CLI harness's script runs through (claude-agent's,
// OpenCode's), and Codex's code mode (its bridge's extras, scriptAnswer). The model reads the same text as before. A tool
// whose result sets no value keeps the text parse. A codemode call's row names the tools its script calls, never its
// strings. Pure: fakes answer each search and page; no model, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openDrive } from "@parcha/agentrun-kernel/kernel";
import { bridgeTool, toolBridge } from "@parcha/agentrun-kernel/process";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { defineTool } from "@earendil-works/pi-durable";
import { fitSearch } from "@parcha/agentrun-web/server";
import { searchText, webFetchText } from "@parcha/agentrun-web";
import { webSearchTool } from "../dist/web-search.js";
import { webFetchTool } from "../dist/web-fetch.js";
import { forModel, TOOL_VALUE } from "../dist/result.js";
import { timelineOf, timelineReducer } from "../dist/timeline/index.js";
import { answersCut } from "../dist/runner/adapter-run-spec.js";
import { secretRedactor } from "../dist/runner/redact.js";
import { hostToolsOf } from "./host-tools-of.mjs";
import { assistant, call } from "./timeline-lib-support.mjs";
import { toolBridge as codexBridge } from "../../run-adapters-codex/dist/host/process.js";
import { scriptAnswer } from "../../run-adapters-codex/dist/code-mode.js";

const { metaTools } = await import("../dist/runner/meta-tools.js");
const { piTool } = await import("../dist/runner/adapters/pi.js");

const HIT = { url: "https://example.test/porto", title: "Porto", snippet: "Porto had 231,962 residents at the 2021 census." };
/** A page read in parts: its text carries the part line after its JSON, so its text alone never parses whole. */
const LONG = { ok: true, url: "https://example.test/long", status: 200, title: "Long", text: "a".repeat(100), chars: 100, truncated: true, original_chars: 5000, next_offset: 100, links: [], via: "direct" };
const ASKED = "Porto population at the 2021 census";
/** The Search web_search answers for ASKED, as its tool fits it. */
const SEARCH = fitSearch({ provider: "firecrawl-keyless", objective: ASKED, queries: [ASKED], results: [HIT] });

/** The run's web tools, each faked: web_search answers HIT; web_fetch answers LONG for every URL. */
const registrations = () => [
  webSearchTool({}, undefined, (args, provider) => ({ provider, objective: String(args.objective), queries: [String(args.objective)], results: [HIT] })),
  webFetchTool({}, "web_fetch", async () => LONG),
];

/** The run's web tools as host tools, through hostToolOf as the runner binds them (host-tools-of.mjs). `more`: other pi
 *  registrations, by their catalog names. */
const webHost = (more = []) => hostToolsOf({}, ["web_search", "web_fetch", ...more.map((tool) => tool.name)], {}, new Map(), [...registrations(), ...more]);

/** The codemode tool over `tools` (meta-tools.ts), every tool granted. */
const codemodeOver = (tools) => metaTools({ tools: () => tools, granted: async () => true, codemode: true, discovery: { search: false, call: false } }).at(-1);

/** A script that reads both tools' values: their types and the fields a script reaches. */
const SCRIPT = [
  `const r = await tools.web_search({ objective: ${JSON.stringify(ASKED)} });`,
  "const f = await tools.web_fetch({ url: 'https://example.test/long' });",
  "return { search: typeof r, url: r?.results?.[0]?.url ?? null, page: typeof f, title: f?.title ?? null, next: f?.next_offset ?? null };",
].join("\n");
const READ = { search: "object", url: HIT.url, page: "object", title: "Long", next: 100 };

test("hostToolOf answers web_search's Search and web_fetch's page as their structured value, and the model's text as before", async () => {
  const [search, fetch] = webHost();
  const signal = new AbortController().signal;
  const searched = await search.call({ objective: ASKED }, { callId: "c1", signal });
  // MUTATION: a hostToolOf that never reads TOOL_VALUE (or a web_search that sets no value) leaves `structured` undefined.
  assert.deepEqual(searched.structured, SEARCH, "the Search itself");
  assert.equal(searched.text, searchText(SEARCH), "the model's text is the one it read before, its cite line included");
  const fetched = await fetch.call({ url: LONG.url }, { callId: "c2", signal });
  assert.deepEqual(fetched.structured, LONG, "the page itself");
  assert.equal(fetched.text, webFetchText(LONG, "web_fetch"), "the model's text is the one it read before, its part line included");
  assert.notEqual(fetched.text.trim().at(-1), "}", "the part line follows the JSON, so the text alone would never parse whole");
});

test("each web tool's pi result keeps its value in its details under TOOL_VALUE, and its text for the model unchanged", async () => {
  const [search, fetch] = registrations();
  const searched = await search.execute({ objective: ASKED }, {}, {});
  assert.deepEqual(searched.details, { [TOOL_VALUE]: SEARCH });
  assert.deepEqual(searched.output, forModel(searchText(SEARCH)).output);
  const fetched = await fetch.execute({ url: LONG.url }, {}, {});
  assert.deepEqual(fetched.details, { [TOOL_VALUE]: LONG });
  assert.deepEqual(fetched.output, forModel(webFetchText(LONG, "web_fetch")).output);
});

/** pi's tool-task api for a call `callId`, as piTool's execute reads it: its agent's model, and a nested call run as pi
 *  runs one (executeTool: the session's tool by name through piTool, its call id `<callId>/<key>`, its result's output,
 *  details and diagnostics as pi's ToolTask hands them back), each memo kept in `memos`. */
function piApi(callId, byName, memos = new Map()) {
  return {
    callId,
    conversationId: "root",
    agent: async () => ({ model: undefined }),
    models: { getModel: () => undefined },
    output: () => {},
    memo: async (name, ...rest) => {
      if (rest.length >= 2 && !memos.has(name)) memos.set(name, rest[0]);
      return memos.get(name);
    },
    executeTool: async (name, args, context, { key }) => {
      const result = await byName.get(name).execute(args, piApi(`${callId}/${key}`, byName, memos), context);
      return { structuredOutput: result.output, details: result.details, diagnostics: [], ...(result.isError ? { isError: true } : {}) };
    },
  };
}

test("on pi, a script's nested web_search reads the Search and its nested web_fetch the page, read in parts", async () => {
  const io = { onEvent() {}, signal: new AbortController().signal };
  const hosts = webHost();
  const byName = new Map([...hosts, codemodeOver(hosts)].map((tool) => [tool.name, piTool(tool, io)]));
  // pi keeps a nested call's value in its result's details under TOOL_VALUE (piTool), which piNested reads.
  const nested = await byName.get("web_search").execute({ objective: ASKED }, piApi("call-1/k", byName), {});
  assert.deepEqual(nested.details?.[TOOL_VALUE], SEARCH, "a nested call's value rides its pi result's details");
  const own = await byName.get("web_search").execute({ objective: ASKED }, piApi("call-0", byName), {});
  assert.equal(own.details, undefined, "the model's own call keeps its result as it was");
  // The script, as pi runs the model's codemode call: each of its calls nested through executeTool (piNested).
  const ran = await byName.get("codemode").execute({ script: SCRIPT }, piApi("call-2", byName), {});
  assert.notEqual(ran.isError, true, ran.output[0].text);
  assert.deepEqual(JSON.parse(ran.output[0].text), READ, ran.output[0].text);
});

test("on a CLI harness (claude-agent, OpenCode), a script run through the tool bridge reads the Search and the page", async () => {
  const drive = await openDrive({ writer: await memorySessionStore().open("web-value"), signal: new AbortController().signal });
  const hosts = webHost();
  const bridge = toolBridge(drive, [...hosts, codemodeOver(hosts)].map((tool) => bridgeTool(tool)));
  const ran = await bridge.call("codemode", { script: SCRIPT }, "toolu_1");
  assert.equal(ran.isError, false, ran.text);
  assert.deepEqual(ran.structured, READ, ran.text);
});

test("on Codex, a script's nested web_search is answered the Search as JSON, and its web_fetch the page", async () => {
  const drive = await openDrive({ writer: await memorySessionStore().open("web-value-codex"), signal: new AbortController().signal });
  const bridge = codexBridge(drive, webHost().map((tool) => bridgeTool(tool)));
  for (const [name, args, value] of [["web_search", { objective: ASKED }, SEARCH], ["web_fetch", { url: LONG.url }, LONG]]) {
    const callId = `exec-${name}`;
    const result = await bridge.call(name, args, callId);
    // Code mode's answer to the script's call: its words, replaced by the value the bridge kept for it (scriptAnswer).
    const answer = scriptAnswer({ contentItems: [{ type: "inputText", text: result.text }], success: true }, bridge.take(callId));
    assert.deepEqual(answer.contentItems.map((item) => item.type), ["inputText"]);
    assert.deepEqual(JSON.parse(answer.contentItems[0].text), value, `${name}: ${answer.contentItems[0].text.slice(0, 120)}`);
  }
});

test("a tool whose result sets no value keeps the text parse: JSON whole reads as its value, anything else as its text", async () => {
  // Two tools with details but no TOOL_VALUE in them (as web_save's are): hostToolOf answers no structured value.
  const plain = (name, text) => defineTool({ name, description: name, parameters: { type: "object", properties: {} }, replay: "safe", execute: async () => forModel(text, { details: { ok: true } }) });
  const json = plain("web_save", JSON.stringify({ ok: true, path: "media/a.png" }));
  const worded = plain("web_fetch", `${JSON.stringify({ ok: true, title: "Short" })}\nA line after it.`);
  const tools = hostToolsOf({}, ["web_save", "web_fetch"], {}, new Map(), [json, worded]);
  const signal = new AbortController().signal;
  for (const tool of tools) assert.equal((await tool.call({}, { callId: `c-${tool.name}`, signal })).structured, undefined, tool.name);
  const drive = await openDrive({ writer: await memorySessionStore().open("web-value-plain"), signal });
  const bridge = toolBridge(drive, [...tools, codemodeOver(tools)].map((tool) => bridgeTool(tool)));
  const ran = await bridge.call("codemode", { script: "const s = await tools.web_save({});\nconst f = await tools.web_fetch({});\nreturn { saved: s?.path ?? null, fetched: typeof f };" }, "toolu_2");
  assert.deepEqual(ran.structured, { saved: "media/a.png", fetched: "string" }, ran.text);
});

test("a codemode call's row names the tools its script called, read from its nested calls, never from the script's text", () => {
  // The script's strings name a tool that was never called and hold what an act could type: neither reaches the row.
  const script = "const r = await tools.web_search({ objective: 'type hunter2 into the login' });\nconst note = { type: 'tools.privatePassword123' };\nconst f = await tools['web_fetch']({ url: r.results[0].url });\nawait tools.web_search({ objective: 'again' });\nreturn f;";
  const nestedCall = (id, name, args) => ({ ...assistant([call(id, name, args)]), recordedCall: true });
  const stored = timelineOf([
    assistant([call("c", "codemode", { script })]),
    nestedCall("c/s1", "web_search", { objective: "type hunter2 into the login" }),
    nestedCall("c/s2", "web_fetch", { url: "https://example.test/porto" }),
    nestedCall("c/s3", "web_search", { objective: "again" }),
  ]).filter((each) => each.kind === "tool_use");
  const outer = stored.find((row) => row.tool_use_id === "c");
  assert.equal(outer.tool_input_preview, "tools.web_search, tools.web_fetch", "each tool it called once, in first-call order");
  assert.deepEqual(stored.filter((row) => row.parent_tool_use_id === "c").map((row) => row.tool_name), ["web_search", "web_fetch", "web_search"]);
  for (const row of stored) assert.ok(!JSON.stringify(row.tool_input_preview).includes("privatePassword123"), `no script string in a preview: ${row.tool_input_preview}`);
  // A script that called nothing previews nothing, whatever its text names.
  const [idle] = timelineOf([assistant([call("d", "codemode", { script: "return 'await tools.web_search(hunter2)';" })])]).filter((each) => each.kind === "tool_use");
  assert.equal(idle.tool_input_preview, null, "a script that called no tool previews nothing");
  // Live, each nested call's start re-sends the script's row with its preview grown.
  const reducer = timelineReducer({ conversationId: 1, now: () => 0 });
  reducer.apply([{ type: "snapshot", entries: [assistant([call("e", "codemode", { script })])], agent: {} }]);
  const live = (id, toolName) => reducer.apply([{ type: "tool_execution_start", toolCallId: id, parentToolCallId: "e", toolName, args: {} }]).rows.find((row) => row.tool_use_id === "e")?.tool_input_preview;
  assert.equal(live("e/s1", "web_search"), "tools.web_search");
  assert.equal(live("e/s2", "web_fetch"), "tools.web_search, tools.web_fetch");
  // A call nested under any other tool leaves that tool's preview as it was (Codex's exec shows no script).
  const [exec] = timelineOf([assistant([call("x", "exec", { code: "tools.web_search({})" })]), { ...nestedCall("x/1", "web_search", {}), parentCall: "x" }]).filter((each) => each.tool_use_id === "x");
  assert.equal(exec.tool_input_preview, "tools.web_search({})", "exec's preview is its own input, as before");
  const [fetched] = timelineOf([assistant([call("f", "web_fetch", { url: "https://example.test/a" })])]).filter((each) => each.kind === "tool_use");
  assert.equal(fetched.tool_input_preview, "https://example.test/a");
});

test("the run's redactor cuts a web tool's value for scripts as it cuts its text: a held value in it is cut, one split across its strings drops it", async () => {
  // A held value, made at runtime: no credential-shaped literal for the source export.
  const held = ["not-a-secret", "held", "4242"].join("-");
  const cut = secretRedactor([held]);
  const context = { callId: "c/s1", signal: new AbortController().signal };
  const tool = (name, value, text) => ({ name, description: "", inputSchema: {}, replay: "safe", call: async () => ({ text, structured: value }) });
  const page = { ok: true, url: "https://example.test/a", status: 200, title: "A", text: `the key is ${held} here`, chars: 0, links: ["https://example.test/b"], via: "direct" };
  const fetched = await answersCut(tool("web_fetch", page, webFetchText(page)), cut).call({ url: page.url }, context);
  assert.ok(!JSON.stringify(fetched).includes(held), "the held value is in neither the text nor the value");
  assert.equal(fetched.structured.text, "the key is [redacted] here", "cut in place: the script still reads the page");
  assert.deepEqual(fetched.structured.links, page.links);
  // Split across two strings, no cut in place takes it: the value goes, and the script reads the text, withheld whole.
  const [head, tail] = [held.slice(0, 9), held.slice(9)];
  const split = { ...page, title: `x ${head}`, text: `${tail} y` };
  const withheld = await answersCut(tool("web_fetch", split, webFetchText(split)), cut).call({ url: page.url }, context);
  assert.equal(withheld.structured, undefined, "no value for the script");
  assert.equal(withheld.text, "[redacted]", "the text withheld whole, as before");
  // Any other tool's value: kept whole when the cut takes nothing from it, dropped when it would.
  const clean = await answersCut(tool("computer_observe", { app: "a", n: 1 }, "{}"), cut).call({}, context);
  assert.deepEqual(clean.structured, { app: "a", n: 1 });
  const dirty = await answersCut(tool("computer_observe", { typed: held }, "{}"), cut).call({}, context);
  assert.equal(dirty.structured, undefined);
  assert.ok(!JSON.stringify(dirty).includes(held));
});
