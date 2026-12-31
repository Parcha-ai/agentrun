// A workflow run's files: its own folder, the one GET /runs/{id}/files serves. The pages pdf_pages draws land there (never
// in the server's read-only documents folder), so the page a decision saw opens from the run; a file attached with
// file_ids is copied into its inputs/ at its claim, as an agentic run's is, and a later claim copies nothing again. A
// run's own process copies nothing (its runner placed the files before it started), and a run that began before runs
// had folders of their own keeps the folder it began in. Where the server keeps no run folder on this machine (Archil,
// or a runner with no data directory) and has no documents folder, a run works in a folder of its own under the
// machine's temporary folder, never in the shared temporary folder itself.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pdfPrograms, skipIfMissing } from "../../../scripts/test-program.mjs";
import { anthropicPolicy } from "@parcha/agentrun-harness-claude";
import { flowAgent, follow, scratch, serve, startRun, withEnv } from "./support.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createWorkflowLoop } = await import("../dist/runner/workflow-loop.js");
const { workflowSpecOf } = await import("../dist/runner/workflow-spec.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { setHeld } = await import("../dist/runner/held.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { runFolder, runTempFolder } = await import("../dist/workspace/paths.js");
const { saveArchilSettings } = await import("../dist/archil-settings.js");
const { readOwnFolderMark } = await import("../dist/runner/own-folder-mark.js");
const { UPLOADS_DIR } = await import("../dist/uploads.js");

/** A fake's key: a stand-in it never checks, held in a name so no key literal sits beside a key variable. */
const STAND_IN = "faux-test-placeholder";
const FAUX_DECISIONS = new URL("../scripts/dwf-smoke/faux-decisions.mjs", import.meta.url).pathname;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits up to 10 s, 50 ms apart, for `path` to be gone. A run's end is written before its folder goes (workflow-loop.ts
 *  writeEnd commits the end, then calls the spec's `ended`; the runner's runEnded runs once the row is final), so a test
 *  that saw the row at rest can look before the removal ran. */
async function goneWithin(path, words) {
  for (const end = Date.now() + 10_000; existsSync(path); ) {
    assert.ok(Date.now() < end, `${words}, within 10 s`);
    await sleep(50);
  }
}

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
  if (skipIfMissing(pdfPrograms, t)) return;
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
  if (skipIfMissing(pdfPrograms, t)) return;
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

/** A workflow run with a file attached, paused before it starts and resumed: its attached file copied once across both
 *  claims, and the run completed. `more`: the server's options. The lines its runner
 *  logged. */
async function claimedAgain(t, more = {}) {
  const dir = await scratch(t);
  const file = join(dir, "attached.pdf");
  pdf(file, "Attached document");
  fakeDecisions(t, dir);
  const server = await serve(t, { fauxJev: FAUX_DECISIONS, ...more });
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
  // Paused before its workflow began, its first claim marked nothing on its journal: its next claim, the workflow still
  // not begun, gives it its folder all the same and marks it. A later claim of a begun run reading the mark is the next
  // case's ("the mark").
  const resumed = await server.api("POST", `/runs/${id}/resume`);
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  await completes(server, id);
  assert.deepEqual(await inputsOf(), ["inputs/attached.pdf"], "one copy of the attached file across both claims");
}

test("a workflow run claimed again after a pause copies its attached file once, and completes", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  await claimedAgain(t);
});

test("a workflow run in a process of its own, claimed again after a pause: its runner places the attached file once, and the run completes in its own folder", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const lines = [];
  await claimedAgain(t, { childRuns: { log: (line) => void lines.push(line) } });
  assert.ok(lines.some((line) => /child\.spawn/.test(line)), `each claim ran in a process of its own: ${lines.slice(0, 20).join("\n")}`);
});

test("a workflow run whose workflow begins in a process of its own is marked there: paused after drawing its second page and resumed, in a process of its own again, it decides on that page from its own folder", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const dir = await scratch(t);
  for (const name of ["a", "b"]) pdf(join(dir, `${name}.pdf`), `Document ${name}`);
  // Each decision is filed in calls.jsonl as it is asked, then answered 3 s later: a pause sent meanwhile is applied at
  // the next one, the second document's, its page drawn.
  fakeDecisions(t, dir, "3000");
  // Set here, not left to the faux decisions' first load in this process, which keeps an earlier case's.
  withEnv(t, { AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS: "3000", AGENTRUN_FAUX_SYSTEM_ONE_CALLS: join(dir, "calls.jsonl") });
  const lines = [];
  // No documents folder: a workflow run given one stays in its runner's process (run-child-host.ts staysInRunner).
  const server = await serve(t, { fauxJev: FAUX_DECISIONS, childRuns: { log: (line) => void lines.push(line) } });
  assert.equal((await server.api("POST", "/agents", flowAgent("marked", pagesFlow, { tools: ["pdf_pages"] }))).status, 201);
  const fileIds = [await uploaded(server, "a.pdf", await readFile(join(dir, "a.pdf"))), await uploaded(server, "b.pdf", await readFile(join(dir, "b.pdf")))];
  const started = await server.api("POST", "/agents/marked/runs", { input: { documents: ["inputs/a.pdf", "inputs/b.pdf"] }, file_ids: fileIds });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const id = started.body.run_id;
  const asked = async () => (await readFile(join(dir, "calls.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  for (const end = Date.now() + 120_000; (await asked()) === 0; ) {
    const run = (await server.api("GET", `/runs/${id}`)).body;
    if (["completed", "failed", "cancelled"].includes(run.status)) assert.fail(`the run ended ${run.status} before its first decision: ${JSON.stringify(run.error ?? null)}`);
    assert.ok(Date.now() < end, `its first decision is asked within two minutes: ${run.status}`);
    await sleep(100);
  }
  assert.equal((await server.api("POST", `/runs/${id}/pause`)).status, 200);
  for (const end = Date.now() + 60_000; ; ) {
    const graph = (await server.api("GET", `/runs/${id}/graph`)).body;
    if (graph.run?.status === "paused") break;
    if (graph.run?.endedAt) assert.fail(`the run ended before it parked: ${JSON.stringify((await server.api("GET", `/runs/${id}`)).body)}`);
    assert.ok(Date.now() < end, "the run parks within a minute");
    await sleep(100);
  }
  assert.equal(await asked(), 1, "parked before its second decision");
  assert.deepEqual(await readOwnFolderMark(server.store, id), { begun: true, marked: true, onDisk: false }, "its first claim, in a process of its own, marked it on its journal");
  assert.equal((await server.api("POST", `/runs/${id}/resume`)).status, 200);
  await completes(server, id);
  assert.equal(await asked(), 2, "its second decision asked once, at the resume");
  const listed = (await server.api("GET", `/runs/${id}/files`)).body;
  assert.equal(pagesOf(listed.files).length, 2, `both pages are the run's files: ${JSON.stringify(listed.files.map((f) => f.path))}`);
  assert.ok(lines.filter((line) => /child\.spawn/.test(line)).length >= 2, `each claim ran in a process of its own: ${lines.filter((line) => /step=/.test(line)).join("\n")}`);
});

test("an image in the documents folder passed straight to a decision loads from there, read-only, and opens from the run's files by the ref its receipt names", async (t) => {
  if (skipIfMissing("gs", t)) return;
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
  // The graph links the image as one of the run's files, which hold what the decision saw: the run's folder keeps a copy.
  assert.equal(graph.decisions[0].images[0].url, `/v2/runs/${id}/files/scans/scan.png`);
  const served = await runFile(server, id, "scans/scan.png");
  assert.equal(served.status, 200, "the image the decision saw opens from the run's files");
  assert.deepEqual(served.bytes, await readFile(join(docs, "scans", "scan.png")), "its bytes are the ones the decision saw");
  const listed = (await server.api("GET", `/runs/${id}/files`)).body;
  assert.ok(JSON.stringify(listed).includes("scans/scan.png"), `the run's files list it: ${JSON.stringify(listed).slice(0, 300)}`);
});

test("a decision's image loads from the run's folder first, then the documents folder, and never from outside either", async (t) => {
  if (skipIfMissing("gs", t)) return;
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
  // `keep`: an image read from the documents folder is kept in the run's folder at its ref, byte for byte; one the run's
  // folder holds is read there and left as it is. Without it, the run's folder gains nothing.
  assert.equal(existsSync(join(work, "inside.png")), false, "a loader without keep writes nothing into the run's folder");
  const keeping = imageLoader(work, docs, { keep: true });
  assert.deepEqual(Buffer.from((await keeping("inside.png")).bytes), await readFile(join(docs, "inside.png")));
  assert.deepEqual(await readFile(join(work, "inside.png")), await readFile(join(docs, "inside.png")), "kept in the run's folder at its ref");
  assert.equal(Buffer.from((await keeping("pages/both.png")).bytes).toString(), "the run's own");
  assert.equal((await readFile(join(work, "pages", "both.png"))).toString(), "the run's own", "the run's own is left as it is");
  await writeFile(join(docs, "big.png"), Buffer.alloc((16 << 20) + 1));
  await assert.rejects(load("big.png"), /the image big\.png is over 16 MiB/, "an image in the documents folder is read no further than the cap");
});

test("keep, on a run's folder that misses the image: something already at its ref is never replaced, and a disk that fails fails the load", async (t) => {
  if (skipIfMissing("gs", t)) return;
  const { imageLoader } = await import("../dist/pdf-pages.js");
  const { WorkspaceError } = await import("../dist/workspace/index.js");
  const dir = await scratch(t);
  png(join(dir, "inside.png"), "Inside");
  const bytes = await readFile(join(dir, "inside.png"));
  /** A run's folder whose read misses every ref and whose writeNew answers `created()`: it records each write. */
  const folder = (created) => {
    const calls = { writeNew: [], write: [] };
    const work = {
      read: async (path) => { throw new WorkspaceError("NOT_FOUND", `no ${path}`, { path }); },
      writeNew: async (path, data) => { calls.writeNew.push([path, Buffer.from(data)]); return created(); },
      write: async (path) => { calls.write.push(path); },
    };
    return { work, calls };
  };
  // writeNew answers false: something is already at the ref. It stays: write is never called, and the decision still
  // gets the documents folder's bytes.
  const taken = folder(() => false);
  assert.deepEqual(Buffer.from((await imageLoader(taken.work, dir, { keep: true })("inside.png")).bytes), bytes, "the decision gets the documents' bytes");
  assert.deepEqual(taken.calls.writeNew, [["inside.png", bytes]], "one create, at the image's ref, of its bytes");
  assert.deepEqual(taken.calls.write, [], "never a write over what is there");
  // A disk that fails (UNAVAILABLE, TIMEOUT) fails the load, as a read from it does.
  for (const code of ["UNAVAILABLE", "TIMEOUT"]) {
    const failing = folder(() => { throw new WorkspaceError(code, `the disk answered ${code}`); });
    await assert.rejects(imageLoader(failing.work, dir, { keep: true })("inside.png"), (error) => error instanceof WorkspaceError && error.code === code, `${code} fails the load`);
    assert.deepEqual([failing.calls.writeNew.length, failing.calls.write], [1, []], `${code}: one create tried, no write after it`);
  }
});

/** A steady lease (these cases are about where a run works, not leases), commands handed over within 30 ms. */
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
/** Root reads every file: the cases that shut a folder to the run's user do not run as root. */
const ROOT = process.getuid?.() === 0 && "root reads every file";

/** A model provider no node of these flows asks. */
const idleProvider = () => ({
  modelId: "faux-idle", api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"i"}`,
  policy: anthropicPolicy({ model: "faux-idle", tools: [] }), price: () => 0,
  capModel: { id: "faux-idle", api: "anthropic-messages", price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 16_384 },
  fetch: async () => { throw new Error("a flow of a call and a decision asked a model"); },
});

/** A decision provider ("openrouter") priced as its catalog prices a request: it answers each question yes, and keeps
 *  in `seen` each image a request carried, by its ref and whether its bytes are a PNG. */
const decider = (seen) => ({
  id: "openrouter", needs: [],
  capabilities: { types: ["noul", "choice", "score"], inputs: ["text", "json", "image"], evidence: "none", probability: "model", grounding: false, replay: "never", maxQuestions: null, maxStateBytes: null, models: null },
  priceOf: async () => ({ promptUsd: 1.25e-6, completionUsd: 10e-6, requestUsd: 0, imageUsd: 0, maxCompletionTokens: 4_096 }),
  decide: async (request) => {
    for (const image of Object.values(request.images ?? {})) seen.push({ ref: image.ref, png: Buffer.from(image.bytes).subarray(1, 4).toString() === "PNG" });
    const answers = Object.fromEntries(Object.keys(request.questions).map((id) => [id, { type: "noul", noul: 0.9 }]));
    return { answers, evidence: [], model: request.model ?? null, usage: null, cost_usd: null, cost_basis: "unknown", provider_request_id: null };
  },
});

/** One document's first page drawn, then judged with that page's image by a priced provider: a cap too small for the
 *  decision parks the run between the two. */
const pageThenJudge = {
  v: 2, name: "page-then-judge",
  schemas: {
    In: { type: "object", required: ["doc"], properties: { doc: { type: "string" } } },
    Pages: pagesFlow.schemas.Pages,
    Verdict: pagesFlow.schemas.Verdict,
  },
  input: { schemaId: "In" },
  output: { schemaId: "Verdict", path: "verdict" },
  root: { node: "chain", steps: [
    { node: "call", label: "pages", via: "tool", tool: "pdf_pages", args: { path: "{doc}", maxPages: 1, dpi: 40 }, out: "Pages", as: "pages", deadline_s: 120 },
    { node: "judge", label: "check", provider: "openrouter", model: "openai/gpt-6.1-sol", state: { text: "{pages.text}", page: "page_1" }, images: { page_1: "{pages.pages.0.image}" }, out: "Verdict", as: "verdict" },
  ] },
};

/** run-1's row once `done` holds it; a run that ends first, or a minute passing, fails the case in its row's words. */
async function rowWhen(server, done, what) {
  for (const end = Date.now() + 60_000; ; ) {
    const row = await server.runs.get("run-1");
    if (done(row)) return row;
    if (["ended", "failed", "stopped"].includes(row.state) || Date.now() > end) assert.fail(`${what}: ${JSON.stringify({ state: row.state, runner: row.runner, summary: row.summary })}`);
    await sleep(20);
  }
}
const atRest = (row) => ["ended", "failed", "stopped"].includes(row.state) && row.runner === null;

/**
 * run-1 of pageThenJudge, begun before runs had folders of their own and resumed on this build, with no documents
 * folder. Runner A stands in for a runner of the build before (buildBefore): the run works in `old`, which stands in
 * for the folder such a run worked in (/tmp), and no claim marks it as working in a folder of its own. Runner A draws
 * the page there and parks the run at its decision, whose hold the run's cap does not fit. Then `between(data)`
 * runs, the run is raised, and runner B, given the data directory as this build's runners are, claims it. The run's
 * row at rest, the images its decision saw, and the run's folder.
 */
async function begunBefore(t, between = async () => {}, { fileMarkBuild = false } = {}) {
  const data = await scratch(t);
  const old = await scratch(t);
  // On the build whose mark was a file beside the run folder, the run began in its run folder, the file laid beside it.
  const folder = runFolder(data, "agent-1", "run-1");
  const where = fileMarkBuild ? folder : old;
  if (fileMarkBuild) {
    await mkdir(folder, { recursive: true });
    await writeFile(join(dirname(folder), "workflow-own-folder"), "This run's workflow works in work/, its own folder.\n");
  }
  pdf(join(where, "doc.pdf"), "Begun before");
  const server = await openSqliteStore({ dataDir: data, role: "server" });
  const stores = [await openSqliteStore({ dataDir: data, role: "runner" }), await openSqliteStore({ dataDir: data, role: "runner" })];
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of [...stores, server]) await store.close().catch(() => {});
  });
  const seen = [];
  const providers = { providers: { openrouter: decider(seen) }, default: "openrouter" };
  const specOf = (store, more = {}) => workflowSpecOf({ store, providerOf: idleProvider, decisionProvidersOf: () => providers, env: { PATH: process.env.PATH }, ...more });
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow: pageThenJudge, tools: ["pdf_pages"] } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { doc: "doc.pdf" }, title: "t", place: { mode: "runner" }, max_cost_usd: 1e-6 } });
  runners.push(startRunner({ store: stores[0], createLoop: createWorkflowLoop(specOf(stores[0], { buildBefore: true, oldWorkRoot: where })), name: "runner-a", ...TIMING }));
  await rowWhen(server, (row) => row.state === "parked" && row.runner === null, "the run parks at its decision");
  await runners[0].close();
  assert.ok(existsSync(join(where, "pages")), "runner A drew the page in the folder the run began in");
  assert.deepEqual(await readOwnFolderMark(server, "run-1"), { begun: true, marked: false, onDisk: false }, "a run of the build before: begun, and unmarked");
  assert.deepEqual(seen, [], "nothing was decided before the park");
  await between(data);
  await sendCommand(server, "run-1", { kind: "raise", body: { capUsd: 100 } });
  runners.push(startRunner({ store: stores[1], createLoop: createWorkflowLoop(specOf(stores[1], { data, oldWorkRoot: old })), name: "runner-b", ...TIMING }));
  const row = await rowWhen(server, atRest, "the raised run comes to rest");
  return { row, seen, folder, old, mark: await readOwnFolderMark(server, "run-1") };
}

/** The resumed run ended, its decision having seen the page runner A drew, by the path pdf_pages answered. */
function sawTheOldPage({ row, seen }) {
  assert.equal(row.state, "ended", `the resumed run ends: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
  assert.equal(seen.length, 1, `one image decided on: ${JSON.stringify(seen)}`);
  assert.match(seen[0].ref, /^pages\/.+\.png$/, "the page by the path pdf_pages answered");
  assert.ok(seen[0].png, "its bytes are the PNG runner A drew");
}

test("a workflow run that began before runs had folders of their own keeps the folder it began in: its decision sees the page drawn there, and no run folder is made", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const got = await begunBefore(t);
  sawTheOldPage(got);
  assert.ok(!existsSync(got.folder), "the run's claim on this build opens no folder of its own");
});

test("a workflow run begun on the build whose mark was a file beside its run folder keeps its run folder: resumed, its decision sees the page drawn there, and its journal is marked", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const got = await begunBefore(t, undefined, { fileMarkBuild: true });
  sawTheOldPage(got);
  assert.ok(existsSync(join(got.folder, "pages")), "its page is in its run folder");
  assert.ok(!existsSync(join(got.old, "pages")), "nothing was drawn in the folder a run of the build before that works in");
  assert.deepEqual(got.mark, { begun: true, marked: true, onDisk: false }, "its claim on this build marked it on its journal");
});

test("a workflow run that began before runs had folders of their own keeps the folder it began in, even where its runner made it a run folder at an earlier claim", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  // A runner of the build before made the folder of every run it claimed for a process of its own (run-child-host.ts
  // heldFor inputs), workflow runs too, though the run worked in /tmp.
  sawTheOldPage(await begunBefore(t, (data) => mkdir(runFolder(data, "agent-1", "run-1"), { recursive: true })));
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

// The mark: a run that began on this build, parked mid-workflow, must resume in its own folder.
test("a run begun on this build, parked after drawing its page and resumed by another runner, still works in its own folder (the mark)", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const data = await scratch(t);
  const docs = await scratch(t);
  pdf(join(docs, "doc.pdf"), "Begun on this build");
  const server = await openSqliteStore({ dataDir: data, role: "server" });
  const stores = [await openSqliteStore({ dataDir: data, role: "runner" }), await openSqliteStore({ dataDir: data, role: "runner" })];
  const runners = [];
  t.after(async () => { for (const r of runners) await r.close().catch(() => {}); for (const s of [...stores, server]) await s.close().catch(() => {}); });
  const seen = [];
  const providers = { providers: { openrouter: decider(seen) }, default: "openrouter" };
  const specOf = (store) => workflowSpecOf({ store, data, providerOf: idleProvider, decisionProvidersOf: () => providers, env: { PATH: process.env.PATH } });
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow: pageThenJudge, tools: ["pdf_pages"] } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { doc: "doc.pdf" }, title: "t", place: { mode: "runner" }, max_cost_usd: 1e-6, documents: docs } });
  const rowWhen = async (done, what) => { for (const end = Date.now() + 60_000; ;) { const row = await server.runs.get("run-1"); if (done(row)) return row; if (Date.now() > end) assert.fail(`${what}: ${JSON.stringify({ state: row.state, summary: row.summary })}`); await sleep(20); } };
  runners.push(startRunner({ store: stores[0], createLoop: createWorkflowLoop(specOf(stores[0])), name: "runner-a", ...TIMING }));
  await rowWhen((row) => row.state === "parked" && row.runner === null, "parks at its decision");
  await runners[0].close();
  const folder = runFolder(data, "agent-1", "run-1");
  assert.ok(existsSync(join(folder, "pages")), "the page was drawn in the run's own folder");
  assert.deepEqual(readdirSync(docs).sort(), ["doc.pdf", "doc.pdf.ps"], "nothing written into documents");
  await sendCommand(server, "run-1", { kind: "raise", body: { capUsd: 100 } });
  runners.push(startRunner({ store: stores[1], createLoop: createWorkflowLoop(specOf(stores[1])), name: "runner-b", ...TIMING }));
  const row = await rowWhen((r) => ["ended", "failed", "stopped"].includes(r.state) && r.runner === null, "comes to rest");
  assert.equal(row.state, "ended", JSON.stringify(row.summary));
  assert.equal(seen.length, 1);
  assert.ok(seen[0].png);
  assert.deepEqual(readdirSync(docs).sort(), ["doc.pdf", "doc.pdf.ps"], "the resumed claim wrote nothing into documents");
});

/** One image judged by a priced provider, the image named by the run's input. */
const imageJudge = {
  v: 2, name: "image-judge",
  schemas: { In: { type: "object", required: ["ref"], properties: { ref: { type: "string" } } }, Verdict: imageFlow.schemas.Verdict },
  input: { schemaId: "In" },
  output: { schemaId: "Verdict", path: "verdict" },
  root: { node: "judge", label: "check", provider: "openrouter", model: "openai/gpt-6.1-sol", state: { name: "{ref}", page: "page" }, images: { page: "{ref}" }, out: "Verdict", as: "verdict" },
};

/** run-1 of `workflow` on input `input`, claimed by a runner with no data directory, so no run folder on this machine;
 *  `temp` stands in for the machine's temporary folder, `more` the spec's other deps and `runnerMore` the runner's other
 *  options. The run's row at rest, the images its decision saw, the server's store, and the runner's close. */
async function noRunFolder(t, temp, workflow, input, more = {}, runnerMore = {}) {
  const data = await scratch(t);
  const server = await openSqliteStore({ dataDir: data, role: "server" });
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  let runner;
  t.after(async () => { await runner?.close().catch(() => {}); for (const one of [store, server]) await one.close().catch(() => {}); });
  const seen = [];
  const providers = { providers: { openrouter: decider(seen) }, default: "openrouter" };
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input, title: "t", place: { mode: "runner" } } });
  runner = startRunner({ store, createLoop: createWorkflowLoop(workflowSpecOf({ store, providerOf: idleProvider, decisionProvidersOf: () => providers, env: { PATH: process.env.PATH }, oldWorkRoot: temp, ...more })), name: "runner-a", ...TIMING, ...runnerMore });
  return { row: await rowWhen(server, atRest, "the run comes to rest"), seen, server, close: () => runner.close() };
}

test("a run with no run folder on this machine never reads the shared temporary folder: a file planted there is no file of its, and the folder of its own it worked in goes with its end", async (t) => {
  if (skipIfMissing("gs", t)) return;
  const temp = await scratch(t);
  png(join(temp, "planted.png"), "Planted");
  const { row, seen } = await noRunFolder(t, temp, imageJudge, { ref: "planted.png" });
  assert.deepEqual(seen, [], "the decision was never handed the planted file");
  assert.equal(row.state, "failed", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.match(row.summary ?? "", /the run's work directory has no file planted\.png/);
  await goneWithin(runTempFolder(temp, "run-1"), "the folder of its own, made at its claim, went with its end");
  assert.ok(existsSync(join(temp, "planted.png")), "the shared folder's own file is left");
});

test("a run with no run folder on this machine makes its own folder the server user's alone (0700), whatever the process's umask", async (t) => {
  const temp = await scratch(t);
  const umask = process.umask(0o022);
  t.after(() => process.umask(umask));
  const own = runTempFolder(temp, "run-1");
  const modes = [];
  // The decision's image is where the run is mid-claim: its folder's mode read there, the image refused.
  const loadImage = async () => {
    modes.push(statSync(own).mode & 0o777);
    throw new Error("the folder's mode is read; no image is loaded");
  };
  await noRunFolder(t, temp, imageJudge, { ref: "page.png" }, { loadImage });
  assert.deepEqual(modes, [0o700], "made 0700 at its claim, where a folder made under this umask would be 0755");
});

test("a run with no run folder on this machine refuses a real folder of its name that is open to others, and leaves it, its runner's end too", async (t) => {
  if (skipIfMissing("gs", t)) return;
  const { removingWorkflowTemp } = await import("../dist/runner/workflow-temp.js");
  const temp = await scratch(t);
  const own = runTempFolder(temp, "run-1");
  await mkdir(own);
  await chmod(own, 0o755);
  png(join(own, "page.png"), "Laid there");
  // The runner's end of the run, as a server's runner has it (runner/beside.ts, runner/main.ts), said after it is done.
  let said;
  const ended = new Promise((resolve) => (said = resolve));
  const onEvent = (event) => void (event.type === "ended" && event.runId === "run-1" && said());
  const { row, seen } = await noRunFolder(t, temp, imageJudge, { ref: "page.png" }, {}, { runEnded: removingWorkflowTemp(temp), onEvent });
  assert.deepEqual(seen, [], "nothing in the open folder reached the decision");
  assert.equal(row.state, "failed", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.match(row.summary ?? "", /is not this server's own/);
  let timer;
  await Promise.race([ended, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("the runner said the run's end within 10 s")), 10_000)))]).finally(() => clearTimeout(timer));
  assert.ok(existsSync(join(own, "page.png")), "a folder the claim refused is left as it was, by the end its runner writes too");
});

test("a run with no run folder on this machine refuses a folder of its name that is not the server's own: a link there is never followed", async (t) => {
  if (skipIfMissing("gs", t)) return;
  const temp = await scratch(t);
  const elsewhere = await scratch(t);
  png(join(elsewhere, "page.png"), "Elsewhere");
  await symlink(elsewhere, runTempFolder(temp, "run-1"));
  const { row, seen } = await noRunFolder(t, temp, imageJudge, { ref: "page.png" });
  assert.deepEqual(seen, [], "nothing behind the link reached the decision");
  assert.equal(row.state, "failed", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.match(row.summary ?? "", /is not this server's own/);
});

/**
 * run-1 of pageThenJudge on Archil (Mode 2: no run folder on this machine, whatever the runner's data directory), with no
 * documents folder; `temp` stands in for the machine's temporary folder. Runner A claims it first: a runner of the build
 * whose runs on Archil worked in a folder of their own under the temporary folder, marked so on the journal and not on
 * the run's disk, as a runner with no data directory still does; or, with `buildBefore`, one of the build before runs
 * had folders of their own (the run works in `temp` itself, unmarked). The run's document is laid where runner A's run works, as a node of it before would have saved it there:
 * in the run's own folder under `temp`, else in `temp`. Runner A draws the page there and parks the run at its
 * decision, whose hold the run's cap does not fit. Then `between({ own, temp })` runs, the run is raised, and runner B,
 * of this build, claims it. The run's row at rest, the images its decision saw, and the folders.
 */
async function onArchil(t, { between = async () => {}, buildBefore = false, folderMarkBuild = false } = {}) {
  const data = await scratch(t);
  const temp = await scratch(t);
  const server = await openSqliteStore({ dataDir: data, role: "server" });
  const stores = [await openSqliteStore({ dataDir: data, role: "runner" }), await openSqliteStore({ dataDir: data, role: "runner" })];
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of [...stores, server]) await store.close().catch(() => {});
  });
  await saveArchilSettings(server, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  const own = runTempFolder(temp, "run-1");
  const worked = buildBefore ? temp : own;
  if (!buildBefore) await mkdir(own, { mode: 0o700 });
  pdf(join(worked, "doc.pdf"), "Saved by the run");
  const seen = [];
  const providers = { providers: { openrouter: decider(seen) }, default: "openrouter" };
  const specOf = (store, more = {}) => workflowSpecOf({ store, data, providerOf: idleProvider, decisionProvidersOf: () => providers, env: { PATH: process.env.PATH }, oldWorkRoot: temp, ...more });
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow: pageThenJudge, tools: ["pdf_pages"] } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { doc: "doc.pdf" }, title: "t", place: { mode: "runner" }, max_cost_usd: 1e-6 } });
  // The build whose mark was the run's own folder under the temporary folder: the run works there, its journal unmarked.
  const first = buildBefore ? { buildBefore: true } : folderMarkBuild ? { buildBefore: true, oldWorkRoot: own } : { data: undefined };
  runners.push(startRunner({ store: stores[0], createLoop: createWorkflowLoop(specOf(stores[0], first)), name: "runner-a", ...TIMING }));
  await rowWhen(server, (row) => row.state === "parked" && row.runner === null, "the run parks at its decision");
  await runners[0].close();
  assert.ok(existsSync(join(worked, "pages")), "the page was drawn where the run works");
  assert.deepEqual(await readOwnFolderMark(server, "run-1"), { begun: true, marked: !buildBefore && !folderMarkBuild, onDisk: false }, buildBefore || folderMarkBuild ? "a run of a build before the journal's mark: begun, and unmarked" : "begun, and marked");
  if (!buildBefore) assert.deepEqual(readdirSync(temp), ["agentrun-workflow-run-1"], "nothing beside its folder in the temporary folder");
  await between({ own, temp });
  await sendCommand(server, "run-1", { kind: "raise", body: { capUsd: 100 } });
  runners.push(startRunner({ store: stores[1], createLoop: createWorkflowLoop(specOf(stores[1])), name: "runner-b", ...TIMING }));
  const row = await rowWhen(server, atRest, "the raised run comes to rest");
  return { row, seen, own, temp, folder: runFolder(data, "agent-1", "run-1"), mark: await readOwnFolderMark(server, "run-1") };
}

/** The resumed run ended, its decision having seen the page runner A drew, by the path pdf_pages answered. */
function sawItsPage({ row, seen }) {
  assert.equal(row.state, "ended", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.deepEqual(seen.map((image) => [/^pages\/.+\.png$/.test(image.ref), image.png]), [[true, true]], "its decision saw the page it drew, by the path pdf_pages answered");
}

test("on Archil, a run begun in a folder of its own under the temporary folder keeps it: parked after drawing its page and resumed by another runner, it finds its page there, and the folder goes with its end", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const got = await onArchil(t);
  sawItsPage(got);
  assert.ok(!existsSync(got.folder), "no run folder in the data directory");
  await goneWithin(got.own, "its folder under the temporary folder went with its end");
});

test("on Archil, a run begun in a folder of its own under the temporary folder that is gone when it resumes (another machine's claim, a restart, a cleanup) works in a fresh folder of its own, never in the shared temporary folder: a page planted there under its page's name is no page of its", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  // The run's folder gone, and a page laid in the shared temporary folder under the name its page has there.
  const got = await onArchil(t, { between: async ({ own, temp }) => {
    await rename(join(own, "pages"), join(temp, "pages"));
    await rm(own, { recursive: true });
  } });
  assert.deepEqual(got.seen, [], "the page in the shared temporary folder never reached the decision");
  assert.equal(got.row.state, "failed", JSON.stringify({ state: got.row.state, summary: got.row.summary }));
  assert.match(got.row.summary ?? "", /the run's work directory has no file pages\/doc-[0-9a-f]+\/40\/1\.png/, "its decision looked in its own fresh folder, where its page no longer is");
  assert.ok(existsSync(join(got.temp, "pages")), "the shared folder's files are left");
});

test("on Archil, a run begun in the shared temporary folder before runs had folders of their own keeps it: resumed, it finds its page where it drew it, and is made no folder of its own", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const got = await onArchil(t, { buildBefore: true });
  sawItsPage(got);
  assert.ok(!existsSync(got.own), "its claims made it no folder of its own");
});

test("on Archil, a run begun on the build whose mark was its own folder under the temporary folder keeps that folder: resumed, it finds its page there, its journal is marked, and the folder goes with its end", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const got = await onArchil(t, { folderMarkBuild: true });
  sawItsPage(got);
  assert.ok(!existsSync(join(got.temp, "pages")), "nothing was drawn in the shared temporary folder");
  assert.deepEqual(got.mark, { begun: true, marked: true, onDisk: false }, "its claim on this build marked it on its journal");
  await goneWithin(got.own, "its folder under the temporary folder went with its end");
});

test("a run with no run folder on this machine given a documents folder works in it, and its calls find a document there as one of its work files: its pages keep the names they had before runs had folders of their own", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const { pagesStem } = await import("../dist/pdf-pages.js");
  const data = await scratch(t);
  const docs = await scratch(t);
  pdf(join(docs, "doc.pdf"), "In the documents folder");
  const server = await openSqliteStore({ dataDir: data, role: "server" });
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  let runner;
  t.after(async () => { await runner?.close().catch(() => {}); for (const one of [store, server]) await one.close().catch(() => {}); });
  const seen = [];
  const providers = { providers: { openrouter: decider(seen) }, default: "openrouter" };
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow: pageThenJudge, tools: ["pdf_pages"] } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { doc: "doc.pdf" }, title: "t", place: { mode: "runner" }, documents: docs } });
  runner = startRunner({ store, createLoop: createWorkflowLoop(workflowSpecOf({ store, providerOf: idleProvider, decisionProvidersOf: () => providers, env: { PATH: process.env.PATH } })), name: "runner-a", ...TIMING });
  const row = await rowWhen(server, atRest, "the run comes to rest");
  assert.equal(row.state, "ended", JSON.stringify({ state: row.state, summary: row.summary }));
  // The documents folder is the run's work folder, so it is not named to the call as a documents folder too: pdf_pages
  // finds doc.pdf as a work file, and draws it under the name a run working there always gave it.
  const asWork = pagesStem({ base: "work", rel: "doc.pdf" });
  assert.deepEqual(readdirSync(join(docs, "pages")), [asWork], `the page is drawn under the work file's name ${asWork}, not the documents file's ${pagesStem({ base: "documents", rel: "doc.pdf" })}`);
  assert.equal(seen.length, 1, `one image decided on: ${JSON.stringify(seen)}`);
  assert.ok(seen[0].ref.startsWith(`pages/${asWork}/`), `the decision saw it by that name: ${seen[0].ref}`);
});

test("a run whose claim fails after its folder under the temporary folder was made loses the folder with the end its runner writes", async (t) => {
  const { removingWorkflowTemp } = await import("../dist/runner/workflow-temp.js");
  const temp = await scratch(t);
  const own = runTempFolder(temp, "run-1");
  const made = [];
  const words = "the decision providers could not be built here";
  const decisionProvidersOf = async () => {
    made.push(existsSync(own));
    throw new Error(words);
  };
  // The runner's end of the run, as a server's runner has it (runner/beside.ts, runner/main.ts).
  const { row } = await noRunFolder(t, temp, imageJudge, { ref: "page.png" }, { decisionProvidersOf }, { runEnded: removingWorkflowTemp(temp) });
  assert.equal(row.state, "failed", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.ok((row.summary ?? "").includes(words), `failed in the failure's words: ${row.summary}`);
  assert.deepEqual(made, [true], "its folder was made before its claim failed");
  // The runner ends the run, then lets go of what the run kept: the folder goes just after the row is final.
  await goneWithin(own, "its runner's end of the run removed its folder");
});

test("a server's runner, beside it or in a process of its own, removes a run's folder under the temporary folder once the run has ended", { timeout: 180_000 }, async (t) => {
  const { runnerBeside } = await import("../dist/runner/beside.js");
  const { startRunnerProcess } = await import("../dist/runner/main.js");
  const { uuidv7 } = await import("../dist/ids.js");
  // The server's temporary folder, read when its runner starts.
  const temp = await scratch(t);
  withEnv(t, { TMPDIR: temp });
  const starts = [["beside", (data) => runnerBeside(data, { drainMs: 100 })], ["own-process", (data) => startRunnerProcess({ dataDir: data, drainMs: 100, warn: () => {} })]];
  for (const [where, start] of starts) {
    const server = await serve(t, { runner: false, harnesses: false });
    const runner = await start(server.data);
    let closing;
    const close = () => (closing ??= runner.close());
    t.after(close);
    // The run's id is the caller's, so its folder is there before the run is: as one a claim of it made.
    const id = uuidv7();
    const own = runTempFolder(temp, id);
    await mkdir(own, { mode: 0o700 });
    await writeFile(join(own, "page.png"), "a page");
    assert.equal((await server.api("POST", "/agents", flowAgent(`flow-${where}`))).status, 201);
    const started = await server.api("POST", `/agents/flow-${where}/runs`, { input: { question: "What is six times seven?" }, run_id: id });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(server.api, id, ["completed", "failed", "stopped", "cancelled", "escalated"], { deadlineMs: 60_000 });
    await goneWithin(own, `${where}: the runner's end of the run removed its folder`);
    await close();
    await server.stop();
  }
});

test("a run's DELETE, and its agent's, removes its folder under the server's temporary folder", async (t) => {
  const temp = await scratch(t);
  const server = await serve(t);
  const ran = [];
  for (const agent of ["keeper", "kept-with-agent"]) {
    const { run_id: id, agent_id: agentId } = await startRun(server.api, agent, "hi");
    await follow(server.api, id, ["completed", "failed", "cancelled"]);
    ran.push({ id, agentId });
  }
  // The folder a workflow run with no run folder on this machine works in (no documents folder), under the server's
  // temporary folder, which `temp` stands in for.
  withEnv(t, { TMPDIR: temp });
  const folders = [];
  for (const { id } of ran) {
    const own = runTempFolder(temp, id);
    await mkdir(own, { mode: 0o700 });
    await writeFile(join(own, "page.png"), "a page");
    folders.push(own);
  }
  // The first run deleted alone (agent-delete.ts purgeRun); the second with its agent (purgeAgent).
  const deleted = await server.api("DELETE", `/runs/${ran[0].id}`);
  assert.ok(deleted.status < 300, JSON.stringify(deleted.body));
  const archived = await server.api("POST", `/agents/${ran[1].agentId}/archive`);
  assert.ok(archived.status < 300, JSON.stringify(archived.body));
  const agentDeleted = await server.api("DELETE", `/agents/${ran[1].agentId}`);
  assert.equal(agentDeleted.status, 204, JSON.stringify(agentDeleted.body));
  assert.deepEqual(folders.map((folder) => existsSync(folder)), [false, false], "each run's folder there went with it: [the run's delete, its agent's]");
});

test("a runner's start removes the folders under the temporary folder of runs that ended, and keeps a live run's and one of a run its store doesn't know", async (t) => {
  const { sweepEndedWorkflowTemp } = await import("../dist/runner/workflow-temp.js");
  const temp = await scratch(t);
  // run-1 ends (failed: its image is nowhere); run-2 is started once no runner is left to claim it, so it stays queued.
  const { row, server, close } = await noRunFolder(t, temp, imageJudge, { ref: "page.png" });
  assert.equal(row.state, "failed");
  await close();
  await server.runs.create({ id: "run-2", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { ref: "page.png" }, title: "t", place: { mode: "runner" } } });
  // Each run's folder as a runner that died before the run's end left it, and one of a run another server keeps.
  for (const run of ["run-1", "run-2", "run-elsewhere"]) {
    await mkdir(runTempFolder(temp, run), { mode: 0o700 });
    await writeFile(join(runTempFolder(temp, run), "page.png"), "a page");
  }
  await writeFile(join(temp, "unrelated"), "not a run's");
  const swept = await sweepEndedWorkflowTemp(server, temp);
  assert.deepEqual(readdirSync(temp).sort(), ["agentrun-workflow-run-2", "agentrun-workflow-run-elsewhere", "unrelated"], "the ended run's folder removed, the rest left");
  assert.deepEqual(swept, { examined: 3, swept: 1, kept: 2, failed: 0 });
});

test("an image in the documents folder is opened without following a link: one swapped in after its path was checked is refused", async (t) => {
  const { readCapped } = await import("../dist/pdf-pages.js");
  const dir = await scratch(t);
  await writeFile(join(dir, "real.png"), "png bytes");
  await symlink(join(dir, "real.png"), join(dir, "link.png"));
  await assert.rejects(readCapped(join(dir, "link.png"), 64), { code: "ELOOP" }, "the link is not followed");
  assert.equal(Buffer.from(await readCapped(join(dir, "real.png"), 64)).toString(), "png bytes", "the file itself reads");
});
