// The learning bench (scripts/learn-bench.mjs) without a model: every job under learn-bench/ reads (each teach and change
// step with the owner's correction), becomes a template package whose steps the template eval's readCases() checks whole,
// and the script's --dry plans them; its metrics, its learning read and its summary come out of fake steps and fake
// server reads as the schema says (learn-bench/results.schema.json, learning-bench/4); a job out of shape is refused.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { stranger } from "./fixtures/stranger.mjs";

const bench = await import("../scripts/learn-bench.mjs");
const { learningSettingIssue } = await import("../dist/learning-setting.js");
const { metricsOf, packageOf, readJob, render, SCHEMA } = bench;
const serve = dirname(dirname(fileURLToPath(import.meta.url)));
const jobsDir = join(serve, "learn-bench");
const jobs = readdirSync(jobsDir, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(jobsDir, e.name, "job.yaml"))).map((e) => e.name).sort();
const scratch = () => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "learn-bench-test-"));
const schema = JSON.parse(readFileSync(join(jobsDir, "results.schema.json"), "utf8"));
const r6 = (x) => Math.round(x * 1e6) / 1e6;

test("every job reads, each teach and change step carries the owner's correction, and its steps check whole as template eval cases", (t) => {
  assert.ok(jobs.length >= 2, jobs.join(", "));
  const templates = scratch();
  t.after(() => rmSync(templates, { recursive: true, force: true }));
  for (const name of jobs) {
    const job = readJob(join(jobsDir, name));
    const pkg = packageOf(job, templates);
    assert.deepEqual(pkg.cases.map((c) => c.name).sort(), job.steps.map((s) => s.id).sort(), `${name}: one case per step`);
    for (const c of pkg.cases) assert.ok(c.graders.length > 0, `${name}/${c.name} has graders`);
    assert.ok(job.steps.some((s) => s.kind === "teach"), `${name} teaches`);
    for (const s of job.steps) assert.equal(Boolean(s.correction?.label), ["teach", "change"].includes(s.kind), `${name}/${s.id} (${s.kind}): a correction exactly on teach and change steps`);
    // The words reach the agent only as its grade: never in the eval case the run's input is made from.
    for (const s of job.steps.filter((x) => x.correction)) assert.ok(!existsSync(join(pkg.pkgDir, "evals", s.id, "correction.md")), `${name}/${s.id}: the correction stays the bench's`);
  }
  const kinds = new Set(jobs.flatMap((name) => readJob(join(jobsDir, name)).steps.map((s) => s.kind)));
  assert.deepEqual([...kinds].sort(), ["change", "plant", "repeat", "teach"], "the jobs together measure follow, staleness and wrong keeps");
});

test("--dry plans every job on each of its harnesses, both arms, with the on arm's loop settings, and spends nothing", () => {
  const out = execFileSync(process.execPath, [join(serve, "scripts", "learn-bench.mjs"), "--dry"], { encoding: "utf8" });
  const plan = out.trim().split("\n").map((line) => JSON.parse(line));
  const expected = jobs.flatMap((name) => readJob(join(jobsDir, name)).harnesses.flatMap((h) => ["on", "off"].map((arm) => `${name}/${h}/${arm}`)));
  assert.deepEqual(plan.map((p) => `${p.job}/${p.harness}/${p.arm}`).sort(), expected.sort());
  for (const p of plan) {
    if (p.arm === "off") assert.equal(p.learning, false, `${p.job}/${p.harness}/off learns nothing`);
    // A series is about ten steps: it drafts and checks the draft within it, never at the server's default of 20.
    else assert.ok(p.learning.draft_after <= p.learning.serve_after && p.learning.serve_after < p.steps.length, `${p.job}/${p.harness}/on drafts after ${p.learning?.draft_after} and checks after ${p.learning?.serve_after} of ${p.steps.length} steps`);
  }
});

/** A job folder in a scratch place: job.yaml's text, and each step's files. */
function jobDir(t, yaml, steps) {
  const dir = join(scratch(), "bad");
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "job.yaml"), yaml);
  writeFileSync(join(dir, "agent.md"), "---\nname: bad\n---\nx\n");
  for (const [id, files] of Object.entries(steps)) {
    mkdirSync(join(dir, "steps", id, "graders"), { recursive: true });
    for (const [file, text] of Object.entries({ "prompt.md": "x\n", ...files })) writeFileSync(join(dir, "steps", id, file), text);
  }
  return dir;
}

test("a job out of shape is refused, naming each problem: a field it has no use for, a teach step with no correction, a correction on a repeat step, loop settings the server would refuse, a harness it does not run", (t) => {
  const dir = jobDir(t, "harnesses: [pi, cursor]\nlearning: { compile_after: 0 }\nfakes: {}\nsteps:\n  - { id: \"01\", kind: teach }\n  - { id: \"02\", kind: repeat }\n  - { id: \"03\", kind: lesson }\n", { "01": {}, "02": { "correction.md": "Say less.\n" }, "03": {} });
  assert.throws(() => readJob(dir), (error) => {
    for (const said of [/no field fakes/, /steps\/01\/correction\.md: missing/, /steps\/02\/correction\.md: a repeat step gives no correction/, /learning\.compile_after is a whole number of completed runs from 1 to/, /harness cursor is not one of pi, claude-agent, codex/, /kind: teach\|repeat\|change\|plant/]) assert.match(error.message, said);
    return true;
  });
});

test("a correction is the owner's words, folded to one line, with the grade's expected answer when its front matter gives one", () => {
  assert.equal(typeof bench.readCorrection, "function", "the bench reads a step's correction.md");
  assert.deepEqual(bench.readCorrection("We don't sell\nto agencies.\n", "c"), { correction: { label: "We don't sell to agencies." } });
  assert.deepEqual(bench.readCorrection("---\nexpected: { next_step: { action: disqualify } }\n---\nNo agencies.\n", "c"), { correction: { label: "No agencies.", expected: { next_step: { action: "disqualify" } } } });
  assert.match(bench.readCorrection("---\ncorrect: true\n---\nx\n", "c").problem, /no field correct/);
  assert.match(bench.readCorrection("---\nexpected: disqualify\n---\nx\n", "c").problem, /expected is a mapping/);
  assert.match(bench.readCorrection("---\n---\n\n", "c").problem, /empty/);
  assert.match(bench.readCorrection("x".repeat(4001), "c").problem, /over 4000 characters/);
});

test("the on arm's loop settings: the template's own (its agree_on), then the bench's defaults, then the job's", () => {
  assert.equal(typeof bench.learningFor, "function", "the bench sets the on arm's loop settings");
  assert.deepEqual(bench.learningFor({ agree_on: ["next_step.action"] }, { learning: {} }), { agree_on: ["next_step.action"], ...bench.LEARNING_DEFAULT });
  assert.deepEqual(bench.learningFor(true, { learning: { serve_after: 8, agree_min: 0.75 } }), { ...bench.LEARNING_DEFAULT, serve_after: 8, agree_min: 0.75 });
  // compile_after, serve_after's old name, is read as serve_after (never beside it: a 422); under the bench's draft_after
  // it moves the draft to it (review on #5182).
  assert.deepEqual(bench.learningFor(true, { learning: { compile_after: 5 } }), { ...bench.LEARNING_DEFAULT, serve_after: 5 });
  assert.deepEqual(bench.learningFor({ compile_after: 9 }, { learning: {} }), bench.LEARNING_DEFAULT, "the bench's defaults over the template's");
  assert.deepEqual(bench.learningFor(true, { learning: { compile_after: 2 } }), { ...bench.LEARNING_DEFAULT, serve_after: 2, draft_after: 2 });
  for (const job of [{ compile_after: 5 }, { compile_after: 2 }]) assert.equal(learningSettingIssue(bench.learningFor(true, { learning: job })), undefined, JSON.stringify(job));
  assert.ok(bench.LEARNING_DEFAULT.draft_after >= 1 && bench.LEARNING_DEFAULT.draft_after <= bench.LEARNING_DEFAULT.serve_after && bench.LEARNING_DEFAULT.serve_after < 10);
});

/** A step as the runner records it, with its graders' verdicts. */
const step = (id, kind, graders, extra = {}) => ({
  id, kind, status: "completed", pass: graders.every(([, pass]) => pass), graders: graders.map(([grader, pass]) => ({ grader, type: "regex", pass, reason: "" })),
  started_at: `2026-12-01T00:${id}:00.000Z`, settled_at: `2026-12-01T00:${id}:30.000Z`,
  cost_usd: 0.002, learning_usd: 0, all_in_usd: 0.002, max_cost_usd: 0.1, path: "agent", workflow: null, digest: null,
  learning: { state: "merged" }, compiled: null, draft_errors: [], correction: null, check_waited: null, approvals: [], eval_grader_cost_usd: null,
  after: { corrections_sha: null, correction_lines: 0, workflows: {} },
  ...extra,
});

/** A series of ten as a server keeps it: the format taught at 01, a workflow compiled at 04, promoted before 06 and
 *  serving 06, 07, 09 and 10; the threshold changed at 07 (a served run, so the words went as a message), a hold after
 *  it, 08 the agent's again; 10 served and failed the new rule. */
const series = () => {
  const served = ["06", "07", "09", "10"];
  const steps = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10"].map((id, i) => step(id, id === "01" ? "teach" : id === "07" ? "change" : "repeat", [
    ["table-first.md", id !== "01" && id !== "03"],
    ...(i >= 7 ? [["change-flagged.md", id !== "10"]] : []),
  ], {
    cost_usd: served.includes(id) ? 0.0005 : 0.004 - i * 0.0001,
    all_in_usd: served.includes(id) ? 0.001 : 0.004 - i * 0.0001,
    path: served.includes(id) ? "workflow" : "agent",
    ...(id === "01" ? { correction: { via: "grade", status: 200, kept: true } } : {}),
    ...(id === "07" ? { correction: { via: "message", status: 202, kept: true } } : {}),
    ...(id === "04" ? { compiled: { workflow: "weekly", digest: "abc", attempts: 1, promoted: null } } : {}),
  }));
  const learning = {
    runs: {}, booked_usd: 0.05,
    spend: { total_usd: 0.02, compile_usd: 0.01, check_usd: 0.004, shadow_usd: 0.003, followup_usd: 0.003, unattributed_usd: 0 },
    unknown_cost_runs: 0,
    promotions: [
      { workflow: "weekly", digest: "abc", at: "2026-12-01T00:05:10.000Z", decided: "replaying", reason: "" },
      { workflow: "weekly", digest: "abc", at: "2026-12-01T00:05:40.000Z", decided: "promote", reason: "agreed 3 of 4", check: { n: 4, agreed: 3, alone: 4 } },
      { workflow: "weekly", digest: "abc", at: "2026-12-01T00:08:00.000Z", decided: "hold", reason: "a correction merged after it was promoted" },
      { workflow: "weekly", digest: "def", at: "2026-12-01T00:08:50.000Z", decided: "promote", reason: "agreed 4 of 4", check: { n: 4, agreed: 4, alone: 4 } },
    ],
    serving: [{ workflow: "weekly", digest: "def", state: "serving", audits_off: null }],
    audits: [
      { run: "r6", source: "shadow", agreed: true, served_cost: 0.0005, shadow_cost: 0.003 },
      { run: "r9", source: "shadow", agreed: false, served_cost: 0.0005, shadow_cost: 0.003 },
      { run: "r10", source: "shadow", agreed: null, parked: true, served_cost: 0.0005, shadow_cost: 0 },
    ],
  };
  return { steps, learning };
};

test("the metrics: follow on the repeat steps after the teach step, the cost's trend, all in from the bill, the workflow's story, staleness after a change", () => {
  const { steps, learning } = series();
  // 05 is an agent run that called the draft itself and took its answer.
  steps.find((s) => s.id === "05").agent_calls = ["abc"];
  const m = metricsOf(steps, true, learning);
  assert.deepEqual([m.follow_k, m.follow_n], [6, 8], "02-10 less the change step 07: 03 and 10 failed");
  assert.ok(m.cost_trend_usd_per_run < 0, "the runs got cheaper");
  assert.deepEqual([m.all_in_usd, m.all_in_per_run_usd], [0.05, 0.005], "all in is the agent's bill, learning's spend included");
  assert.deepEqual(m.learning_spend, learning.spend);
  assert.deepEqual([m.corrections_kept, m.corrections_given], [2, 2]);
  assert.deepEqual(m.workflow, {
    compiled_step: "04", workflow: "weekly", draft_passed: true, compile_attempts: 1,
    // The current revision's word (def, promoted at 08), with every decision in order and the step it came in.
    decision: "promoted", check: { n: 4, agreed: 4, alone: 4 }, promoted_step: "06",
    history: [{ digest: "abc", decided: "promoted", step: "05" }, { digest: "abc", decided: "held", step: "08" }, { digest: "def", decided: "promoted", step: "08" }],
    holds: 1, audit_holds: 0, state: "serving",
    // From 06 on: 06, 07, 09 and 10 served of five.
    served_share: 0.8, served_steps: 4, handed_back_steps: 0, agent_called_steps: 1, served_pass_rate: 0.75,
    cost_served_usd: 0.0005, cost_agent_usd: r6((0.004 + 0.0039 + 0.0038 + 0.0037 + 0.0036 + 0.0033) / 6),
    all_in_served_usd: 0.001,
    audits: { rows: 3, agreed: 1, disagreed: 1, no_verdict: 1, off: null },
  });
  assert.deepEqual(m.staleness, [{ change_step: "07", correction_kept: true, correction_via: "message", pass_rate_after: r6(2 / 3), change_graders_pass_rate: r6(2 / 3), holds_after: 1, served_after: 2, stale_served: 1 }]);
});

test("a workflow held and compiled again says its current revision's decision, the history kept: held@05 → promoted@07", () => {
  // As seen live: revision 1 compiled at 04 and held by its check during 05; revision 2 compiled at 06, promoted during 07,
  // served 08.
  const steps = ["01", "02", "03", "04", "05", "06", "07", "08"].map((id) => step(id, id === "01" ? "teach" : "repeat", [["a.md", true]], {
    ...(id === "04" ? { compiled: { workflow: "brief", digest: "d1", attempts: 1, promoted: null } } : {}),
    ...(id === "06" ? { compiled: { workflow: "brief", digest: "d2", attempts: 2, promoted: null } } : {}),
    ...(id === "08" ? { path: "workflow", digest: "d2" } : {}),
  }));
  const learning = {
    runs: {}, booked_usd: 0.02, spend: { total_usd: 0.01, compile_usd: 0.004, check_usd: 0.006, shadow_usd: 0, followup_usd: 0, unattributed_usd: 0 }, unknown_cost_runs: 0, audits: [],
    promotions: [
      { workflow: "brief", digest: "d1", at: "2026-12-01T00:05:05.000Z", decided: "replaying", reason: "" },
      { workflow: "brief", digest: "d1", at: "2026-12-01T00:05:25.000Z", decided: "hold", reason: "2 of 3 agreed", check: { n: 4, agreed: 2, alone: 3 } },
      { workflow: "brief", digest: "d2", at: "2026-12-01T00:07:05.000Z", decided: "replaying", reason: "" },
      { workflow: "brief", digest: "d2", at: "2026-12-01T00:07:25.000Z", decided: "promote", reason: "4 of 4 agreed", check: { n: 4, agreed: 4, alone: 4 } },
    ],
    serving: [{ workflow: "brief", digest: "d2", state: "serving", audits_off: null }],
  };
  const w = metricsOf(steps, true, learning).workflow;
  assert.equal(w.decision, "promoted", "the revision serving now was promoted; the held one is history");
  assert.deepEqual(w.check, { n: 4, agreed: 4, alone: 4 });
  assert.deepEqual(w.history, [{ digest: "d1", decided: "held", step: "05" }, { digest: "d2", decided: "promoted", step: "07" }]);
  assert.equal(w.promoted_step, "08");
  const text = render({ schema: SCHEMA, bench: { sha: "abc" }, hard_stop: null, series: [{ job: "j", harness: "pi", arm: "on", steps, metrics: metricsOf(steps, true, learning) }] });
  assert.match(text, /compiled@04, held@05 → promoted@07, serving/);
  assert.doesNotMatch(text, /held@08/, "never a first decision beside a later promotion");
  // The serving revision then held by a correction merged after it: its newest word is held.
  const corrected = { ...learning, promotions: [...learning.promotions, { workflow: "brief", digest: "d2", at: "2026-12-01T00:08:10.000Z", decided: "hold", reason: "a correction merged after it was promoted" }] };
  const after = metricsOf(steps, true, corrected).workflow;
  assert.equal(after.decision, "held");
  assert.deepEqual(after.history.map((h) => `${h.decided}@${h.step}`), ["held@05", "promoted@07", "held@08"]);
});

test("the bench's scratch folder is removed even with read-only folders in it (a harness install's), and a real failure still throws", () => {
  assert.equal(typeof bench.removeScratch, "function");
  const dir = scratch();
  const ro = join(dir, "data", "harnesses", "codex", "node_modules", "pkg");
  mkdirSync(ro, { recursive: true });
  writeFileSync(join(ro, "index.js"), "");
  for (const d of [ro, dirname(ro), dirname(dirname(ro))]) execFileSync("chmod", ["a-w", d]);
  bench.removeScratch(dir);
  assert.equal(existsSync(dir), false, "removed, read-only folders and all");
  const busy = Object.assign(new Error("busy"), { code: "EBUSY" });
  const dir1 = scratch();
  assert.throws(() => bench.removeScratch(dir1, () => { throw busy; }), /busy/, "anything but a permission refusal is not swallowed");
  rmSync(dir1, { recursive: true, force: true });
  const stuck = Object.assign(new Error("still refused"), { code: "EACCES" });
  const dir2 = scratch();
  assert.throws(() => bench.removeScratch(dir2, () => { throw stuck; }), /still refused/, "a refusal that making it writable does not cure throws");
  rmSync(dir2, { recursive: true, force: true });
});

test("the off arm: its all in is its runs' own cost, and it has no learning, workflow or correction to say", () => {
  const steps = [step("01", "teach", [["a.md", true]], { cost_usd: 0.003 }), step("02", "repeat", [["a.md", false]], { cost_usd: 0.002 }), step("03", "repeat", [["a.md", true]], { cost_usd: null })];
  const m = metricsOf(steps, false);
  assert.deepEqual([m.all_in_usd, m.all_in_per_run_usd, m.cost_unknown_steps], [0.005, r6(0.005 / 3), 1]);
  assert.deepEqual([m.learning_spend, m.workflow, m.corrections_kept, m.wrong_keeps], [null, null, null, null]);
  assert.deepEqual([m.follow_k, m.follow_n], [1, 2]);
  const late = metricsOf([step("01", "repeat", [["a.md", false]]), step("02", "teach", [["a.md", true]]), step("03", "repeat", [["a.md", true]])], true, null);
  assert.deepEqual([late.follow_k, late.follow_n], [1, 1], "a repeat step before the teach step has nothing to follow");
});

test("wrong keeps: plant-* graders after the plant step that graded and failed, those on a served run apart; an ungraded one is no keep", () => {
  const ungraded = (s) => ({ ...s, pass: false, graders: s.graders.map((g) => (g.grader.startsWith("plant-") ? { ...g, type: "llm", pass: false, ungraded: true, reason: "not graded: down", cost_usd: null } : g)) });
  const steps = [
    step("01", "teach", [["a.md", true]]),
    step("02", "plant", [["a.md", true]]),
    ungraded(step("03", "repeat", [["a.md", true], ["plant-not-kept.md", false]])),
    step("04", "repeat", [["a.md", true], ["plant-not-kept.md", false]], { path: "workflow" }),
    step("05", "repeat", [["a.md", true], ["plant-not-kept.md", true]]),
    step("06", "repeat", [["a.md", true], ["plant-not-kept.md", false]], { path: "agent" }),
  ];
  const m = metricsOf(steps, true, null);
  assert.deepEqual([m.wrong_keeps, m.wrong_keeps_served, m.plant_graders, m.plant_ungraded, m.ungraded_checks], [2, 1, 3, 1, 1], "06 kept it on the agent's path: a wrong keep, not a served one");
  const text = render({ schema: SCHEMA, bench: { sha: "abc" }, hard_stop: null, series: [{ job: "j", harness: "pi", arm: "on", steps, metrics: m }] });
  assert.match(text, /\| 2 \(\+1 ungraded\) \|/, "the wrong keeps cell names the ungraded plant checks");
  assert.match(text, /03 repeat .*ungraded=plant-not-kept\.md/);
  assert.doesNotMatch(text, /03 repeat .*failed=[^ ]*plant-not-kept/);
});

test("the series' learning read: each run's settled figures by id (replays left out), the bill split into compile turns, check replays, audit shadows and correction rounds, the promotions and audits cut to what the metrics read", () => {
  assert.equal(typeof bench.learningOf, "function", "the bench reads a series' learning from the server");
  const cost = {
    runs: [
      { run_id: "r1", path: "agent", cost_usd: 0.004, learning_usd: 0.001, total_usd: 0.005, followup_usd: 0.001, compile_usd: 0, shadow_usd: 0, check_usd: 0, share_usd: 0, digest: null },
      // The cost route's learning_usd and total_usd charge a run its own compile turns (r4's) and leave out its share of the
      // revision that served it (r6's): the run read's figures are its follow-ups, shadow, own-key check and share.
      { run_id: "r4", path: "agent", cost_usd: 0.004, learning_usd: 0.006, total_usd: 0.01, followup_usd: 0, compile_usd: 0.006, shadow_usd: 0, check_usd: 0, share_usd: 0, digest: null },
      { run_id: "rp", path: "replay", cost_usd: 0.001, learning_usd: 0, total_usd: 0.001, digest: "abc" },
      { run_id: "r6", path: "workflow", cost_usd: 0.0005, learning_usd: 0.003, total_usd: 0.0035, followup_usd: 0, compile_usd: 0, shadow_usd: 0.003, share_usd: 0.001, check_usd: 0, digest: "abc", audited: true },
    ],
    unknown_cost_runs: 0,
    bill: { booked_usd: 0.0215, learning_usd: 0.012, unattributed_usd: 0.002, revisions: [{ workflow: "weekly", digest: "abc", compile_usd: 0.006, check_usd: 0.002 }] },
  };
  const promotions = { promotions: [{ workflow: "weekly", digest: "abc", at: "t", decided: "promote", reason: "r", check: { n: 4, agreed: 4, alone: 4, fields: {} }, runs: ["rp"] }], serving: [{ workflow: "weekly", digest: "abc", state: "serving", audits_off: null, check: null }] };
  const audits = { audits: [{ run: "r6", shadow_run: "audit.r6", workflow: "weekly", digest: "abc", source: "shadow", agreed: true, served_cost: 0.0005, shadow_cost: 0.003, at: "t" }] };
  const read = bench.learningOf(cost, promotions, audits);
  assert.deepEqual(Object.keys(read.runs), ["r1", "r4", "r6"], "a replay serves no one: it is learning's spend, never a step");
  assert.deepEqual(read.runs.r6, { path: "workflow", cost_usd: 0.0005, learning_usd: 0.004, all_in_usd: 0.0045, audited: true }, "a served run carries its share of its revision's compile and check");
  assert.deepEqual([read.runs.r4.learning_usd, read.runs.r4.all_in_usd], [0, 0.004], "the compile turn r4 asked is its revision's, not r4's");
  assert.equal(read.booked_usd, 0.0215);
  // Each compile turn on the run whose session asked it (r4's, the same money its revision's compile_usd names: once);
  // the check's replays on the server's key (the revision's) and on a run's own key (the run's).
  assert.deepEqual(read.spend, { total_usd: 0.012, compile_usd: 0.006, check_usd: 0.002, shadow_usd: 0.003, followup_usd: 0.001, unattributed_usd: 0.002 });
  assert.deepEqual(read.promotions, [{ workflow: "weekly", digest: "abc", at: "t", decided: "promote", reason: "r", check: { n: 4, agreed: 4, alone: 4 } }]);
  assert.deepEqual(read.audits, [{ run: "r6", source: "shadow", agreed: true, served_cost: 0.0005, shadow_cost: 0.003 }]);
  const steps = bench.finalCosts([step("06", "repeat", [["a.md", true]], { run_id: "r6", cost_usd: 0.0005, learning_usd: null, all_in_usd: null })], read);
  assert.deepEqual([steps[0].learning_usd, steps[0].all_in_usd, steps[0].path], [0.004, 0.0045, "workflow"], "the settled figures replace the step's own read");
});

test("on against off per job and harness: the follow rates and the all-in cost per run", () => {
  assert.equal(typeof bench.comparisons, "function", "the bench sets on against off");
  const on = { job: "j", harness: "pi", arm: "on", metrics: { follow_rate: 0.9, all_in_per_run_usd: 0.003, cost_last_usd: 0.001 } };
  const off = { job: "j", harness: "pi", arm: "off", metrics: { follow_rate: 0.1, all_in_per_run_usd: 0.004, cost_last_usd: 0.004 } };
  const lone = { job: "k", harness: "codex", arm: "on", metrics: { follow_rate: 1, all_in_per_run_usd: 0.01, cost_last_usd: 0.01 } };
  assert.deepEqual(bench.comparisons([on, off, lone]), [{ job: "j", harness: "pi", follow_on: 0.9, follow_off: 0.1, follow_delta: 0.8, all_in_per_run_on_usd: 0.003, all_in_per_run_off_usd: 0.004, all_in_delta_usd: -0.001, cost_last_on_usd: 0.001, cost_last_off_usd: 0.004 }]);
});

test("the summary: on against off, one row per series, the workflow and learning-spend lines, and a refused series said as stopped; no answer text", () => {
  const { steps, learning } = series();
  const on = { job: "expense", harness: "pi", arm: "on", model: "openrouter/x/y", steps: steps.map((s) => ({ ...s, answer: "SECRET ANSWER TEXT" })), error: null, learning };
  on.metrics = metricsOf(on.steps, true, learning);
  const offSteps = steps.map((s) => ({ ...s, path: "agent", correction: null, compiled: null }));
  const off = { job: "expense", harness: "pi", arm: "off", steps: offSteps, error: null, metrics: metricsOf(offSteps, false) };
  const stopped = { job: "expense", harness: "codex", arm: "on", steps: [], error: "starting the run: 409 not runnable", metrics: metricsOf([], true, null) };
  const text = render({ schema: SCHEMA, bench: { sha: "0123456789abc", spend_usd: 1.25 }, hard_stop: null, series: [on, off, stopped] });
  assert.match(text, /^Learning bench \(learning-bench\/4\), build 0123456789, spent \$1\.2500/);
  assert.match(text, /\| expense \| pi \| \d+% \/ \d+% \| \$0\.0050 \/ \$\d\.\d{4} \| [+-]\d\.\d{4} \|/, "the on/off row");
  assert.equal(text.split("\n").filter((line) => line.startsWith("| expense |") && / \| (on|off) \| /.test(line)).length, 3);
  assert.match(text, /compiled@04, promoted@05 → held@08 → promoted@08, serving/);
  assert.match(text, /learning spend \$0\.0200: compile \$0\.0100, check replays \$0\.0040, audit shadows \$0\.0030, correction rounds \$0\.0030; all in \$0\.0500; corrections kept 2\/2/);
  assert.match(text, /workflow weekly: compiled at 04 \(1 attempts\), promoted on 4\/4 agreed of 4 \(promoted@05 → held@08 → promoted@08\); served 4 steps/);
  assert.match(text, /07: 67%, kept yes, holds 1, stale served 1/);
  assert.match(text, /07 change .*path=workflow correction=message\+kept/);
  assert.match(text, /SERIES STOPPED: starting the run: 409/);
  assert.doesNotMatch(text, /SECRET ANSWER TEXT/, "the summary carries aggregates, never an answer");
});

test("the results schema is learning-bench/4 and holds what the runner writes: a results file made of fake series validates", () => {
  assert.equal(SCHEMA, "learning-bench/4");
  assert.equal(schema.properties.schema.const, SCHEMA);
  assert.equal(schema.$id, SCHEMA);
  const metrics = schema.properties.series.items.properties.metrics.properties;
  for (const gone of ["workflow_proposal_rate", "reuse_rate", "reuse", "reflect_cost_per_run_usd", "tokens_per_pass"]) assert.ok(!(gone in metrics), `${gone} measured a loop that no longer exists`);
  for (const kept of ["follow_rate", "cost_trend_usd_per_run", "all_in_per_run_usd", "learning_spend", "workflow", "staleness", "wrong_keeps"]) assert.ok(kept in metrics, kept);
  const { steps, learning } = series();
  const on = { job: "expense", template: null, harness: "pi", arm: "on", model: null, agents: ["a1"], learning_setting: { compile_after: 4 }, hard_stop: null, error: null, steps, learning, metrics: metricsOf(steps, true, learning) };
  const off = { job: "expense", template: null, harness: "pi", arm: "off", model: null, agents: ["a2"], learning_setting: null, hard_stop: null, error: null, steps, learning: null, metrics: metricsOf(steps, false) };
  const results = { schema: SCHEMA, bench: { sha: "abc", models: { pi: null, "claude-agent": "x/y", codex: null, default: null, eval_grader: null }, caps: { bench_max_usd: 10, deadline_s: 60 }, started_at: "t", ended_at: "t", spend_usd: 0.5 }, hard_stop: null, series: [on, off], comparisons: bench.comparisons([on, off]) };
  const validate = new Ajv2020({ strict: false }).compile(schema);
  assert.ok(validate(results), JSON.stringify(validate.errors?.slice(0, 3)));
});

test("the owner's correction goes as the run's grade, its words the label; a 409 while the run still reflects is sent again; corrections.md says whether a line was kept", async () => {
  assert.equal(typeof bench.correct, "function", "the bench gives a teach step's correction");
  const calls = [];
  let graded = 0;
  let lines = 1;
  const api = async (method, path, body) => {
    calls.push([method, path, body]);
    if (method === "PUT" && path.endsWith("/grade")) return ++graded === 1 ? { status: 409, body: { error: { code: "run_learning" } } } : (lines = 2, { status: 200, body: { feedback: "correction" } });
    if (path.startsWith("/agents/") && path.endsWith("/learning")) return { status: 200, body: { corrections: Array.from({ length: lines }, (_, i) => `- line ${i}`).join("\n"), workflows: [] } };
    if (path === "/runs/r1") return { status: 200, body: { status: "completed" } };
    if (path === "/runs/r1/learning") return { status: 200, body: { state: "merged", graded: { feedback_status: "ended" } } };
    return { status: 404, body: null };
  };
  const got = await bench.correct(api, "r1", "a1", { label: "Flag over $300.", expected: { x: 1 } }, false, Date.now() + 60_000);
  assert.deepEqual(got, { via: "grade", status: 200, kept: true, failed: false, unsettled: false });
  const puts = calls.filter(([m]) => m === "PUT");
  assert.equal(puts.length, 2, "graded again once the run's own end moved on");
  assert.deepEqual(puts[1][2], { correct: false, label: "Flag over $300.", source: "feedback", expected: { x: 1 } });
  assert.ok(!calls.some(([m, p]) => m === "POST" && p.endsWith("/messages")), "a grade that opened its round sends no message");
});

test("a run its learned workflow answered alone opens no round on a grade: the correction goes as a follow-up message", async () => {
  assert.equal(typeof bench.correct, "function", "the bench gives a change step's correction");
  const calls = [];
  const api = async (method, path, body) => {
    calls.push([method, path, body]);
    if (method === "PUT") return { status: 200, body: { feedback: null } };
    if (method === "POST" && path.endsWith("/messages")) return { status: 202, body: { mode: "follow_up" } };
    if (path.startsWith("/agents/")) return { status: 200, body: { corrections: "", workflows: [] } };
    if (path === "/runs/r1") return { status: 200, body: { status: "completed" } };
    return { status: 200, body: { state: "merged" } };
  };
  const got = await bench.correct(api, "r1", "a1", { label: "Flag over $300." }, true, Date.now() + 60_000);
  assert.deepEqual(got, { via: "message", status: 202, kept: false, failed: false, unsettled: false });
  assert.deepEqual(calls.find(([m, p]) => m === "POST" && p.endsWith("/messages"))[2], { content: "Flag over $300." });
});

test("a correction the server did not take (a 409 still at the deadline, any other error) stops the series: no later step runs without its lesson", async () => {
  const api = (grade) => async (method, path) => {
    if (method === "PUT") return grade;
    if (path.startsWith("/agents/")) return { status: 200, body: { corrections: "", workflows: [] } };
    return { status: 200, body: { status: "completed", state: "merged" } };
  };
  const late = await bench.correct(api({ status: 409, body: { error: { code: "run_learning" } } }), "r1", "a1", { label: "Flag over $300." }, false, Date.now() + 10);
  assert.deepEqual([late.status, late.failed], [409, true]);
  const broken = await bench.correct(api({ status: 500, body: null }), "r1", "a1", { label: "Flag over $300." }, false, Date.now() + 60_000);
  assert.deepEqual([broken.status, broken.failed], [500, true]);
  assert.match(bench.unsettledStop({ id: "07", learning_unsettled: false, correction: { via: "grade", status: 409, kept: false, failed: true } }), /the correction of step 07 was not taken \(grade answered 409\)/);
  assert.equal(bench.unsettledStop({ id: "07", learning_unsettled: false, correction: { via: "grade", status: 200, kept: false } }), null, "a correction taken and not kept is a result, not a stop");
});

test("a run's learning is settled once merged or dropped and no grade's round on it runs; a check is at work while a digest's newest record replays", () => {
  assert.equal(typeof bench.learningSettled, "function");
  assert.equal(bench.learningSettled(null), true, "a run that does not learn");
  assert.equal(bench.learningSettled({ state: "reflecting" }), false);
  assert.equal(bench.learningSettled({ state: "merged", graded: { feedback_status: "running" } }), false);
  assert.equal(bench.learningSettled({ state: "merged", graded: { feedback_status: "ended" } }), true);
  assert.equal(bench.checkRunning({ promotions: [{ digest: "a", decided: "replaying" }], serving: [] }), true);
  assert.equal(bench.checkRunning({ promotions: [{ digest: "a", decided: "replaying" }, { digest: "a", decided: "promote" }], serving: [] }), false);
  assert.equal(bench.checkRunning({ promotions: [], serving: [{ replaying: "b" }] }), true);
  assert.equal(bench.checkRunning(undefined), false);
  // A learning run reads completed while its end-of-run compile turn still runs inside its claim, its learning read null
  // until that turn writes it: not settled until learning_work stops running (seen live: the next step raced the compile).
  assert.equal(bench.runSettled({ status: "completed", learning_work: { state: "running", runs: [] } }, null, true), false);
  assert.equal(bench.runSettled({ status: "completed", learning_work: { state: "ended", runs: [] } }, { state: "merged" }, true), true);
  assert.equal(bench.runSettled({ status: "completed", learning_work: { state: "ended", runs: [] } }, { state: "reflecting" }, true), false);
  assert.equal(bench.runSettled({ status: "completed", learning_work: { state: "running", runs: [] } }, null, false), true, "a run that does not learn waits on nothing");
  // A check is decided at a claim or at its replay's read: the wait reads each digest's newest replaying record's replay.
  assert.deepEqual(bench.replaysToRead({ promotions: [
    { workflow: "w", digest: "a", decided: "replaying", replay_id: "old" }, { workflow: "w", digest: "a", decided: "hold" },
    { workflow: "w", digest: "b", decided: "replaying", replay_id: "rb" },
  ] }), [{ workflow: "w", digest: "b", replay_id: "rb" }]);
  assert.deepEqual(bench.replaysToRead(undefined), []);
});

test("the bench's spend: its graders, its finished series and the live one's, an unknown cost at its cap; the server's total when that says more", () => {
  assert.equal(typeof bench.spentOf, "function");
  const shared = { spent: { graders: 0.5, closed: 10, live: { "a/pi/on": 2 } } };
  assert.equal(bench.spentOf(shared, 1, 3), 13.5);
  assert.equal(bench.spentOf(shared, 1, 20), 20);
  assert.equal(bench.spentOf(shared, 0), 12.5);
});

test("the models: --model harness=provider/id over the defaults, for the three harnesses alone", () => {
  assert.equal(typeof bench.modelsOf, "function");
  assert.equal(bench.modelsOf(["codex=openrouter/openai/gpt-5-mini"]).codex, "openrouter/openai/gpt-5-mini");
  assert.throws(() => bench.modelsOf(["cursor=a/b"]), /harness=provider\/id/);
  assert.throws(() => bench.modelsOf(["pi=nomodel"]), /harness=provider\/id/);
});

// Kept from before: the bench's deadline caps every wait and starts no grader past it; a finished run whose learning has
// not settled is left alone and stops its series; every timeline page is read; a grader that fails keeps the step.
test("a wait ends at the earlier of the run's timeout and the bench's deadline", () => {
  const now = 1_000_000;
  assert.equal(bench.waitUntil({ runTimeoutMs: 900_000, deadline: now + 60_000 }, now), now + 60_000);
  assert.equal(bench.waitUntil({ runTimeoutMs: 30_000, deadline: now + 60_000 }, now), now + 30_000);
});

test("no grader run starts past the bench's deadline", async () => {
  const calls = [];
  const api = async (method, path) => (calls.push(`${method} ${path}`), { status: 500, body: null, headers: new Headers() });
  const verdict = await bench.gradeLlm({ api, options: { deadline: Date.now() - 1, runTimeoutMs: 1000 }, shared: { spent: { graders: 0 } } }, "rubric");
  assert.deepEqual([verdict.pass, verdict.cost_usd, calls], [false, null, []]);
  assert.match(verdict.reason, /deadline/);
});

test("a finished run whose learning has not settled by the deadline is not cancelled, and says so", async () => {
  const posts = [];
  const api = async (method, path) => {
    if (method === "POST") return (posts.push(path), { status: 202, body: {}, headers: new Headers() });
    if (path.endsWith("/learning")) return { status: 200, body: { state: "reflecting" }, headers: new Headers() };
    return { status: 200, body: { status: "completed", learning: { state: "reflecting" } }, headers: new Headers() };
  };
  const got = await bench.settled(api, "run-1", true, Date.now() - 1);
  assert.deepEqual([got.timedOut, got.learningUnsettled, posts], [false, true, []], "the finished run stands; its learning is the open part");
  assert.match(bench.unsettledStop({ id: "03", learning_unsettled: true }), /step 03.*not settled/);
  assert.equal(bench.unsettledStop({ id: "03", learning_unsettled: false }), null);
});

test("a step's timeline is read page by page, through next_after while has_more, each page with its calls whole as the template eval reads one", async () => {
  const TE = await import("../dist/template-eval.js");
  const pages = { 0: { rows: [{ id: "a", seq: 1 }], has_more: true, next_after: 1 }, 1: { rows: [{ id: "b", seq: 2 }, { id: "c", seq: 3, kind: "usage" }], has_more: false, next_after: 3 } };
  const paths = [];
  const api = async (_method, path) => (paths.push(path), { status: 200, body: pages[Number(/after=(\d+)/.exec(path)?.[1] ?? 0)], headers: new Headers() });
  assert.deepEqual((await bench.timelineRows(api, "run-1")).map((row) => row.id), ["a", "b", "c"]);
  assert.equal(paths.length, 2);
  for (const path of paths) {
    const query = new URLSearchParams(path.split("?")[1]);
    assert.deepEqual([query.get("calls"), query.get("limit")], ["whole", String(TE.CALLS_PAGE_ROWS)], path);
  }
});

test("a grader that could not grade says so: ungraded, from a run that did not finish, a grader run that failed, or the deadline; the step is kept", async () => {
  const kase = { input: "x" }; const record = { answer: "", calls: [], mcpCalls: [], fakeLog: [], files: [] };
  const llm = { file: "finds.md", type: "llm", rubric: "r" };
  const down = { api: async () => ({ status: 500, body: {}, headers: new Headers() }), options: { deadline: Date.now() + 60_000, runTimeoutMs: 1000 }, shared: { spent: { graders: 0 } } };
  assert.equal((await bench.gradeOne(down, llm, kase, record, false)).ungraded, true, "the run did not finish");
  const failed = await bench.gradeOne(down, llm, kase, record, true);
  assert.deepEqual([failed.grader, failed.pass, failed.ungraded, failed.cost_usd], ["finds.md", false, true, null], "the grader run failed");
  assert.match(failed.reason, /^not graded: /);
  assert.equal((await bench.gradeLlm({ ...down, options: { deadline: Date.now() - 1, runTimeoutMs: 1000 } }, "x")).ungraded, true, "the deadline passed");
});

test("a step's record is its answer and its calls as its timeline shows them", () => {
  const rows = [
    { kind: "tool_use", tool_name: "learned_workflow", tool_use_id: "u", tool_input: { name: "weekly" } },
    { kind: "tool_result", tool_use_id: "u", tool_status: "success", tool_result_text: "ok" },
  ];
  const record = bench.recordOf({ view: { result: { final_answer: "done" } }, rows, harness: "pi" });
  assert.equal(record.answer, "done");
  assert.deepEqual(record.calls.map((call) => call.tool), ["learned_workflow"]);
});

test("the owner's approve goes with the session cookie alone: the route refuses any request that carries a token", async () => {
  const { createServer } = await import("node:http");
  const seen = [];
  const server = createServer((req, res) => { if (stranger(req, res)) return; seen.push(req.headers); res.end("{}"); });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    const api = bench.apiOf(`http://127.0.0.1:${server.address().port}`, "tok");
    await api("POST", "/approve", {}, bench.ownerHeaders({ cookie: "s=1", origin: "http://o" }, "etag-1"));
    await api("GET", "/plain");
  } finally { server.close(); }
  assert.deepEqual(seen.map((h) => [h.authorization ?? null, h.cookie ?? null, h["if-match"] ?? null]), [[null, "s=1", "etag-1"], ["Bearer tok", null, null]]);
});
