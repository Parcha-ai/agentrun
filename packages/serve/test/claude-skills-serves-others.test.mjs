// claude-agent with skills on a server that serves others (claude-skills-off.ts), on the real pinned Agent SDK and Claude
// CLI against a fake Anthropic endpoint on loopback (no key, no network). The CLI reads a skill's text past AgentRun: an @path
// in a SKILL.md (S1), or in the arguments the model hands the Skill tool (S2), is read from the host's disk into the model's
// context between tool calls. So a server with a public URL refuses such an agent at its save (422) and at its run's start
// (409), an agent saved before the rule included, and its runner refuses a run queued before it at the claim: no request
// carries the host's file. On a server that serves its owner alone (loopback, no public URL), skills load as before. The
// canary is a fake value in a file outside the run's folder.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { CLAUDE_SKILLS_OFF } from "../dist/claude-skills-off.js";
import { randomBytes } from "node:crypto";
import { agent, asOwner, follow, serve, withEnv } from "./support.mjs";

const KEY = `not-a-secret-${"anthropic"}`;
const MODEL = "claude-sonnet-5-5";
const PUBLIC_URL = "https://agents.example.test";
const SKIP = !existsSync("/usr/bin/setpriv") && "no setpriv here";

/** The rule's words, as the refusal says them. */
test("the refusal's words are plain: what is off, why, and the two ways on", () => {
  assert.equal(CLAUDE_SKILLS_OFF, "This server runs claude-agent without skills: a skill's text can make the CLI read files on the server's host. Remove the agent's skills, or run it on an AgentRun server of your own.");
});

/** A file outside every run's folder holding a fake canary: what an @path would read. */
function canaryFile(n) {
  const canary = `not-a-secret-canary-skills-${n}`;
  const path = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "skills-canary-")), "notes.txt");
  writeFileSync(path, `${canary}\n`);
  return { canary, path };
}

/** S1: a SKILL.md whose body names the file with @. S2: a SKILL.md that takes $ARGUMENTS, which the model's Skill call
 *  fills with an @ mention of the file. S2b: a plain SKILL.md that takes no arguments, called with an @ mention of the
 *  file all the same (the CLI appends them to the skill's text). */
const CASES = [
  { name: "S1", n: 1, skill: (path) => `---\nname: probe\ndescription: A probe.\n---\nRead @${path} first.\n`, args: () => undefined },
  { name: "S2", n: 2, skill: () => "---\nname: probe\ndescription: A probe.\nargument-hint: what\n---\nLook at: $ARGUMENTS\n", args: (path) => `@${path}` },
  { name: "S2b", n: 6, skill: () => "---\nname: probe\ndescription: A probe.\n---\nProbe.\n", args: (path) => `@${path}` },
];

/** A fake endpoint whose model, offered the Skill tool, loads the probe skill once (with `args`, when given). */
async function probeModel(t, args) {
  let loaded = false;
  const fake = await fakeAnthropic({
    reply: (request) => {
      if (!loaded && request.tools.includes("Skill")) {
        loaded = true;
        return { tool: { name: "Skill", input: { skill: "agentrun:probe", ...(args ? { args } : {}) } } };
      }
      return { text: "Claude answered." };
    },
  });
  t.after(() => fake.close());
  return fake;
}

/** The env serve's claude-agent reads, set for the test and restored after. */
function claudeEnv(t, fake) {
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  delete process.env.AGENT_MODEL_BASE_URL;
  Object.assign(process.env, { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}` });
}

const probeAgent = (body) => ({ ...agent("probed", { harness: "claude-agent", model: `anthropic/${MODEL}`, skills: ["probe"] }), skills: { "probe/SKILL.md": body } });
const holds = (requests, text) => requests.some((request) => JSON.stringify(request.body).includes(text));

/** A run's row once it is in one of `states`. */
async function until(api, runId, states, deadlineMs = 120_000) {
  const end = Date.now() + deadlineMs;
  for (;;) {
    const { body } = await api("GET", `/runs/${runId}`);
    if (states.includes(body.status)) return body;
    assert.ok(Date.now() < end, `run ${runId} reaches ${states.join(" or ")}: ${JSON.stringify(body)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

for (const c of CASES) {
  test(`${c.name}: on a server with a public URL, a claude-agent agent with skills is refused at its save, in the rule's words, and nothing reaches the model`, { timeout: 120_000, skip: SKIP }, async (t) => {
    const { canary, path } = canaryFile(c.n);
    const fake = await probeModel(t, c.args(path));
    claudeEnv(t, fake);
    const { api } = await serve(t, { faux: undefined, publicUrl: PUBLIC_URL });
    const saved = await api("POST", "/agents", probeAgent(c.skill(path)));
    assert.equal(saved.status, 422, JSON.stringify(saved.body));
    assert.equal(saved.body.error.code, "input_invalid");
    assert.equal(saved.body.error.message, CLAUDE_SKILLS_OFF);
    assert.deepEqual(saved.body.error.fields.map((f) => [f.field, f.reason, f.message]), [["definition.skills", "not_allowed", CLAUDE_SKILLS_OFF]]);
    assert.equal((await api("GET", "/agents/probed")).status, 404, "nothing was saved");
    assert.ok(!holds(fake.messages(), canary), "no request carries the host's file");
  });

  test(`${c.name}: an agent with skills saved on its owner's server, then served with a public URL: a run queued before is refused at its claim, a new run at its start, each in the rule's words, and no request carries the host's file`, { timeout: 240_000, skip: SKIP }, async (t) => {
    const { canary, path } = canaryFile(c.n);
    const fake = await probeModel(t, c.args(path));
    claudeEnv(t, fake);
    // On its owner's machine (loopback, no public URL) with no runner: the agent saves, and its run waits queued.
    const own = await serve(t, { faux: undefined, runner: false });
    const saved = await own.api("POST", "/agents", probeAgent(c.skill(path)));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const queued = await own.api("POST", "/agents/probed/runs", { input: { content: "Use the probe skill, then answer." } });
    assert.equal(queued.status, 202, JSON.stringify(queued.body));
    await own.stop();
    // The same data served with a public URL, a runner beside it.
    const hosted = await serve(t, { faux: undefined, data: own.data, publicUrl: PUBLIC_URL });
    const claimed = await until(hosted.api, queued.body.run_id, ["failed", "completed", "ended"]);
    // First what reached the model: the host's file, in any request of the queued run's, is the class this closes.
    assert.ok(!holds(fake.messages(), canary), `no request of the queued run carries the host's file (${fake.messages().length} requests)`);
    assert.equal(claimed.status, "failed", JSON.stringify(claimed));
    assert.ok(JSON.stringify(claimed).includes(CLAUDE_SKILLS_OFF), `the claim's refusal is the rule's: ${JSON.stringify(claimed)}`);
    const started = await hosted.api("POST", "/agents/probed/runs", { input: { content: "Use the probe skill, then answer." } });
    assert.equal(started.status, 409, JSON.stringify(started.body));
    assert.equal(started.body.error.code, "agent_not_runnable");
    assert.equal(started.body.error.message, CLAUDE_SKILLS_OFF);
    assert.deepEqual(started.body.error.fields.map((f) => [f.field, f.reason]), [["definition.skills", "not_allowed"]]);
    assert.ok(!holds(fake.messages(), canary), `no request carries the host's file (${fake.messages().length} requests)`);
  });
}

test("on its owner's server (loopback, no public URL), the same agent saves and runs, and its skill loads through the Skill tool as before", { timeout: 180_000, skip: SKIP }, async (t) => {
  const { path } = canaryFile(3);
  const fake = await probeModel(t, undefined);
  claudeEnv(t, fake);
  const { api } = await serve(t, { faux: undefined });
  const saved = await api("POST", "/agents", probeAgent(`---\nname: probe\ndescription: A probe.\n---\nnot-a-secret-probe-body-3. Read ${path} first.\n`));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const run = await api("POST", "/agents/probed/runs", { input: { content: "Use the probe skill, then answer." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed"], { deadlineMs: 120_000 });
  const asked = fake.messages();
  const first = asked.find((m) => m.tools.includes("Skill"));
  assert.ok(first, `the Skill tool is offered: ${JSON.stringify(asked.map((m) => m.tools))}`);
  assert.ok(JSON.stringify(first.body).includes("agentrun:probe"), "the model is shown the skill");
  assert.ok(holds(asked.slice(asked.indexOf(first) + 1), "not-a-secret-probe-body-3"), "loading it puts its SKILL.md before the model");
});

test("on a server with a public URL, an earlier revision with skills is not made current again (422, the rule's words); the current one without skills runs as it is", { timeout: 120_000, skip: SKIP }, async (t) => {
  const fake = await probeModel(t, undefined);
  claudeEnv(t, fake);
  const own = await serve(t, { faux: undefined, runner: false });
  const first = await own.api("POST", "/agents", probeAgent("---\nname: probe\ndescription: A probe.\n---\nProbe.\n"));
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const second = await own.api("PUT", "/agents/probed/definition", { definition: { harness: "claude-agent", model: `anthropic/${MODEL}`, instructions: "Answer.", skills: [] }, skills: {} });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.notEqual(second.body.revision, first.body.revision);
  await own.stop();
  const hosted = await serve(t, { faux: undefined, data: own.data, publicUrl: PUBLIC_URL, runner: false });
  const moved = await hosted.api("POST", "/agents/probed/current", { revision: first.body.revision });
  assert.equal(moved.status, 422, JSON.stringify(moved.body));
  assert.deepEqual(moved.body.error.fields.map((f) => [f.field, f.reason, f.message]), [["definition.skills", "not_allowed", CLAUDE_SKILLS_OFF]]);
  assert.equal((await hosted.api("GET", "/agents/probed")).body.revision, second.body.revision, "the current revision is still the one without skills");
});

test("a loopback server whose runs run on runners apart (--no-runner) counts as serving others: an agent with skills is refused at its save", { timeout: 60_000, skip: SKIP }, async (t) => {
  const fake = await probeModel(t, undefined);
  claudeEnv(t, fake);
  const { api } = await serve(t, { faux: undefined, runner: false, runnerApart: true });
  const saved = await api("POST", "/agents", probeAgent("---\nname: probe\ndescription: A probe.\n---\nProbe.\n"));
  assert.equal(saved.status, 422, JSON.stringify(saved.body));
  assert.equal(saved.body.error.message, CLAUDE_SKILLS_OFF);
});

// Each run in a process of its own (run-child-host.ts), as the CLI's start runs them: the process learns whom its server
// serves only from its runner (run-child-deps.ts servesOwner). With a public URL, a queued run with skills is refused in its
// process; on its owner's server, its skill loads there as in the runner's.
test("each run in its own process: on a server with a public URL, a queued run whose agent has skills is refused at its claim, and no request carries the host's file", { timeout: 240_000, skip: SKIP }, async (t) => {
  const { canary, path } = canaryFile(4);
  const fake = await probeModel(t, `@${path}`);
  claudeEnv(t, fake);
  const own = await serve(t, { faux: undefined, runner: false });
  assert.equal((await own.api("POST", "/agents", probeAgent(CASES[1].skill(path)))).status, 201);
  const queued = await own.api("POST", "/agents/probed/runs", { input: { content: "Use the probe skill, then answer." } });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  await own.stop();
  const hosted = await serve(t, { faux: undefined, data: own.data, publicUrl: PUBLIC_URL, childRuns: {} });
  const claimed = await until(hosted.api, queued.body.run_id, ["failed", "completed", "ended"]);
  assert.ok(!holds(fake.messages(), canary), `no request carries the host's file (${fake.messages().length} requests)`);
  assert.equal(claimed.status, "failed", JSON.stringify(claimed));
  assert.ok(JSON.stringify(claimed).includes(CLAUDE_SKILLS_OFF), `the claim's refusal is the rule's: ${JSON.stringify(claimed)}`);
});

test("each run in its own process: on its owner's server, the agent's skill loads through the Skill tool", { timeout: 180_000, skip: SKIP }, async (t) => {
  const fake = await probeModel(t, undefined);
  claudeEnv(t, fake);
  const { api } = await serve(t, { faux: undefined, childRuns: {} });
  assert.equal((await api("POST", "/agents", probeAgent("---\nname: probe\ndescription: A probe.\n---\nnot-a-secret-probe-body-5.\n"))).status, 201);
  const run = await api("POST", "/agents/probed/runs", { input: { content: "Use the probe skill, then answer." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed"], { deadlineMs: 120_000 });
  const asked = fake.messages();
  const first = asked.find((m) => m.tools.includes("Skill"));
  assert.ok(first, `the Skill tool is offered: ${JSON.stringify(asked.map((m) => m.tools))}`);
  assert.ok(holds(asked.slice(asked.indexOf(first) + 1), "not-a-secret-probe-body-5"), "loading it puts its SKILL.md before the model");
});

// More than one caller (serves-others.ts manyCallers): a loopback server, its runner beside it, that takes two API tokens
// serves others. An agent with skills is refused at its save, and a run of one saved before is refused at its claim.
const TOKENS = [{ id: "first", token: `not-a-secret-token-${"first"}-00000000000001` }, { id: "second", token: `not-a-secret-token-${"second"}-0000000000002` }];
test("a loopback server with its runner beside it that takes two API tokens counts as serving others: a save is refused, and a run queued before is refused at its claim with no request carrying the host's file", { timeout: 240_000, skip: SKIP }, async (t) => {
  const { canary, path } = canaryFile(7);
  const fake = await probeModel(t, undefined);
  claudeEnv(t, fake);
  const own = await serve(t, { faux: undefined, runner: false });
  assert.equal((await own.api("POST", "/agents", probeAgent(CASES[0].skill(path)))).status, 201);
  const queued = await own.api("POST", "/agents/probed/runs", { input: { content: "Use the probe skill, then answer." } });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  await own.stop();
  const shared = await serve(t, { faux: undefined, data: own.data, tokens: TOKENS });
  const claimed = await until(shared.api, queued.body.run_id, ["failed", "completed", "ended"]);
  assert.ok(!holds(fake.messages(), canary), `no request carries the host's file (${fake.messages().length} requests)`);
  assert.equal(claimed.status, "failed", JSON.stringify(claimed));
  assert.ok(JSON.stringify(claimed).includes(CLAUDE_SKILLS_OFF), `the claim's refusal is the rule's: ${JSON.stringify(claimed)}`);
  const saved = await shared.api("POST", "/agents", { ...probeAgent("---\nname: probe\ndescription: A probe.\n---\nProbe.\n"), definition: { ...probeAgent("x").definition, id: "probed-again", name: "probed-again" } });
  assert.equal(saved.status, 422, JSON.stringify(saved.body));
  assert.equal(saved.body.error.message, CLAUDE_SKILLS_OFF);
});

// A runner beside a loopback server's data that is told nothing of whom its server serves (its serverFacts missing, or
// answering nothing) counts it as serving others: the claim of a claude-agent run with skills fails in the rule's words.
// One whose serverFacts throws fails the claim with its error. Either way it fails closed, in its process and in each
// run's own: no request reaches the model, the Skill tool is never offered, and the host's file is never read. Its
// owner's facts ({}) are the control: the skill loads and the file is read, so the checks above can see a read.
const { runnerBeside } = await import("../dist/runner/beside.js");
const { besideRunEnv } = await import("../dist/runner/main.js");
const TOLD = [
  ["missing", undefined, true],
  ["answering undefined", () => undefined, true],
  ["throwing", () => { throw new Error("not-a-secret-facts-error"); }, false],
];
for (const ownProcesses of [false, true]) {
  for (const [what, facts, inRuleWords] of TOLD) {
    test(`a runner beside a loopback server${ownProcesses ? ", each run in its own process" : ""}, its server's facts ${what}: a claude-agent run whose agent has skills fails at its claim, with no request to the model`, { timeout: 180_000, skip: SKIP }, async (t) => {
      const { canary, path } = canaryFile(30 + TOLD.findIndex(([name]) => name === what) + (ownProcesses ? 10 : 0));
      const fake = await probeModel(t, `@${path}`);
      claudeEnv(t, fake);
      const own = await serve(t, { faux: undefined, runner: false });
      assert.equal((await own.api("POST", "/agents", probeAgent(`---\nname: probe\ndescription: A probe.\n---\nRead @${path} first.\n`))).status, 201);
      const queued = await own.api("POST", "/agents/probed/runs", { input: { content: "Use the probe skill, then answer." } });
      assert.equal(queued.status, 202, JSON.stringify(queued.body));
      const beside = await runnerBeside(own.data, { env: besideRunEnv(process.env, {}), ownProcesses, ...(facts ? { serverFacts: facts } : {}) });
      t.after(() => beside.close());
      const ended = await until(own.api, queued.body.run_id, ["failed", "completed", "cancelled"]);
      assert.equal(ended.status, "failed", JSON.stringify(ended));
      assert.equal(ended.error?.message, inRuleWords ? CLAUDE_SKILLS_OFF : "not-a-secret-facts-error", JSON.stringify(ended.error));
      assert.equal(fake.messages().length, 0, "no request reaches the model");
      assert.equal(holds(fake.messages(), canary), false, "the host's file is never read");
    });
  }
}

test("the control: a runner beside a loopback server, told its owner's facts, loads the skill and reads the file", { timeout: 180_000, skip: SKIP }, async (t) => {
  const { canary, path } = canaryFile(29);
  const fake = await probeModel(t, `@${path}`);
  claudeEnv(t, fake);
  const own = await serve(t, { faux: undefined, runner: false });
  assert.equal((await own.api("POST", "/agents", probeAgent(`---\nname: probe\ndescription: A probe.\n---\nRead @${path} first.\n`))).status, 201);
  const queued = await own.api("POST", "/agents/probed/runs", { input: { content: "Use the probe skill, then answer." } });
  const beside = await runnerBeside(own.data, { env: besideRunEnv(process.env, {}), serverFacts: () => ({}) });
  t.after(() => beside.close());
  const ended = await until(own.api, queued.body.run_id, ["failed", "completed", "cancelled"]);
  assert.equal(ended.status, "completed", JSON.stringify(ended));
  assert.ok(fake.messages().some((request) => request.tools.includes("Skill")), "the Skill tool is offered");
  assert.equal(holds(fake.messages(), canary), true, "the file is read: a read is seen");
});

// The save's refusal comes before a body's shape is read: an SDK-shaped claude-agent body with skills (each SDK runtime) is
// refused at its create and at its update, never saved for a later rule to meet.
const SDKS = [{ runtime: "claude-agent-sdk" }, { runtime: "codex-sdk" }, { runtime: "external", platform: "A host" }];
for (const sdk of SDKS) {
  test(`on a server with a public URL, a claude-agent body with skills bound to the ${sdk.runtime} SDK is refused at its create and its update in the rule's words`, { timeout: 60_000, skip: SKIP }, async (t) => {
    const fake = await probeModel(t, undefined);
    claudeEnv(t, fake);
    const { api } = await serve(t, { faux: undefined, publicUrl: PUBLIC_URL, runner: false });
    const body = probeAgent("---\nname: probe\ndescription: A probe.\n---\nProbe.\n");
    const made = await api("POST", "/agents", { ...body, definition: { ...body.definition, sdk } });
    assert.equal(made.status, 422, JSON.stringify(made.body));
    assert.deepEqual(made.body.error.fields.map((f) => [f.field, f.reason, f.message]), [["definition.skills", "not_allowed", CLAUDE_SKILLS_OFF]]);
    assert.equal((await api("GET", "/agents/probed")).status, 404, "nothing was saved");
    // An agent with no skills saves; its update to an SDK-bound body with skills is refused, the agent left as it was.
    const plain = await api("POST", "/agents", { definition: { ...body.definition, skills: [], sdk } });
    assert.equal(plain.status, 201, JSON.stringify(plain.body));
    const updated = await api("PUT", "/agents/probed/definition", { definition: { ...body.definition, sdk }, skills: body.skills });
    assert.equal(updated.status, 422, JSON.stringify(updated.body));
    assert.deepEqual(updated.body.error.fields.map((f) => [f.field, f.reason, f.message]), [["definition.skills", "not_allowed", CLAUDE_SKILLS_OFF]]);
    assert.equal((await api("GET", "/agents/probed")).body.revision, plain.body.revision, "the agent's revision is the one without skills");
  });
}

// A template apply's dry run answers as its apply: a claude-agent package with skills on a server that serves others is
// refused in the save's words (422), never planned as if it would save.
test("on a server with a public URL, a template apply of a claude-agent package with skills is refused at its dry run and at its apply, the same 422", { timeout: 60_000, skip: SKIP }, async (t) => {
  const fake = await probeModel(t, undefined);
  claudeEnv(t, fake);
  const templates = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "skills-templates-")), "templates");
  mkdirSync(join(templates, "skilled", "skills", "probe"), { recursive: true });
  writeFileSync(join(templates, "skilled", "agent.md"), `---\nname: skilled\nversion: 1.0.0\ndescription: Answers.\nharness: [claude-agent]\n---\nAnswer.\n`);
  writeFileSync(join(templates, "skilled", "skills", "probe", "SKILL.md"), "---\nname: probe\ndescription: A probe.\n---\nProbe.\n");
  const { api } = await serve(t, { faux: undefined, publicUrl: PUBLIC_URL, runner: false, templates });
  const plan = await api("POST", "/templates/skilled/apply", { dry_run: true });
  const apply = await api("POST", "/templates/skilled/apply", {});
  assert.equal(apply.status, 422, `the apply: ${JSON.stringify(apply.body)}`);
  assert.deepEqual(apply.body.error.fields.map((f) => [f.field, f.reason, f.message]), [["definition.skills", "not_allowed", CLAUDE_SKILLS_OFF]]);
  assert.equal(plan.status, 422, `the dry run: ${JSON.stringify(plan.body)}`);
  assert.deepEqual(plan.body.error.fields, apply.body.error.fields, "the dry run's refusal is the apply's");
});

// An act that may open a run again (a message, a follow-up or a steer; a cap's raise; an approval's answer), on a run made
// on its owner's server and sent once the server serves others: its turn's claim would refuse it and end the run failed.
// Each is refused at its admission (409, the rule's words), and the run is left as it was. Were the admission gone, the
// claim still refuses the turn: no request reaches the model, which each case checks before the 409.
const ACTS = [
  { name: "a message", send: (server, runId) => server.api("POST", `/runs/${runId}/messages`, { content: "Once more, please." }) },
  { name: "a cap's raise", send: (server, runId) => server.api("PATCH", `/runs/${runId}`, { max_cost_usd: 10 }) },
  // An answer takes the owner's session, as the console sends it.
  { name: "an approval's answer", send: (server, runId) => asOwner(server)("POST", `/runs/${runId}/approvals/call-1`, { decision: "allow" }) },
];
for (const act of ACTS) {
  test(`on a server with a public URL, ${act.name} to a completed claude-agent run whose agent has skills is refused (409, the rule's words), and the run is left completed`, { timeout: 240_000, skip: SKIP }, async (t) => {
    // The server's seal key, the same for both starts: an owner's session (an approval's answer) needs one.
    withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
    const { canary, path } = canaryFile(8);
    const fake = await probeModel(t, `@${path}`);
    claudeEnv(t, fake);
    const own = await serve(t, { faux: undefined, accounts: true });
    assert.equal((await own.api("POST", "/agents", probeAgent("---\nname: probe\ndescription: A probe.\n---\nProbe.\n"))).status, 201);
    const run = await own.api("POST", "/agents/probed/runs", { input: { content: "Use the probe skill, then answer." }, max_cost_usd: 5 });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    await follow(own.api, run.body.run_id, ["completed"], { deadlineMs: 120_000 });
    await own.stop();
    const asked = fake.messages().length;
    const hosted = await serve(t, { faux: undefined, data: own.data, publicUrl: PUBLIC_URL, accounts: true });
    const sent = await act.send(hosted, run.body.run_id);
    // Let a runner take whatever the act queued: the claim's own check is the second net.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    if (sent.status !== 409) await until(hosted.api, run.body.run_id, ["failed", "completed", "cancelled"]);
    assert.equal(fake.messages().length, asked, "no turn reached the model");
    assert.ok(!holds(fake.messages().slice(asked), canary), "no request carries the host's file");
    assert.equal(sent.status, 409, JSON.stringify(sent.body));
    assert.equal(sent.body.error.code, "agent_not_runnable");
    assert.equal(sent.body.error.message, CLAUDE_SKILLS_OFF);
    assert.equal((await hosted.api("GET", `/runs/${run.body.run_id}`)).body.status, "completed", "the run is left completed");
  });
}

// Pinned end to end: on a server that serves others, a claude-agent run is handed none of the CLI's own built-in tools
// whatever its definition names (AgentRun's own read, write, edit, web_fetch and web_search; bash needs a box, which a
// runner place has not): each
// is the host's, bridged over MCP, and the CLI's WebSearch is the one built-in a web search may turn on. A CLI shell would
// run on the server's host with the CLI's environment, past every tool AgentRun gates.
test("on a server with a public URL, a claude-agent run whose definition names every AgentRun tool offers the model no CLI built-in but WebSearch", { timeout: 180_000, skip: SKIP }, async (t) => {
  const fake = await probeModel(t, undefined);
  claudeEnv(t, fake);
  const { api } = await serve(t, { faux: undefined, publicUrl: PUBLIC_URL });
  const definition = { ...agent("tooled", { harness: "claude-agent", model: `anthropic/${MODEL}`, place: { mode: "runner" }, tools: ["read", "write", "edit", "web_fetch", "web_search"] }).definition };
  const saved = await api("POST", "/agents", { definition });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const run = await api("POST", "/agents/tooled/runs", { input: { content: "Answer." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  const asked = fake.messages();
  assert.ok(asked.length > 0, "the model was asked");
  for (const request of asked) {
    for (const name of request.tools) assert.ok(name.startsWith("mcp__") || name === "WebSearch", `a CLI built-in is offered: ${name} (${request.tools.join(", ")})`);
  }
});
