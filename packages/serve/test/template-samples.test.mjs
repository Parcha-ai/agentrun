// GET /v2/templates/{template}/samples/{file}: a file a template package's sample names (templates.test.mjs checks the
// samples themselves), served byte for byte as a download, for a run on the sample: its files uploaded and attached
// land at inputs/<file>. A package an upload kept is served the same way.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { scratch, serve } from "./support.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const WORKFLOW = {
  v: 2, name: "notes-check",
  schemas: {
    Input: { type: "object", required: ["documents"], properties: { documents: { type: "array", minItems: 1, items: { type: "string" } } } },
    Count: { type: "object", required: ["documents"], properties: { documents: { type: "integer" } } },
  },
  input: { schemaId: "Input" }, output: { schemaId: "Count", path: "count" },
  root: { node: "code", label: "count", as: "count", code: "(s) => ({ documents: s.documents.length })" },
};
const TWO = { name: "two-notes", title: "Two short notes", files: ["samples/a.txt", "samples/b.txt"], input: { documents: ["inputs/a.txt", "inputs/b.txt"] } };

/** The package notes-check in `root`, with `samples` (as JSON, which YAML reads) and its two sample files. Its folder. */
function notes(root, samples) {
  const dir = join(root, "notes-check");
  mkdirSync(join(dir, "samples"), { recursive: true });
  writeFileSync(join(dir, "agent.md"), `---\nname: notes-check\nversion: 0.1.0\ndescription: Counts the notes it is given.\nworkflow: notes.workflow.json\nsamples: ${JSON.stringify(samples)}\n---\n`);
  writeFileSync(join(dir, "notes.workflow.json"), JSON.stringify(WORKFLOW));
  writeFileSync(join(dir, "samples", "a.txt"), "Buy milk.\n");
  writeFileSync(join(dir, "samples", "b.txt"), "Call the bank.\n");
  return dir;
}

/** `bytes` uploaded as `path` (POST /v2/files?path=): the file's id. */
function upload(server, path, bytes) {
  return new Promise((resolve, reject) => {
    const req = request(`${server.baseUrl}/files?path=${encodeURIComponent(path)}`, { method: "POST", agent: false, headers: { authorization: `Bearer ${server.token}`, "content-type": "text/plain", "content-length": bytes.length } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk) => (text += chunk)).on("end", () => (res.statusCode === 201 ? resolve(JSON.parse(text).file.file_id) : reject(new Error(`upload ${path}: ${res.statusCode} ${text}`))));
    });
    req.once("error", reject).end(bytes);
  });
}

test("a package's samples are listed and served byte for byte, a run on a sample's files reaches an end, and an upload keeps them", { timeout: 120_000 }, async (t) => {
  const root = await scratch(t);
  const dir = notes(root, [TWO]);
  const server = await serve(t, { templates: root });
  const listed = (await server.api("GET", "/templates")).body.templates.find((one) => one.name === "notes-check");
  assert.deepEqual(listed.samples, [{ name: "two-notes", title: "Two short notes", files: [{ path: "samples/a.txt", size: 10 }, { path: "samples/b.txt", size: 15 }], input: TWO.input }]);
  const served = await fetch(`${server.baseUrl}/templates/notes-check/samples/b.txt`, { headers: { authorization: `Bearer ${server.token}` } });
  assert.equal(served.status, 200);
  assert.deepEqual([served.headers.get("content-type"), served.headers.get("content-disposition"), served.headers.get("x-content-type-options")], ["text/plain; charset=utf-8", 'attachment; filename="b.txt"', "nosniff"]);
  assert.equal(await served.text(), "Call the bank.\n");
  assert.equal((await fetch(`${server.baseUrl}/templates/notes-check/samples/c.txt`, { headers: { authorization: `Bearer ${server.token}` } })).status, 404, "a file no sample names");
  assert.equal((await fetch(`${server.baseUrl}/templates/notes-check/samples/agent.md`, { headers: { authorization: `Bearer ${server.token}` } })).status, 404, "never a file outside samples/");

  // A run as a person starts one on the sample: its files uploaded and attached, its input as written.
  const applied = await server.api("POST", "/templates/notes-check/apply", { parameters: {} });
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const fileIds = [];
  for (const file of listed.samples[0].files) fileIds.push(await upload(server, file.path.slice("samples/".length), readFileSync(join(dir, file.path))));
  const started = await server.api("POST", `/agents/${applied.body.agent_id}/runs`, { input: listed.samples[0].input, file_ids: fileIds });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  let run;
  for (const end = Date.now() + 60_000; !["completed", "failed", "stopped"].includes(run?.status); await sleep(200)) {
    assert.ok(Date.now() < end, "the run ends within a minute");
    run = (await server.api("GET", `/runs/${started.body.run_id}`)).body;
  }
  assert.deepEqual([run.status, run.result?.output], ["completed", { documents: 2 }], JSON.stringify(run.error));
  const files = (await server.api("GET", `/runs/${run.run_id}/files`)).body.files.map((f) => f.path);
  for (const name of ["inputs/a.txt", "inputs/b.txt"]) assert.ok(files.includes(name), `${name} was attached`);

  // An upload of the package keeps its samples/ files and serves them as the bundled one does.
  const packageFiles = ["agent.md", "notes.workflow.json", "samples/a.txt", "samples/b.txt"].map((path) => ({ path, encoding: "base64", content: readFileSync(join(dir, path)).toString("base64") }));
  const imported = await server.api("POST", "/templates/import", { files: packageFiles });
  assert.equal(imported.status, 201, JSON.stringify(imported.body));
  assert.equal(imported.body.template.samples.length, 1);
  const kept = await fetch(`${server.baseUrl}/templates/${encodeURIComponent(imported.body.template.id)}/samples/a.txt`, { headers: { authorization: `Bearer ${server.token}` } });
  assert.deepEqual([kept.status, await kept.text()], [200, "Buy milk.\n"]);
});
