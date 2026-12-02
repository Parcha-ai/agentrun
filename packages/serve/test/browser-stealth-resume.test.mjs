// A run's browser policy across claims (tools.ts onConversation, beforeResume). A conversation keeps the policy written
// at its create. A run whose launch now gives no stealth (a launch from before its server stamped one, claimed under the
// closed floor: run-launch.ts launchUnderFloor) must say so in the conversations an earlier claim made, before anything
// resumes: a browser_relaunch asking for Verified is refused in words and nothing is relaunched, as on a conversation
// made now. A run its launch gives stealth keeps its relaunch. The browser runs on a pi-durable Harness on the faux
// browser; both claims open one journal file, as a parked run's claims do.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import * as faux from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { scratch, withEnv } from "./support.mjs";

const { TOOLS, FAUX_BROWSER_ENV } = await import("../dist/tools.js");
const { FAUX_ENV } = await import("../dist/model.js");
const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { hostLifecycle } = await import("../dist/runner/adapter-loop.js");
const { heldRedactor, runnerSecrets, secretRedactor } = await import("../dist/runner/redact.js");
const kernelCap = await import("../../run-adapters/dist/kernel/cap/index.js");

const FAUX_BROWSER = new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname;
const T0 = Date.parse("2026-12-02T20:00:00Z");
/** pi-browser relaunchRefusal's words for a run given no stealth. */
const NO_VERIFIED = /has no Verified session to give/;

/** One claim of the run on the journal at `journal`: the browser bound as the runner binds it (`browserStealth` on its ToolHost, as the
 *  claim's launch gives it), the root opened (made, with onConversation's writes, on the first claim), beforeResume run,
 *  then one turn on `script` (the faux model's tool calls in order). Returns each call's result. */
async function claim(t, journal, dir, script, browserStealth) {
  const store = memorySessionStore();
  const paid = await kernelCap.runCap({ sessions: store, capUsd: () => 10, now: () => T0, modelOf: () => undefined }).tools(await store.open(kernelCap.TOOL_SESSION));
  const root = join(dir, "run");
  mkdirSync(join(root, "work"), { recursive: true });
  const lifecycle = hostLifecycle();
  const registry = createRegistry();
  const env = { [FAUX_ENV]: "faux", [FAUX_BROWSER_ENV]: FAUX_BROWSER, [TOOL_PLANE_ENV]: JSON.stringify({ browser: "browserbase" }) };
  const host = { where: { root, work: join(root, "work"), ref: { id: "run-1" } }, env, redact: heldRedactor(secretRedactor(runnerSecrets(env))), install: (extension) => registry.install(extension), ...lifecycle.register, liveViewers: { put: async () => true, drop: async () => {} }, ledger: { paid, pause: async () => {} }, ...(browserStealth === false ? { browserStealth } : {}) };
  const binding = await TOOLS.browser.bind(host);
  const model = faux.fauxProvider({ models: [{ id: "faux-1" }] });
  const results = [];
  model.setResponses(Array.from({ length: script.length + 2 }, () => (context) => {
    const answered = context.messages.filter((m) => m.role === "toolResult");
    if (answered.length) results.push(answered.at(-1));
    const next = script[answered.length];
    return next ? faux.fauxAssistantMessage([faux.fauxToolCall(next.tool, next.args ?? {})], { stopReason: "toolUse" }) : faux.fauxAssistantMessage([faux.fauxText("done")], { stopReason: "stop" });
  }));
  const models = createModels();
  models.setProvider(model.provider);
  const harness = await Harness.open(await openNodeSqliteStorage(journal), { models, registry, onReport: () => {} }, ctx);
  try {
    const conversation = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" }, tools: binding.tools }, init: async (tx, id) => { for (const write of lifecycle.onConversation) await write(tx, Number(id)); } });
    for (const settle of lifecycle.beforeResume) await settle(harness);
    if (script.length) await (await conversation.submit({ type: "input", content: "Browse." }, ctx)).wait(ctx);
  } finally {
    for (const stop of lifecycle.beforeRelease) await stop(harness).catch(() => undefined);
    await harness.close(ctx).catch(() => undefined);
  }
  return results;
}

const said = (result) => JSON.stringify(result?.content ?? result);

for (const [stealth, refused] of [[false, true], [undefined, false]]) {
  test(`a conversation made on a claim whose launch named no browser stealth, claimed again ${stealth === false ? "under the closed floor (no stealth): a relaunch asking for Verified is refused in words, nothing relaunched" : "with stealth: its relaunch asking for Verified goes ahead"}`, { timeout: 120_000 }, async (t) => {
    const dir = await scratch(t);
    withEnv(t, { FAUX_BROWSER_LOG: join(dir, "browser.jsonl") }, ["FAUX_BROWSER_LOG"]);
    writeFileSync(join(dir, "browser.jsonl"), "");
    const journal = join(dir, "journal.sqlite");
    // The first claim, on a server that stamped no stealth: the root's policy is the browser's default.
    await claim(t, journal, dir, [], undefined);

    const [relaunch] = await claim(t, journal, dir, [{ tool: "browser_relaunch", args: { verified: true } }], stealth);

    assert.ok(relaunch, "the relaunch was answered");
    if (refused) {
      assert.match(said(relaunch), NO_VERIFIED, `refused in words: ${said(relaunch).slice(0, 400)}`);
      assert.match(said(relaunch), /Nothing was relaunched/);
    } else {
      assert.doesNotMatch(said(relaunch), NO_VERIFIED, `a run given stealth is not refused: ${said(relaunch).slice(0, 400)}`);
      assert.match(said(relaunch), /\\"ok\\":true.*\\"verified\\":true/, `its Verified session made: ${said(relaunch).slice(0, 400)}`);
    }
  });
}
