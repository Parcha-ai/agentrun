// A durable run with the browser tools on the raw-CDP driver, for the rows of a run's sub-agents' tabs
// (sub_agent_tabs*.test.mjs). A call's id begins with who made it: "lead", or a sub-agent's name.
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { cdpDriver } from "@parcha/pi-browser/driver/cdp";
import { createBrowserExtension } from "@parcha/pi-browser/durable";

export const POLICY = { proxies: false, verified: false, captcha: false, geolocation: null, region: null, contextId: null, sessionTimeoutS: 1800, idleReleaseS: 0, batchTimeoutMs: 60_000 };
export const until = async (check, ms = 5000) => {
  let found = await check();
  for (let i = 0; i < ms / 10 && !found; i += 1, found = await check()) await new Promise((resolve) => setTimeout(resolve, 10));
  return found;
};

export async function tabsRun(t, { provider, policy = POLICY, extension = {}, storage, parallel = false }) {
  const browser = createBrowserExtension({
    provider: () => provider, driver: cdpDriver(),
    evidence: { file: async (label, record) => ({ path: `evidence/${label}/${record.tool}.md`, bodyLine: 1 }) },
    caller: (api) => (api.callId.startsWith("lead:") ? undefined : api.callId.split(":")[0]),
    ...extension,
  });
  let pending = null;
  let answered = [];
  let n = 0;
  const model = fauxProvider({ models: [{ id: "faux-1" }] });
  model.setResponses(Array.from({ length: 200 }, () => (context) => {
    if (pending) {
      const next = pending;
      pending = null;
      return fauxAssistantMessage(next.map((one) => fauxToolCall(one.tool, one.args, { id: one.id })), { stopReason: "toolUse" });
    }
    answered = context.messages.filter((message) => message.role === "toolResult");
    return fauxAssistantMessage([fauxText("done")], { stopReason: "stop" });
  }));
  const models = createModels();
  models.setProvider(model.provider);
  const registry = createRegistry();
  // A CLI's sub-agents call at once.
  registry.install(parallel ? { ...browser.extension, tools: browser.extension.tools.map((tool) => ({ ...tool, executionMode: "parallel" })) } : browser.extension);
  const harness = await Harness.open(storage ?? new MemoryStorage(), { models, registry }, ctx);
  const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } }, init: async (tx, id) => { Object.assign(await tx.doc(browser.docs.Config, id), { label: "node-a", run: "run-tabs", policy }); } });
  await browser.reconcile(harness, () => true, ctx);

  const together = async (...made) => {
    const calls = made.map(([who, tool, args = {}]) => ({ who, tool, args, id: `${who}:${tool}-${++n}-${Math.random().toString(36).slice(2, 8)}` }));
    pending = calls;
    answered = [];
    await (await root.submit({ type: "input", content: "go" }, ctx)).wait(ctx);
    return calls.map(({ who, tool, id }) => {
      const answer = answered.find((message) => message.toolCallId === id);
      assert.ok(answer, `${who}'s ${tool} was answered`);
      return { text: (answer.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join(""), isError: answer.isError === true };
    });
  };
  const call = async (who, tool, args = {}) => (await together([who, tool, args]))[0];
  const ok = async (who, tool, args) => {
    const out = await call(who, tool, args);
    assert.equal(out.isError, false, `${who}'s ${tool}: ${out.text}`);
    return out.text;
  };
  const state = async () => (await harness.snapshot(browser.docs.Sessions, root.id, ctx));
  let closed;
  const close = () => (closed ??= browser.close().then(() => harness.close(ctx)));
  return { browser, harness, root, together, call, ok, state, close };
}
