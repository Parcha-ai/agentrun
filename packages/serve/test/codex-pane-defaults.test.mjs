// EXPERIMENTAL (runner/codex-attach.ts): what the terminal session's config makes the pinned Codex ask its model for when
// nobody chose it. app-server is the real one, on the session's own config; the model is a stand-in on loopback.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { codexBinary, verifyCodexBinary, wellFormed } from "@parcha/agentrun-harness-codex";
import { paneCatalog, sessionConfig } from "../dist/runner/codex-attach.js";
import { openCodex } from "./fixtures/codex-upstream.mjs";

const found = codexBinary();
const verified = verifyCodexBinary(found ? { path: found } : undefined);
const skip = verified instanceof Error && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== "1" ? verified.message : false;

/** The first request a session on `model` sends its model, at `effort` when the run set one. */
async function asked(t, model, effort) {
  const seen = [];
  const gateway = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method !== "POST") return void res.writeHead(404).end();
    seen.push(JSON.parse(body));
    const done = { type: "response.completed", response: { id: "r", object: "response", status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } };
    res.writeHead(200, { "content-type": "text/event-stream" }).end(`event: ${done.type}\ndata: ${JSON.stringify(done)}\n\n`);
  });
  await once(gateway.listen(0, "127.0.0.1"), "listening");
  t.after(() => gateway.close());
  const { client, threadId, answer, stderr } = await openCodex(t, verified.path, ["app-server"], wellFormed, async (home) => {
    const skill = join(home, ".agents", "skills", "tidy");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "---\nname: tidy\ndescription: Folds the laundry by colour.\n---\nFold.\n");
    const catalog = await paneCatalog(verified.path, model, process.env.PATH);
    const catalogFile = catalog && join(home, "model-catalog.json");
    if (catalogFile) writeFileSync(catalogFile, catalog);
    return sessionConfig({ model, ...(effort ? { effort } : {}), ...(catalogFile ? { catalogFile } : {}), proxyUrl: `http://127.0.0.1:${gateway.address().port}`, keyEnv: "NONE_KEY" });
  });
  client.send({ id: 2, method: "turn/start", params: { threadId, input: [{ type: "text", text: "hello" }] } });
  assert.ok((await answer(2))?.result, `the turn started: ${stderr.join("").slice(-400)}`);
  for (const until = Date.now() + 20_000; !seen.length && Date.now() < until; ) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(seen.length, `the turn reached the model: ${stderr.join("").slice(-400)}`);
  return { effort: seen[0].reasoning?.effort, summary: seen[0].reasoning?.summary, verbosity: seen[0].text?.verbosity, described: JSON.stringify(seen[0]).includes("Folds the laundry by colour.") };
}

test("the pinned Codex on the terminal session's config: GPT-6.3 Astra, which people ran before Codex's catalog listed it, is asked for no effort and no verbosity nobody set, and for summaries; skills keep their descriptions", { timeout: 90_000, skip }, async (t) => {
  assert.deepEqual(await asked(t, "openai/gpt-6.3-astra"), { effort: undefined, summary: "auto", verbosity: undefined, described: true });
});

test("the pinned Codex on the terminal session's config: an effort the run set is sent as it is", { timeout: 90_000, skip }, async (t) => {
  assert.deepEqual(await asked(t, "openai/gpt-6.3-astra", "high"), { effort: "high", summary: "auto", verbosity: undefined, described: true });
});

test("only a model of that kind has a catalog of the session's own; a Codex that gives none is logged, and the session runs on Codex's", async () => {
  const lines = [];
  assert.equal(await paneCatalog("/nowhere/codex", "gpt-6-luna", "", (line) => lines.push(line)), undefined);
  assert.deepEqual(lines, [], "another model: Codex is not asked");
  assert.equal(await paneCatalog("/nowhere/codex", "gpt-6.3-astra", "", (line) => lines.push(line)), undefined);
  assert.match(lines.join("\n"), /model catalog could not be read/);
});
