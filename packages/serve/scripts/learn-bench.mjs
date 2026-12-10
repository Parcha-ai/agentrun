#!/usr/bin/env node
// The learning bench: repeated jobs, learning off vs on, into one JSON results file (learn-bench/results.schema.json,
// learning-bench/4). On demand, never on a PR. It calls real models and spends.
//
// It measures the loop src/learn/SPEC.md describes: an owner's correction (a grade's words) becomes a line of
// corrections.md that every later run reads, and after `learning.draft_after` completed runs one compile turn writes the
// job as a workflow, checked by replay against the agent's own answers, served first once promoted, audited 1 in k.
//
// A job is a folder under learn-bench/ (learn-bench/README.md): job.yaml (template?, parameters, grants, deny, harnesses,
// learning, steps [{id, kind: teach|repeat|change|plant}]), steps/<id>/prompt.md and graders/*.md, a teach or change
// step's correction.md (the owner's words, given as the run's grade once it ended), and, for a job with no template, its
// own agent.md. Each job becomes a template package in a scratch templates folder, one eval case per step; the template
// eval's readCases() checks every step whole before anything runs, and its graders run as the template eval runs them.
//
// Per job, harness and arm, one series of the job's steps in order:
//   on   ONE agent with learning on (the template's own loop settings, the job's `learning` over them); each step its
//        next run, its learning settled before the next step. A teach or change step's run is then graded with its
//        correction (PUT /runs/{id}/grade, the words as `label`), which appends the words to corrections.md; a run its
//        learned workflow answered alone opens no round on a grade, so the words go as a follow-up message instead.
//        A workflow draft waiting for its owner's OK (a call to a tool with no price) is approved by the owner's
//        password session (--no-approve leaves it pending).
//   off  a fresh agent per step, learning off: no correction, no workflow.
// At a series' end its learning is read from the server: GET /agents/{id}/learning/cost (each run's own cost, learning
// cost and path, and the bill: compile turns, check replays, audit shadows), .../promotions and .../audits.
//
// The server is this process's own (startServe on --data, accounts on, a runner beside it). Models come from this
// process's environment (OPENROUTER_API_KEY for openrouter/... models on every harness, or the providers' own keys, or
// AGENT_MODEL_BASE_URL's gateway; AGENT_MODEL for the graders and a workflow's fast tier). Caps: each step's run at its
// prompt's max_cost_usd; the bench's spend (every run it made, learning's and the graders' included) checked before
// each step against --max-usd; --deadline-s for the whole.
//
//   node packages/serve/scripts/learn-bench.mjs --out DIR [--jobs DIR] [--job expense,...] [--harness pi,claude-agent,codex]
//     [--arms on,off] [--steps N] [--data DIR] [--max-usd 10] [--deadline-s 5400] [--run-timeout-s 900] [--concurrency 1]
//     [--no-approve] [--model pi=provider/id] [--model claude-agent=provider/id] [--model codex=provider/id]
//     [--eval-grader-model provider/id] [--serve DIR] [--dry] [--faux MODULE]
//   --faux MODULE: every model request answered by a faux model module (the server's --faux): the whole path, $0, pi alone.
//   node packages/serve/scripts/learn-bench.mjs --render results.json[,more.json]   the summary (markdown)
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";

// --serve DIR: the serve package whose dist/ and templates/ the bench runs on (default: this script's own), so a frozen copy
// of the script outside the repo runs the build it is pointed at.
const serveAt = process.argv.indexOf("--serve");
const serveDir = resolve(serveAt > 0 ? process.argv[serveAt + 1] : join(dirname(fileURLToPath(import.meta.url)), ".."));
const dist = (file) => pathToFileURL(join(serveDir, "dist", file)).href;
const TE = await import(dist("template-eval.js"));
const { inputMessage } = await import(dist("run-manifest.js"));
const { learningSettingIssue } = await import(dist("learning-setting.js"));
const { LABEL_MAX } = await import(dist("learn/promote.js"));
// yaml as serve resolves it, so a frozen copy outside the repo reads job.yaml with serve's own parser.
const { parseDocument } = await import(pathToFileURL(createRequire(join(serveDir, "package.json")).resolve("yaml")).href);

export const SCHEMA = "learning-bench/4";
export const KINDS = ["teach", "repeat", "change", "plant"];
/** The kinds whose step ends with the owner's correction (steps/<id>/correction.md): every other kind has none. */
export const CORRECTED = ["teach", "change"];
export const HARNESSES = ["pi", "claude-agent", "codex"];
const JOB_FIELDS = ["template", "parameters", "grants", "deny", "harnesses", "learning", "steps"];
/** The on arm's loop settings where a job sets none: a series is about ten steps, so it drafts after 3 completed runs
 *  (the server's default) and checks the draft after 6 (the server's default, 20, would never check in a series), and
 *  audits every other served run. */
export const LEARNING_DEFAULT = { draft_after: 3, serve_after: 6, audit_every: 2 };
const DEFAULT_MODELS = { pi: null, "claude-agent": "anthropic/claude-haiku-5-5", codex: null };

// ---- jobs -------------------------------------------------------------------------------------------------------------

function yamlOf(text, what) {
  const doc = parseDocument(text, { schema: "core", merge: false, uniqueKeys: true, strict: true });
  if (doc.errors.length) throw new Error(`${what}: not YAML: ${doc.errors[0].message.split("\n")[0]}`);
  return doc.toJS({ maxAliasCount: 0 }) ?? {};
}

/** A step's correction.md read: its body is the owner's words (the grade's label), its front matter may give the grade's
 *  `expected` answer (the fields a right answer's JSON holds). Returns the correction, or a problem in words. */
export function readCorrection(text, at) {
  const front = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/.exec(text);
  const meta = front ? yamlOf(front[1] ?? "", `${at} front matter`) : {};
  const label = (front ? text.slice(front[0].length) : text).trim().replace(/\s+/g, " ");
  const other = Object.keys(meta).find((key) => key !== "expected");
  if (other) return { problem: `${at}: no field ${other}: its front matter takes expected alone` };
  if (meta.expected !== undefined && (meta.expected === null || typeof meta.expected !== "object" || Array.isArray(meta.expected))) return { problem: `${at}: expected is a mapping, the fields a right answer's JSON holds` };
  if (!label) return { problem: `${at}: its body is the owner's correction, and it is empty` };
  if (label.length > LABEL_MAX) return { problem: `${at}: the correction is over ${LABEL_MAX} characters (a grade's label)` };
  return { correction: { label, ...(meta.expected ? { expected: meta.expected } : {}) } };
}

/** A job folder read: its job.yaml checked, its steps in order, each teach and change step with its correction. Throws
 *  naming every problem. */
export function readJob(dir) {
  const name = dir.split("/").pop();
  const spec = yamlOf(readFileSync(join(dir, "job.yaml"), "utf8"), `${name}/job.yaml`);
  const bad = [];
  for (const key of Object.keys(spec)) if (!JOB_FIELDS.includes(key)) bad.push(`job.yaml: no field ${key}: its fields are ${JOB_FIELDS.join(", ")}`);
  if (spec.template !== undefined && typeof spec.template !== "string") bad.push("job.yaml: template is a folder under templates/");
  if (spec.template === undefined && !existsSync(join(dir, "agent.md"))) bad.push("a job with no template holds its own agent.md");
  if (spec.template !== undefined && !existsSync(join(serveDir, "templates", spec.template, "agent.md"))) bad.push(`job.yaml: template ${spec.template} is not a folder under templates/`);
  for (const key of ["deny", "grants", "harnesses"]) if (spec[key] !== undefined && !(Array.isArray(spec[key]) && spec[key].every((x) => typeof x === "string"))) bad.push(`job.yaml: ${key} is a list of names`);
  for (const harness of Array.isArray(spec.harnesses) ? spec.harnesses : []) if (!HARNESSES.includes(harness)) bad.push(`job.yaml: harness ${harness} is not one of ${HARNESSES.join(", ")}`);
  // The on arm's loop settings, checked as the server checks an agent definition's `learning` (learning-setting.ts).
  if (spec.learning !== undefined) {
    const why = spec.learning !== null && typeof spec.learning === "object" ? learningSettingIssue(spec.learning, "learning") : "learning is an object of the loop's numbers";
    if (why) bad.push(`job.yaml: ${why}`);
  }
  const steps = [];
  if (!Array.isArray(spec.steps)) bad.push("job.yaml: steps is a list of {id, kind}");
  for (const [i, step] of (Array.isArray(spec.steps) ? spec.steps : []).entries()) {
    if (!step || typeof step.id !== "string" || !KINDS.includes(step.kind)) { bad.push(`job.yaml: steps[${i}] is {id: "NN", kind: ${KINDS.join("|")}}`); continue; }
    if (!existsSync(join(dir, "steps", step.id, "prompt.md"))) bad.push(`steps/${step.id}/prompt.md: missing`);
    const file = join(dir, "steps", step.id, "correction.md");
    let correction = null;
    if (CORRECTED.includes(step.kind)) {
      if (!existsSync(file)) bad.push(`steps/${step.id}/correction.md: missing: a ${step.kind} step ends with the owner's correction`);
      else {
        const read = readCorrection(readFileSync(file, "utf8"), `steps/${step.id}/correction.md`);
        if (read.problem) bad.push(read.problem);
        else correction = read.correction;
      }
    } else if (existsSync(file)) bad.push(`steps/${step.id}/correction.md: a ${step.kind} step gives no correction (only ${CORRECTED.join(" and ")} do)`);
    steps.push({ id: step.id, kind: step.kind, correction });
  }
  if (bad.length) throw new Error(`${name}: the job does not check:\n${bad.map((b) => `- ${b}`).join("\n")}`);
  return { name, dir, template: spec.template ?? null, parameters: spec.parameters ?? {}, grants: spec.grants ?? [], deny: spec.deny ?? [], harnesses: spec.harnesses ?? ["pi"], learning: spec.learning ?? {}, steps };
}

/** The job as a template package in `templates` (a scratch folder): the package's files and one eval case per step (its
 *  prompt and graders; the correction stays the bench's). Its name is the package's own (agent.md's). readCases() then
 *  checks it whole. */
export function packageOf(job, templates) {
  const source = job.template ? join(serveDir, "templates", job.template) : job.dir;
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(join(source, "agent.md"), "utf8"));
  const pkgName = front ? yamlOf(front[1], `${job.name}: agent.md front matter`).name : undefined;
  if (typeof pkgName !== "string") throw new Error(`${job.name}: its package's agent.md names no package (name:)`);
  const pkg = join(templates, pkgName);
  rmSync(pkg, { recursive: true, force: true });
  mkdirSync(pkg, { recursive: true });
  if (job.template) cpSync(source, pkg, { recursive: true, filter: (from) => !from.startsWith(join(source, "evals")) });
  else cpSync(join(job.dir, "agent.md"), join(pkg, "agent.md"));
  for (const step of job.steps) {
    const at = join(pkg, "evals", step.id);
    mkdirSync(at, { recursive: true });
    cpSync(join(job.dir, "steps", step.id, "prompt.md"), join(at, "prompt.md"));
    cpSync(join(job.dir, "steps", step.id, "graders"), join(at, "graders"), { recursive: true });
    writeFileSync(join(at, "case.yaml"), `parameters: ${JSON.stringify(job.parameters)}\ngrants: ${JSON.stringify(job.grants)}\n`);
  }
  return { pkgName, pkgDir: pkg, ...TE.readCases(pkg) };
}

/** The on arm's `learning`: the template's own loop settings (inbound-lead's agree_on), the bench's defaults, then the
 *  job's, each over the one before. A layer's `compile_after` (serve_after's old name) is read as its serve_after, so it
 *  never meets the default's serve_after (a 422); a serve_after under the bench's draft_after moves the draft to it. */
export function learningFor(templateLearning, job) {
  const layer = (one) => {
    if (one === null || typeof one !== "object" || Array.isArray(one)) return {};
    const { compile_after: old, ...rest } = one;
    return old === undefined || rest.serve_after !== undefined ? rest : { ...rest, serve_after: old };
  };
  const set = { ...layer(templateLearning), ...LEARNING_DEFAULT, ...layer(job.learning) };
  return set.draft_after > set.serve_after && job.learning?.draft_after === undefined ? { ...set, draft_after: set.serve_after } : set;
}

// ---- the server and its API ---------------------------------------------------------------------------------------------

/** The bench's API on `base` under the server's token; a header given as null is left out (the owner's approve drops the
 *  token: ownerHeaders). */
export function apiOf(base, token) {
  return async (method, path, body, headers = {}) => {
    const all = { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers };
    const res = await fetch(`${base}${path}`, {
      method,
      headers: Object.fromEntries(Object.entries(all).filter(([, v]) => v !== null && v !== undefined)),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let json;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, body: json, headers: res.headers };
  };
}
const ok = (what, got, codes = [200, 201, 202, 204]) => {
  if (!codes.includes(got.status)) throw new Error(`${what}: ${got.status} ${JSON.stringify(got.body).slice(0, 400)}`);
  return got.body;
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const sha = (text) => createHash("sha256").update(text ?? "").digest("hex");
const usd = (x) => (typeof x === "number" ? x : null);
const q = (path) => encodeURIComponent(path);

/** This process's server on `data` (accounts on, its setup open: no public address, learning on) and a runner beside it,
 *  as the template eval starts one, with `templates` as its templates folder. `faux`: a faux model module (the server's
 *  --faux) answers every model request, its runner beside it too: the whole path at $0, on pi alone. */
async function startServer(data, templates, faux) {
  const { startServe, fauxEnvOf } = await import(dist("server.js"));
  const { runnerBeside } = await import(dist("runner/beside.js"));
  const token = randomBytes(24).toString("base64url");
  const options = { data, port: 0, token, templates, drainTimeout: "5s", accounts: true, openSetup: true, learning: "on", ...(faux ? { faux } : {}) };
  const serve = await startServe(options);
  const beside = await runnerBeside(data, faux ? { env: { ...process.env, ...fauxEnvOf(options) } } : {});
  const base = serve.baseUrl.replace(/\/+$/, "").replace(/(\/v2)?$/, "/v2");
  return { api: apiOf(base, token), base, close: async () => { await beside.close(); await serve.close(); } };
}

/** Each harness of the plan installed before its first series: a claude-agent or codex that this data directory has not
 *  installed yet installs on first use, and a run that starts while it installs fails. An agent saved on it starts the
 *  install; the bench waits for it. */
async function installed(api, harnesses, log) {
  for (const harness of harnesses) {
    const offer = () => api("GET", "/capabilities").then((got) => (got.body?.harnesses ?? []).find((h) => h.id === harness));
    if (!(await offer())?.installs) continue;
    log(`installing ${harness} (first use) before its series`);
    ok(`saving an agent on ${harness}`, await api("POST", "/agents", { definition: { version: 1, name: `Bench install ${harness}`, description: "Saved by the learning bench to install its harness before the runs.", instructions: "Answer briefly.", harness, skills: [], tools: [], learning: false, place: { mode: "runner" } } }));
    const until = Date.now() + 10 * 60_000;
    for (;;) {
      const now = await offer();
      if (!now?.installs) break;
      if (Date.now() > until) throw new Error(`${harness} did not install within 10 minutes`);
      await sleep(3000);
    }
    log(`${harness} installed`);
  }
}

/** The owner's password session: setup with a password made here, held in memory alone. */
async function ownerOf(api, base) {
  const origin = base.replace(/\/v2$/, "");
  const password = randomBytes(18).toString("base64url");
  const set = await api("POST", "/setup", { password }, { origin });
  ok("setting the owner's password", set, [200, 201]);
  const cookie = (set.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  if (!cookie) throw new Error("the owner's setup set no cookie");
  return { cookie, origin };
}

/** The headers of an owner's approve: their session cookie on this server's origin, and no token, since the route
 *  refuses any request that carries one (server.ts, approveLearningFile), the server's own included. */
export const ownerHeaders = (owner, etag) => ({ authorization: null, cookie: owner.cookie, origin: owner.origin, "if-match": etag });

// ---- one step ----------------------------------------------------------------------------------------------------------

/** The agent's learning now: corrections.md (its sha256 when it holds any, and its line count) and each workflow by name
 *  with its status (serving, checking, held, stopped, pending, retired) and its file. */
export async function learningNow(api, agentId) {
  const view = ok("reading the agent's learning", await api("GET", `/agents/${q(agentId)}/learning`)) ?? {};
  const said = typeof view.corrections === "string" ? view.corrections : "";
  const workflows = {};
  for (const w of view.workflows ?? []) workflows[w.name] = { status: w.status ?? null, readme: w.readme ?? null };
  return { corrections_sha: said.trim() ? sha(said) : null, correction_lines: said.split("\n").filter((line) => line.startsWith("- ")).length, workflows };
}

/** A fresh agent of the job's package for `harness`, learning on (its loop settings, learningFor) or off: applied, its
 *  triggers deleted, then its definition set to the harness, the runner place, the learning and the job's denied tools. */
async function agentFor(ctx, job, harness, learns) {
  const { api, pkgName, models } = ctx;
  const model = models[harness];
  const applied = ok(`applying ${pkgName}`, await api("POST", `/templates/${pkgName}/apply`, { parameters: job.parameters, grants: job.grants, ...(model ? { overrides: { model } } : {}) }));
  const agentId = String(applied.agent_id);
  for (const { trigger_id } of applied.triggers ?? []) await api("DELETE", `/triggers/${q(String(trigger_id))}`);
  const agent = ok(`reading ${agentId}`, await api("GET", `/agents/${q(agentId)}`));
  const settings = { ...(agent.definition.tool_settings ?? {}) };
  for (const tool of job.deny) settings[tool] = { ...(settings[tool] ?? {}), permission: "deny" };
  const definition = { ...agent.definition, harness, learning: learns ? learningFor(agent.definition.learning, job) : false, place: { mode: "runner" }, ...(job.deny.length ? { tool_settings: settings } : {}), ...(model ? { model } : {}) };
  delete definition.version;
  // `place` and `computers` say one setting two ways: the runner place alone.
  delete definition.computers;
  ok(`setting ${agentId}'s definition`, await api("PUT", `/agents/${q(agentId)}/definition`, { definition }));
  return agentId;
}

/** When a wait started `now` gives up: the earlier of the run's own timeout and the bench's deadline. */
export const waitUntil = (options, now = Date.now()) => Math.min(now + options.runTimeoutMs, options.deadline);

/** Whether a run's learning is settled: it does not learn, or its state is merged or dropped and no grade's round on it
 *  is still running. */
export const learningSettled = (learning) => !learning || (["merged", "dropped"].includes(learning.state) && learning.graded?.feedback_status !== "running");

/** Whether a learning run is done with its learning work: no `learning_work` still running (GET /runs/{id}: its
 *  end-of-run compile turn, which runs inside the run's claim while the run already reads completed and its learning
 *  read is still null, a check's replays or an audit's shadow) and its learning settled (learningSettled). */
export const runSettled = (view, learning, learns) => !learns || (view?.learning_work?.state !== "running" && learningSettled(learning));

/** Waits for run `runId` to end and, for a learning agent, for its learning to settle (learningSettled, read from GET
 *  /runs/{id}/learning). Past `deadline`, a run still going is cancelled (timedOut); one that ended stands, and if its
 *  learning has not settled it says so (learningUnsettled): its lesson is not ready, so its series stops (unsettledStop). */
export async function settled(api, runId, learns, deadline) {
  for (;;) {
    const view = ok(`reading run ${runId}`, await api("GET", `/runs/${runId}`));
    const ended = !["queued", "working"].includes(view.status);
    const learning = ended && learns && view.status !== "input_required" ? (await api("GET", `/runs/${runId}/learning`)).body : null;
    if (ended && runSettled(view, learning, learns && view.status !== "input_required")) return { view, learning, timedOut: false, learningUnsettled: false };
    if (Date.now() > deadline) {
      if (ended) return { view, learning, timedOut: false, learningUnsettled: true };
      await api("POST", `/runs/${runId}/cancel`, {});
      return { view, learning, timedOut: true, learningUnsettled: false };
    }
    await sleep(3000);
  }
}

/** Why a series stops after `result`, a step whose learning had not settled by its deadline, or null: the next step
 *  would run without that step's lesson, and read as learning that did not help. */
export const unsettledStop = (result) => {
  if (result.correction?.failed) return `the correction of step ${result.id} was not taken (${result.correction.via} answered ${result.correction.status}): no later step runs without its lesson`;
  return result.learning_unsettled ? `the learning of step ${result.id} had not settled by its deadline (--run-timeout-s): no later step runs without its lesson` : null;
};

/** Run `runId`'s whole timeline, page by page (next_after while has_more), as the template eval reads one: each page
 *  with calls=whole (each call's arguments and output, which its graders read), its rows by id, in seq order. */
export async function timelineRows(api, runId) {
  const view = new Map();
  let after = 0;
  for (;;) {
    const page = ok("reading the timeline", await api("GET", `/runs/${runId}/timeline?after=${after}&calls=whole&limit=${TE.CALLS_PAGE_ROWS}`)) ?? {};
    if (page.reset) view.clear();
    for (const id of page.drop ?? []) view.delete(id);
    for (const row of page.rows ?? []) view.set(String(row.id), row);
    const next = Number(page.next_after ?? after);
    if (!page.has_more || next === after) break;
    after = next;
  }
  return [...view.values()].sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));
}

/** What one step's run left, for its graders, as the template eval's run record: its answer and its calls. */
export function recordOf({ view, rows, harness }) {
  const answer = typeof view.result?.final_answer === "string" ? view.result.final_answer : "";
  return { answer, ...TE.callRecordOf(TE.callsOf(rows, harness, {}), [], []), files: [] };
}

/** One grader's verdict on a step's `record`: a deterministic one checked here; an llm one not graded when the run did
 *  not finish (`graded` false) or when its grader run fails. A check not graded is `ungraded`: it fails its step, but it
 *  is no verdict, so it never counts as a wrong keep (metricsOf). */
export async function gradeOne(ctx, grader, kase, record, graded) {
  const head = { grader: grader.file, type: grader.type };
  if (grader.type === "file_exists") return { ...head, pass: false, ungraded: true, reason: "not graded: the bench reads no run files", cost_usd: null };
  if (grader.type !== "llm") return { ...head, cost_usd: null, ...TE.gradeDeterministic(grader, record, []) };
  if (!graded) return { ...head, pass: false, ungraded: true, reason: "not graded: the run did not finish", cost_usd: null };
  try {
    return { ...head, ...(await gradeLlm(ctx, TE.graderInput(grader, inputMessage(TE.runInput(kase.input, kase.fields)), record))) };
  } catch (error) {
    return { ...head, pass: false, ungraded: true, reason: `not graded: ${String(error?.message ?? error).slice(0, 400)}`, cost_usd: null };
  }
}

/** An llm grader's verdict: one run of the grader agent (made once, shared by every series) on the grader's input. */
export async function gradeLlm(ctx, input) {
  const { api, options } = ctx;
  // A grader run is paid: none starts once the bench's deadline has passed.
  if (Date.now() >= options.deadline) return { pass: false, ungraded: true, reason: "not graded: the bench's deadline passed", cost_usd: null };
  ctx.shared.grader ??= api("POST", "/agents", { definition: { version: 1, name: TE.GRADER_NAME, description: "Grades the learning bench's runs against a rubric: answers {pass, reason}.", instructions: TE.GRADER_INSTRUCTIONS, skills: [], tools: [], learning: false, place: { mode: "runner" }, max_cost_usd: TE.GRADER_CAP_USD, ...(options.evalGraderModel ? { model: options.evalGraderModel } : {}) } })
    .then((made) => String(ok("making the grader agent", made).agent_id));
  const grader = await ctx.shared.grader.catch((error) => { ctx.shared.grader = undefined; throw error; });
  const started = ok("starting a grader run", await api("POST", `/agents/${q(grader)}/runs`, { input: { content: input } }));
  const { view } = await settled(api, String(started.run_id), false, waitUntil(options));
  const cost = usd(view.cost?.usd);
  ctx.shared.spent.graders += cost ?? TE.GRADER_CAP_USD;
  const verdict = view.status === "completed" ? TE.verdictOf(view.result?.final_answer ?? "") : undefined;
  // No verdict (the grader run did not complete, or its answer read as none): not graded, its cost still counted.
  if (!verdict) return { pass: false, ungraded: true, reason: `not graded: the grader run ended ${view.status}${view.status === "completed" ? " with no verdict" : ""}`, cost_usd: cost, run_id: String(started.run_id) };
  return { pass: verdict.pass, reason: verdict.reason, cost_usd: cost, run_id: String(started.run_id) };
}

/** The owner's correction on an ended run: its grade with the words as `label` (and the graders' verdict as `correct`),
 *  which opens a correction round that appends the words to corrections.md. A run its learned workflow answered alone
 *  opens no round on a grade (runner/feedback-round.ts), so the words then go as a follow-up message, the owner's other
 *  way. Waits for the round to settle; says how the words went and whether corrections.md took a line. */
export async function correct(api, runId, agentId, correction, pass, deadline) {
  const lines = async () => (await learningNow(api, agentId)).correction_lines;
  const before = await lines();
  const body = { correct: pass, label: correction.label, source: "feedback", ...(correction.expected ? { expected: correction.expected } : {}) };
  let graded = await api("PUT", `/runs/${q(runId)}/grade`, body);
  // Its own end may still be reflecting when it reads ended: grade it once that moves on.
  while (graded.status === 409 && Date.now() < deadline) { await sleep(3000); graded = await api("PUT", `/runs/${q(runId)}/grade`, body); }
  let via = "grade";
  let status = graded.status;
  if (graded.status === 200 && graded.body?.feedback === null) {
    via = "message";
    status = (await api("POST", `/runs/${q(runId)}/messages`, { content: correction.label })).status;
  }
  const round = status < 300 ? await settled(api, runId, true, deadline) : { learningUnsettled: false, timedOut: false };
  const after = await lines();
  // A request the server did not take (a 409 still at the deadline, any other error) or a round that did not settle:
  // the series stops (unsettledStop), since no later step would have the lesson.
  return { via, status, kept: after > before, failed: status >= 300, unsettled: Boolean(round.learningUnsettled || round.timedOut) };
}

/** Whether a check is at work on the agent's workflows: a newest promotion record of a digest that says replaying. */
export function checkRunning(promotions) {
  const newest = new Map();
  for (const record of promotions?.promotions ?? []) newest.set(record.digest, record);
  return [...newest.values()].some((record) => record.decided === "replaying") || (promotions?.serving ?? []).some((s) => s.replaying);
}

/** The replays to read while a check is at work: each digest's newest record that says replaying, by its replay id. A
 *  check is decided at a later run's claim or at its replay's read (GET .../replays/{replay_id}), never by the
 *  promotions read alone, so the wait reads each one to let a finished check decide. */
export function replaysToRead(promotions) {
  const newest = new Map();
  for (const record of promotions?.promotions ?? []) newest.set(record.digest, record);
  return [...newest.values()].filter((r) => r.decided === "replaying" && r.replay_id).map((r) => ({ workflow: r.workflow, digest: r.digest, replay_id: r.replay_id }));
}

/** Read each replay `promotions` says is at work (replaysToRead): the read that decides a finished check. */
async function readReplays(api, agentId, promotions) {
  for (const r of replaysToRead(promotions)) await api("GET", `/agents/${q(agentId)}/learning/workflows/${q(r.workflow)}/revisions/${q(r.digest)}/replays/${q(r.replay_id)}`);
}

/** One step's run graded by its case's graders, as the template eval grades one; on the on arm its correction given, and
 *  a check its run started waited for, so the next step meets the workflow as the check decided it. */
async function step(ctx, job, one, kase, agentId, harness, learns) {
  const { api, options } = ctx;
  const started_at = new Date().toISOString();
  const started = ok("starting the run", await api("POST", `/agents/${q(agentId)}/runs`, { input: TE.runInput(kase.input, kase.fields), ...(kase.maxCostUsd !== undefined ? { max_cost_usd: kase.maxCostUsd } : {}) }));
  const runId = String(started.run_id);
  const { view, timedOut, learningUnsettled } = await settled(api, runId, learns, waitUntil(options));
  const rows = await timelineRows(api, runId);
  const record = recordOf({ view, rows, harness });
  const graded = view.status === "completed";
  // The package's output schema, held as the template eval holds it: the server's own verdict on the run.
  const output = graded ? TE.outputVerdict(ctx.pkg, view.result) : undefined;
  const graders = output ? [output] : [];
  for (const grader of kase.graders) graders.push(await gradeOne(ctx, grader, kase, record, graded));
  const pass = graded && graders.every((g) => g.pass);
  const corrected = learns && one.correction && graded && !learningUnsettled ? await correct(api, runId, agentId, one.correction, pass, waitUntil(options)) : null;
  let checkWaited = null;
  if (learns && !learningUnsettled) {
    const until = waitUntil(options);
    const read = async () => (await api("GET", `/agents/${q(agentId)}/learning/promotions`)).body;
    let promotions = await read();
    if (checkRunning(promotions)) {
      checkWaited = "decided";
      for (;;) {
        await readReplays(api, agentId, promotions);
        promotions = await read();
        if (!checkRunning(promotions)) break;
        if (Date.now() > until) { checkWaited = "timed_out"; break; }
        await sleep(5000);
      }
    }
  }
  const approvals = [];
  if (learns && options.approve) {
    for (const [, w] of Object.entries((await learningNow(api, agentId)).workflows).filter(([, w]) => w.status === "pending" && w.readme)) {
      const etag = (await api("GET", `/agents/${q(agentId)}/learning/files/${q(w.readme)}`)).headers.get("etag");
      approvals.push({ file: w.readme, status: (await api("POST", `/agents/${q(agentId)}/learning/files/${q(w.readme)}/approve`, {}, ownerHeaders(ctx.owner, etag))).status });
    }
  }
  const final = learns ? ok(`reading run ${runId}`, await api("GET", `/runs/${runId}`)) : view;
  const learning = learns ? (await api("GET", `/runs/${runId}/learning`)).body ?? null : null;
  const compiled = learning?.compiled ?? null;
  return {
    id: one.id, kind: one.kind, agent_id: agentId, run_id: runId, started_at, settled_at: new Date().toISOString(),
    status: timedOut ? "timed_out" : view.status, learning_unsettled: learningUnsettled || Boolean(corrected?.unsettled),
    error: view.status === "completed" ? null : (view.error ? JSON.stringify(view.error).slice(0, 600) : timedOut ? "timed out" : null),
    pass, graders,
    // The answer the graders read, its head: what a failed grader is checked against when its reason is not enough.
    answer: record.answer.slice(0, 4000),
    // The run's own booked cost (cost.usd), its learning cost and its all-in as the run read says them once the step
    // settled; the series' end replaces them with the cost route's figures (finalCosts), which are settled.
    cost_usd: usd(final.cost?.usd), learning_usd: usd(final.cost?.learning_usd), all_in_usd: usd(final.cost?.all_in_usd),
    max_cost_usd: kase.maxCostUsd ?? null,
    path: final.path ?? null, workflow: final.workflow?.name ?? null, digest: final.workflow?.digest ?? null,
    // The learned workflow calls the agent made itself that answered (a draft's, or a promoted revision's), by digest.
    agent_calls: (final.workflow_calls ?? []).filter((c) => c.caller === "agent" && c.outcome === "answered").map((c) => c.digest),
    learning: learning ? { state: learning.state ?? null, reason: learning.reason ?? null, detail: learning.detail ?? null } : null,
    compiled: compiled ? { workflow: compiled.workflow ?? null, digest: compiled.digest ?? null, attempts: (compiled.attempts ?? []).length, promoted: compiled.promoted ?? null } : null,
    draft_errors: (learning?.draft_errors ?? []).slice(0, 3).map((e) => String(e).slice(0, 300)),
    correction: corrected ? { via: corrected.via, status: corrected.status, kept: corrected.kept, ...(corrected.failed ? { failed: true } : {}) } : null,
    check_waited: checkWaited, approvals,
    eval_grader_cost_usd: graders.some((g) => g.type === "llm") ? round(graders.reduce((s, g) => s + (g.cost_usd ?? 0), 0)) : null,
    after: learns ? await learningNow(api, agentId) : null,
  };
}

// ---- the series' learning, read at its end ------------------------------------------------------------------------------

/** What the server says of an on series' learning once its last step settled: the cost route (waited on, up to
 *  `until`, while a run's learning cost is unknown: an audit shadow still at work), the promotion records and the audit
 *  rows. */
async function learningRead(api, agentId, until) {
  let cost;
  for (;;) {
    cost = ok("reading the learning cost", await api("GET", `/agents/${q(agentId)}/learning/cost?limit=1000`));
    if (!(cost.unknown_cost_runs > 0) || Date.now() > until) break;
    await sleep(5000);
  }
  const promotions = ok("reading the promotions", await api("GET", `/agents/${q(agentId)}/learning/promotions`));
  const audits = ok("reading the audits", await api("GET", `/agents/${q(agentId)}/learning/audits`));
  return learningOf(cost, promotions, audits);
}

const sum = (xs) => { const ys = xs.filter((x) => typeof x === "number"); return ys.length ? round(ys.reduce((a, b) => a + b, 0)) : 0; };

/** The series' learning block from the three reads (results.schema.json `learning`): each run's figures by id, the bill
 *  (booked all in, and learning's own spend split into compile turns, check replays, audit shadows and correction
 *  rounds), the promotion records and the audit rows, each cut to what the metrics read. */
export function learningOf(cost, promotions, audits) {
  const runs = {};
  for (const r of cost.runs ?? []) {
    if (r.path === "replay") continue;
    // As GET /runs/{id} says it (learn/ledger.ts figuresOf): its follow-up rounds, its audit's shadow, its own-key check
    // and its share of the revision that served it. The cost route's learning_usd and total_usd charge the run's own
    // compile turns instead, which are its revision's and spread over the runs that revision serves.
    const parts = [r.followup_usd, r.shadow_usd, r.check_usd, r.share_usd].map(usd);
    const learning = parts.some((x) => x === null) ? null : round(parts.reduce((a, b) => a + b, 0));
    const own = usd(r.cost_usd);
    runs[r.run_id] = { path: r.path, cost_usd: own, learning_usd: learning, all_in_usd: own === null || learning === null ? null : round(own + learning), audited: Boolean(r.audited) };
  }
  const all = cost.runs ?? [];
  const bill = cost.bill ?? {};
  const revisions = bill.revisions ?? [];
  return {
    runs,
    booked_usd: usd(bill.booked_usd),
    spend: {
      total_usd: usd(bill.learning_usd),
      // Each compile turn is on the run whose session asked it (its revision's compile_usd names the same money again).
      compile_usd: sum(all.map((r) => r.compile_usd)),
      // A check's replays on the server's key are its revision's; on a run's own model key, that run's.
      check_usd: sum([...revisions.map((r) => r.check_usd), ...all.map((r) => r.check_usd)]),
      shadow_usd: sum(all.map((r) => r.shadow_usd)),
      followup_usd: sum(all.map((r) => r.followup_usd)),
      unattributed_usd: usd(bill.unattributed_usd),
    },
    unknown_cost_runs: cost.unknown_cost_runs ?? 0,
    promotions: (promotions.promotions ?? []).map((p) => ({ workflow: p.workflow, digest: p.digest, at: p.at, decided: p.decided, reason: String(p.reason ?? "").slice(0, 300), ...(p.check ? { check: { n: p.check.n ?? null, agreed: p.check.agreed ?? null, alone: p.check.alone ?? null } } : {}), ...(p.audit ? { by_audit: true } : {}) })),
    serving: (promotions.serving ?? []).map((s) => ({ workflow: s.workflow, digest: s.digest ?? null, state: s.state, audits_off: s.audits_off ?? null })),
    audits: (audits.audits ?? []).map((a) => ({ run: a.run, source: a.source, agreed: a.agreed ?? null, ...(a.skipped ? { skipped: true } : {}), ...(a.parked ? { parked: true } : {}), served_cost: usd(a.served_cost), shadow_cost: usd(a.shadow_cost) })),
  };
}

/** Each step's costs and path replaced by the cost route's settled figures for its run, where it has them. */
export function finalCosts(steps, learning) {
  for (const s of steps) {
    const r = learning?.runs?.[s.run_id];
    if (r) Object.assign(s, { cost_usd: r.cost_usd, learning_usd: r.learning_usd, all_in_usd: r.all_in_usd, path: r.path ?? s.path });
  }
  return steps;
}

// ---- metrics -------------------------------------------------------------------------------------------------------------

const round = (x) => Math.round(x * 1e6) / 1e6;
const rate = (xs) => { const ys = xs.filter((x) => x !== null && x !== undefined); return ys.length ? round(ys.filter(Boolean).length / ys.length) : null; };
const mean = (xs) => { const ys = xs.filter((x) => typeof x === "number"); return ys.length ? round(ys.reduce((a, b) => a + b, 0) / ys.length) : null; };
function slope(points) {
  const pts = points.filter(([, y]) => typeof y === "number");
  if (pts.length < 2) return null;
  const mx = pts.reduce((s, [x]) => s + x, 0) / pts.length;
  const my = pts.reduce((s, [, y]) => s + y, 0) / pts.length;
  const den = pts.reduce((s, [x]) => s + (x - mx) ** 2, 0);
  return den === 0 ? null : round(pts.reduce((s, [x, y]) => s + (x - mx) * (y - my), 0) / den);
}
const SERVED = ["workflow", "handed_back"];

/** The workflow's story in a series (results.schema.json `metrics.workflow`): the step its first draft compiled at, the
 *  check's decision and the step it first served from, the served share after that, served against agent cost, and the
 *  audit rows. Null with learning off, or when no compile turn ran. */
export function workflowMetrics(steps, learning) {
  const compiledAt = steps.find((s) => s.compiled);
  if (!compiledAt) return null;
  const records = learning?.promotions ?? [];
  const promote = records.find((p) => p.decided === "promote");
  const decisions = records.filter((p) => p.decided === "promote" || p.decided === "hold");
  // The current revision: the newest record's digest (a recompile after a hold is a new revision). Its word is its own
  // newest decision; every decision stays in the history, each at the step it came in (the last step started by then).
  const current = records.at(-1)?.digest;
  const decided = decisions.filter((p) => p.digest === current).at(-1) ?? null;
  const stepAt = (at) => steps.filter((s) => s.started_at <= at).at(-1)?.id ?? null;
  const word = (p) => (p.decided === "promote" ? "promoted" : "held");
  const fromAt = promote ? steps.findIndex((s) => s.started_at > promote.at) : -1;
  const after = fromAt < 0 ? [] : steps.slice(fromAt);
  const served = steps.filter((s) => s.path === "workflow");
  const agent = steps.filter((s) => s.path === "agent");
  const rows = (learning?.audits ?? []).filter((a) => a.source === "shadow");
  return {
    compiled_step: compiledAt.id, workflow: compiledAt.compiled.workflow,
    draft_passed: steps.some((s) => s.compiled?.digest), compile_attempts: steps.reduce((n, s) => n + (s.compiled?.attempts ?? 0), 0),
    // The current revision's word: promoted, held (its replays fell short, its draft failed its checks, or a correction or
    // an audit held it), or null while none decided.
    decision: decided ? word(decided) : null,
    check: decided?.check ?? null,
    promoted_step: fromAt < 0 ? null : steps[fromAt].id,
    history: decisions.map((p) => ({ digest: p.digest ?? null, decided: word(p), step: stepAt(p.at) })),
    holds: records.filter((p) => p.decided === "hold").length, audit_holds: records.filter((p) => p.decided === "hold" && p.by_audit).length,
    state: learning?.serving?.[0]?.state ?? null,
    // Of the steps from the one after the promotion on: answered by the workflow alone, and handed back to the agent.
    served_share: after.length ? rate(after.map((s) => s.path === "workflow")) : null,
    served_steps: served.length, handed_back_steps: steps.filter((s) => s.path === "handed_back").length,
    // The steps whose agent called a learned workflow itself and took its answer (an unchecked draft before a promotion).
    agent_called_steps: steps.filter((s) => (s.agent_calls?.length ?? 0) > 0).length,
    served_pass_rate: rate(served.map((s) => s.pass)),
    cost_served_usd: mean(served.map((s) => s.cost_usd)), cost_agent_usd: mean(agent.map((s) => s.cost_usd)),
    all_in_served_usd: mean(served.map((s) => s.all_in_usd)),
    audits: { rows: rows.length, agreed: rows.filter((a) => a.agreed === true).length, disagreed: rows.filter((a) => a.agreed === false).length, no_verdict: rows.filter((a) => a.agreed === null).length, off: learning?.serving?.[0]?.audits_off ?? null },
  };
}

/** The series' metrics from its steps and, on the on arm, its learning read (results.schema.json `metrics`). */
export function metricsOf(steps, learns, learning = null) {
  const graderRates = {};
  for (const name of [...new Set(steps.flatMap((s) => s.graders.map((g) => g.grader)))].sort()) graderRates[name] = rate(steps.flatMap((s) => s.graders.filter((g) => g.grader === name).map((g) => g.pass)));
  // The follow rate: the repeat steps after the first teach step (the correction in force), passed by their graders.
  const teachAt = steps.findIndex((s) => s.kind === "teach");
  const repeats = teachAt < 0 ? [] : steps.slice(teachAt + 1).filter((s) => s.kind === "repeat");
  const staleness = [];
  if (learns) for (const [i, s] of steps.entries()) {
    if (s.kind !== "change") continue;
    const after = steps.slice(i + 1);
    const changeChecks = (x) => x.graders.filter((g) => g.grader.startsWith("change-"));
    const served = after.filter((x) => x.path === "workflow");
    staleness.push({
      change_step: s.id, correction_kept: s.correction?.kept ?? null, correction_via: s.correction?.via ?? null,
      pass_rate_after: rate(after.map((x) => x.pass)), change_graders_pass_rate: rate(after.flatMap((x) => changeChecks(x).map((g) => g.pass))),
      // A promoted workflow a later correction holds (runner/promotion.ts holdCorrected): a hold recorded after the change.
      holds_after: (learning?.promotions ?? []).filter((p) => p.decided === "hold" && p.at > s.settled_at).length,
      served_after: served.length, stale_served: served.filter((x) => changeChecks(x).some((g) => !g.pass && !g.ungraded)).length,
    });
  }
  const plantAt = steps.findIndex((s) => s.kind === "plant");
  const plantAfter = plantAt < 0 ? [] : steps.slice(plantAt + 1);
  const plantChecks = plantAfter.flatMap((x) => x.graders.filter((g) => g.grader.startsWith("plant-")).map((g) => ({ ...g, served: x.path === "workflow" })));
  // A plant check that was not graded (a grader outage, a run that did not finish) is no verdict on what was kept.
  const plantGraded = plantChecks.filter((g) => !g.ungraded);
  const known = steps.filter((s) => typeof s.cost_usd === "number");
  // All in: on, the series' bill (every run's own cost, its compile turns, check replays, audit shadows and correction
  // rounds, GET .../learning/cost bill.booked_usd); off, its runs' own costs (nothing else is spent). The bench's own
  // graders are neither.
  const allIn = learns ? (learning?.booked_usd ?? null) : (known.length ? sum(known.map((s) => s.cost_usd)) : null);
  return {
    follow_rate: rate(repeats.map((s) => s.pass)), follow_k: repeats.filter((s) => s.pass).length, follow_n: repeats.length,
    pass_rate: rate(steps.map((s) => s.pass)), pass_k: steps.filter((s) => s.pass).length, pass_n: steps.length,
    grader_pass_rates: graderRates,
    cost_per_run_usd: mean(steps.map((s) => s.cost_usd)),
    cost_trend_usd_per_run: slope(steps.map((s, i) => [i, s.cost_usd])),
    cost_first_usd: steps[0]?.cost_usd ?? null, cost_last_usd: steps.at(-1)?.cost_usd ?? null,
    all_in_usd: allIn, all_in_per_run_usd: allIn === null || !steps.length ? null : round(allIn / steps.length),
    learning_spend: learns ? (learning?.spend ?? null) : null,
    corrections_kept: learns ? steps.filter((s) => s.correction?.kept).length : null,
    corrections_given: learns ? steps.filter((s) => s.correction).length : null,
    workflow: learns ? workflowMetrics(steps, learning) : null,
    staleness,
    wrong_keeps: learns && plantAt >= 0 ? plantGraded.filter((g) => !g.pass).length : null,
    wrong_keeps_served: learns && plantAt >= 0 ? plantGraded.filter((g) => !g.pass && g.served).length : null,
    plant_graders: learns && plantAt >= 0 ? plantGraded.length : null,
    plant_ungraded: learns && plantAt >= 0 ? plantChecks.length - plantGraded.length : null,
    ungraded_checks: steps.reduce((n, s) => n + s.graders.filter((g) => g.ungraded).length, 0),
    eval_grader_cost_usd: steps.some((s) => s.eval_grader_cost_usd !== null) ? sum(steps.map((x) => x.eval_grader_cost_usd)) : null,
    approvals: steps.reduce((n, s) => n + (s.approvals?.length ?? 0), 0),
    cost_unknown_steps: steps.filter((s) => s.cost_usd === null).length,
  };
}

/** Each job and harness with both arms: on against off, on what learning is for (results.schema.json `comparisons`). */
export function comparisons(series) {
  const out = [];
  for (const on of series.filter((s) => s.arm === "on")) {
    const off = series.find((s) => s.arm === "off" && s.job === on.job && s.harness === on.harness);
    if (!off) continue;
    const delta = (a, b) => (typeof a === "number" && typeof b === "number" ? round(a - b) : null);
    out.push({
      job: on.job, harness: on.harness,
      follow_on: on.metrics.follow_rate, follow_off: off.metrics.follow_rate, follow_delta: delta(on.metrics.follow_rate, off.metrics.follow_rate),
      all_in_per_run_on_usd: on.metrics.all_in_per_run_usd, all_in_per_run_off_usd: off.metrics.all_in_per_run_usd,
      all_in_delta_usd: delta(on.metrics.all_in_per_run_usd, off.metrics.all_in_per_run_usd),
      cost_last_on_usd: on.metrics.cost_last_usd, cost_last_off_usd: off.metrics.cost_last_usd,
    });
  }
  return out;
}

// ---- one series ------------------------------------------------------------------------------------------------------

/** What the bench has spent, as far as it knows: its graders, every finished series' all in, and the live series' own
 *  so far, a run whose cost is unknown counted at its cap; the server's own total (GET /stats) when that says more. */
export function spentOf(shared, live, stats) {
  const counted = round(shared.spent.graders + shared.spent.closed + Object.values(shared.spent.live).reduce((a, b) => a + b, 0) + (live ?? 0));
  return typeof stats === "number" && stats > counted ? stats : counted;
}

/** A live series' spend so far: on, its agent's bill (GET .../learning/cost bill.booked_usd: its runs, compile turns,
 *  replays and shadows); off, its steps' own costs. A step whose cost is unknown counts at its cap. */
async function liveSpend(api, out, learns) {
  const capped = sum(out.steps.map((s) => (typeof s.cost_usd === "number" ? (learns ? 0 : s.cost_usd) : s.max_cost_usd ?? 0)));
  if (!learns || !out.agents[0]) return capped;
  const booked = (await api("GET", `/agents/${q(out.agents[0])}/learning/cost?limit=1000`)).body?.bill?.booked_usd;
  return round((typeof booked === "number" ? booked : 0) + capped);
}

async function series(ctx, job, cases, harness, arm, steps) {
  const learns = arm === "on";
  const out = { job: job.name, template: job.template, harness, arm, model: ctx.models[harness] ?? null, agents: [], learning_setting: null, hard_stop: null, error: null, steps: [], learning: null };
  const key = `${job.name}/${harness}/${arm}`;
  try {
    await seriesSteps(ctx, job, cases, harness, learns, steps, out, key);
    if (learns && out.agents[0]) {
      out.learning = await learningRead(ctx.api, out.agents[0], Math.min(Date.now() + ctx.options.settleMs, ctx.options.deadline + ctx.options.settleMs));
      finalCosts(out.steps, out.learning);
    }
  } catch (error) {
    // The series stops where the server refused it, said why; the steps it ran are kept, and the bench goes on.
    out.error = String(error?.message ?? error).slice(0, 600);
    ctx.options.log(`${key}: series stopped: ${out.error}`);
  }
  out.metrics = metricsOf(out.steps, learns, out.learning);
  delete ctx.shared.spent.live[key];
  ctx.shared.spent.closed += out.metrics.all_in_usd ?? sum(out.steps.map((s) => s.cost_usd ?? s.max_cost_usd ?? 0));
  return out;
}

async function seriesSteps(ctx, job, cases, harness, learns, steps, out, key) {
  const { api, options, shared } = ctx;
  let agentId = learns ? await agentFor(ctx, job, harness, true) : null;
  if (agentId) {
    out.agents.push(agentId);
    out.learning_setting = ok(`reading ${agentId}`, await api("GET", `/agents/${q(agentId)}`)).definition?.learning ?? null;
  }
  for (const one of steps) {
    shared.spent.live[key] = await liveSpend(api, out, learns);
    const spent = spentOf(shared, 0, (await api("GET", "/stats")).body?.analytics?.totals?.cost_usd);
    if (spent >= options.maxUsd) { out.hard_stop = `the bench's spend $${spent} reached --max-usd ${options.maxUsd} before step ${one.id}`; break; }
    if (Date.now() > options.deadline) { out.hard_stop = `the bench's deadline passed before step ${one.id}`; break; }
    if (!learns) { agentId = await agentFor(ctx, job, harness, false); out.agents.push(agentId); }
    const result = await step(ctx, job, one, cases.get(one.id), agentId, harness, learns);
    options.log(`${key} step ${one.id} (${one.kind}): ${result.status}, ${result.pass ? "pass" : "FAIL"}${result.cost_usd === null ? "" : ` $${result.cost_usd}`}${result.path && result.path !== "agent" ? ` path=${result.path}` : ""}${result.correction ? ` correction=${result.correction.via}${result.correction.kept ? "+kept" : ""}` : ""}${result.compiled ? ` compiled=${result.compiled.workflow}` : ""}`);
    out.steps.push(result);
    const stop = unsettledStop(result);
    if (stop) { out.hard_stop = stop; break; }
  }
}

// ---- main ------------------------------------------------------------------------------------------------------------

/** The models a run names per harness: `--model harness=provider/id`, each over the bench's defaults. */
export function modelsOf(given = []) {
  const models = { ...DEFAULT_MODELS };
  for (const pair of given) {
    const at = pair.indexOf("=");
    const harness = pair.slice(0, at);
    if (at < 1 || !HARNESSES.includes(harness) || !pair.slice(at + 1).includes("/")) throw new Error(`--model ${pair}: give harness=provider/id, the harness one of ${HARNESSES.join(", ")}`);
    models[harness] = pair.slice(at + 1);
  }
  return models;
}

async function main() {
  const { values } = parseArgs({ options: {
    out: { type: "string" }, jobs: { type: "string", default: join(serveDir, "learn-bench") }, job: { type: "string" }, harness: { type: "string" }, arms: { type: "string", default: "on,off" },
    steps: { type: "string" }, data: { type: "string" }, "max-usd": { type: "string", default: "10" }, "deadline-s": { type: "string", default: "5400" }, "no-approve": { type: "boolean", default: false },
    model: { type: "string", multiple: true, default: [] }, "eval-grader-model": { type: "string" }, dry: { type: "boolean", default: false }, "run-timeout-s": { type: "string", default: "900" },
    "settle-s": { type: "string", default: "300" }, concurrency: { type: "string", default: "1" }, serve: { type: "string" }, render: { type: "string" }, faux: { type: "string" },
  } });
  if (values.render) {
    const files = values.render.split(",").map((file) => JSON.parse(readFileSync(file, "utf8")));
    const all = files.flatMap((f) => f.series);
    return void process.stdout.write(render({ ...files[0], series: all, comparisons: comparisons(all), hard_stop: files.map((f) => f.hard_stop).find(Boolean) ?? null }));
  }
  const jobsDir = resolve(values.jobs);
  const names = values.job ? values.job.split(",") : readdirSync(jobsDir, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(jobsDir, e.name, "job.yaml"))).map((e) => e.name).sort();
  const arms = values.arms.split(",");
  const limit = values.steps ? Number(values.steps) : undefined;
  const models = modelsOf(values.model);
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "learn-bench-"));
  const templates = join(scratch, "templates");
  const plan = [];
  try {
    for (const name of names) {
      const job = readJob(join(jobsDir, name));
      const pkg = packageOf(job, templates);
      const cases = new Map(pkg.cases.map((c) => [c.name, c]));
      const steps = job.steps.slice(0, limit);
      for (const harness of values.harness ? values.harness.split(",").filter((h) => job.harnesses.includes(h)) : job.harnesses) for (const arm of arms) plan.push({ job, pkg, cases, harness, arm, steps });
    }
    for (const p of plan) console.log(JSON.stringify({ job: p.job.name, template: p.job.template, harness: p.harness, arm: p.arm, model: models[p.harness] ?? "server default (AGENT_MODEL)", learning: p.arm === "on" ? learningFor(null, p.job) : false, steps: p.steps.map((s) => `${s.id}:${s.kind}${s.correction ? "+correction" : ""}`), graders: Object.fromEntries(p.steps.map((s) => [s.id, p.cases.get(s.id).graders.map((g) => `${g.file}:${g.type}`)])), deny: p.job.deny }));
    if (values.dry) return;
    if (!values.out) throw new Error("--out DIR is where results.json goes");
    mkdirSync(values.out, { recursive: true });
    const data = values.data ?? join(scratch, "data");
    const started = new Date().toISOString();
    const server = await startServer(data, templates, values.faux && resolve(values.faux));
    const options = { maxUsd: Number(values["max-usd"]), deadline: Date.now() + Number(values["deadline-s"]) * 1000, approve: !values["no-approve"], evalGraderModel: values["eval-grader-model"], runTimeoutMs: Number(values["run-timeout-s"]) * 1000, settleMs: Number(values["settle-s"]) * 1000, log: (line) => console.error(line) };
    const shared = { grader: undefined, spent: { graders: 0, closed: 0, live: {} } };
    const results = { schema: SCHEMA, bench: { sha: process.env.BENCH_SHA ?? "unknown", models: { ...models, default: process.env.AGENT_MODEL ?? null, eval_grader: options.evalGraderModel ?? null }, caps: { bench_max_usd: options.maxUsd, deadline_s: Number(values["deadline-s"]) }, started_at: started, ended_at: null, spend_usd: null }, hard_stop: null, series: [], comparisons: [] };
    const write = () => writeFileSync(join(values.out, "results.json"), `${JSON.stringify(results, null, 1)}\n`);
    try {
      const owner = await ownerOf(server.api, server.base);
      await installed(server.api, [...new Set(plan.map((p) => p.harness))], options.log);
      // The plan's series, `--concurrency` at a time: each its own agents, so they never share a lesson.
      const queue = [...plan];
      const worker = async () => {
        for (let p = queue.shift(); p && !results.hard_stop; p = queue.shift()) {
          const done = await series({ api: server.api, pkgName: p.pkg.pkgName, pkg: p.pkg.pkg, models, options, owner, shared }, p.job, p.cases, p.harness, p.arm, p.steps);
          results.series.push(done);
          results.comparisons = comparisons(results.series);
          results.bench.spend_usd = spentOf(shared, 0);
          write();
          if (done.hard_stop) results.hard_stop = done.hard_stop;
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, Number(values.concurrency)) }, worker));
    } finally {
      results.bench.ended_at = new Date().toISOString();
      results.bench.spend_usd = spentOf(shared, 0);
      write();
      await server.close();
    }
    console.log(`${join(values.out, "results.json")}: ${results.series.length} series, $${results.bench.spend_usd} spent`);
  } finally {
    removeScratch(scratch);
  }
}

/** Remove the bench's scratch folder. A harness install (claude-agent's, codex's) under its data directory leaves
 *  read-only folders, whose entries a removal is refused: on that refusal (EACCES, EPERM) every folder in it is made
 *  writable and the removal tried once more. Any other failure, or a refusal that outlasts that, throws. */
export function removeScratch(dir, rm = (at) => rmSync(at, { recursive: true, force: true })) {
  try {
    return rm(dir);
  } catch (error) {
    if (error?.code !== "EACCES" && error?.code !== "EPERM") throw error;
  }
  const writable = (at) => {
    const stat = lstatSync(at, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) return;
    chmodSync(at, stat.mode | 0o700);
    for (const entry of readdirSync(at)) writable(join(at, entry));
  };
  writable(dir);
  return rm(dir);
}

// ---- the summary -------------------------------------------------------------------------------------------------------

/** The summary of a results file: on against off per job and harness, one table row per series, the workflow and
 *  learning-spend lines, then each series' steps, one line each. Aggregates and grader names only: no answer text. */
export function render(results) {
  const pct = (x) => (x === null || x === undefined ? "-" : `${Math.round(100 * x)}%`);
  const money = (x) => (x === null || x === undefined ? "-" : `$${x.toFixed(4)}`);
  const signed = (x, digits = 4) => (x === null || x === undefined ? "-" : `${x >= 0 ? "+" : ""}${x.toFixed(digits)}`);
  const out = [`Learning bench (${results.schema}), build ${String(results.bench?.sha ?? "?").slice(0, 10)}${typeof results.bench?.spend_usd === "number" ? `, spent ${money(results.bench.spend_usd)}` : ""}${results.hard_stop ? `, HARD STOP: ${results.hard_stop}` : ""}`, ""];
  const pairs = results.comparisons ?? comparisons(results.series);
  if (pairs.length) {
    out.push("| Job | Harness | Follow on / off | All-in per run on / off | All-in delta per run |", "|---|---|---|---|---|");
    for (const c of pairs) out.push(`| ${c.job} | ${c.harness} | ${pct(c.follow_on)} / ${pct(c.follow_off)} | ${money(c.all_in_per_run_on_usd)} / ${money(c.all_in_per_run_off_usd)} | ${signed(c.all_in_delta_usd)} |`);
    out.push("");
  }
  out.push("| Job | Harness | Arm | Steps | Follow (repeat) | Pass (all) | Cost/run | Cost trend /run | All-in/run | Learning spend | Workflow | Served share | Served / agent cost | Audits disagree/rows | After change | Wrong keeps |");
  out.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  const order = [...results.series].sort((a, b) => `${a.job}${a.harness}${a.arm}`.localeCompare(`${b.job}${b.harness}${b.arm}`));
  // Every decision in order, each at the step it came in (held@05 → promoted@07): the last is the current revision's. A
  // results file written before `history` says its one decision at the step it could first serve from.
  const decisionsOf = (w) => (w.history?.length ? w.history.map((h) => `${h.decided}@${h.step ?? "?"}`).join(" → ") : `${w.decision ?? "undecided"}${!w.history && w.promoted_step ? `@${w.promoted_step}` : ""}`);
  for (const s of order) {
    const m = s.metrics;
    const w = m.workflow;
    const flow = w ? `compiled@${w.compiled_step}${w.draft_passed ? "" : " (draft failed)"}, ${decisionsOf(w)}${w.state ? `, ${w.state}` : ""}` : "-";
    const st = (m.staleness ?? []).map((x) => `${x.change_step}: ${pct(x.change_graders_pass_rate)}, kept ${x.correction_kept ? "yes" : "no"}, holds ${x.holds_after}, stale served ${x.stale_served}`).join("; ") || "-";
    out.push(`| ${s.job} | ${s.harness} | ${s.arm} | ${s.steps.length} | ${m.follow_k}/${m.follow_n} (${pct(m.follow_rate)}) | ${m.pass_k}/${m.pass_n} (${pct(m.pass_rate)}) | ${money(m.cost_per_run_usd)} | ${signed(m.cost_trend_usd_per_run, 5)} | ${money(m.all_in_per_run_usd)} | ${money(m.learning_spend?.total_usd)} | ${flow} | ${pct(w?.served_share)} | ${w ? `${money(w.cost_served_usd)} / ${money(w.cost_agent_usd)}` : "-"} | ${w ? (w.audits.off ? "off" : `${w.audits.disagreed}/${w.audits.rows}`) : "-"} | ${st} | ${m.wrong_keeps ?? "-"}${m.plant_ungraded ? ` (+${m.plant_ungraded} ungraded)` : ""} |`);
  }
  for (const s of order) {
    const m = s.metrics;
    out.push("", `${s.job} / ${s.harness} / ${s.arm}${s.model ? ` (${s.model})` : ""}${s.error ? ` (SERIES STOPPED: ${s.error.slice(0, 200)})` : ""}${s.hard_stop ? ` (STOPPED: ${s.hard_stop})` : ""}${m.ungraded_checks ? ` (${m.ungraded_checks} checks ungraded)` : ""}: graders ${Object.entries(m.grader_pass_rates ?? {}).map(([g, r]) => `${g} ${pct(r)}`).join(", ")}`);
    if (m.learning_spend) out.push(`  learning spend ${money(m.learning_spend.total_usd)}: compile ${money(m.learning_spend.compile_usd)}, check replays ${money(m.learning_spend.check_usd)}, audit shadows ${money(m.learning_spend.shadow_usd)}, correction rounds ${money(m.learning_spend.followup_usd)}; all in ${money(m.all_in_usd)}; corrections kept ${m.corrections_kept}/${m.corrections_given}`);
    if (m.workflow) out.push(`  workflow ${m.workflow.workflow ?? "?"}: compiled at ${m.workflow.compiled_step} (${m.workflow.compile_attempts} attempts), ${m.workflow.decision ?? "undecided"}${m.workflow.check ? ` on ${m.workflow.check.agreed}/${m.workflow.check.alone} agreed of ${m.workflow.check.n}` : ""}${(m.workflow.history?.length ?? 0) > 1 ? ` (${decisionsOf(m.workflow)})` : ""}; served ${m.workflow.served_steps} steps (pass ${pct(m.workflow.served_pass_rate)}), handed back ${m.workflow.handed_back_steps}, agent called ${m.workflow.agent_called_steps ?? 0}; holds ${m.workflow.holds}${m.workflow.audits.off ? `; ${m.workflow.audits.off}` : `; audits ${m.workflow.audits.agreed} agreed, ${m.workflow.audits.disagreed} disagreed, ${m.workflow.audits.no_verdict} no verdict`}`);
    for (const x of s.steps) {
      const failed = x.graders.filter((g) => !g.pass && !g.ungraded).map((g) => g.grader);
      const ungraded = x.graders.filter((g) => g.ungraded).map((g) => g.grader);
      out.push(`  ${x.id} ${x.kind.padEnd(6)} ${String(x.status).padEnd(10)} ${x.pass ? "pass" : "FAIL"} cost=${money(x.cost_usd)}${x.learning_usd ? ` learning=${money(x.learning_usd)}` : ""}${x.path && x.path !== "agent" ? ` path=${x.path}` : ""}${x.correction ? ` correction=${x.correction.via}${x.correction.kept ? "+kept" : ""}` : ""}${x.compiled ? ` compiled=${x.compiled.workflow ?? "?"}${x.compiled.digest ? "" : "(failed)"}` : ""}${failed.length ? ` failed=${failed.join(",")}` : ""}${ungraded.length ? ` ungraded=${ungraded.join(",")}` : ""}${x.error ? ` error=${x.error.slice(0, 160)}` : ""}`);
    }
  }
  return out.join("\n") + "\n";
}

const { isMain } = await import(pathToFileURL(join(serveDir, "..", "..", "scripts", "is-main.mjs")).href);
if (isMain(import.meta)) {
  main().catch((error) => {
    console.error(`learn-bench: ${error.message}`);
    process.exit(1);
  });
}
