// A run's MCP calls on web_fetch's per-host budget (fetch-budget.ts runnerWait), both ways a runner runs a claim: in its
// own process, and each run in a process of its own (run-child-host.ts childLoops), as the CLI's start and the runner
// subcommand run them. A run's process may not read the run's fetch scope (run-child-host.ts STORE_CALLS has no
// runs.fetchScope): its MCP sessions are the runner's (mcp-run.ts mcpWhereHeld, heldFor's mcp), which reads the run's
// group from the store there. A group whose hour another of its runs spent refuses the call unsent, in its account's
// words; another group's run is not held, so the scope was read, never refused as unreadable. The real server and
// runner, a faux model (fixtures/faux-mcp.mjs), a fake MCP server on loopback. No key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { forgetFetchBudgets, runnerAdmit } from "../dist/fetch-budget.js";
import { FETCH_GROUP_HEADER } from "../dist/fetch-group.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, follow, serve, whenFree } from "./support.mjs";

const FAUX_MCP = new URL("./fixtures/faux-mcp.mjs", import.meta.url).pathname;
const TOKEN = `not-a-secret-${"mcp-budget-run-0001"}`;
const group = (name) => ({ [FETCH_GROUP_HEADER]: name });

for (const apart of [false, true]) {
  const where = apart ? "each run in a process of its own" : "in the runner's own process";
  test(`a grouped run's MCP call is refused unsent in its account's words once another run of its group spent the host's hour; another group's run calls it: ${where}`, { timeout: 180_000 }, async (t) => {
    t.after(() => forgetFetchBudgets());
    forgetFetchBudgets({ run: { minute: 100, hour: 100 }, workspace: { minute: 100, hour: 1 }, log: () => undefined });
    const lines = [];
    const log = (line) => void lines.push(line);
    // Apart, the run's process's lines (a store call refused among them, run-child-host.ts storeCall) are childRuns.log's.
    const { api } = await serve(t, { faux: FAUX_MCP, log, ...(apart ? { childRuns: { log } } : {}) });
    const fake = await startFakeMcp({ token: TOKEN });
    t.after(() => fake.close());
    fake.tools.note = { description: "Write a note.", input: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false }, run: ({ text }) => ({ content: [{ type: "text", text: `noted ${text}` }] }) };
    const saved = await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const made = await whenFree(() => api("POST", "/agents", agent("noter", { tools: ["mcp:fake/note"], tool_settings: { "mcp:fake/note": { permission: "allow" } } })));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const notes = () => fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "note").length;
    // Another run of group team:g read the fake's host once on the runner: the group's hour there is spent.
    const host = new URL(fake.url).hostname;
    assert.equal(await runnerAdmit("run-other", async () => ({ name: "team:g", by: "group" }))(host), undefined);
    const answerOf = async (name) => {
      const started = await whenFree(() => api("POST", "/agents/noter/runs", { input: { content: 'Call mcp__fake__note with {"text":"hello"}' } }, group(name)));
      assert.equal(started.status, 202, JSON.stringify(started.body));
      const { last } = await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
      const view = (await api("GET", `/runs/${started.body.run_id}`)).body;
      assert.equal(last.status, "completed", `${JSON.stringify(view.error)}\n${lines.join("\n")}`);
      return view.result?.final_answer ?? "";
    };
    const spent = await answerOf("team:g");
    assert.match(spent, new RegExp(`this account's runs together reached the limit of 1 requests an hour to ${host.replaceAll(".", "\\.")} that MCP tool calls share with web_fetch's new pages, so this call was not sent`), spent);
    assert.equal(notes(), 0, "the refused call was not sent");
    const other = await answerOf("team:h");
    assert.match(other, /noted hello/, `another group's run is not held, its scope read on the runner: ${other}`);
    assert.equal(notes(), 1);
    assert.deepEqual(lines.filter((line) => /asked the store for|may not call the store/.test(line)), [], "nothing the run's process asked of the store was refused");
  });
}
