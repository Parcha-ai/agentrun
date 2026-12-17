// The host tools a run on another harness gets are pi's, each with the replay the kernel keeps: read, ask_person,
// web_fetch and web_search may run again after a crash; write, edit and a monid endpoint never (the faux harness does
// not consult it, so it is checked here, where it is set). Each goes to the harness under its wire name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { CLAUDE_AGENT_MAX_IMAGE_BYTES, claudeAgentAdapter } from "@parcha/agentrun-harness-claude";
import { codexAdapter } from "@parcha/agentrun-harness-codex";
import { workspaceRelative } from "../dist/host-tools.js";
import { monidForClaim } from "../dist/runner/monid-run.js";
import { asked, askPerson } from "../dist/tools.js";
import { webFetchTool } from "../dist/web-fetch.js";
import { webSearchTool } from "../dist/web-search.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { bashTool, fileTools, READ_IMAGE_MAX_BYTES } from "../dist/workspace/pi-env.js";
import { hostToolsOf } from "./host-tools-of.mjs";
import { rowPaths } from "../dist/workspace-paths.js";
import { withEnv } from "./support.mjs";

/** The run a host tool is built for: nothing here calls a tool. */
const RUN = {};
/** A revision's pin of two monid endpoints (monid.ts pinMonid, made at its save): each with the input monid lists. */
const PIN = {
  "monid:faux/person/enrich": { description: "Enrich a person.", input: { type: "object", additionalProperties: false, properties: { body: { type: "object", required: ["name"], properties: { name: { type: "string" } } } }, required: ["body"] }, usd: 0.003 },
  "monid:apollo/news_articles/search": { description: "Search news.", input: { type: "object", additionalProperties: false, properties: { queryParams: { type: "object", properties: { q: { type: "string" } } } } }, usd: 0.01 },
};
/** The run's monid endpoints, as the runner makes them from the pin (runner/monid-run.ts monidForClaim). */
const monid = () => monidForClaim(PIN, {}, () => localWorkspace("/nonexistent/work")).tools;
/** A registration named `name` that is no tool a host runs: what it would bind is never asked. */
const named = (name) => ({ name, description: name, parameters: { type: "object" }, execute: async () => ({}) });
/** The tools a run on another harness may name here, as their registrations. */
const registrations = () => [...fileTools(), bashTool(), webFetchTool(process.env), webSearchTool(process.env), askPerson, named("browser")];

test("read, web_fetch, web_search and ask_person are replay-safe; write, edit and bash never replay; a tool a host runs none of, the browser, gives none", () => {
  const tools = hostToolsOf(RUN, ["read", "write", "edit", "web_fetch", "web_search", "ask_person", "browser", "bash"], ctx, new Map(), registrations());
  assert.deepEqual(tools.map((tool) => [tool.name, tool.replay]), [["read", "safe"], ["write", "never"], ["edit", "never"], ["web_fetch", "safe"], ["web_search", "safe"], ["ask_person", "safe"], ["bash", "never"]]);
  for (const tool of tools) assert.equal(tool.inputSchema.type, "object", `${tool.name} keeps pi's parameters`);
});

test("ask_person as a host tool answers what pi's own tool does: the question asked, the answer to come as the person's next message", async () => {
  const [tool] = hostToolsOf(RUN, ["ask_person"], ctx, new Map(), [askPerson]);
  const answer = await tool.call({ question: "Which region should I pick?" }, { callId: "ask-1", signal: new AbortController().signal });
  assert.deepEqual(answer, { text: asked("Which region should I pick?"), isError: false });
});

test("a host tool's answer keeps the tail of a long output within pi's limits, then its diagnostics, also when the tool failed", async () => {
  const run = { env: async () => ({}) };
  const chatty = {
    name: "bash", description: "d", parameters: { type: "object" }, outputLimits: { retain: "tail" },
    async execute(args, api) {
      for (let i = 0; i < 5000; i++) api.output(`line ${i} ${"x".repeat(40)}\n`);
      api.diagnostic({ severity: "info", code: "full_output", message: "Full output: /tmp/full.txt" });
      if (args.fail) throw new Error("Command exited with code 3");
      return {};
    },
  };
  for (const fail of [false, true]) {
    const results = new Map();
    const [tool] = hostToolsOf(run, ["bash"], ctx, results, [chatty]);
    const answer = await tool.call({ fail }, { callId: `c-${fail}`, signal: new AbortController().signal });
    assert.equal(answer.isError, fail);
    assert.ok(Buffer.byteLength(answer.text) < 52 * 1024, `bounded: ${Buffer.byteLength(answer.text)} bytes`);
    assert.match(answer.text, /^\[earlier output omitted\]\n/);
    assert.match(answer.text, /line 4999 x+\n/, "the tail is kept");
    assert.doesNotMatch(answer.text, /line 0 /);
    assert.ok(answer.text.endsWith(fail ? "\n\nCommand exited with code 3\n\nFull output: /tmp/full.txt" : "\n\nFull output: /tmp/full.txt"), answer.text.slice(-120));
    assert.equal(results.get(`c-${fail}`), answer);
  }
});

test("a host tool reads snapshot and waitForTask from its own run's Harness, never another run's; memo and taskId stay refused by name", async () => {
  // Two runs, each with a Harness whose two members answer with that run's own value and say what they were asked.
  const harnessOf = (name) => {
    const asked = [];
    return {
      asked,
      harness: {
        snapshot(...args) { asked.push(["snapshot", args.slice(0, -1)]); return Promise.resolve({ doc: name }); },
        waitForTask(id) { asked.push(["waitForTask", [id]]); return Promise.resolve({ state: { status: "terminal" }, of: name }); },
      },
    };
  };
  const a = harnessOf("run-a");
  const b = harnessOf("run-b");
  const read = {
    name: "bash", description: "d", parameters: { type: "object" },
    async execute(_args, api) {
      const said = {
        snapshot: await api.snapshot("Doc", api.conversationId, ctx),
        waitForTask: await api.waitForTask("task-1", ctx),
      };
      for (const member of ["memo", "taskId"]) {
        try {
          void api[member];
          said[member] = "given";
        } catch (error) {
          said[member] = error.message;
        }
      }
      api.output(JSON.stringify(said));
      return {};
    },
  };
  const [tool] = hostToolsOf({ env: async () => ({}), harness: a.harness }, ["bash"], ctx, new Map(), [read]);
  hostToolsOf({ env: async () => ({}), harness: b.harness }, ["bash"], ctx, new Map(), [read]);
  const said = JSON.parse((await tool.call({}, { callId: "c", signal: new AbortController().signal })).text);
  assert.deepEqual([said.snapshot, said.waitForTask], [{ doc: "run-a" }, { state: { status: "terminal" }, of: "run-a" }], "each member answers with its own run's value");
  assert.deepEqual(a.asked, [["snapshot", ["Doc", 1]], ["waitForTask", ["task-1"]]], "asked of its own run's Harness, as the tool asked");
  assert.deepEqual(b.asked, [], "never of another run's");
  for (const member of ["memo", "taskId"]) assert.match(said[member], new RegExp(`a host tool's api has no ${member}`), `${member} is refused by name`);
});

test("a remote executor's api gives the members a host tool's does but those only a run's Harness has", async () => {
  const { HOST_API_MEMBERS, RUN_ONLY_MEMBERS } = await import("../dist/host-tools.js");
  const { piExecutor } = await import("../dist/workspace/executors.js");
  let keys;
  const tool = { name: "bash", description: "d", parameters: { type: "object" }, async execute(_args, api) { keys = Reflect.ownKeys(api); return {}; } };
  await piExecutor(tool, {}, ctx)({}, {});
  assert.deepEqual([...keys].sort(), HOST_API_MEMBERS.filter((member) => !RUN_ONLY_MEMBERS.includes(member)).sort());
});

test("a long output of multi-byte characters is cut at a character boundary, within maxBytes: its tail, its head, an exact boundary, and a character split across two chunks", async () => {
  const run = { env: async () => ({}) };
  /** The text a host tool answers when its tool writes `chunks` under `limits`. */
  const answer = async (limits, chunks) => {
    const tool = { name: "bash", description: "d", parameters: { type: "object" }, outputLimits: limits, async execute(_args, api) { for (const chunk of chunks) api.output(chunk); return {}; } };
    const [host] = hostToolsOf(run, ["bash"], ctx, new Map(), [tool]);
    return (await host.call({}, { callId: "c", signal: new AbortController().signal })).text;
  };
  const kept = (text, marker) => text.replace(marker, "");
  // 400 bytes of "é" (2 bytes each), its tail cut at 101 bytes: the cut falls inside a character.
  const tail = await answer({ retain: "tail", maxBytes: 101 }, ["é".repeat(200)]);
  assert.ok(!tail.includes("\uFFFD"), JSON.stringify(tail.slice(0, 40)));
  assert.equal(kept(tail, "[earlier output omitted]\n"), "é".repeat(50), "the whole characters within 101 bytes");
  // "日本語" (3 bytes a character), its head cut at 101 bytes: inside the 34th character.
  const head = await answer({ retain: "head", maxBytes: 101 }, ["日本語".repeat(40)]);
  assert.ok(!head.includes("\uFFFD"), JSON.stringify(head.slice(-40)));
  const headKept = kept(head, "\n[later output omitted]");
  assert.ok(Buffer.byteLength(headKept) <= 101);
  assert.equal(headKept, "日本語".repeat(11), "33 characters, 99 bytes");
  // A limit on a character boundary keeps every byte it allows.
  assert.equal(kept(await answer({ retain: "head", maxBytes: 99 }, ["日本語".repeat(40)]), "\n[later output omitted]"), "日本語".repeat(11));
  assert.equal(kept(await answer({ retain: "tail", maxBytes: 99 }, ["日本語".repeat(40)]), "[earlier output omitted]\n"), "日本語".repeat(11));
  // A character whose bytes arrive in two chunks is one character.
  const bytes = Buffer.from("a日b");
  assert.equal(await answer({ retain: "tail" }, [bytes.subarray(0, 2), bytes.subarray(2)]), "a日b");
});

test("a tool answering as pi 1.2's bash does (its retained output asked for, its exit a result diagnostic) answers with that output and the diagnostic", async () => {
  const run = { env: async () => ({}) };
  const bash12 = {
    name: "bash", description: "d", parameters: { type: "object" }, outputLimits: { retain: "tail" },
    async execute(_args, api) {
      api.output("first line\nlast line\n");
      const retained = api.retainedOutput();
      return { structuredOutput: { output: retained.text, truncated: retained.truncated, exitCode: 2 }, isError: true, diagnostics: [{ severity: "error", code: "exit_code", message: "Command exited with code 2" }] };
    },
  };
  const [tool] = hostToolsOf(run, ["bash"], ctx, new Map(), [bash12]);
  assert.deepEqual(await tool.call({}, { callId: "c", signal: new AbortController().signal }), { text: "first line\nlast line\n\n\nCommand exited with code 2", isError: true });
});

test("each pinned monid endpoint goes under its wire name, never replayed, with the input monid lists for it", () => {
  const tools = monid();
  assert.deepEqual(tools.map((tool) => [tool.name, tool.replay]), [["monid__faux__person__enrich", "never"], ["monid__apollo__news_articles__search", "never"]]);
  assert.deepEqual(tools.map((tool) => tool.inputSchema), Object.values(PIN).map((one) => one.input), "the pinned input");
  assert.equal(monidForClaim({}, {}, () => localWorkspace("/nonexistent/work")), undefined, "a pin of none gives no tool");
});

test("both CLI adapters take the host tools and monid's endpoints as they are, one with a shapeless field among them: names in their alphabet, schemas their own checks pass", (t) => {
  withEnv(t, { AGENTRUN_CLAUDE_AGENT_STANDIN: "1" });
  // An endpoint with a list of no items (an Apify actor's), offered as the list or its JSON text (runner/unshaped-input.ts).
  const shapeless = monidForClaim({ "monid:apify/scraper/run": { description: "Scrape.", input: { type: "object", properties: { body: { type: "object", properties: { searchTerms: { type: "array" } } } } }, usd: 0.01 } }, {}, () => localWorkspace("/nonexistent/work")).tools;
  assert.deepEqual(shapeless[0].inputSchema.properties.body.properties.searchTerms.anyOf, [{ type: "array" }, { type: "string" }]);
  const spec = { key: "run:x", label: "x", system: ["x"], context: "fresh", tools: [...hostToolsOf(RUN, ["read"], ctx, new Map(), registrations()), ...monid(), ...shapeless] };
  const provider = { origin: "https://api.example", credential: () => "" };
  assert.deepEqual(codexAdapter({ model: "gpt-6-luna", provider, standIn: { command: "true" } }).check(spec), []);
  assert.deepEqual(claudeAgentAdapter({ model: "claude-haiku-5-5", provider, standIn: { command: "true" }, sdk: {} }).check(spec), []);
});

test("an error, a refusal and a write's result name a path in the run's directory relative to the workspace (../ beside it); a path outside the run's directory stays as given", () => {
  const work = "/data/runs/01a/work";
  const real = "/real/data/runs/01a/work";
  const cases = [
    [`${work}/../escape.md: outside the workspace ${work}`, "../escape.md: outside the workspace"],
    [`/data/runs/01a/escape.md: outside the workspace ${work}`, "../escape.md: outside the workspace"],
    [`link: outside the workspace ${real} (it resolves to /etc/passwd)`, "link: outside the workspace (it resolves to /etc/passwd)"],
    [`ENOENT: no such file or directory, open '${real}/notes/three.md'`, "ENOENT: no such file or directory, open 'notes/three.md'"],
    [`Successfully wrote to ${work}/hello.md`, "Successfully wrote to hello.md"],
    [`in ${work}`, "in ."],
    // In the run's directory beside the workspace, a longer name than work/ among them: relative to the workspace.
    ["/data/runs/01a/workers/a", "../workers/a"],
    ["/data/runs/01a/store/run.sqlite: outside the workspace", "../store/run.sqlite: outside the workspace"],
    // Outside the run's directory: another run's, a longer name than the run's own, the same path under another
    // directory, and a path elsewhere, each exactly as given.
    ["/data/runs/01b/work/a.md: outside the workspace", "/data/runs/01b/work/a.md: outside the workspace"],
    ["/data/runs/01ab/x", "/data/runs/01ab/x"],
    [`/x${work}/a`, `/x${work}/a`],
    ["/elsewhere/x.md: outside the workspace", "/elsewhere/x.md: outside the workspace"],
  ];
  for (const [given, said] of cases) assert.equal(workspaceRelative(given, [work, real]), said, given);
});

test("a row's file path is named as a whole path: in the run's directory relative to its work/ (spaces, punctuation, a sibling whose name starts with work's, ..), and anywhere else exactly as given", () => {
  const named = rowPaths("/data/runs/r1");
  const cases = [
    ["/data/runs/r1/work/hello.md", "hello.md"],
    ["/data/runs/r1/work/notes/a b, c (1).md", "notes/a b, c (1).md"],
    ["/data/runs/r1/work", "."],
    ["/data/runs/r1/work/", "."],
    // Siblings of work/ in the run's directory, whose names start with work's: never read as work/ itself.
    ["/data/runs/r1/work 2024/a.md", "../work 2024/a.md"],
    ["/data/runs/r1/work2/a.md", "../work2/a.md"],
    ["/data/runs/r1/work.bak", "../work.bak"],
    // .. resolved, in and out of the run's directory.
    ["/data/runs/r1/work/../escape.md", "../escape.md"],
    ["/data/runs/r1/work/sub/../a.md", "a.md"],
    ["/data/runs/r1", ".."],
    ["/data/runs/r1/work/../../r2/work/a.md", "/data/runs/r1/work/../../r2/work/a.md"],
    // Outside the run's directory, or not absolute: as given.
    ["/data/runs/r10/work/a.md", "/data/runs/r10/work/a.md"],
    ["/data/runs/r1x", "/data/runs/r1x"],
    ["/elsewhere/x.md", "/elsewhere/x.md"],
    ["hello.md", "hello.md"],
    ["../outside.md", "../outside.md"],
  ];
  for (const [given, shown] of cases) assert.equal(named(given), shown, given);
  // A run directory that is not absolute names nothing differently.
  assert.equal(rowPaths("runs/r1")("/data/runs/r1/work/a.md"), "/data/runs/r1/work/a.md");
});

test("the largest image the runner's read answers (pi-env READ_IMAGE_MAX_BYTES) is still one the claude-agent adapter sends: its base64 within the adapter's cap", () => {
  assert.ok(Math.ceil(READ_IMAGE_MAX_BYTES / 3) * 4 <= CLAUDE_AGENT_MAX_IMAGE_BYTES, `${READ_IMAGE_MAX_BYTES} bytes is over ${CLAUDE_AGENT_MAX_IMAGE_BYTES} as base64`);
});

/** A browser registration in pi's tool shape whose call reads its memo, stores `args.tag` and another value, and reads
 *  it again, answering what each read gave. */
const memoProbe = () => ({
  name: "snapshot", description: "d", parameters: { type: "object" },
  async execute(args, api) {
    const before = await api.memo("ran", ctx);
    const first = await api.memo("ran", args.tag, ctx);
    const second = await api.memo("ran", "another", ctx);
    api.output(JSON.stringify({ before: before ?? null, first, second, after: await api.memo("ran", ctx) }));
    return {};
  },
});
const probeCall = (host) => async (tag, callId) => JSON.parse((await host.call({ tag }, { callId, signal: new AbortController().signal })).text);

test("a tool its binding runs once (RUNS_ONCE) has no host row, never runs again after a crash, and its api's memo is the call's own: the first value stored wins", async () => {
  const { hostToolOf, RUNS_ONCE } = await import("../dist/host-tools.js");
  const hostCtx = { context: ctx, results: new Map(), env: async () => ({}) };
  assert.equal(hostToolOf("browser", memoProbe(), hostCtx), undefined, "the browser has no host row: a host binds it only by its own binding");
  const host = hostToolOf("browser", memoProbe(), hostCtx, RUNS_ONCE);
  assert.equal(host.replay, "never", "a call a crash cut off is never run again");
  assert.deepEqual(await probeCall(host)("ar-1", "c1"), { before: null, first: "ar-1", second: "ar-1", after: "ar-1" }, "the first value stored is the one every later read and store answers");
});

test("the second browser call in a run does not see the first call's memo: one binding of the run, two calls, each call's memo empty at its start", async () => {
  const { hostToolOf, RUNS_ONCE } = await import("../dist/host-tools.js");
  // One run's binding: one HostTool, as browserHostTools hands the run's session once, called twice.
  const host = hostToolOf("browser", memoProbe(), { context: ctx, results: new Map(), env: async () => ({}) }, RUNS_ONCE);
  const call = probeCall(host);
  assert.deepEqual(await call("session-of-call-1", "c1"), { before: null, first: "session-of-call-1", second: "session-of-call-1", after: "session-of-call-1" });
  assert.deepEqual(await call("session-of-call-2", "c2"), { before: null, first: "session-of-call-2", second: "session-of-call-2", after: "session-of-call-2" }, "the second call reads no memo of the first's, and stores its own");
  // Two calls at once each hold their own.
  const [a, b] = await Promise.all([call("a", "c3"), call("b", "c4")]);
  assert.deepEqual([a.before, a.after, b.before, b.after], [null, "a", null, "b"], "calls in flight together share no memo either");
});
