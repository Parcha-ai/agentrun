// A workflow run's files: its own folder, the one GET /runs/{id}/files serves. The pages pdf_pages draws land there (never
// in the server's read-only documents folder), so the page a decision saw opens from the run; a file attached with
// file_ids is copied into its inputs/ at its claim, as an agentic run's is, and a later claim copies nothing again. A
// run's own process copies nothing: its runner placed the files before it started.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { anthropicPolicy } from "@parcha/agentrun-harness-claude";
import { flowAgent, follow, scratch, serve, withEnv } from "./support.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { workflowSpecOf } = await import("../dist/runner/workflow-spec.js");
const { setHeld } = await import("../dist/runner/held.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { runFolder } = await import("../dist/workspace/paths.js");
const { UPLOADS_DIR } = await import("../dist/uploads.js");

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

/** A one-page PNG drawn with Ghostscript. */
function png(file, title) {
  const ps = `${file}.ps`;
  execFileSync("sh", ["-c", `cat > '${ps}'`], { input: `%!PS\n/Helvetica findfont 20 scalefont setfont\n72 700 moveto (${title}) show\nshowpage\n` });
  execFileSync("gs", ["-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=png16m", "-r20", `-sOutputFile=${file}`, ps]);
}

/** Each image judged as it is, by its name and the image itself: no pdf_pages between the documents and the decision. */
const imageFlow = {
  v: 2, name: "images",
  schemas: {
    In: { type: "object", required: ["documents"], properties: { documents: { type: "array", items: { type: "string" } } } },
    Verdict: { type: "object", additionalProperties: false, required: ["valid"], properties: { valid: { type: "boolean", description: "Does page show a whole document?" } } },
    Out: { type: "object", required: ["count"], properties: { count: { type: "integer" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Out", path: "result" },
  root: {
    node: "chain",
    steps: [
      {
        node: "map", label: "each", itemsPath: "documents", as: "verdicts", resultPath: "verdict", maxConcurrency: 1,
        body: { node: "judge", label: "check", state: { name: "{item}", page: "page" }, images: { page: "{item}" }, out: "Verdict", as: "verdict" },
      },
      { node: "code", label: "result", code: "(s) => ({ result: { count: s.verdicts.length } })" },
    ],
  },
};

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

test("an image in the documents folder passed straight to a decision loads from there, read-only, and the run completes", async (t) => {
  const dir = await scratch(t);
  const docs = join(dir, "docs");
  await mkdir(join(docs, "scans"), { recursive: true });
  png(join(docs, "scans", "scan.png"), "Scanned page");
  const before = (await readdir(docs, { recursive: true })).sort();
  fakeDecisions(t, dir);
  const server = await serve(t, { documents: docs, fauxJev: FAUX_DECISIONS });
  assert.equal((await server.api("POST", "/agents", flowAgent("images", imageFlow))).status, 201);
  const id = (await server.api("POST", "/agents/images/runs", { input: { documents: ["scans/scan.png"] } })).body.run_id;
  await completes(server, id);
  const graph = (await server.api("GET", `/runs/${id}/graph`)).body;
  assert.equal(graph.decisions.length, 1, "one decision");
  assert.deepEqual(graph.decisions[0].images.map((image) => image.ref), ["scans/scan.png"], "its receipt names the image it saw");
  assert.deepEqual((await readdir(docs, { recursive: true })).sort(), before, "the documents folder gains nothing");
});

test("a decision's image loads from the run's folder first, then the documents folder, and never from outside either", async (t) => {
  const { imageLoader } = await import("../dist/pdf-pages.js");
  const dir = await scratch(t);
  const [work, docs] = [join(dir, "work"), join(dir, "docs")];
  await mkdir(join(work, "pages"), { recursive: true });
  await mkdir(docs);
  png(join(dir, "outside.png"), "Outside");
  png(join(docs, "inside.png"), "Inside");
  await writeFile(join(work, "pages", "both.png"), "the run's own");
  await writeFile(join(docs, "both.png"), "the documents' own");
  await mkdir(join(docs, "pages"));
  await writeFile(join(docs, "pages", "both.png"), "the documents' own");
  await symlink(join(dir, "outside.png"), join(docs, "link.png"));
  const load = imageLoader(work, docs);
  assert.equal(Buffer.from((await load("inside.png")).bytes).subarray(1, 4).toString(), "PNG", "an image in the documents folder loads");
  assert.equal(Buffer.from((await load("pages/both.png")).bytes).toString(), "the run's own", "the run's folder first");
  await assert.rejects(load("../outside.png"), /not a path under the run's work directory or the documents directory/, "a .. never leaves either root");
  await assert.rejects(load("link.png"), /has no file link\.png, nor has the documents directory/, "a link out of the documents folder is not followed out");
  await assert.rejects(imageLoader(work)("inside.png"), /the run's work directory has no file inside\.png$/, "with no documents folder, only the run's folder");
});

/** Root reads every file: the cases that shut a folder to the run's user do not run as root. */
const ROOT = process.getuid?.() === 0 && "root reads every file";

/** A model provider no node of these flows asks. */
const idleProvider = () => ({
  modelId: "faux-idle", api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"i"}`,
  policy: anthropicPolicy({ model: "faux-idle", tools: [] }), price: () => 0,
  capModel: { id: "faux-idle", api: "anthropic-messages", price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 16_384 },
  fetch: async () => { throw new Error("a flow of a call and a decision asked a model"); },
});

test("a workflow claim in a run's own process places nothing: its runner placed the run's files before the process started, and the server's uploads are shut to the run's user", { skip: ROOT }, async (t) => {
  const data = await scratch(t);
  const server = await openSqliteStore({ dataDir: data, role: "server" });
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  const uploads = join(data, UPLOADS_DIR);
  let spec;
  t.after(async () => {
    setHeld(undefined);
    await spec?.release?.().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    await chmod(uploads, 0o700).catch(() => {});
  });
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow: pagesFlow, tools: ["pdf_pages"] } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { documents: ["inputs/attached.pdf"] }, title: "t", place: { mode: "runner" }, files: ["file-attached"] } });
  await server.flush?.();
  // What its runner did before the process started (run-child-host.ts heldFor inputs): the file copied into the run's
  // inputs/ and its hold let go. The server's uploads stay its user's alone, shut to the run's user (another uid's 0700,
  // as this test's own user finds them here).
  const inputs = join(runFolder(data, "agent-1", "run-1"), "inputs");
  await mkdir(inputs, { recursive: true });
  await writeFile(join(inputs, "attached.pdf"), "the runner's copy");
  await mkdir(join(uploads, ".held"), { recursive: true });
  await chmod(uploads, 0o000);
  // The runner's seam as the run's process holds it, with no seal key: it answers nothing this claim asks.
  setHeld(new Proxy({}, { get: (_, name) => (name === "then" || typeof name !== "string" ? undefined : async () => undefined) }));
  spec = await workflowSpecOf({ store, data, env: { PATH: process.env.PATH }, providerOf: idleProvider })({ runId: "run-1", runner: "runner-a" }, { redact: heldRedactor((text) => text) });
  assert.deepEqual(await readdir(inputs), ["attached.pdf"], "the runner's copy stands as it placed it");
  assert.equal(await readFile(join(inputs, "attached.pdf"), "utf8"), "the runner's copy");
});
