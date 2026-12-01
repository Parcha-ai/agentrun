// claude-agent with skills on a server that serves others (claude-skills-off.ts), on the real pinned Agent SDK and Claude
// CLI against a fake Anthropic endpoint on loopback (no key, no network). The CLI reads a skill's text past AgentRun: an @path
// in a SKILL.md (S1), or in the arguments the model hands the Skill tool (S2), is read from the host's disk into the model's
// context between tool calls. So a server with a public URL refuses such an agent at its save (422) and at its run's start
// (409), an agent saved before the rule included, and its runner refuses a run queued before it at the claim: no request
// carries the host's file. On a server that serves its owner alone (loopback, no public URL), skills load as before. The
// canary is a fake value in a file outside the run's folder.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { CLAUDE_SKILLS_OFF } from "../dist/claude-skills-off.js";
import { agent, follow, serve } from "./support.mjs";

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
 *  fills with an @ mention of the file. */
const CASES = [
  { name: "S1", n: 1, skill: (path) => `---\nname: probe\ndescription: A probe.\n---\nRead @${path} first.\n`, args: () => undefined },
  { name: "S2", n: 2, skill: () => "---\nname: probe\ndescription: A probe.\nargument-hint: what\n---\nLook at: $ARGUMENTS\n", args: (path) => `@${path}` },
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
