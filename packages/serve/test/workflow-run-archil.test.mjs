// A workflow run on a server that keeps runs' folders on Archil (Mode 2) works in its run's folder on the run's disk, as
// an agentic run does: pdf_pages reads a document there (copied to a private file of this server's to draw) and writes the
// pages back there, and a decision's image is read from there. Its claim takes the Archil step and the run's Workspace,
// mints no mount credential (a workflow run has no computer), and lets both go at the claim's end, or when the claim fails
// after taking them. A claim refused before it reaches the folder opens nothing. A run begun before workflow runs worked
// there keeps the folder it began in (the documents folder, a folder of its own under the temporary folder, or that
// folder itself): its first claim on this build marks the run on its journal as working in its folder on the disk
// (own-folder-mark.ts), so a later claim tells a run begun on this build from one begun before, with no Archil step for
// the latter. Over the Archil fakes (a control plane with no port,
// archil-control-fake.mjs archilControlFetch, and an in-memory disk, fixtures/archil-fake.mjs): nothing leaves this
// process.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pdfPrograms, skipIfMissing } from "../../../scripts/test-program.mjs";
import { anthropicPolicy } from "@parcha/agentrun-harness-claude";
import { scratch } from "./support.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createWorkflowLoop } = await import("../dist/runner/workflow-loop.js");
const { workflowSpecOf } = await import("../dist/runner/workflow-spec.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { runFolder, runKey, runTempFolder } = await import("../dist/workspace/paths.js");
const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
const { serverRunWorkspace } = await import("../dist/workspace/server-run-workspace.js");
const { listFiles } = await import("../dist/run-files.js");
const { readOwnFolderMark } = await import("../dist/runner/own-folder-mark.js");
const { pagesStem } = await import("../dist/pdf-pages.js");
const { setHeld } = await import("../dist/runner/held.js");
const { heldFor } = await import("../dist/runner/run-child-host.js");
const { runBigWrites } = await import("../dist/runner/big-writes.js");
const { MAX_FRAME } = await import("../dist/runner/run-channel.js");

const REGION = "aws-us-east-1";
const S3 = "https://s3.green.us-east-1.aws.prod.archil.com";
/** The agent's disk, made before (its first run's): seeded at the control plane and kept on the agent. */
const DISK = "dsk-00000000000f10e0";
/** The account key, a stand-in the fakes never check, held in a name so no key literal sits beside a key variable. */
const STAND_IN = "fake-test-key-archil-flow-0001";
const KEY = runKey("agent-1", "run-1");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether a claim's reader of the account key (`keys`, below) was let go: it throws once its claim let its keys go. */
const letGo = (key) => { try { key(); return false; } catch { return true; } };

/** Waits up to 10 s, 50 ms apart, for every claim to have let its keys go. A run's end is written before its claim lets
 *  them go (workflow-loop.ts writes the end, whose commit clears the row's runner, then the claim's `finally` calls the
 *  spec's `release`), so a case that saw the row at rest can look before the release ran. */
async function letGoWithin(keys, words) {
  for (const end = Date.now() + 10_000; !keys.every(letGo); ) {
    assert.ok(Date.now() < end, `${words}, within 10 s`);
    await sleep(50);
  }
}

/** A two-page PDF drawn with Ghostscript, its bytes. */
async function pdf(dir, title) {
  const file = join(dir, `${title.replace(/\W+/g, "-")}.pdf`);
  execFileSync("sh", ["-c", `cat > '${file}.ps'`], { input: `%!PS\n/Helvetica findfont 20 scalefont setfont\n72 700 moveto (${title}) show\nshowpage\n72 700 moveto (Page two) show\nshowpage\n` });
  execFileSync("gs", ["-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=pdfwrite", `-sOutputFile=${file}`, `${file}.ps`]);
  return readFile(file);
}

/** A model provider no node of these flows asks. */
const idleProvider = () => ({
  modelId: "faux-idle", api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"i"}`,
  policy: anthropicPolicy({ model: "faux-idle", tools: [] }), price: () => 0,
  capModel: { id: "faux-idle", api: "anthropic-messages", price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 16_384 },
  fetch: async () => { throw new Error("a flow of a call and a decision asked a model"); },
});

/** A decision provider ("openrouter") priced as its catalog prices a request: it answers each question yes, and keeps in
 *  `seen` each image a request carried, by its ref and whether its bytes are a PNG. */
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
    Pages: { type: "object", required: ["pages", "text"], properties: { pages: { type: "array" }, text: { type: "string" } } },
    Verdict: { type: "object", additionalProperties: false, required: ["valid"], properties: { valid: { type: "boolean", description: "Does `text` read as a whole document, judging by page_1?" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Verdict", path: "verdict" },
  root: { node: "chain", steps: [
    { node: "call", label: "pages", via: "tool", tool: "pdf_pages", args: { path: "{doc}", maxPages: 1, dpi: 40 }, out: "Pages", as: "pages", deadline_s: 120 },
    { node: "judge", label: "check", provider: "openrouter", model: "openai/gpt-6.1-sol", state: { text: "{pages.text}", page: "page_1" }, images: { page_1: "{pages.pages.0.image}" }, out: "Verdict", as: "verdict" },
  ] },
};

/** A steady lease (these cases are about where a run works, not leases), commands handed over within 30 ms. */
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const atRest = (row) => ["ended", "failed", "stopped"].includes(row.state) && row.runner === null;
const parked = (row) => row.state === "parked" && row.runner === null;

/**
 * A server in Mode 2 (its Archil settings saved), the agent's disk at the control plane and on the agent, one in-memory
 * disk for it, and runners' stores on one data directory. `specOf(store, more)`: a runner's workflow spec on Archil (its
 * seal key, the account key in its environment, the fakes). Builds before this one: `more.data: undefined` stands in for
 * the one whose runs on Archil worked in a folder of their own under the temporary folder `temp` (marked so, not on the
 * disk), as a runner with no data directory still does; `more.buildBefore` for the one before runs had folders of their
 * own (the documents folder, else `temp` itself, unmarked). `keys`: each claim's reader of the account
 * key, as its claim made the disk with it (one that throws is a claim that let its keys go). `minted()`: the mount
 * credentials asked of the control plane.
 */
async function onArchil(t) {
  const data = await scratch(t);
  const temp = await scratch(t);
  const server = await openSqliteStore({ dataDir: data, role: "server" });
  const stores = [await openSqliteStore({ dataDir: data, role: "runner" }), await openSqliteStore({ dataDir: data, role: "runner" })];
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of [...stores, server]) await store.close().catch(() => {});
  });
  await saveArchilSettings(server, { region: REGION, s3Url: S3 });
  await storeAgentDisk(server, "agent-1", { diskId: DISK });
  const disk = new FakeArchilDisk();
  disk.id = DISK;
  const control = archilControlFetch({ region: REGION, disks: [{ id: DISK }] });
  const keys = [];
  const makeArchilDisk = ({ disk: id, key }) => {
    assert.equal(id, DISK, "the run's disk is its agent's");
    keys.push(key);
    return disk;
  };
  const seen = [];
  const providers = { providers: { openrouter: decider(seen) }, default: "openrouter" };
  const sealKey = randomBytes(32);
  const specOf = (store, more = {}) => workflowSpecOf({ store, data, sealKey, env: { PATH: process.env.PATH, ARCHIL_API_KEY: STAND_IN }, providerOf: idleProvider, decisionProvidersOf: () => providers, oldWorkRoot: temp, makeArchilDisk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch }, ...more });
  const start = (index, more) => runners.push(startRunner({ store: stores[index], createLoop: createWorkflowLoop(specOf(stores[index], more)), name: `runner-${index}`, ...TIMING }));
  const stop = async (index) => runners[index].close();
  /** run-1's row once `done` holds it; a minute passing first fails the case in its row's words. */
  const rowWhen = async (done, what) => {
    for (const end = Date.now() + 60_000; ; ) {
      const row = await server.runs.get("run-1");
      if (done(row)) return row;
      if ((atRest(row) && !done(row)) || Date.now() > end) assert.fail(`${what}: ${JSON.stringify({ state: row.state, runner: row.runner, summary: row.summary })}`);
      await sleep(20);
    }
  };
  const minted = () => control.requests.filter((one) => one.method === "POST" && /^\/api\/disks\/[^/]+\/users$/.test(one.path));
  /** The keys under the run's folder on the disk. */
  const onDisk = () => [...disk.files.keys()].filter((key) => key.startsWith(`${KEY}/`));
  return { data, temp, server, stores, disk, control, keys, seen, sealKey, makeArchilDisk, specOf, start, stop, rowWhen, minted, onDisk };
}

/** run-1 of `workflow` (pageThenJudge) on `input`, with `launch` beside it in its launch record. */
async function made(server, input, launch = {}, workflow = pageThenJudge) {
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow, tools: ["pdf_pages"] } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input, title: "t", place: { mode: "runner" }, max_cost_usd: 1e-6, ...launch } });
}

/** run-1's claim built straight from the spec, as a runner's loop asks for it: a spec built after all is let go when the
 *  case ends, so nothing it started outlives the case. */
function claimed(t, got) {
  const spec = got.specOf(got.stores[0])({ runId: "run-1", runner: "runner-a", epoch: 1 }, { redact: heldRedactor((text) => text) });
  t.after(async () => (await spec.catch(() => undefined))?.release?.());
  return spec;
}

/** The resumed run ended, its decision having seen the page drawn before the park, by the path pdf_pages answered. */
function sawItsPage(row, seen) {
  assert.equal(row.state, "ended", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.deepEqual(seen.map((image) => [/^pages\/.+\.png$/.test(image.ref), image.png]), [[true, true]], `its decision saw the page it drew, by the path pdf_pages answered: ${JSON.stringify(seen)}`);
}

test("on Archil, a workflow run reads its input from its folder on the run's disk and draws its pages there: parked at its decision and resumed by another runner, it finds its page; nothing is minted and each claim lets its keys go", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const got = await onArchil(t);
  // The run's document in its inputs/, as the server's start placed it (uploads-archil.ts place).
  await got.disk.putObject(`${KEY}/inputs/doc.pdf`, await pdf(got.temp, "On the disk"));
  await made(got.server, { doc: "inputs/doc.pdf" }, { files: ["file-doc"], filesPlaced: true });
  got.start(0);
  await got.rowWhen(parked, "the run parks at its decision");
  await got.stop(0);
  const pages = got.onDisk().filter((key) => /\/pages\/.+\.png$/.test(key));
  assert.equal(pages.length, 1, `its page was drawn in its folder on the disk: ${JSON.stringify(got.onDisk())}`);
  assert.deepEqual(await readOwnFolderMark(got.server, "run-1"), { begun: true, marked: true, onDisk: true }, "its first claim marked it on its journal as working in its folder on the disk");
  assert.ok(!existsSync(runFolder(got.data, "agent-1", "run-1")), "no run folder on this machine");
  assert.deepEqual(readdirSync(got.temp).filter((name) => name.startsWith("agentrun-workflow-")), [], "no folder of its own under the temporary folder");
  // The server reads the run's files from the disk: its input and its page, never the mark.
  const view = await serverRunWorkspace(got.server, "run-1", { data: got.data, sealKey: undefined, env: { ARCHIL_API_KEY: STAND_IN }, makeDisk: () => got.disk });
  const listed = (await listFiles(view, 100)).files.map((file) => file.path).sort();
  assert.deepEqual(listed, ["inputs/doc.pdf", pages[0].slice(KEY.length + 1)], "GET /runs/{id}/files lists its input and its page");
  assert.ok(got.keys.length >= 1 && got.keys.every(letGo), "the parked claim let the run's Archil keys go");
  await sendCommand(got.server, "run-1", { kind: "raise", body: { capUsd: 100 } });
  const before = got.keys.length;
  got.start(1);
  const row = await got.rowWhen(atRest, "the raised run comes to rest");
  sawItsPage(row, got.seen);
  assert.ok(got.keys.length > before, "the resume's claim took the Archil step again");
  await letGoWithin(got.keys, "every claim let the run's Archil keys go");
  assert.deepEqual(got.minted(), [], "no mount credential was minted: a workflow run has no computer");
});

test("on Archil, a workflow run begun in a folder of its own under the temporary folder, before runs there worked on the disk, keeps it: it finds its page there, no Archil step is taken, and no folder is made on the disk", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const got = await onArchil(t);
  const own = runTempFolder(got.temp, "run-1");
  await mkdir(own, { mode: 0o700 });
  await pdf(got.temp, "Saved by the run");
  await rename(join(got.temp, "Saved-by-the-run.pdf"), join(own, "doc.pdf"));
  await made(got.server, { doc: "doc.pdf" });
  // The build before: a run on Archil worked in a folder of its own under the temporary folder, marked so.
  got.start(0, { data: undefined });
  await got.rowWhen(parked, "the run parks at its decision");
  await got.stop(0);
  assert.ok(existsSync(join(own, "pages")), "the page was drawn in the folder the run began in");
  assert.deepEqual(await readOwnFolderMark(got.server, "run-1"), { begun: true, marked: true, onDisk: false }, "marked as working in a folder of its own, not on the disk");
  await sendCommand(got.server, "run-1", { kind: "raise", body: { capUsd: 100 } });
  got.start(1);
  sawItsPage(await got.rowWhen(atRest, "the raised run comes to rest"), got.seen);
  assert.deepEqual(got.keys, [], "the resume took no Archil step: its journal said where it works");
  assert.deepEqual(got.onDisk(), [], "nothing was written in the run's folder on the disk");
  assert.ok(![...got.disk.dirs].some((dir) => dir === KEY || dir.startsWith(`${KEY}/`)), "nor was the folder made");
  assert.deepEqual(got.minted(), [], "nothing minted");
});

test("on Archil, a workflow run begun in the shared temporary folder before runs had folders of their own keeps it, even where its runner made its folder on the disk at an earlier claim", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const got = await onArchil(t);
  const own = runTempFolder(got.temp, "run-1");
  await pdf(got.temp, "Saved by the run");
  await rename(join(got.temp, "Saved-by-the-run.pdf"), join(got.temp, "doc.pdf"));
  await made(got.server, { doc: "doc.pdf" });
  // The build before runs had folders of their own: the run works in the temporary folder itself, unmarked.
  got.start(0, { buildBefore: true });
  await got.rowWhen(parked, "the run parks at its decision");
  await got.stop(0);
  assert.ok(existsSync(join(got.temp, "pages")), "its page was drawn in the temporary folder itself");
  // A runner of a build before made the run's folder on the disk for a run in a process of its own (run-child-host.ts
  // heldFor inputs), workflow runs too, though the run worked elsewhere.
  await got.disk.putObject(`${KEY}/`, new Uint8Array(0));
  await sendCommand(got.server, "run-1", { kind: "raise", body: { capUsd: 100 } });
  got.start(1);
  sawItsPage(await got.rowWhen(atRest, "the raised run comes to rest"), got.seen);
  assert.ok(!existsSync(own), "its claim makes it no folder of its own under the temporary folder");
  assert.deepEqual(got.keys, [], "the resume took no Archil step");
  assert.deepEqual(got.onDisk(), [], "nothing was written in the run's folder on the disk");
  assert.deepEqual(got.minted(), [], "nothing minted");
});

test("on Archil, a workflow run given a documents folder works in its folder on the run's disk: pdf_pages finds the document in the documents folder and draws its page in the run's folder, and nothing is written in the documents folder", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const got = await onArchil(t);
  const docs = await scratch(t);
  await pdf(docs, "In the documents folder");
  const there = readdirSync(docs).sort();
  await made(got.server, { doc: "In-the-documents-folder.pdf" }, { documents: docs, max_cost_usd: 100 });
  got.start(0);
  sawItsPage(await got.rowWhen(atRest, "the run comes to rest"), got.seen);
  const stem = pagesStem({ base: "documents", rel: "In-the-documents-folder.pdf" });
  const pages = got.onDisk().filter((key) => /\/pages\/.+\.png$/.test(key));
  assert.equal(pages.length, 1, `its page was drawn in its folder on the disk: ${JSON.stringify(got.onDisk())}`);
  assert.ok(pages[0].startsWith(`${KEY}/pages/${stem}/`), `under the documents file's name ${stem}: ${pages[0]}`);
  assert.ok(got.seen[0].ref.startsWith(`pages/${stem}/`), `its decision saw it by that name: ${got.seen[0].ref}`);
  assert.deepEqual(readdirSync(docs).sort(), there, "nothing was written in the documents folder");
  assert.deepEqual(got.minted(), [], "nothing minted");
});

test("on Archil, a workflow run begun in the documents folder before workflow runs worked in their folders keeps it: resumed, it finds its page under the work file's name it drew it by, and nothing is made on the disk", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const got = await onArchil(t);
  const docs = await scratch(t);
  await pdf(docs, "In the documents folder");
  await made(got.server, { doc: "In-the-documents-folder.pdf" }, { documents: docs });
  // The build before runs had folders of their own: the run worked in the documents folder, which its calls were not
  // named as a documents folder too, so pdf_pages found the document as a work file.
  got.start(0, { buildBefore: true });
  await got.rowWhen(parked, "the run parks at its decision");
  await got.stop(0);
  const asWork = pagesStem({ base: "work", rel: "In-the-documents-folder.pdf" });
  assert.deepEqual(readdirSync(join(docs, "pages")), [asWork], "the page was drawn in the documents folder under the work file's name");
  await sendCommand(got.server, "run-1", { kind: "raise", body: { capUsd: 100 } });
  got.start(1);
  sawItsPage(await got.rowWhen(atRest, "the raised run comes to rest"), got.seen);
  assert.ok(got.seen[0].ref.startsWith(`pages/${asWork}/`), `its decision saw the page by the name it was drawn by: ${got.seen[0].ref}`);
  assert.deepEqual(readdirSync(join(docs, "pages")), [asWork], "and no page under another name");
  assert.deepEqual(got.onDisk(), [], "nothing was written in the run's folder on the disk");
  assert.ok(![...got.disk.dirs].some((dir) => dir === KEY || dir.startsWith(`${KEY}/`)), "nor was the folder made");
  assert.deepEqual(got.minted(), [], "nothing minted");
});

test("on Archil, a workflow run begun in the documents folder as a folder of its own, before runs there worked on the disk, keeps it: its journal says so, it finds its page there, no Archil step is taken, and nothing is made on the disk", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const got = await onArchil(t);
  const docs = await scratch(t);
  await pdf(docs, "In the documents folder");
  await made(got.server, { doc: "In-the-documents-folder.pdf" }, { documents: docs });
  // The build before: a run on Archil given a documents folder worked in it, marked as working in a folder of its own.
  got.start(0, { data: undefined });
  await got.rowWhen(parked, "the run parks at its decision");
  await got.stop(0);
  assert.deepEqual(await readOwnFolderMark(got.server, "run-1"), { begun: true, marked: true, onDisk: false }, "marked as working in a folder of its own, not on the disk");
  const drawn = readdirSync(join(docs, "pages"));
  assert.equal(drawn.length, 1, "the page was drawn in the documents folder");
  await sendCommand(got.server, "run-1", { kind: "raise", body: { capUsd: 100 } });
  got.start(1);
  sawItsPage(await got.rowWhen(atRest, "the raised run comes to rest"), got.seen);
  assert.ok(got.seen[0].ref.startsWith(`pages/${drawn[0]}/`), `its decision saw the page it drew there: ${got.seen[0].ref}`);
  assert.deepEqual(got.keys, [], "the resume took no Archil step: its journal said where it works");
  assert.deepEqual(got.onDisk(), [], "nothing was written in the run's folder on the disk");
  assert.ok(![...got.disk.dirs].some((dir) => dir === KEY || dir.startsWith(`${KEY}/`)), "nor was the folder made");
  assert.deepEqual(got.minted(), [], "nothing minted");
});

test("on Archil, a workflow claim refused before it reaches the run's folder takes no Archil step and opens nothing", async (t) => {
  const got = await onArchil(t);
  // A model node naming a tool the runner does not bind for a node: refused at the claim, before anything starts.
  const unbound = { ...pageThenJudge, root: { node: "agent", label: "ask", instructions: "Read it.", tools: ["write"], out: "Verdict", as: "verdict" } };
  await made(got.server, { doc: "doc.pdf" }, {}, unbound);
  await assert.rejects(claimed(t, got), /names write, which the runner does not bind for a model node/);
  assert.deepEqual(got.keys, [], "no Archil disk was made for the claim");
  assert.deepEqual(got.control.requests, [], "nor was Archil's control plane asked anything");
  assert.equal(got.disk.calls.length, 0, "nor was the disk");
});

test("on Archil, a workflow claim that fails after it opened the run's folder lets the folder and the run's Archil keys go", async (t) => {
  const got = await onArchil(t);
  // Files its start never placed (no server would write this launch): the claim's copy finds no hold of them and fails.
  await made(got.server, { doc: "inputs/doc.pdf" }, { files: ["file-never-held"] });
  await assert.rejects(claimed(t, got), /could not be copied into its workspace/);
  assert.equal(got.keys.length, 1, "the claim took the Archil step");
  assert.throws(() => got.keys[0](), /released/, "and let the run's Archil keys go when it failed");
  assert.deepEqual(got.minted(), [], "nothing minted");
});

/** Three documents' pages drawn side by side. */
const drawnTogether = {
  ...pageThenJudge, name: "drawn-together",
  schemas: { ...pageThenJudge.schemas, In: { type: "object", required: ["docs"], properties: { docs: { type: "array", items: { type: "string" } } } }, Drawn: { type: "array" } },
  output: { schemaId: "Drawn", path: "drawn" },
  root: { node: "map", label: "each", itemsPath: "docs", as: "drawn", resultPath: "pages", maxConcurrency: 3, body: { node: "call", label: "pages", via: "tool", tool: "pdf_pages", args: { path: "{item}", maxPages: 1, dpi: 40 }, out: "Pages", as: "pages", deadline_s: 120 } },
};

test("on Archil, a person's stop of a workflow run in a process of its own lets go the large documents that wait to be read: the one under way is the last", { timeout: 120_000 }, async (t) => {
  const got = await onArchil(t);
  const docs = ["a.pdf", "b.pdf", "c.pdf"];
  for (const doc of docs) await got.disk.putObject(`${KEY}/${doc}`, Buffer.alloc(MAX_FRAME + 1, "x"));
  await made(got.server, { docs }, {}, drawnTogether);
  // The reads the run's runner is asked for, by document: the first is each one's first look, the next its reading. The
  // first document read is held there until the stop is taken.
  const reads = [];
  const read = (doc) => reads.filter((one) => one === doc).length;
  const begun = () => docs.filter((doc) => read(doc) > 1);
  let go;
  const held = new Promise((resolve) => { go = resolve; });
  const bigs = runBigWrites();
  const deps = { store: got.stores[0], data: got.data, sealKey: got.sealKey, env: { ARCHIL_API_KEY: STAND_IN }, makeArchilDisk: got.makeArchilDisk, mountControl: { baseUrl: got.control.baseUrl, fetch: got.control.fetch } };
  const side = heldFor(deps, { claim: { runId: "run-1", epoch: 1 }, run: { agentId: "agent-1", revisionId: "rev-1", signInHanded: null }, launch: { input: { docs } }, revision: { kind: "workflow", body: { workflow: drawnTogether, tools: ["pdf_pages"] } }, claimed: {} }, heldRedactor(Object.defineProperty((text) => text, "heldValues", { value: () => [] })), () => {}, bigs);
  t.after(async () => { go(); setHeld(undefined); bigs.close(); await side.release(); });
  setHeld(new Proxy(side.held, { get: (target, name) => name !== "archil" ? Reflect.get(target, name) : async (...args) => {
    const given = await target.archil(...args);
    return { ...given, workspace: { ...given.workspace, stat: (path) => given.workspace.stat(path), read: async (path, range) => {
      reads.push(path);
      if (read(path) > 1) await held;
      return given.workspace.read(path, range);
    } } };
  } }));
  got.start(0, { sealKey: undefined });
  for (const end = Date.now() + 30_000; begun().length === 0 || !docs.every(read); await sleep(10)) assert.ok(Date.now() < end, `one is read and two wait: ${JSON.stringify(reads)}`);
  assert.equal(begun().length, 1, "one at a time");
  const [first] = begun();
  const stop = await sendCommand(got.server, "run-1", { kind: "stop" });
  for (const end = Date.now() + 30_000; (await got.server.commands("run-1", stop.id - 1)).find((one) => one.id === stop.id).takenAt === null; await sleep(10)) assert.ok(Date.now() < end, "the stop is taken");
  go();
  const row = await got.rowWhen(atRest, "the stopped run comes to rest");
  assert.equal(row.state, "stopped", row.summary);
  await got.stop(0);
  await sleep(200);
  assert.deepEqual(begun(), [first], `the two that waited were never read: ${JSON.stringify(reads)}`);
});
