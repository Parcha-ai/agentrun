// The bundled decision-workflow packages: each is applied as an owner applies it, and its workflow's first example input
// runs to an end on the faux providers (Jev and Parallel answer through the dwf smoke's fake, OpenRouter's decision
// models through the engine's faux System One). A document the example names as inputs/<file> is drawn with
// Ghostscript, uploaded and attached to the run, so it lands where the workflow reads it. No key, no network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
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
    const fileIds = [];
    for (const name of attachedIn(input)) {
      pdf(join(docs, name), `${p.name} sample ${name}`);
      fileIds.push(await upload(server, name, readFileSync(join(docs, name))));
    }
    const started = await api("POST", `/agents/${applied.body.agent_id}/runs`, { input, ...(fileIds.length ? { file_ids: fileIds } : {}) });
    assert.equal(started.status, 202, `${p.name}: ${JSON.stringify(started.body)}`);
    let run;
    for (const end = Date.now() + 120_000; ; await sleep(200)) {
      run = (await api("GET", `/runs/${started.body.run_id}`)).body;
      if (["completed", "failed", "stopped"].includes(run.status)) break;
      assert.ok(Date.now() < end, `${p.name}: the run ends within two minutes`);
    }
    // An end the workflow chose: its typed answer, or an escalation to a person (which ends completed, with a review).
    assert.equal(run.status, "completed", `${p.name}: ${JSON.stringify(run.error)}`);
    assert.ok(run.result?.output !== null || run.review !== null, `${p.name} answered or escalated: ${JSON.stringify(run.result)}`);
    const listed = (await api("GET", `/runs/${started.body.run_id}/files`)).body.files.map((f) => f.path);
    for (const name of attachedIn(input)) assert.ok(listed.includes(`inputs/${name}`), `${p.name}: ${name} was attached`);
  }
});
