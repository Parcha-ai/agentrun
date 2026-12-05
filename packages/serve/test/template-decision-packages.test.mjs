// The bundled decision-workflow packages: each is applied as an owner applies it, and its workflow's first example input
// runs to an end on the faux providers (Jev and Parallel answer through the dwf smoke's fake, OpenRouter's decision
// models through the engine's faux System One). A document the example names as inputs/<file> is drawn with
// Ghostscript, uploaded and attached to the run, so it lands where the workflow reads it. No key, no network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { readPackages, TEMPLATES_DIR } from "../dist/templates.js";
import { scratch, serve, withEnv } from "./support.mjs";

const FAUX_DECISIONS = new URL("../scripts/dwf-smoke/faux-decisions.mjs", import.meta.url).pathname;
const FAUX_SYSTEM_ONE = new URL("../../decisions/dist/testing/faux-system-one.js", import.meta.url).pathname;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A fake's key: random, never a word, and never sent anywhere (each provider's fetch is a fake). */
const standIn = () => randomBytes(24).toString("base64url");

/** The bundled workflow packages whose workflow carries example inputs: each is a decision workflow a person runs. */
const DECISION_PACKAGES = ["certificate-check"];

/** A one-page PDF drawn with Ghostscript, its text the document's name. */
function pdf(file, title) {
  execFileSync("sh", ["-c", `cat > '${file}.ps'`], { input: `%!PS\n/Helvetica findfont 18 scalefont setfont\n72 700 moveto (${title}) show\nshowpage\n` });
  execFileSync("gs", ["-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=pdfwrite", `-sOutputFile=${file}`, `${file}.ps`]);
}

/** `bytes` uploaded as `path` (POST /v2/files?path=), on a connection of its own: the file's id. */
function upload(server, path, bytes) {
  return new Promise((resolve, reject) => {
    const req = request(`${server.baseUrl}/files?path=${encodeURIComponent(path)}`, { method: "POST", agent: false, headers: { authorization: `Bearer ${server.token}`, "content-type": "application/pdf", "content-length": bytes.length } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk) => (text += chunk)).on("end", () => (res.statusCode === 201 ? resolve(JSON.parse(text).file.file_id) : reject(new Error(`upload ${path}: ${res.statusCode} ${text}`))));
    });
    req.once("error", reject).end(bytes);
  });
}

/** Each `inputs/<file>` an input names, in order. */
const attachedIn = (input) => JSON.stringify(input).match(/"inputs\/[^"]+"/g)?.map((quoted) => JSON.parse(quoted).slice("inputs/".length)) ?? [];

/** A faux System One whose answers a test chooses, written into `dir` (its module path): the engine's faux answers each
 *  call, then each answer is replaced from the table in `table` (JSON), `{ "<marker>": { "<question id>": <yes-probability>
 *  | { "choice": "<option>", "confidence": <n> } } }`, for the first marker the call's state holds (a document's file
 *  name). A question the row leaves out keeps the faux's hashed answer. A route's question is `branch`, a pick's `pick`.
 *  A call with images sends a multipart Blob, which reads again after the faux has read it. */
function fauxTable(dir, table) {
  writeFileSync(join(dir, "table.json"), JSON.stringify(table));
  writeFileSync(join(dir, "faux-table.mjs"), `import { readFileSync } from "node:fs";
import fauxSystemOne from ${JSON.stringify(new URL("../../decisions/dist/testing/faux-system-one.js", import.meta.url).href)};
const table = JSON.parse(readFileSync(${JSON.stringify(join(dir, "table.json"))}, "utf8"));
async function requestOf(init) {
  const type = new Headers(init.headers).get("content-type") ?? "";
  if (init.body instanceof FormData || init.body instanceof Blob || type.startsWith("multipart/form-data")) {
    const form = init.body instanceof FormData ? init.body : await new Response(init.body, { headers: { "content-type": type } }).formData();
    const part = form.get("request");
    return JSON.parse(typeof part === "string" ? part : await part.text());
  }
  return JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body));
}
export default async (url, init = {}) => {
  const answered = await fauxSystemOne(url, init);
  if (!String(url).endsWith("/v1/systemone") || !answered.ok) return answered;
  const state = JSON.stringify((await requestOf(init)).state ?? null);
  const row = Object.entries(table).find(([marker]) => state.includes(marker))?.[1] ?? {};
  const body = await answered.json();
  for (const [id, chosen] of Object.entries(row)) {
    const answer = body.answers?.[id];
    if (!answer) continue;
    const options = Object.keys(answer.probabilities ?? {});
    body.answers[id] = typeof chosen === "number" ? { type: "noul", noul: chosen } : { ...answer, choice: chosen.choice, confidence: chosen.confidence, probabilities: Object.fromEntries(options.map((o) => [o, o === chosen.choice ? chosen.confidence : (1 - chosen.confidence) / Math.max(1, options.length - 1)])) };
  }
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
};
`);
  return join(dir, "faux-table.mjs");
}

/** A run of `agentId` on `input`, each document it names drawn into `docs`, uploaded and attached: the run once it ends. */
async function runOf(server, agentId, input, docs, title) {
  const fileIds = [];
  for (const name of attachedIn(input)) {
    pdf(join(docs, name), `${title} ${name}`);
    fileIds.push(await upload(server, name, readFileSync(join(docs, name))));
  }
  const started = await server.api("POST", `/agents/${agentId}/runs`, { input, ...(fileIds.length ? { file_ids: fileIds } : {}) });
  assert.equal(started.status, 202, `${title}: ${JSON.stringify(started.body)}`);
  for (const end = Date.now() + 120_000; ; await sleep(200)) {
    const run = (await server.api("GET", `/runs/${started.body.run_id}`)).body;
    if (["completed", "failed", "stopped"].includes(run.status)) return run;
    assert.ok(Date.now() < end, `${title}: the run ends within two minutes`);
  }
}

test("every bundled decision-workflow package applies with its defaults, and its first example runs to an end on the faux providers", { timeout: 240_000 }, async (t) => {
  const packages = readPackages(TEMPLATES_DIR).filter((p) => p.workflow && p.workflow.schemas?.[p.workflow.input?.schemaId]?.examples?.length);
  assert.deepEqual(packages.map((p) => p.name), DECISION_PACKAGES, "a new decision package gets its run here");
  withEnv(t, { TYPESAFE_API_KEY: standIn(), PARALLEL_API_KEY: standIn(), OPENROUTER_API_KEY: standIn(), AGENTRUN_SMOKE_DECISION_MS: "50", AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS: "20" }, ["FIRECRAWL_API_KEY", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY"]);
  const server = await serve(t, { fauxJev: FAUX_DECISIONS, fauxParallel: FAUX_DECISIONS, fauxOpenrouter: FAUX_SYSTEM_ONE });
  const { api } = server;
  const docs = await scratch(t);
  for (const p of packages) {
    const applied = await api("POST", `/templates/${p.name}/apply`, { parameters: {} });
    assert.equal(applied.status, 201, `${p.name}: ${JSON.stringify(applied.body)}`);
    assert.deepEqual(applied.body.warnings ?? [], [], p.name);
    const input = p.workflow.schemas[p.workflow.input.schemaId].examples[0];
    const run = await runOf(server, applied.body.agent_id, input, docs, p.name);
    // An end the workflow chose: its typed answer, or an escalation to a person (which ends completed, with a review).
    assert.equal(run.status, "completed", `${p.name}: ${JSON.stringify(run.error)}`);
    assert.ok(run.result?.output != null || run.review != null, `${p.name} answered or escalated: ${JSON.stringify(run.result)}`);
    const listed = (await api("GET", `/runs/${run.run_id}/files`)).body.files.map((f) => f.path);
    for (const name of attachedIn(input)) assert.ok(listed.includes(`inputs/${name}`), `${p.name}: ${name} was attached`);
  }
});

// certificate-check's rules, each outcome chosen: Jev's answers come from a table keyed on the file name its state holds
// (fauxTable).
// Every check clear is valid by the thresholds; one clear failure is invalid with its reason; an unsure seal (0.5, between
// its fail line 0.25 and pass line 0.7) takes the second look, which accepts at 0.9 confidence and, at 0.6, under the 0.75
// gate, sends the page to a person.
test("certificate-check: clear pages pass or fail on the thresholds, and an unsure one is accepted on a confident second look or goes to a person", { timeout: 240_000 }, async (t) => {
  const dir = await scratch(t);
  const clear = { is_certificate: 0.95, looks_altered: 0.1, seal_present: 0.9, signature_present: 0.9, name_consistent: 0.9, date_not_future: 0.9 };
  const fauxJev = fauxTable(dir, {
    "cert-pass.pdf": clear,
    "cert-fail.pdf": { ...clear, signature_present: 0.1 },
    "cert-second-look.pdf": { ...clear, seal_present: 0.5, branch: { choice: "valid", confidence: 0.9 } },
    "cert-review.pdf": { ...clear, seal_present: 0.5, branch: { choice: "valid", confidence: 0.6 } },
  });
  withEnv(t, { TYPESAFE_API_KEY: standIn(), AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS: "0" }, ["PARALLEL_API_KEY", "OPENROUTER_API_KEY"]);
  const server = await serve(t, { fauxJev });
  const applied = await server.api("POST", "/templates/certificate-check/apply", { parameters: {} });
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const decided = async (file) => {
    const run = await runOf(server, applied.body.agent_id, { documents: [`inputs/${file}`], as_of: "2026-10-30" }, dir, file);
    assert.equal(run.status, "completed", `${file}: ${JSON.stringify(run.error)}`);
    return run;
  };
  const verdict = ({ result }) => [result.output.verdict, result.output.decided_by, result.output.reasons];
  assert.deepEqual(verdict(await decided("cert-pass.pdf")), ["valid", "thresholds", []]);
  assert.deepEqual(verdict(await decided("cert-fail.pdf")), ["invalid", "thresholds", ["a signature is missing (signature_present 0.10)"]]);
  assert.deepEqual(verdict(await decided("cert-second-look.pdf")), ["valid", "second_look", []]);
  const review = await decided("cert-review.pdf");
  assert.equal(review.result?.output ?? null, null, "a page sent to a person has no verdict");
  assert.deepEqual([review.review?.kind, review.review?.node], ["document_review", "send_to_review"]);
  assert.match(review.review.reason, /cert-review\.pdf: the first pass was unsure \(seal_present is unclear \(P\(yes\) 0\.50\)\)/);
});
