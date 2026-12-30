// The decision-workflow demo's serve pieces: the call tools pdf_pages and llm, code nodes, the documents directory,
// GET /v2/runs/{id}/graph and pause/resume. Code nodes run only on a server that allows them. Faux model, no key, no network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pdfPrograms, skipIfMissing } from "../../../scripts/test-program.mjs";
import { parsePointerWarning } from "@parcha/agentrun-dsl";
import { completer } from "../dist/llm.js";
import { MAX_PAGE_PX, pagesStem, pdfPages } from "../dist/pdf-pages.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { flowAgent, follow, scratch, serve, withEnv } from "./support.mjs";

/** A fake's key: a stand-in it never checks, held in a name so no key literal sits beside a key variable. */
const STAND_IN = "faux-test-placeholder";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A two-page PDF drawn with Ghostscript. */
function pdf(file, title) {
  const ps = `${file}.ps`;
  execFileSync("sh", ["-c", `cat > '${ps}'`], { input: `%!PS\n/Helvetica findfont 20 scalefont setfont\n72 700 moveto (${title}) show\nshowpage\n72 700 moveto (Page two) show\nshowpage\n` });
  execFileSync("gs", ["-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=pdfwrite", `-sOutputFile=${file}`, ps]);
}

test("pdf_pages draws a document's first pages into the run's work directory, with its text; a PNG passes through", async (t) => {
  if (skipIfMissing([...pdfPrograms, "ffmpeg"], t)) return;
  const dir = await scratch(t);
  const [docs, work] = [join(dir, "docs"), join(dir, "work")];
  await mkdir(docs);
  await mkdir(work);
  pdf(join(docs, "coi acme.pdf"), "CERTIFICATE OF INCORPORATION Acme");
  const out = await pdfPages({ path: "coi acme.pdf", maxPages: 1, dpi: 50 }, { work: localWorkspace(work), documents: docs });
  // The page directory is the document's own: its path below the documents directory, made one safe name (pdf-pages-stem.test.mjs).
  const coi = pagesStem({ base: "documents", rel: "coi acme.pdf" });
  assert.match(coi, /^coi_acme-[0-9a-f]{12}$/);
  assert.deepEqual([out.name, out.pageCount, out.dpi, out.pages], ["coi acme.pdf", 2, 50, [{ page: 1, image: `pages/${coi}/50/1.png` }]]);
  assert.match(out.text, /CERTIFICATE OF INCORPORATION Acme/);
  const png = await readFile(join(work, `pages/${coi}/50/1.png`));
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  // Drawn again at another dpi, the earlier image stays; asked past the cap, the page is drawn at the dpi that fits.
  const big = await pdfPages({ path: "coi acme.pdf", maxPages: 1, dpi: 300 }, { work: localWorkspace(work), documents: docs });
  // Ghostscript's page is A4 (842 points tall) or letter (792), whichever its default is here.
  assert.ok([842, 792].map((points) => Math.floor(((MAX_PAGE_PX - 2) * 72) / points)).includes(big.dpi), String(big.dpi));
  assert.equal(big.pages[0].image, `pages/${coi}/${big.dpi}/1.png`);
  assert.ok(Math.max(png.readUInt32BE(16), png.readUInt32BE(20)) <= MAX_PAGE_PX);
  const drawn = await readFile(join(work, big.pages[0].image));
  assert.ok(Math.max(drawn.readUInt32BE(16), drawn.readUInt32BE(20)) <= MAX_PAGE_PX, `${drawn.readUInt32BE(16)} x ${drawn.readUInt32BE(20)}`);
  assert.deepEqual(await readFile(join(work, `pages/${coi}/50/1.png`)), png);
  await writeFile(join(work, "scan.png"), png);
  assert.deepEqual(await pdfPages({ path: "scan.png" }, { work: localWorkspace(work), documents: docs }), { name: "scan.png", pageCount: 1, dpi: null, pages: [{ page: 1, image: `pages/${pagesStem({ base: "work", rel: "scan.png" })}/1.png` }], text: "" });
  // A scan over the cap passes through scaled to it, its proportions kept.
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=white:s=2000x1000", "-frames:v", "1", join(work, "wide.png")]);
  const wide = await pdfPages({ path: "wide.png" }, { work: localWorkspace(work), documents: docs });
  const scaled = await readFile(join(work, wide.pages[0].image));
  assert.deepEqual([scaled.readUInt32BE(16), scaled.readUInt32BE(20)], [MAX_PAGE_PX, 784]);
});

test("pdf_pages reads only under the documents and the work directory: no absolute path, no .., no symlink out", async (t) => {
  const dir = await scratch(t);
  const [docs, work, outside] = [join(dir, "docs"), join(dir, "work"), join(dir, "outside")];
  for (const d of [docs, work, outside]) await mkdir(d);
  await writeFile(join(outside, "secret.pdf"), "x");
  await symlink(join(outside, "secret.pdf"), join(docs, "link.pdf"));
  // A link in the run's work/ out of it is no file there either: the Workspace follows none.
  await symlink(join(outside, "secret.pdf"), join(work, "worklink.pdf"));
  for (const path of [join(outside, "secret.pdf"), "../outside/secret.pdf", "link.pdf", "worklink.pdf", "missing.pdf", ""]) {
    await assert.rejects(pdfPages({ path }, { work: localWorkspace(work), documents: docs }), /pdf_pages:/, path);
  }
  await assert.rejects(pdfPages({ path: "x.pdf", maxPages: 0 }, { work: localWorkspace(work), documents: docs }), /pdf_pages:/);
});

test("llm completes once on the tier's model: text, model, usage, and a null cost for an unpriced model", async () => {
  const sent = [];
  const models = {
    getModel: (provider, id) => ({ provider, id, cost: id === "priced" ? { input: 1, output: 1 } : { input: 0, output: 0 } }),
    completeSimple: async (model, context, options) => {
      sent.push({ model: model.id, context, options });
      return { content: [{ type: "text", text: "hello" }], usage: { input: 3, output: 2, cacheRead: 7, cacheWrite: 0, cost: { total: model.id === "priced" ? 0.5 : 0 } }, stopReason: "stop" };
    },
  };
  const complete = completer(models, (tier) => ({ provider: "faux", modelId: tier === "strong" ? "priced" : "free" }), "medium");
  const free = await complete({ prompt: "Say hi", system: "Be brief", maxTokens: 50 }, AbortSignal.timeout(1000));
  assert.deepEqual(free, { text: "hello", model: "faux/free", usage: { input_tokens: 10, output_tokens: 2, cached_input_tokens: 7 }, cost_usd: null }, "the input counts its cached tokens");
  assert.deepEqual([sent[0].context.systemPrompt, sent[0].context.messages[0].content, sent[0].options.maxTokens, sent[0].options.reasoning], ["Be brief", "Say hi", 50, "medium"]);
  assert.equal((await complete({ prompt: "x", tier: "strong" }, AbortSignal.timeout(1000))).cost_usd, 0.5);
  await assert.rejects(complete({ prompt: "" }, AbortSignal.timeout(1000)), /prompt/);
});

/** A workflow over the documents: map(pdf_pages) -> code tally -> llm. No decision provider is needed. */
const docsFlow = () => ({
  v: 2, name: "docs",
  schemas: {
    In: { type: "object", required: ["documents"], properties: { documents: { type: "array", items: { type: "string" } } } },
    Pages: { type: "object", required: ["pages", "text"], properties: { pages: { type: "array" }, text: { type: "string" } } },
    Llm: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    Out: { type: "object", required: ["count", "summary"], properties: { count: { type: "integer" }, summary: { type: "string" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Out", path: "result" },
  root: {
    node: "chain",
    steps: [
      { node: "map", label: "each", itemsPath: "documents", as: "drawn", resultPath: "pages", maxConcurrency: 1, body: { node: "call", label: "pages", via: "tool", tool: "pdf_pages", args: { path: "{item}", maxPages: 1, dpi: 40 }, out: "Pages", as: "pages", deadline_s: 120 } },
      { node: "code", label: "tally", code: "(s) => ({ tally: { count: s.drawn.length, prompt: 'Summarize ' + s.drawn.length + ' documents' } })" },
      { node: "call", label: "summary", via: "tool", tool: "llm", args: { prompt: "{tally.prompt}" }, out: "Llm", as: "summary", deadline_s: 120 },
      { node: "code", label: "result", code: "(s) => ({ result: { count: s.tally.count, summary: s.summary.text } })" },
    ],
  },
});

/** The smoke's faux decision providers: each call waits AGENTRUN_SMOKE_DECISION_MS and is filed in AGENTRUN_SMOKE_DECISION_CALLS. */
const FAUX_DECISIONS = new URL("../scripts/dwf-smoke/faux-decisions.mjs", import.meta.url).pathname;

// A pause mid-map at maxConcurrency 4 lands at an item's next step while the other items' calls and decisions are in
// flight: those finish and keep their receipts, nothing new starts while paused, and the resume completes the map. The
// graph answers live throughout.
test("a run's graph reads while it goes and while it is paused mid-map at maxConcurrency 4, live and never waiting on a busy store", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const dir = await scratch(t);
  const docs = join(dir, "docs");
  await mkdir(docs);
  const names = ["a", "b", "c", "d", "e", "f"];
  // The faux System One draws a verdict from a hash of the page's text, which this host's pdftotext shapes: FAUX_YES in
  // the text pins every judge to a confident yes, so each item ends done wherever it runs.
  for (const name of names) pdf(join(docs, `${name}.pdf`), `Document ${name} FAUX_YES`);
  withEnv(t, { TYPESAFE_API_KEY: STAND_IN, AGENTRUN_SMOKE_DECISION_MS: "300", AGENTRUN_SMOKE_DECISION_CALLS: join(dir, "calls.jsonl") }, ["PARALLEL_API_KEY", "OPENROUTER_API_KEY"]);
  const { api } = await serve(t, { documents: docs, fauxJev: FAUX_DECISIONS });
  const flow = {
    v: 2, name: "judged",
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
          node: "map", label: "each", itemsPath: "documents", as: "verdicts", resultPath: "verdict", maxConcurrency: 4,
          body: { node: "chain", steps: [
            { node: "call", label: "pages", via: "tool", tool: "pdf_pages", args: { path: "{item}", maxPages: 1, dpi: 40 }, out: "Pages", as: "pages", deadline_s: 120 },
            { node: "judge", label: "check", state: { text: "{pages.text}", page: "page_1" }, images: { page_1: "{pages.pages.0.image}" }, out: "Verdict", as: "verdict" },
          ] },
        },
        { node: "code", label: "result", code: "(s) => ({ result: { count: s.verdicts.length } })" },
      ],
    },
  };
  assert.equal((await api("POST", "/agents", flowAgent("judged", flow, { tools: ["pdf_pages"] }))).status, 201);
  const id = (await api("POST", "/agents/judged/runs", { input: { documents: names.map((n) => `${n}.pdf`) } })).body.run_id;
  const READ_BOUND_MS = 10_000;
  /** One read of the graph, timed; never asked again. */
  const read = async () => {
    const started = Date.now();
    const answer = await api("GET", `/runs/${id}/graph`);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    // A read that waited on the paused run's store would wait until the resume, which comes only after these reads; the
    // graph reads it lock-free, so it never waits. The bound only has to clear a slow runner: CI's slowest read was 2.6 s
    // (F30, a merge-queue run on 11-05), against 1 s before.
    assert.ok(Date.now() - started < READ_BOUND_MS, `the graph answered in ${Date.now() - started} ms`);
    return answer.body;
  };
  // While it goes: the map's items are working once the calls are in flight.
  let graph;
  for (const end = Date.now() + 60_000; ; ) {
    graph = await read();
    if (graph.nodes["/root/steps/0"].items.some((i) => i.status === "working") && graph.totals.effects >= 1) break;
    assert.ok(Date.now() < end, "the map starts within a minute");
    await sleep(100);
  }
  assert.deepEqual(graph.nodes["/root/steps/0"].items.map((i) => i.label), names.map((n) => `${n}.pdf`));
  assert.equal((await api("POST", `/runs/${id}/pause`)).body.paused, true);
  // The pause is a command the runner records at once and hands to the engine at the run's next step (workflow-loop.ts),
  // so the graph says paused once the calls and decisions in flight have ended (a page drawn, a decision's 300 ms),
  // bounded here by 60 s.
  for (const end = Date.now() + 60_000; ; ) {
    graph = await read();
    if (graph.run.status === "paused") break;
    assert.ok(Date.now() < end, `the run is paused within 60 s: ${graph.run.status}`);
    await sleep(100);
  }
  // The judges in flight finish: every request sent has its receipt, and no call is working. Nothing new starts; every
  // read answers live.
  const sent = async () => (await readFile(join(dir, "calls.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  let settled;
  for (const end = Date.now() + 60_000; ; ) {
    settled = await read();
    if (settled.decisions.length === (await sent()) && settled.effects.every((e) => e.status !== "working")) break;
    assert.ok(Date.now() < end, "the judges in flight finish within a minute");
    await sleep(100);
  }
  const asked = await sent();
  await sleep(1000);
  const later = await read();
  assert.equal(await sent(), asked, "no decision is asked while paused");
  assert.equal(later.totals.decisions, settled.totals.decisions, "no decision lands while paused");
  assert.equal(later.totals.effects, settled.totals.effects, "no call starts while paused");
  assert.ok(later.nodes["/root/steps/0"].items.some((i) => i.status === "pending"), "the map is paused mid-way");
  assert.equal((await api("POST", `/runs/${id}/resume`)).body.paused, false);
  await follow(api, id, ["completed"], { deadlineMs: 120_000 });
  graph = await read();
  assert.deepEqual(graph.nodes["/root/steps/0"].items.map((i) => i.status), names.map(() => "done"));
  assert.equal(graph.decisions.length, names.length);
  assert.ok(graph.decisions.every((d) => typeof d.id === "string" && d.id.length > 0 && d.images.length === 1 && d.state !== null), JSON.stringify(graph.decisions[0]));
});

/** A map of one decision per item, `maxConcurrency` at once, each judging its item's text. */
const heldFlow = (maxConcurrency) => ({
  v: 2, name: "held",
  schemas: {
    In: { type: "object", required: ["items"], properties: { items: { type: "array", items: { type: "string" } } } },
    Verdict: { type: "object", additionalProperties: false, required: ["valid"], properties: { valid: { type: "boolean", description: "Does `text` name a document?" } } },
    Out: { type: "object", required: ["count"], properties: { count: { type: "integer" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Out", path: "result" },
  root: {
    node: "chain",
    steps: [
      { node: "map", label: "each", itemsPath: "items", as: "verdicts", resultPath: "verdict", maxConcurrency, body: { node: "judge", label: "check", state: { text: "{item}" }, out: "Verdict", as: "verdict" } },
      { node: "code", label: "result", code: "(s) => ({ result: { count: s.verdicts.length } })" },
    ],
  },
});

// A pause that lands at one map item's next step while the map's other decisions are still in flight. The faux decisions
// hold every call whose state says FAUX_HOLD while the hold file exists, so the four items' decisions are asked and held
// before the pause is taken; letting them go, the faux answers each after its own latency, drawn from its text: item 0
// about 3 s, items 1 to 3 about 6 s. Item 0's step is then over and its branch goes on to item 4, where the pause lands
// with the other three decisions still out. Those were asked and are paid for: they finish, their answers are kept, and
// the resume asks only item 4's.
test("a pause that lands while a map's other decisions are in flight keeps their answers: the resume asks each decision once and the run completes", async (t) => {
  const dir = await scratch(t);
  const hold = join(dir, "hold");
  const calls = join(dir, "calls.jsonl");
  await writeFile(hold, "");
  withEnv(t, { TYPESAFE_API_KEY: STAND_IN, AGENTRUN_SMOKE_DECISION_HOLD: hold, AGENTRUN_SMOKE_DECISION_CALLS: calls, AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS: "3000" }, ["PARALLEL_API_KEY", "OPENROUTER_API_KEY", "AGENTRUN_FAUX_SYSTEM_ONE_CALLS"]);
  const { api } = await serve(t, { fauxJev: FAUX_DECISIONS });
  const flow = heldFlow(4);
  // Items 0 to 3 are held; their texts set the faux's latency once let go (item 0 the shortest). Item 4 is never held.
  const items = ["FAUX_HOLD FAUX_YES doc 135", "FAUX_HOLD FAUX_YES doc 363", "FAUX_HOLD FAUX_YES doc 130", "FAUX_HOLD FAUX_YES doc 127", "FAUX_YES doc last"];
  assert.equal((await api("POST", "/agents", flowAgent("held", flow))).status, 201);
  const id = (await api("POST", "/agents/held/runs", { input: { items } })).body.run_id;
  const graphOf = async () => {
    const answer = await api("GET", `/runs/${id}/graph`);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };
  /** The decisions the faux answered or is answering: one line each, written when its hold lets it go. */
  const asked = async () => (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  // The map's four branches each hold a decision in flight: the run's timeline lists each request sent and not answered.
  for (const end = Date.now() + 60_000; ; ) {
    const page = (await api("GET", `/runs/${id}/timeline`)).body;
    if (page.in_flight?.length === 4) break;
    assert.ok(Date.now() < end, `the four decisions are in flight within a minute: ${JSON.stringify(page.in_flight)}`);
    await sleep(100);
  }
  assert.equal((await api("POST", `/runs/${id}/pause`)).status, 200);
  // The pause waits for the four decisions, held in flight: until they end the run reads working, in it and its graph.
  await sleep(500);
  assert.equal((await api("GET", `/runs/${id}`)).body.status, "working", "the run reads working while the pause waits");
  assert.equal((await graphOf()).run.status, "working", "the graph reads working while the pause waits");
  await rm(hold);
  let graph;
  for (const end = Date.now() + 120_000; ; ) {
    graph = await graphOf();
    if (["paused", "completed", "failed", "stopped", "escalated"].includes(graph.run.status)) break;
    assert.ok(Date.now() < end, `the run is paused within two minutes: ${graph.run.status}`);
    await sleep(100);
  }
  assert.equal(graph.run.status, "paused");
  assert.equal(await asked(), 4, "the four decisions in flight were asked, and item 4's was not");
  // Paused: item 4, never asked, reads pending; the four whose decisions were answered read done, never working: nothing
  // of them is in flight, and the resume asks none of them again.
  const paused = graph.nodes["/root/steps/0"].items.map((item) => item.status);
  assert.deepEqual(paused, ["done", "done", "done", "done", "pending"], JSON.stringify({ paused, decisions: graph.decisions.map((d) => [d.item, d.status]) }));
  assert.equal((await api("POST", `/runs/${id}/resume`)).status, 200);
  await follow(api, id, ["completed", "failed", "stopped", "escalated"], { deadlineMs: 120_000 });
  const run = (await api("GET", `/runs/${id}`)).body;
  graph = await graphOf();
  assert.equal(run.status, "completed", JSON.stringify({ status: run.status, summary: run.summary ?? null, error: run.error ?? null, items: graph.nodes["/root/steps/0"].items.map((item) => item.status), decisions: graph.decisions.map((d) => [d.item, d.status, d.error]) }));
  assert.deepEqual(graph.nodes["/root/steps/0"].items.map((item) => item.status), items.map(() => "done"));
  assert.deepEqual(graph.decisions.map((d) => d.status), items.map(() => "answered"), "every decision ends answered, none cancelled");
  assert.equal(await asked(), items.length, "each decision is asked once");
});

// The same pause over a map whose body is a route: a route's answered decision only picks a branch, which has not run
// yet, so an item whose route answered as the pause landed is not done. While paused, an item reads done only once its
// branch's decision is answered too.
test("a pause that lands while a map's routes are in flight reads an item done only once the branch it took has answered", async (t) => {
  const dir = await scratch(t);
  const hold = join(dir, "hold");
  await writeFile(hold, "");
  withEnv(t, { TYPESAFE_API_KEY: STAND_IN, AGENTRUN_SMOKE_DECISION_HOLD: hold, AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS: "3000" }, ["PARALLEL_API_KEY", "OPENROUTER_API_KEY", "AGENTRUN_FAUX_SYSTEM_ONE_CALLS", "AGENTRUN_SMOKE_DECISION_CALLS"]);
  const { api } = await serve(t, { fauxJev: FAUX_DECISIONS });
  const flow = heldFlow(4);
  const judge = (label) => ({ node: "judge", label, state: { text: "branch for {item}" }, out: "Verdict", as: "verdict" });
  flow.root.steps[0].body = { node: "route", label: "sort", state: { text: "{item}" }, instructions: "Which kind of document is this?", branches: { letter: { criteria: "a letter", body: judge("letter") }, form: { criteria: "a form", body: judge("form") } } };
  const items = ["FAUX_HOLD doc 135", "FAUX_HOLD doc 363", "FAUX_HOLD doc 130", "FAUX_HOLD doc 127", "doc last"];
  assert.equal((await api("POST", "/agents", flowAgent("held", flow))).status, 201);
  const id = (await api("POST", "/agents/held/runs", { input: { items } })).body.run_id;
  for (const end = Date.now() + 60_000; ; ) {
    if ((await api("GET", `/runs/${id}/timeline`)).body.in_flight?.length === 4) break;
    assert.ok(Date.now() < end, "the four routes are in flight within a minute");
    await sleep(100);
  }
  assert.equal((await api("POST", `/runs/${id}/pause`)).status, 200);
  await rm(hold);
  let graph;
  for (const end = Date.now() + 120_000; ; ) {
    graph = (await api("GET", `/runs/${id}/graph`)).body;
    if (["paused", "completed", "failed", "stopped", "escalated"].includes(graph.run.status)) break;
    assert.ok(Date.now() < end, `the run is paused within two minutes: ${graph.run.status}`);
    await sleep(100);
  }
  assert.equal(graph.run.status, "paused");
  const items_ = graph.nodes["/root/steps/0"].items;
  const branchAnswered = (index) => graph.decisions.some((d) => d.status === "answered" && String(d.executionPath).startsWith(`/root/steps/0/items/${index}/body/branches/`));
  for (const item of items_) if (item.status === "done") assert.ok(branchAnswered(item.index), JSON.stringify({ item, decisions: graph.decisions.map((d) => [d.executionPath, d.status]) }));
  assert.equal((await api("POST", `/runs/${id}/resume`)).status, 200);
  await follow(api, id, ["completed", "failed", "stopped", "escalated"], { deadlineMs: 120_000 });
  assert.equal((await api("GET", `/runs/${id}`)).body.status, "completed");
});

// The same map one item at a time: a pause while item 0's decision is in flight lets it finish, item 1's decision is
// never asked while paused, and the resume asks the rest once each.
test("a pause while a map that runs one item at a time has a decision in flight: that decision finishes, the next item's is not asked until the resume, and each is asked once", async (t) => {
  const dir = await scratch(t);
  const hold = join(dir, "hold");
  const calls = join(dir, "calls.jsonl");
  await writeFile(hold, "");
  withEnv(t, { TYPESAFE_API_KEY: STAND_IN, AGENTRUN_SMOKE_DECISION_HOLD: hold, AGENTRUN_SMOKE_DECISION_CALLS: calls }, ["PARALLEL_API_KEY", "OPENROUTER_API_KEY", "AGENTRUN_FAUX_SYSTEM_ONE_CALLS", "AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS"]);
  const { api } = await serve(t, { fauxJev: FAUX_DECISIONS });
  const items = ["FAUX_HOLD FAUX_YES doc first", "FAUX_YES doc second", "FAUX_YES doc third"];
  assert.equal((await api("POST", "/agents", flowAgent("held", heldFlow(1)))).status, 201);
  const id = (await api("POST", "/agents/held/runs", { input: { items } })).body.run_id;
  const graphOf = async () => {
    const answer = await api("GET", `/runs/${id}/graph`);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };
  const asked = async () => (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  for (const end = Date.now() + 60_000; ; ) {
    const page = (await api("GET", `/runs/${id}/timeline`)).body;
    if (page.in_flight?.length === 1) break;
    assert.ok(Date.now() < end, `item 0's decision is in flight within a minute: ${JSON.stringify(page.in_flight)}`);
    await sleep(100);
  }
  assert.equal((await api("POST", `/runs/${id}/pause`)).status, 200);
  // The pause waits for item 0's decision, held in flight, so the run still reads working; the graph says paused at once,
  // as the pause answered, so a page that reads it right after the answer never shows the run going on.
  const waiting = await graphOf();
  assert.deepEqual({ status: waiting.run.status, paused: waiting.run.paused }, { status: "working", paused: true });
  await rm(hold);
  let graph;
  for (const end = Date.now() + 120_000; ; ) {
    graph = await graphOf();
    if (["paused", "completed", "failed", "stopped", "escalated"].includes(graph.run.status)) break;
    assert.ok(Date.now() < end, `the run is paused within two minutes: ${graph.run.status}`);
    await sleep(100);
  }
  assert.equal(graph.run.status, "paused");
  assert.equal(await asked(), 1, "item 0's decision was asked, and item 1's was not");
  assert.equal((await api("POST", `/runs/${id}/resume`)).status, 200);
  // Right after the resume answered, before the runner takes the run again, the graph no longer says paused.
  assert.equal((await graphOf()).run.paused, false, "the graph says resumed as the resume answered");
  await follow(api, id, ["completed", "failed", "stopped", "escalated"], { deadlineMs: 120_000 });
  const run = (await api("GET", `/runs/${id}`)).body;
  graph = await graphOf();
  assert.equal(run.status, "completed", JSON.stringify({ status: run.status, summary: run.summary ?? null, items: graph.nodes["/root/steps/0"].items.map((item) => item.status), decisions: graph.decisions.map((d) => [d.item, d.status, d.error]) }));
  assert.deepEqual(graph.decisions.map((d) => d.status), items.map(() => "answered"));
  assert.equal(await asked(), items.length, "each decision is asked once");
});

// A pause asked while the run's last step is in flight, and a pause the run refuses once it ended: neither leaves a
// finished run's graph saying paused. The first is taken (its command written) and the run ends anyway, its last step's
// answer committing with no step left to pause at; the second is refused (409) and writes nothing.
test("a finished run's graph never says paused: not after a pause that raced its end, nor after a refused one", async (t) => {
  const dir = await scratch(t);
  const hold = join(dir, "hold");
  await writeFile(hold, "");
  withEnv(t, { TYPESAFE_API_KEY: STAND_IN, AGENTRUN_SMOKE_DECISION_HOLD: hold }, ["PARALLEL_API_KEY", "OPENROUTER_API_KEY", "AGENTRUN_FAUX_SYSTEM_ONE_CALLS", "AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS", "AGENTRUN_SMOKE_DECISION_CALLS"]);
  const { api } = await serve(t, { fauxJev: FAUX_DECISIONS });
  const flow = heldFlow(1);
  flow.root.steps = [flow.root.steps[0]];
  flow.output = { schemaId: "Any", path: "verdicts" };
  flow.schemas.Any = {};
  assert.equal((await api("POST", "/agents", flowAgent("held", flow))).status, 201);
  const id = (await api("POST", "/agents/held/runs", { input: { items: ["FAUX_HOLD FAUX_YES doc only"] } })).body.run_id;
  for (const end = Date.now() + 60_000; ; ) {
    if ((await api("GET", `/runs/${id}/timeline`)).body.in_flight?.length === 1) break;
    assert.ok(Date.now() < end, "the one decision is in flight within a minute");
    await sleep(100);
  }
  assert.equal((await api("POST", `/runs/${id}/pause`)).status, 200);
  await rm(hold);
  const { last } = await follow(api, id, ["paused", "completed", "failed", "stopped", "escalated"], { deadlineMs: 120_000 });
  if (last.status === "paused") {
    // The runner paused at the map's end instead: resume, and pause the finished run below.
    assert.equal((await api("POST", `/runs/${id}/resume`)).status, 200);
    await follow(api, id, ["completed", "failed", "stopped", "escalated"], { deadlineMs: 120_000 });
  }
  const ended = (await api("GET", `/runs/${id}/graph`)).body;
  assert.equal(ended.run.status, "completed", JSON.stringify(ended.run));
  assert.equal(ended.run.paused, false, "a finished run whose last command was a pause");
  const refused = await api("POST", `/runs/${id}/pause`);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal((await api("GET", `/runs/${id}/graph`)).body.run.paused, false, "a refused pause sets nothing");
});

test("a tool that fails in a map item fails that item only when the map collects: the others run, the run completes", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const dir = await scratch(t);
  const docs = join(dir, "docs");
  await mkdir(docs);
  pdf(join(docs, "a.pdf"), "Document a");
  pdf(join(docs, "c.pdf"), "Document c");
  await writeFile(join(docs, "broken.pdf"), "not a PDF at all\n");
  const { api } = await serve(t, { documents: docs });
  const flow = docsFlow();
  Object.assign(flow.root.steps[0], { onItemFailure: "collect", failedAs: "unreadable", maxConcurrency: 3 });
  flow.root.steps[1].code = "(s) => ({ tally: { count: s.drawn.filter(Boolean).length, prompt: 'Summarize ' + s.unreadable.length + ' unreadable' } })";
  assert.equal((await api("POST", "/agents", flowAgent("docs", flow, { tools: ["pdf_pages", "llm"] }))).status, 201);
  const started = await api("POST", "/agents/docs/runs", { input: { documents: ["a.pdf", "broken.pdf", "c.pdf"] } });
  assert.equal(started.body.title, "docs: 3 documents");
  const { workflowTitle } = await import("../dist/server.js");
  assert.equal(workflowTitle("Is this certificate valid?", { documents: ["coi-acme.pdf"] }), "Is this certificate valid? coi-acme.pdf");
  assert.equal(workflowTitle("Batch review", { documents: ["a", "b"], as_of: "2026-10-30" }), "Batch review: 2 documents, 2026-10-30");
  const id = started.body.run_id;
  await follow(api, id, ["completed", "failed"], { deadlineMs: 120_000 });
  const run = (await api("GET", `/runs/${id}`)).body;
  assert.equal(run.status, "completed", JSON.stringify(run));
  assert.equal(run.result.output.count, 2);
  const graph = (await api("GET", `/runs/${id}/graph`)).body;
  assert.deepEqual(graph.nodes["/root/steps/0"].items.map((i) => [i.label, i.status]), [["a.pdf", "done"], ["broken.pdf", "failed"], ["c.pdf", "done"]]);
  const failed = graph.effects.find((e) => e.item === 1);
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /pdf/i);
});

test("POST /workflows/validate answers every issue by path, writes nothing; a save of an invalid workflow is 422 with each issue as a field", async (t) => {
  const { api } = await serve(t);
  const good = await api("POST", "/workflows/validate", { workflow: docsFlow(), tools: ["pdf_pages", "llm"] });
  assert.deepEqual([good.status, good.body.ok, good.body.issues], [200, true, []]);
  // A call node's tool its tools leave out is a warning, never an issue: its run binds it anyway (tools.ts grantedTools).
  const unlisted = await api("POST", "/workflows/validate", { workflow: docsFlow(), tools: ["pdf_pages"] });
  assert.deepEqual([unlisted.body.ok, unlisted.body.issues], [true, []], JSON.stringify(unlisted.body));
  assert.deepEqual(unlisted.body.warnings.filter((w) => w.startsWith("TOOL_NOT_LISTED")), ['TOOL_NOT_LISTED at /root/steps/2/tool: call node "summary" uses the tool llm, which the revision\'s tools do not list; its run binds it anyway']);
  const unnamed = docsFlow();
  unnamed.root.steps[2].label = " ";
  const checked = await api("POST", "/workflows/validate", { workflow: unnamed, tools: ["pdf_pages"] });
  assert.ok(checked.body.warnings.some(w => w.startsWith("TOOL_NOT_LISTED at /root/steps/2/tool: call node uses the tool llm,")));
  const bad = docsFlow();
  bad.root.steps[0].itemsPath = "";
  const wrong = await api("POST", "/workflows/validate", { workflow: bad });
  assert.equal(wrong.body.ok, false, JSON.stringify(wrong.body));
  assert.ok(wrong.body.issues.some((i) => i.path === "/root/steps/0" && i.code === "NODE_FIELD_INVALID" && /itemsPath/.test(i.message)), JSON.stringify(wrong.body.issues));
  assert.equal((await api("POST", "/workflows/validate", { definition: {} })).status, 422);
  assert.deepEqual((await api("GET", "/agents")).body.agents, [], "validating writes no agent");
  const saved = await api("POST", "/agents", flowAgent("bad", bad, { tools: ["pdf_pages", "llm"] }));
  assert.equal(saved.status, 422);
  const field = saved.body.error.fields.find((f) => f.field === "definition.workflow/root/steps/0");
  assert.ok(field, JSON.stringify(saved.body.error.fields));
  assert.equal(field.code, "NODE_FIELD_INVALID");
  assert.match(field.message, /itemsPath/);
});

test("validate answers what a save refuses, no more: a call node's tool its tools leave out is the same warning from both, at its tool, and saves; an unknown schema is refused by both at one path", async (t) => {
  const { api } = await serve(t);
  // The run binds a call node's tool whether the revision's tools list it or not (tools.ts grantedTools): validate and the
  // save of the same body both warn, at the node's `tool`, and the save takes it.
  const unlisted = await api("POST", "/workflows/validate", { workflow: docsFlow(), tools: ["pdf_pages"] });
  assert.deepEqual([unlisted.status, unlisted.body.ok, unlisted.body.issues], [200, true, []], JSON.stringify(unlisted.body));
  const warned = unlisted.body.warnings.map(parsePointerWarning).filter(Boolean);
  assert.deepEqual(warned.map(({ code, pointer }) => [code, pointer]), [["TOOL_NOT_LISTED", "/root/steps/2/tool"]], JSON.stringify(unlisted.body.warnings));
  const made = await api("POST", "/agents", flowAgent("unlisted", docsFlow(), { tools: ["pdf_pages"] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.warnings.filter((w) => w.code), warned.map(({ code, pointer, message }) => ({ field: `definition.workflow${pointer}`, reason: "invalid", code, message })), JSON.stringify(made.body.warnings));
  // A definition that names no tools lists every tool, as validate with no `tools` does: neither warns of one.
  assert.ok(!(await api("POST", "/workflows/validate", { workflow: docsFlow() })).body.warnings.some((w) => parsePointerWarning(w)?.code === "TOOL_NOT_LISTED"));
  const unnamed = await api("POST", "/agents", flowAgent("unnamed", docsFlow()));
  assert.deepEqual([unnamed.status, unnamed.body.warnings.filter((w) => w.code)], [201, []], JSON.stringify(unnamed.body));
  // An edit (PUT .../definition, the editor's save of an agent it has) answers as a create does.
  const edited = await api("PUT", "/agents/unlisted/definition", flowAgent("unlisted", { ...docsFlow(), name: "edited" }, { tools: ["pdf_pages"] }));
  assert.deepEqual([edited.status, edited.body.warnings.filter((w) => w.code)], [200, made.body.warnings.filter((w) => w.code)], JSON.stringify(edited.body));
  const editedUnnamed = await api("PUT", "/agents/unnamed/definition", flowAgent("unnamed", { ...docsFlow(), name: "edited" }));
  assert.deepEqual([editedUnnamed.status, editedUnnamed.body.warnings.filter((w) => w.code)], [200, []], JSON.stringify(editedUnnamed.body));
  // A schema the workflow does not define: validate's issues are the save's 422 fields, code for code, path for path.
  const unknown = docsFlow();
  unknown.root.steps[2].out = "Missing";
  const checked = await api("POST", "/workflows/validate", { workflow: unknown, tools: ["pdf_pages"] });
  assert.equal(checked.body.ok, false, JSON.stringify(checked.body));
  const saved = await api("POST", "/agents", flowAgent("unknown", unknown, { tools: ["pdf_pages"] }));
  assert.equal(saved.status, 422, JSON.stringify(saved.body));
  const refused = saved.body.error.fields.filter((f) => f.field.startsWith("definition.workflow")).map((f) => [f.field.slice("definition.workflow".length), f.code]);
  assert.deepEqual(refused, [["/root/steps/2", "SCHEMA_UNKNOWN"]], JSON.stringify(saved.body.error.fields));
  assert.deepEqual(checked.body.issues.map((i) => [i.path, i.code]), refused);
});

test("a map's items name the branch each route in its body took for them", async (t) => {
  const { api } = await serve(t);
  const flow = {
    v: 2, name: "sorted",
    schemas: { In: { type: "object", required: ["kinds"], properties: { kinds: { type: "array", items: { type: "string" } } } }, Out: { type: "object", required: ["n"], properties: { n: { type: "integer" } } } },
    input: { schemaId: "In" },
    output: { schemaId: "Out", path: "result" },
    root: { node: "chain", steps: [
      { node: "map", label: "each", itemsPath: "kinds", as: "sorted", resultPath: "verdict", body: { node: "chain", steps: [
        { node: "code", label: "read", code: "(s) => ({ kind: s.item })" },
        { node: "route", label: "sort", valuePath: "kind", branches: {
          keep: { body: { node: "code", label: "keep it", code: "(s) => ({ verdict: 'kept' })" } },
          drop: { body: { node: "code", label: "drop it", code: "(s) => ({ verdict: 'dropped' })" } },
        } },
      ] } },
      { node: "code", label: "result", code: "(s) => ({ result: { n: s.sorted.length } })" },
    ] },
  };
  assert.equal((await api("POST", "/agents", flowAgent("sorted", flow))).status, 201);
  const id = (await api("POST", "/agents/sorted/runs", { input: { kinds: ["keep", "drop", "keep"] } })).body.run_id;
  await follow(api, id, ["completed"], { deadlineMs: 60_000 });
  const graph = (await api("GET", `/runs/${id}/graph`)).body;
  assert.deepEqual(graph.nodes["/root/steps/0"].items.map((i) => i.branches), [{ "/root/steps/0/body/steps/1": "keep" }, { "/root/steps/0/body/steps/1": "drop" }, { "/root/steps/0/body/steps/1": "keep" }]);
  assert.equal(typeof graph.read_at, "string");
});

test("an agentic run has no graph and does not pause", async (t) => {
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", { definition: { id: "chat", name: "chat", instructions: "Answer.", skills: [], tools: [] } })).status, 201);
  const run = (await api("POST", "/agents/chat/runs", { input: { content: "hello" } })).body;
  assert.equal((await api("GET", `/runs/${run.run_id}/graph`)).status, 404);
  assert.equal((await api("POST", `/runs/${run.run_id}/pause`)).status, 501);
  const refused = await api("POST", "/agents", { definition: { id: "chat2", name: "chat2", instructions: "Answer.", skills: [], tools: ["pdf_pages"] } });
  assert.equal(refused.status, 422);
});

test("code nodes run on every server, each in an engine of its own: a workflow with one saves with no warning of them and its run is not refused for them; a shell call is refused", async (t) => {
  // The old switch is no longer read: set or not, a save says the same.
  for (const env of [{}, { AGENTRUN_SERVE_CODE_NODES: "1" }]) {
    withEnv(t, env, ["AGENTRUN_SERVE_CODE_NODES", "AGENTRUN_CODE_NODES_SANDBOX"]);
    const { api } = await serve(t);
    const saved = await api("POST", "/agents", flowAgent("docs", docsFlow(), { tools: ["pdf_pages", "llm"] }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.warnings, [], JSON.stringify(env));
    const run = await api("POST", "/agents/docs/runs", { input: { documents: ["a.pdf"] } });
    assert.notEqual(run.status, 409, JSON.stringify(run.body));
  }
  const { api } = await serve(t);
  const shell = docsFlow();
  shell.root.steps[1] = { node: "call", label: "tally", via: "shell", command: "true", as: "tally", deadline_s: 10 };
  const made = await api("POST", "/agents", flowAgent("shell", shell, { tools: ["pdf_pages", "llm"] }));
  assert.equal(made.status, 422, JSON.stringify(made.body));
  assert.ok(made.body.error.fields.some((f) => /calls a shell or the executor/.test(f.message)), JSON.stringify(made.body.error.fields));
});

test("a hosted (Mode 2) server runs workflows' code nodes too, with nothing to set: a save warns nothing of them", async (t) => {
  withEnv(t, { AGENTRUN_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: "fake-test-key" }, ["AGENTRUN_SERVE_CODE_NODES", "AGENTRUN_CODE_NODES_SANDBOX", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
  const { api } = await serve(t);
  const saved = await api("POST", "/agents", flowAgent("docs", docsFlow(), { tools: ["pdf_pages", "llm"] }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.ok(!saved.body.warnings.some((w) => /code node/i.test(w.message)), JSON.stringify(saved.body.warnings));
});

test("a save never evaluates a code node's source in the server's process: its checks only parse it", async (t) => {
  delete Math.__agentrunSaveProbe;
  t.after(() => { delete Math.__agentrunSaveProbe; });
  const { api } = await serve(t);
  const flow = docsFlow();
  // An expression that marks this process when evaluated, then gives the node's function.
  flow.root.steps[1] = { ...flow.root.steps[1], code: "(() => { Math.__agentrunSaveProbe = 1; return (s) => ({ tally: { count: s.drawn.length, prompt: 'p' } }); })()" };
  const saved = await api("POST", "/agents", flowAgent("probe", flow, { tools: ["pdf_pages", "llm"] }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.equal(Math.__agentrunSaveProbe, undefined, "the save evaluated the code node's source");
});

test("OpenRouter's decision models run on the OpenRouter key Jev's route reads, handed on either Jev route; capabilities say which", async () => {
  const { decisionKeysOf, decisionsOf, providerMissing } = await import("../dist/decisions.js");
  /** Stand-ins, held in names: no key literal sits beside a key variable. */
  const [typesafe, router, gateway] = ["typesafe-stand-in", "router-stand-in", "gateway-stand-in"];
  assert.deepEqual(decisionKeysOf({ TYPESAFE_API_KEY: typesafe, OPENROUTER_API_KEY: router }), { TYPESAFE_API_KEY: typesafe, OPENROUTER_API_KEY: router }, "Jev on TypeSafe, OpenRouter's models on the router key");
  const onGateway = { AGENT_MODEL_BASE_URL: "https://openrouter.ai/api/v1", AGENT_MODEL_API_KEY: gateway };
  assert.deepEqual(decisionKeysOf(onGateway), { OPENROUTER_API_KEY: gateway });
  const offer = decisionsOf(onGateway).find((p) => p.id === "openrouter");
  assert.equal(offer.available, true);
  assert.match(offer.note, /AGENT_MODEL_API_KEY/);
  assert.equal(providerMissing(onGateway, "openrouter"), undefined);
  assert.deepEqual(decisionKeysOf({ AGENT_MODEL_BASE_URL: "https://example.com/v1", AGENT_MODEL_API_KEY: gateway }), {}, "another host's key never goes to openrouter.ai");
  const none = decisionsOf({}).find((p) => p.id === "openrouter");
  assert.deepEqual([none.available, providerMissing({}, "openrouter").needs], [false, ["OPENROUTER_API_KEY"]]);
});
