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
const TWO = { name: "two-notes", title: "A note and a scan", files: ["samples/a.txt", "samples/b.bin"], input: { documents: ["inputs/a.txt", "inputs/b.bin"] } };
const CERT = { name: "certificate", title: "A certificate named in Chinese", files: ["samples/证书.txt"], input: { documents: ["inputs/证书.txt"] } };
/** A binary sample: every byte value once, which no text decoding keeps. */
const BYTES = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

/** The package notes-check in `root`, with `samples` (as JSON, which YAML reads) and its sample files. Its folder. */
function notes(root, samples) {
  const dir = join(root, "notes-check");
  mkdirSync(join(dir, "samples"), { recursive: true });
  writeFileSync(join(dir, "agent.md"), `---\nname: notes-check\nversion: 0.1.0\ndescription: Counts the notes it is given.\nworkflow: notes.workflow.json\nsamples: ${JSON.stringify(samples)}\n---\n`);
  writeFileSync(join(dir, "notes.workflow.json"), JSON.stringify(WORKFLOW));
  writeFileSync(join(dir, "samples", "a.txt"), "Buy milk.\n");
  writeFileSync(join(dir, "samples", "b.bin"), BYTES);
  writeFileSync(join(dir, "samples", "证书.txt"), "Certificate.\n");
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
  const dir = notes(root, [TWO, CERT]);
  const server = await serve(t, { templates: root });
  const auth = { headers: { authorization: `Bearer ${server.token}` } };
  const listed = (await server.api("GET", "/templates")).body.templates.find((one) => one.name === "notes-check");
  assert.deepEqual(listed.samples, [{ ...TWO, files: [{ path: "samples/a.txt", size: 10 }, { path: "samples/b.bin", size: 256 }] }, { ...CERT, files: [{ path: "samples/证书.txt", size: 13 }] }]);
  const served = await fetch(`${server.baseUrl}/templates/notes-check/samples/b.bin`, auth);
  assert.equal(served.status, 200);
  assert.deepEqual([served.headers.get("content-type"), served.headers.get("content-disposition"), served.headers.get("x-content-type-options")], ["application/octet-stream", "attachment; filename=\"b.bin\"; filename*=UTF-8''b.bin", "nosniff"]);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), BYTES, "byte for byte");
  // A name past Latin-1 is a header's filename* (RFC 6266), with an ASCII stand-in beside it.
  const named = await fetch(`${server.baseUrl}/templates/notes-check/samples/${encodeURIComponent("证书.txt")}`, auth);
  assert.deepEqual([named.status, named.headers.get("content-disposition"), await named.text()], [200, "attachment; filename=\"__.txt\"; filename*=UTF-8''%E8%AF%81%E4%B9%A6.txt", "Certificate.\n"]);
  assert.equal((await fetch(`${server.baseUrl}/templates/notes-check/samples/c.txt`, auth)).status, 404, "a file no sample names");
  assert.equal((await fetch(`${server.baseUrl}/templates/notes-check/samples/agent.md`, auth)).status, 404, "never a file outside samples/");
  for (const bad of ["%", "%ZZ"]) assert.equal((await fetch(`${server.baseUrl}/templates/notes-check/samples/${bad}`, auth)).status, 404, `a name that is not percent-encoding (${bad}) names no file`);

  // A run as a person starts one on the sample: its files uploaded and attached, its input as written.
  const applied = await server.api("POST", "/templates/notes-check/apply", { parameters: {} });
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const fileIds = [];
  // Each file as the route serves it, so the run reads what a person's download gave them.
  for (const file of listed.samples[0].files) {
    const name = file.path.slice("samples/".length);
    fileIds.push(await upload(server, name, Buffer.from(await (await fetch(`${server.baseUrl}/templates/notes-check/samples/${encodeURIComponent(name)}`, auth)).arrayBuffer())));
  }
  const started = await server.api("POST", `/agents/${applied.body.agent_id}/runs`, { input: listed.samples[0].input, file_ids: fileIds });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  let run;
  for (const end = Date.now() + 60_000; !["completed", "failed", "stopped"].includes(run?.status); await sleep(200)) {
    assert.ok(Date.now() < end, "the run ends within a minute");
    run = (await server.api("GET", `/runs/${started.body.run_id}`)).body;
  }
  assert.deepEqual([run.status, run.result?.output], ["completed", { documents: 2 }], JSON.stringify(run.error));
  const files = (await server.api("GET", `/runs/${run.run_id}/files`)).body.files.map((f) => f.path);
  for (const name of ["inputs/a.txt", "inputs/b.bin"]) assert.ok(files.includes(name), `${name} was attached`);
  const attached = await fetch(`${server.baseUrl}/runs/${run.run_id}/files/inputs/b.bin`, auth);
  assert.deepEqual(Buffer.from(await attached.arrayBuffer()), BYTES, "the run holds the sample's bytes as the package does");

  // An upload of the package keeps its samples/ files and serves them as the bundled one does.
  const packageFiles = ["agent.md", "notes.workflow.json", "samples/a.txt", "samples/b.bin", "samples/证书.txt"].map((path) => ({ path, encoding: "base64", content: readFileSync(join(dir, path)).toString("base64") }));
  const imported = await server.api("POST", "/templates/import", { files: packageFiles });
  assert.equal(imported.status, 201, JSON.stringify(imported.body));
  assert.equal(imported.body.template.samples.length, 2);
  const kept = await fetch(`${server.baseUrl}/templates/${encodeURIComponent(imported.body.template.id)}/samples/a.txt`, auth);
  assert.deepEqual([kept.status, await kept.text()], [200, "Buy milk.\n"]);
});
