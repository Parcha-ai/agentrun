// claude-agent hands a skill the arguments the model's Skill call gives it (its $ARGUMENTS) only on a server that serves its
// owner alone, by the same rule as the rest of the server (serves-others.ts), decided by the runner and handed to a run's
// own process: beside its server on its owner's machine, the arguments reach the skill, in the runner and in a run's own
// process alike. Elsewhere the skill loads by its name alone (the harness's Skill gate; test/skills-reads.test.mjs in
// run-adapters-claude-agent holds what the CLI does with each). On the real pinned Agent SDK and Claude CLI against a fake
// Anthropic endpoint on loopback (no key, no network). The argument is a fake value.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { CLAUDE_SKILLS_OFF, claudeSkillArgs, KNOWS_NOTHING } from "../dist/claude-skills-off.js";
import { agent, follow, serve, startInProcessRunner } from "./support.mjs";

// The decision itself (claude-skills-off.ts claudeSkillArgs), on the facts a runner is handed: the arguments are kept only
// where the server serves its owner alone. A runner apart from its server keeps them only with a verified, fresh answer
// from it that says it serves no one; told nothing (KNOWS_NOTHING, as a runner started on a store's URL is), it drops them.
const OWNER_ALONE = { env: { AGENTRUN_API_ONLY: "0" }, host: "127.0.0.1", tokens: 1 };
const ANSWERED = { reach: "ok", verified: true, fresh: true, servesOthers: false };
for (const [what, facts, kept] of [
  ["a runner beside its owner's server (loopback, no public URL)", { ...OWNER_ALONE, runner: { placement: "beside" } }, true],
  ["a runner apart from that server, with its verified, fresh answer that it serves no one", { ...OWNER_ALONE, runner: { placement: "separate", server: ANSWERED } }, true],
  ["a runner apart from its server, told nothing of it", KNOWS_NOTHING, false],
  ["a runner apart from its server, which it could not reach", { ...OWNER_ALONE, runner: { placement: "separate", server: { reach: "unreachable" } } }, false],
  ["a runner apart from its server, whose answer is not verified as its server's", { ...OWNER_ALONE, runner: { placement: "separate", server: { ...ANSWERED, verified: false } } }, false],
  ["a runner apart from its server, whose answer says it serves others", { ...OWNER_ALONE, runner: { placement: "separate", server: { ...ANSWERED, servesOthers: true } } }, false],
  ["a supervisor's runner", { ...OWNER_ALONE, supervisorRole: "runner", runner: { placement: "separate", server: ANSWERED } }, false],
  ["a runner beside a server with a public URL", { ...OWNER_ALONE, env: { AGENTRUN_API_ONLY: "0", AGENTRUN_PUBLIC_URL: "https://agents.example.test" }, runner: { placement: "beside" } }, false],
  ["a runner beside an API-only server", { ...OWNER_ALONE, env: { AGENTRUN_API_ONLY: "1" }, runner: { placement: "beside" } }, false],
]) {
  test(`the model's Skill arguments ${kept ? "are kept" : "are dropped"}: ${what}`, async () => {
    assert.equal(await claudeSkillArgs(facts), kept);
  });
}

const KEY = `not-a-secret-${"anthropic"}`;
const MODEL = "claude-sonnet-5-5";
const SKIP = !existsSync("/usr/bin/setpriv") && "no setpriv here";
const SKILL = "---\nname: probe\ndescription: A probe.\nargument-hint: what\n---\nLook at: $ARGUMENTS\n";

/** A fake endpoint whose model, offered the Skill tool, loads the probe skill once, with `args`. */
async function probeModel(t, args) {
  let loaded = false;
  const fake = await fakeAnthropic({
    reply: (request) => {
      if (!loaded && request.tools.includes("Skill")) {
        loaded = true;
        return { tool: { name: "Skill", input: { skill: "agentrun:probe", args } } };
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

const probeAgent = () => ({ ...agent("probed", { harness: "claude-agent", model: `anthropic/${MODEL}`, skills: ["probe"] }), skills: { "probe/SKILL.md": SKILL } });

/** The requests after the one that offered the Skill tool: what loading the skill put before the model. */
function afterLoad(fake) {
  const asked = fake.messages();
  const first = asked.findIndex((m) => m.tools.includes("Skill"));
  assert.ok(first >= 0, `the Skill tool is offered: ${JSON.stringify(asked.map((m) => m.tools))}`);
  return asked.slice(first + 1).map((m) => {
    // The model's own Skill call, replayed in every later request, carries the argument too: only what the tool answered counts.
    const messages = (m.body?.messages ?? []).map((message) => ({ ...message, content: Array.isArray(message.content) ? message.content.filter((block) => block?.type !== "tool_use") : message.content }));
    return JSON.stringify(messages);
  });
}

for (const [where, options] of [["in the runner beside it", {}], ["in a run's own process", { childRuns: {} }]]) {
  test(`on its owner's server (loopback, no public URL), ${where}: the model's Skill arguments reach the skill`, { timeout: 180_000, skip: SKIP }, async (t) => {
    const arg = `not-a-secret-skill-arg-${options.childRuns ? 2 : 1}`;
    const fake = await probeModel(t, arg);
    claudeEnv(t, fake);
    const { api } = await serve(t, { faux: undefined, ...options });
    assert.equal((await api("POST", "/agents", probeAgent())).status, 201);
    const run = await api("POST", "/agents/probed/runs", { input: { content: "Use the probe skill, then answer." } });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    await follow(api, run.body.run_id, ["completed"], { deadlineMs: 120_000 });
    assert.ok(afterLoad(fake).some((sent) => sent.includes(`Look at: ${arg}`)), "the skill was handed the model's arguments");
  });
}

// A runner apart from its server that can't prove what its server serves counts as serving others: its claim of a queued
// run whose agent carries skills is refused, in the rule's words (claude-skills-off.ts), before the CLI starts, so no Skill
// call and no argument of one is ever made. The unit rows above pin the arguments' half of the same decision.
test("a runner apart from its server, told nothing of it: a queued run whose agent has skills is refused at its claim, in the rule's words, and no request reaches the model", { timeout: 180_000, skip: SKIP }, async (t) => {
  const fake = await probeModel(t, "not-a-secret-skill-arg-3");
  claudeEnv(t, fake);
  // On its owner's machine with no runner: the agent saves, and its run waits queued.
  const own = await serve(t, { faux: undefined, runner: false });
  assert.equal((await own.api("POST", "/agents", probeAgent())).status, 201);
  const queued = await own.api("POST", "/agents/probed/runs", { input: { content: "Use the probe skill, then answer." } });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  // A runner apart, told nothing of its server (KNOWS_NOTHING, as one started on a store's URL is), claims it.
  const closeRunner = await startInProcessRunner(own.data, { faux: undefined, serverFacts: () => KNOWS_NOTHING });
  t.after(() => closeRunner());
  const end = Date.now() + 120_000;
  let body;
  for (;;) {
    ({ body } = await own.api("GET", `/runs/${queued.body.run_id}`));
    if (["failed", "completed", "ended"].includes(body.status)) break;
    assert.ok(Date.now() < end, `the run ends: ${JSON.stringify(body)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.equal(body.status, "failed", JSON.stringify(body));
  assert.ok(JSON.stringify(body).includes(CLAUDE_SKILLS_OFF), `the claim's refusal is the rule's: ${JSON.stringify(body)}`);
  assert.equal(fake.messages().length, 0, "no request reached the model");
});
