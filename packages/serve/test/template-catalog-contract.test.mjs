import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { KEY } from "./fixtures/faux-monid.mjs";
import { raw } from "./store-target.mjs";
import { scratch, serve, serverLog, withEnv } from "./support.mjs";

const gatewayKey = "synthetic-template-gateway";
const clean = (text) => {
  for (const value of [KEY, gatewayKey]) assert.ok(!text.includes(value), "fixture value escaped");
};
const manifest = (extra) => `---
name: reader
version: 1.0.0
description: Reads a note.
${extra}
---
Read the note.
`;

async function catalog(t, extra, options = {}) {
  const log = serverLog(t);
  const templates = await scratch(t);
  mkdirSync(join(templates, "reader"));
  writeFileSync(join(templates, "reader", "agent.md"), manifest(extra));
  const server = await serve(t, { templates, runner: false, ...options });
  t.after(() => clean(log.text()));

  // Send malformed JSON even on GET. Neither lookup needs to open the body.
  const read = (method, path, status, body, headers = {}) => new Promise((resolve, reject) => {
    const bytes = typeof body === "string" ? body : JSON.stringify(body);
    const req = request(server.baseUrl + path, { method, headers: {
      authorization: `Bearer ${server.token}`, "x-request-id": "catalog",
      ...(bytes && { "content-type": "application/json", "content-length": Buffer.byteLength(bytes) }), ...headers,
    } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk)).on("end", () => resolve({
        status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString(),
      }));
    });
    req.on("error", reject).end(bytes);
  }).then((reply) => {
    clean(reply.text + JSON.stringify(reply.headers));
    assert.equal(reply.status, status, reply.text);
    return reply;
  });
  return { ...server, read };
}

test("missing template wins before a bad body on detail and apply", async (t) => {
  const { read } = await catalog(t, "tools: []");
  for (const [method, path] of [["GET", "/templates/gone"], ["POST", "/templates/gone/apply"]]) {
    const { text } = await read(method, path, 404, "{");
    assert.equal(text, JSON.stringify({ error: { code: "not_found", message: "no template gone: GET /v2/templates lists them", retryable: false, request_id: "catalog" } }));
  }
});

test("sample bytes and catalog reads follow the request's workspace", async (t) => {
  const { read } = await catalog(t, "tools: []", { apiOnly: true });
  const here = { "agentrun-workspace": "one" };
  const away = { "agentrun-workspace": "two" };
  const content = manifest('tools: []\nsamples: [{ name: one, title: Note, files: [samples/é.txt], input: { content: "Read." } }]').replace("name: reader", "name: note");
  const uploaded = await read("POST", "/templates/import", 201, { files: [
    { path: "agent.md", encoding: "utf8", content }, { path: "samples/é.txt", encoding: "utf8", content: "café" },
  ] }, here);
  const id = JSON.parse(uploaded.text).template.id;
  const sample = "/templates/" + encodeURIComponent(id) + "/samples/";
  const { text, headers } = await read("GET", sample + "%C3%A9.txt", 200, undefined, here);
  assert.equal(text, "café");
  assert.equal(headers["content-disposition"], "attachment; filename=\"_.txt\"; filename*=UTF-8''%C3%A9.txt");
  assert.deepEqual([headers["content-length"], headers["x-content-type-options"], headers["cache-control"]], ["5", "nosniff", "no-store"]);
  for (const [file, scope] of [["%ZZ", here], ["%C3%A9.txt", away]]) {
    const denied = await read("GET", sample + file, 404, undefined, scope);
    assert.equal(JSON.parse(denied.text).error.message, `no sample file samples/${scope === here ? file : "é.txt"} in template ${id}: GET /v2/templates/{template} lists its samples`);
  }
  for (const scope of [away, here]) {
    const list = JSON.parse((await read("GET", "/templates", 200, undefined, scope)).text).templates;
    assert.deepEqual(list.map((pkg) => pkg.id), scope === here ? ["reader", id] : ["reader"]);
    const detail = JSON.parse((await read("GET", "/templates/reader", 200, undefined, scope)).text);
    assert.deepEqual(list[0].model_tiers_here, detail.template.model_tiers_here);
  }
});

test("the same dry-run key sees a Monid key added and removed after startup", async (t) => {
  withEnv(t, {}, ["MONID_API_KEY"]);
  const fauxMonid = new URL("./fixtures/faux-monid.mjs", import.meta.url).pathname;
  const { read, api } = await catalog(t, 'harness: [codex]\ntools: ["monid:faux/person/enrich"]', { fauxMonid });
  const missing = async () => JSON.parse((await read("POST", "/templates/reader/apply", 200, { dry_run: true }, { "idempotency-key": "live" })).text).plan.missing_secrets;
  assert.deepEqual(await missing(), ["MONID_API_KEY"]);
  for (const method of ["PUT", "DELETE"]) {
    const reply = await api(method, "/settings/tool-keys/monid", method === "PUT" ? { values: { MONID_API_KEY: KEY } } : undefined);
    clean(JSON.stringify(reply));
    assert.equal(reply.status, 204);
    assert.deepEqual(await missing(), method === "PUT" ? [] : ["MONID_API_KEY"]);
  }
});

test("a dry run keeps the cap warning last and spends no apply key", async (t) => {
  withEnv(t, { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL: "not-a-catalog-model", AGENT_MODEL_API_KEY: gatewayKey },
    ["AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"]);
  const { read, data } = await catalog(t, `tools: [read]
model: { tier: strong }
budget: { per_run_usd: 0.5 }
mcp:
  - { source: url, toolkit: fake, tools: [add], required: false }
triggers:
  - name: daily
    source: { kind: schedule, cron: "0 9 * * *", timezone: UTC }
    target: { kind: start_run, input: { content: "Read." } }`, { faux: undefined });
  const db = await raw(join(data, "store.sqlite"), { readOnly: true });
  t.after(() => db.close());
  const kept = join(data, ".idempotency.json");
  const counts = async () => {
    const rows = await db.get("SELECT (SELECT COUNT(*) FROM agents) AS agents, (SELECT COUNT(*) FROM revisions) AS revisions, (SELECT COUNT(*) FROM triggers) AS triggers");
    return [Number(rows.agents), Number(rows.revisions), Number(rows.triggers), existsSync(kept) ? JSON.parse(readFileSync(kept, "utf8")).entries.length : 0];
  };
  const apply = async (body, status = 200) => JSON.parse((await read("POST", "/templates/reader/apply", status, body, { "idempotency-key": "one" })).text);
  const dry = { dry_run: true };
  const before = await read("POST", "/templates/reader/apply", 200, dry, { "idempotency-key": "one" });
  assert.equal((await read("POST", "/templates/reader/apply", 200, dry, { "idempotency-key": "one" })).text, before.text);
  const { plan } = JSON.parse(before.text);
  assert.deepEqual(plan.unmatched_mcp, [{ source: "url", toolkit: "fake", required: false }]);
  assert.deepEqual(plan.warnings.map((issue) => issue.field), ["mcp.fake", "definition.model"]);
  assert.match(plan.warnings.at(-1).message, /has no price here/);
  assert.deepEqual(plan.triggers, [{ name: "daily", kind: "schedule", action: "create" }]);
  assert.deepEqual(await counts(), [0, 0, 0, 0]);
  const made = await apply({}, 201);
  assert.equal((await apply({}, 201)).agent_id, made.agent_id);
  assert.deepEqual((await apply(dry)).plan.twins, [made.agent_id]);
  const update = { ...dry, agent_id: made.agent_id };
  const revised = (await apply(update)).plan;
  assert.deepEqual([revised.action, revised.triggers[0].action], ["revise", "update"]);
  assert.equal((await apply({ ...update, revision: "stale" }, 412)).error.code, "precondition_failed");
  assert.deepEqual(await counts(), [1, 1, 1, 1]);
});
