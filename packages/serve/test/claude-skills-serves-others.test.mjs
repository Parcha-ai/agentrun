// claude-agent with skills on a server that serves others, on the real pinned Agent SDK and Claude CLI against a fake
// Anthropic endpoint on loopback (no key, no network). An agent with skills saves, starts and claims there as anywhere, an
// agent saved before and a run queued before included, in the runner beside the server and in a run's own process. The
// adapter's guards hold the CLI there: the CLI reads a skill's text on its own (an @path in a SKILL.md, S1, or in the
// arguments the model hands the Skill tool, S2), and its reads of absolute paths are denied (harness.ts CLAUDE_READS_OFF),
// so no request carries a host file; the model's Skill arguments are dropped there besides (claude-skill-args.ts). The
// canary is a fake value in a file outside the run's folder.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { agent, follow, serve } from "./support.mjs"

const KEY = `not-a-secret-${"anthropic"}`;
const MODEL = "claude-sonnet-5-5";
const PUBLIC_URL = "https://agents.example.test";
const SKIP = !existsSync("/usr/bin/setpriv") && "no setpriv here";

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

/** The requests from the one that offered the Skill tool on: the Skill tool was offered, the model was shown the probe
 *  skill, and loading it put `body` (a line of its SKILL.md) before the model. */
function loaded(fake, body) {
  const asked = fake.messages();
  const first = asked.find((m) => m.tools.includes("Skill"));
  assert.ok(first, `the Skill tool is offered: ${JSON.stringify(asked.map((m) => m.tools))}`);
  assert.ok(JSON.stringify(first.body).includes("agentrun:probe"), "the model is shown the skill");
  assert.ok(holds(asked.slice(asked.indexOf(first) + 1), body), "loading it puts its SKILL.md before the model");
}

/** Where a hosted server runs a run: in the runner beside it, or in a process of its own (run-child-host.ts), which learns
 *  whom its server serves only from its runner. */
const WHERE = [["in the runner beside it", {}], ["in a run's own process", { childRuns: {} }]];
/** A hosted server's shape: API-only, with a public URL, as a hosted plane serves a research job's sub-runs. */
const HOSTED = { apiOnly: true, publicUrl: PUBLIC_URL };

/** An inline run (POST /runs) of a claude-agent agent with the probe skill, as a backend in front of an API-only server
 *  starts one: its version's first run is its save. Its run id. */
async function inlineRun(api, skill, id) {
  const started = await api("POST", "/runs", {
    external: { source: "backend", kind: "research", id, version: 1 },
    definition: { name: "Research", instructions: "Answer.", harness: "claude-agent", model: `anthropic/${MODEL}`, skills: ["probe"], tools: [] },
    skills: { "probe/SKILL.md": skill },
    input: { content: "Use the probe skill, then answer." },
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  return started.body.run_id;
}

for (const [where, options] of WHERE) {
  test(`an inline claude-agent run with skills on a hosted server (API-only, public URL), ${where}: it saves, claims and completes, and its skill loads through the Skill tool`, { timeout: 180_000, skip: SKIP }, async (t) => {
    const fake = await probeModel(t, undefined);
    claudeEnv(t, fake);
    const { api } = await serve(t, { faux: undefined, ...HOSTED, ...options });
    const runId = await inlineRun(api, "---\nname: probe\ndescription: A probe.\n---\nnot-a-secret-probe-body-1.\n", "r1");
    await follow(api, runId, ["completed"], { deadlineMs: 120_000 });
    loaded(fake, "not-a-secret-probe-body-1");
  });

  test(`a claude-agent agent with skills saved on a server with a public URL, ${where}: it saves, its run claims and completes, and its skill loads`, { timeout: 180_000, skip: SKIP }, async (t) => {
    const fake = await probeModel(t, undefined);
    claudeEnv(t, fake);
    const { api } = await serve(t, { faux: undefined, publicUrl: PUBLIC_URL, ...options });
    const saved = await api("POST", "/agents", probeAgent("---\nname: probe\ndescription: A probe.\n---\nnot-a-secret-probe-body-2.\n"));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const run = await api("POST", "/agents/probed/runs", { input: { content: "Use the probe skill, then answer." } });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    await follow(api, run.body.run_id, ["completed"], { deadlineMs: 120_000 });
    loaded(fake, "not-a-secret-probe-body-2");
  });

  for (const c of CASES) {
    test(`${c.name}: on a hosted server, ${where}: the skill's @path is not read, and no request carries the host's file`, { timeout: 180_000, skip: SKIP }, async (t) => {
      const { canary, path } = canaryFile(`${c.n}${options.childRuns ? "c" : "r"}`);
      const fake = await probeModel(t, c.args(path));
      claudeEnv(t, fake);
      const { api } = await serve(t, { faux: undefined, ...HOSTED, ...options });
      const runId = await inlineRun(api, c.skill(path), c.name);
      await follow(api, runId, ["completed"], { deadlineMs: 120_000 });
      assert.ok(fake.messages().some((m) => m.tools.includes("Skill")), "the Skill tool is offered");
      assert.ok(!holds(fake.messages(), canary), `no request carries the host's file (${fake.messages().length} requests)`);
    });
  }
}

test("an agent with skills saved on its owner's server, then served with a public URL: a run queued before claims and completes, and no request carries the host's file", { timeout: 240_000, skip: SKIP }, async (t) => {
  const { canary, path } = canaryFile(3);
  const fake = await probeModel(t, `@${path}`);
  claudeEnv(t, fake);
  // On its owner's machine (loopback, no public URL) with no runner: the agent saves, and its run waits queued.
  const own = await serve(t, { faux: undefined, runner: false });
  assert.equal((await own.api("POST", "/agents", probeAgent(CASES[1].skill(path)))).status, 201);
  const queued = await own.api("POST", "/agents/probed/runs", { input: { content: "Use the probe skill, then answer." } });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  await own.stop();
  // The same data served with a public URL, a runner beside it.
  const hosted = await serve(t, { faux: undefined, data: own.data, publicUrl: PUBLIC_URL });
  await follow(hosted.api, queued.body.run_id, ["completed"], { deadlineMs: 120_000 });
  assert.ok(fake.messages().some((m) => m.tools.includes("Skill")), "the Skill tool is offered");
  assert.ok(!holds(fake.messages(), canary), `no request carries the host's file (${fake.messages().length} requests)`);
});

test("on its owner's server (loopback, no public URL), the same agent saves and runs, and its skill loads through the Skill tool", { timeout: 180_000, skip: SKIP }, async (t) => {
  const fake = await probeModel(t, undefined);
  claudeEnv(t, fake);
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", probeAgent("---\nname: probe\ndescription: A probe.\n---\nnot-a-secret-probe-body-4.\n"))).status, 201);
  const run = await api("POST", "/agents/probed/runs", { input: { content: "Use the probe skill, then answer." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed"], { deadlineMs: 120_000 });
  loaded(fake, "not-a-secret-probe-body-4");
});
