// Going back from pi 1.11.0: a conversation pi 1.11.0 stored opens and goes on under the pi this workspace runs. Pi 1.11.0
// raised the stored version of a conversation's live state (pi.live, 3 to 4) and of its tool tasks (pi.tool, 4 to 5), and
// an unpatched 1.8.0 refuses both; the workspace's patch of pi-durable (scripts/pnpm-patches) reads them. The
// conversations in the fixture were recorded with pi-durable 1.11.0's own JSONL store and a scripted model: one that
// ended its turn, and three whose process was killed: in a tool call, in an answer, and waiting to retry a failed one.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, Harness, LiveDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { scratch } from "./support.mjs";

const RECORDED = JSON.parse(await readFile(new URL("fixtures/pi-durable-1.11.0-conversations.json", import.meta.url), "utf8"));

async function open(dir, onRequest) {
  const faux = fauxProvider({ models: [{ id: "scripted" }] });
  faux.setResponses(Array.from({ length: 6 }, () => (context) => {
    onRequest(context.messages);
    return fauxAssistantMessage([fauxText("carried on")], { stopReason: "stop" });
  }));
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(defineExtension({
    name: "recorded",
    tools: [defineTool({ name: "slow", description: "slow", parameters: { type: "object", properties: {} }, replay: "safe", execute: async () => ({ content: [{ type: "text", text: "tool ok" }] }) })],
  }));
  const reports = [];
  const storage = await openNodeJsonlStorage(dir, ctx);
  const harness = await Harness.open(storage, { models, registry, onReport: (error) => reports.push(String(error?.message ?? error)) }, ctx);
  return { harness, storage, reports };
}

for (const [state, files] of Object.entries(RECORDED)) {
  test(`a conversation pi 1.11.0 left ${state} goes on here, twice, and is stored in this pi's own version`, { timeout: 30_000 }, async (t) => {
    const dir = join(await scratch(t), state);
    await mkdir(dir, { recursive: true });
    for (const [name, lines] of Object.entries(files)) await writeFile(join(dir, name), lines.map((line) => `${JSON.stringify(line)}\n`).join(""));

    for (const text of ["go on", "and again"]) {
      let sent = [];
      const { harness, storage, reports } = await open(dir, (messages) => { sent = messages; });
      const root = await harness.root(ctx);
      harness.resume();
      const settled = await (await root.submit({ type: "input", content: text, requestId: text }, ctx)).wait(ctx);

      assert.equal(settled.status, "done", JSON.stringify(settled));
      assert.equal(sent.filter((message) => message.role === "user").length, text === "go on" ? 2 : 3, "the model is sent the recorded message and each one since");
      if (state === "tool") assert.ok(sent.some((message) => message.role === "toolResult" && !message.isError), "the call that was cut off ran again and answered");
      assert.deepEqual(reports, []);
      const live = await storage.findDocument({ kind: LiveDoc.definition.kind, scope: { kind: "conversation", conversationId: ROOT_CONVERSATION_ID } }, "current", ctx);
      assert.equal((await storage.document(live.id, "current", ctx)).version, LiveDoc.definition.version);
      await harness.close(ctx);
    }
  });
}
