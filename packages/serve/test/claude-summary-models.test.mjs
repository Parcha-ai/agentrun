// Every Claude model of the catalog, on the pinned Claude CLI, at the window a run on it is told: a long conversation is
// summarised, summarised again, and goes on with the person's next message; no summary is refused by the session's model
// proxy (what a CLI sends with one differs by model), no result is withheld, no request passes the window. The provider
// is a local fake that counts four characters a token: no network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { claudeAgentAdapter, verifyClaudeAgent } from "@parcha/agentrun-harness-claude";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";

const { catalogPrices, vendorWindow } = await import("../dist/model.js");

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === "1";
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const skip = problem && !required ? problem : false;

const catalog = await catalogPrices();
const MODELS = [...new Set([...catalog].filter(([id, listed]) => id.startsWith("claude-") && listed.some((one) => one.provider === "anthropic")).map(([id]) => id))].sort();
/** Where the CLI summarises: 400,000 on a model of a million tokens, the window of a smaller one or of one it holds to it. */
const LONG = 400_000;
const windowOf = (id) => (/-4-6$/.test(id) ? 200_000 : Math.min(LONG, vendorWindow(catalog, id, "anthropic")));

const tokensOf = (request) => Math.ceil(JSON.stringify(request.body).length / 4);
const asksSummary = (request) => /Respond with TEXT ONLY/.test(JSON.stringify(request.messages.slice(-3).map((m) => m.content)));

test("the catalog's Claude models are the ones this file expects to run", () => {
  assert.ok(MODELS.length >= 14 && MODELS.includes("claude-opus-5-6") && MODELS.includes("claude-haiku-5-5") && MODELS.includes("claude-fable-5-2"), MODELS.join(", "));
});

describe("each model", { concurrency: 4 }, () => {
  for (const model of MODELS) {
    const window = windowOf(model);
    test(`${model}: summarised twice at ${window}, then a second message`, { skip, timeout: 90_000 }, async (t) => {
      const root = mkdtempSync(join(tmpdir(), "agentrun-claude-models-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const sizes = [], summarisedAt = [], logged = [], notices = [];
      let withheld = 0, reads = 0, more = false;
      const provider = await fakeAnthropic({ usage: (request) => ({ input_tokens: tokensOf(request), output_tokens: 20 }), reply: (request) => {
        sizes.push(tokensOf(request));
        withheld = Math.max(withheld, JSON.stringify(request.messages).split("[not shown").length - 1);
        if (asksSummary(request)) return summarisedAt.push(sizes.at(-1)), { text: `<summary>SUMMARY-${summarisedAt.length}</summary>` };
        if (more || (summarisedAt.length >= 2 && reads >= 2)) return { text: more ? "second answer" : "first answer" };
        reads = summarisedAt.length >= 2 ? reads + 1 : 0;
        return { tools: Array.from({ length: 5 }, () => ({ name: "mcp__hands__read", input: {} })) };
      } });
      t.after(() => provider.close());
      const tool = { name: "read", description: "Reads the next file.", inputSchema: { type: "object", properties: {} }, replay: "never", call: async () => ({ text: "word ".repeat(20_000) }) };
      const store = memorySessionStore();
      const adapter = claudeAgentAdapter({ model, provider: { origin: provider.url, credential: () => "provider-secret" }, sessionsDir: root, log: (message, detail) => logged.push(`${message} ${JSON.stringify(detail ?? {})}`) });
      const session = await adapter.open({ key: "step:models", label: "models", system: ["Answer briefly."], tools: [tool], context: "fresh", contextWindow: vendorWindow(catalog, model, "anthropic") }, { store, writer: await store.open("step:models"), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: (event) => void (event.type === "notice" && notices.push(event.text)) });
      t.after(() => session.close());
      await session.send("Read the files.");
      assert.deepEqual(await session.turnEnd(), { status: "completed" });
      more = true;
      await session.send("And now?");
      assert.deepEqual(await session.turnEnd(), { status: "completed" });
      const last = JSON.stringify(provider.messages().at(-1).messages);
      t.diagnostic(`${model}: summarised at ${summarisedAt.join(" and ")} tokens, largest request ${Math.max(...sizes)}`);
      assert.equal(summarisedAt.length, 2);
      assert.ok(last.includes("SUMMARY-2") && last.includes("And now?") && !last.includes("SUMMARY-1"), "the second message is read after the second summary");
      for (const at of summarisedAt) assert.ok(at > window * 0.55 && at < window - 16_384, `${at} tokens of ${window}`);
      assert.ok(Math.max(...sizes) < window, `${Math.max(...sizes)} tokens sent on ${window}`);
      assert.equal(withheld, 0);
      assert.deepEqual(notices, ["Summarized older context", "Summarized older context"], "one step of the run for each summary, and no other word");
      assert.deepEqual(logged.filter((line) => /could not summarise|: refused .*v1\/messages/.test(line)), [], "no request of the CLI was refused on the way");
    });
  }
});
