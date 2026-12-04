// A workflow run's files: its own folder, the one GET /runs/{id}/files serves. The pages pdf_pages draws land there (never
// in the server's read-only documents folder), so the page a decision saw opens from the run; a file attached with
// file_ids is copied into its inputs/ at its claim, as an agentic run's is, and a later claim copies nothing again.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { flowAgent, follow, scratch, serve, withEnv } from "./support.mjs";

/** A fake's key: a stand-in it never checks, held in a name so no key literal sits beside a key variable. */
const STAND_IN = "faux-test-placeholder";
const FAUX_DECISIONS = new URL("../scripts/dwf-smoke/faux-decisions.mjs", import.meta.url).pathname;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A two-page PDF drawn with Ghostscript. */
function pdf(file, title) {
  const ps = `${file}.ps`;
  execFileSync("sh", ["-c", `cat > '${ps}'`], { input: `%!PS\n/Helvetica findfont 20 scalefont setfont\n72 700 moveto (${title}) show\nshowpage\n72 700 moveto (Page two) show\nshowpage\n` });
  execFileSync("gs", ["-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=pdfwrite", `-sOutputFile=${file}`, ps]);
}

/** Each document's first page drawn, then judged by its text and that page's image, one document at a time. */
const pagesFlow = {
  v: 2, name: "pages",
  schemas: {
    In: { type: "object", required: ["documents"], properties: { documents: { type: "array", items: { type: "string" } } } },
    Pages: { type: "object", required: ["pages", "text"], properties: { pages: { type: "array" }, text: { type: "string" } } },
    Verdict: { type: "object", additionalProperties: false, required: ["valid"], properties: { valid: { type: "boolean", description: "Does `text` read as a whole document, judging by page_1?" } } },
    Out: { type: "object", required: ["count"], properties: { count: { type: "integer" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Out", path: "result" },
  root: {
    node: "chain",
    steps: [
      {
        node: "map", label: "each", itemsPath: "documents", as: "verdicts", resultPath: "verdict", maxConcurrency: 1,
        body: { node: "chain", steps: [
          { node: "call", label: "pages", via: "tool", tool: "pdf_pages", args: { path: "{item}", maxPages: 1, dpi: 40 }, out: "Pages", as: "pages", deadline_s: 120 },
          { node: "judge", label: "check", state: { text: "{pages.text}", page: "page_1" }, images: { page_1: "{pages.pages.0.image}" }, out: "Verdict", as: "verdict" },
        ] },
      },
      { node: "code", label: "result", code: "(s) => ({ result: { count: s.verdicts.length } })" },
    ],
  },
};

/** The fake decisions on a stand-in key, their call log in the test's folder. */
function fakeDecisions(t, dir, ms = "50") {
  withEnv(t, { TYPESAFE_API_KEY: STAND_IN, AGENTRUN_SMOKE_DECISION_MS: ms, AGENTRUN_SMOKE_DECISION_CALLS: join(dir, "calls.jsonl") }, ["PARALLEL_API_KEY", "OPENROUTER_API_KEY"]);
}

/** One of the run's files as GET /runs/{id}/files/{path} serves it: its status and bytes. */
function runFile(server, runId, path) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: server.port, path: `/v2/runs/${runId}/files/${path.split("/").map(encodeURIComponent).join("/")}`, agent: false, headers: { authorization: `Bearer ${server.token}` } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk)).on("end", () => resolve({ status: res.statusCode, bytes: Buffer.concat(chunks) }));
    });
    req.once("error", reject).end();
  });
}

/** A file reserved and sent with the server's token: its id. */
async function uploaded(server, path, bytes) {
  const made = await server.api("POST", "/files", { path, size_bytes: bytes.length, content_type: "application/pdf" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const sent = await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: server.port, method: "PUT", path: made.body.upload.url, agent: false, headers: { authorization: `Bearer ${server.token}`, "content-type": "application/octet-stream" } }, (res) => {
      res.resume().on("end", () => resolve(res.statusCode));
    });
    req.once("error", reject).end(bytes);
  });
  assert.equal(sent, 200);
  return made.body.file?.file_id ?? made.body.file_id;
}

/** Followed to its end: completed, else the test fails in the run's own words. */
async function completes(server, runId) {
  const { last } = await follow(server.api, runId, ["completed", "failed", "cancelled"], { deadlineMs: 120_000 });
  if (last.status !== "completed") {
    const run = (await server.api("GET", `/runs/${runId}`)).body;
    assert.fail(`the run ended ${last.status}: ${JSON.stringify(run.error ?? run.output ?? run.summary ?? null)}`);
  }
}

const pagesOf = (files) => files.map((file) => file.path).filter((path) => /^pages\/.+\.png$/.test(path));

test("a workflow run's pages are its own files: listed, served as PNGs, and never written into the documents folder", async (t) => {
  const dir = await scratch(t);
  const docs = join(dir, "docs");
  await mkdir(docs);
  for (const name of ["a", "b"]) pdf(join(docs, `${name}.pdf`), `Document ${name}`);
  const before = (await readdir(docs)).sort();
  fakeDecisions(t, dir);
  const server = await serve(t, { documents: docs, fauxJev: FAUX_DECISIONS });
  assert.equal((await server.api("POST", "/agents", flowAgent("pages", pagesFlow, { tools: ["pdf_pages"] }))).status, 201);
  const id = (await server.api("POST", "/agents/pages/runs", { input: { documents: ["a.pdf", "b.pdf"] } })).body.run_id;
  await completes(server, id);

  const listed = await server.api("GET", `/runs/${id}/files`);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const pages = pagesOf(listed.body.files);
  assert.equal(pages.length, 2, `each document's first page is one of the run's files: ${JSON.stringify(listed.body.files.map((f) => f.path))}`);
  for (const path of pages) {
    const file = await runFile(server, id, path);
    assert.equal(file.status, 200, `${path} opens from the run`);
    assert.equal(file.bytes.subarray(1, 4).toString(), "PNG", `${path} is a PNG`);
  }
  // The page each decision saw is one of the run's files, by the same path.
  const graph = (await server.api("GET", `/runs/${id}/graph`)).body;
  const seen = JSON.stringify(graph.effects ?? []);
  for (const path of pages) assert.ok(seen.includes(path), `pdf_pages answered the page ${path} the run lists`);
  assert.deepEqual((await readdir(docs)).sort(), before, "the documents folder gains nothing");
});

test("a file attached to a workflow run with file_ids is read from its inputs/ on a server with no documents folder", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "attached.pdf");
  pdf(file, "Attached document");
  fakeDecisions(t, dir);
  const server = await serve(t, { fauxJev: FAUX_DECISIONS });
  assert.equal((await server.api("POST", "/agents", flowAgent("attached", pagesFlow, { tools: ["pdf_pages"] }))).status, 201);
  const fileId = await uploaded(server, "attached.pdf", await readFile(file));
  const started = await server.api("POST", "/agents/attached/runs", { input: { documents: ["inputs/attached.pdf"] }, file_ids: [fileId] });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const id = started.body.run_id;
  await completes(server, id);
  const paths = (await server.api("GET", `/runs/${id}/files`)).body.files.map((f) => f.path);
  assert.ok(paths.includes("inputs/attached.pdf"), `the attached file is in the run's inputs/: ${JSON.stringify(paths)}`);
  assert.equal(pagesOf(paths.map((path) => ({ path }))).length, 1, "its page drawn into the run's files");
});

test("a workflow run claimed again after a pause copies its attached file once, and completes", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "attached.pdf");
  pdf(file, "Attached document");
  fakeDecisions(t, dir);
  const server = await serve(t, { fauxJev: FAUX_DECISIONS });
  assert.equal((await server.api("POST", "/agents", flowAgent("again", pagesFlow, { tools: ["pdf_pages"] }))).status, 201);
  const fileId = await uploaded(server, "attached.pdf", await readFile(file));
  const id = (await server.api("POST", "/agents/again/runs", { input: { documents: ["inputs/attached.pdf"] }, file_ids: [fileId] })).body.run_id;
  // Paused before it starts: its first claim takes the pause with its commands and parks at its first call, after its
  // inputs are placed; the resume's claim opens the same folder.
  assert.equal((await server.api("POST", `/runs/${id}/pause`)).status, 200);
  for (const end = Date.now() + 60_000; ; ) {
    const graph = (await server.api("GET", `/runs/${id}/graph`)).body;
    if (graph.run?.status === "paused") break;
    if (graph.run?.endedAt) {
      const run = (await server.api("GET", `/runs/${id}`)).body;
      assert.fail(`the run ended ${run.status} before it parked: ${JSON.stringify(run.error ?? null)}`);
    }
    assert.ok(Date.now() < end, "the run parks within a minute");
    await sleep(100);
  }
  const inputsOf = async () => (await server.api("GET", `/runs/${id}/files`)).body.files.map((f) => f.path).filter((path) => path.startsWith("inputs/"));
  assert.deepEqual(await inputsOf(), ["inputs/attached.pdf"], "its first claim placed the attached file");
  const resumed = await server.api("POST", `/runs/${id}/resume`);
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  await completes(server, id);
  assert.deepEqual(await inputsOf(), ["inputs/attached.pdf"], "one copy of the attached file across both claims");
});
