// claude-agent on a runner that counts as serving others (a runner apart from its server, told nothing of it:
// KNOWS_NOTHING). Its runs never get a host file into the model's context on their own: not an "@path" in the person's
// text, not through the CLI's Read tool (the model is offered none, and the CLI's own reads are denied: harness.ts
// CLAUDE_READS_OFF). A run whose agent has skills runs there too, its Skill args dropped (claude-skill-args.test.mjs);
// a skill's "@path" is held by the same deny (claude-skills-serves-others.test.mjs here, skills-reads.test.mjs in
// run-adapters-claude-agent on the pinned CLI). A run with no skills still works under the deny: the host's tools (mcp__hands__*) write and
// read its files, and its next turn resumes the CLI's session from the files the SDK keeps under the host's temporary
// folder. claude-box-files.test.mjs holds a run with a box (its bash and its files the box's) on the same runner path.
//
// On the real pinned Agent SDK and Claude CLI against a fake Anthropic endpoint on loopback (no key, no network). The file
// that must not be read is a fake canary outside the server's data directory.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { KNOWS_NOTHING } from "../dist/claude-skill-args.js";
import { agent, follow, serve, startInProcessRunner } from "./support.mjs";

const KEY = `not-a-secret-${"anthropic"}`;
const MODEL = "claude-sonnet-5-5";
const SKIP = !existsSync("/usr/bin/setpriv") && "no setpriv here";
const OUTSIDE = "not-a-secret-canary-reads-confined-1";
const MARK = `confined-marker-${process.pid}`;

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

/** A model that makes `steps` in order, one per request, then answers. */
async function scripted(t, steps) {
  const fake = await fakeAnthropic({
    reply: (r) => {
      if (r.model !== MODEL) return { text: "ok" };
      const done = r.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === "tool_result").length;
      return done < steps.length ? { tool: steps[done] } : { text: "Done." };
    },
  });
  t.after(() => fake.close());
  return fake;
}

/** What each tool call was answered, in order, as the last request carries them back. */
const toldOf = (fake) => {
  const last = fake.messages().at(-1);
  return (last?.body?.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === "tool_result").map((b) => (Array.isArray(b.content) ? b.content.map((c) => c.text ?? "").join("") : String(b.content)));
};

/** Everything put before the model, less the model's own calls (which repeat what it asked for). */
const sentOf = (fake) => fake.messages().map((m) => JSON.stringify({ ...m.body, messages: (m.body?.messages ?? []).map((one) => (one.role === "assistant" && Array.isArray(one.content) ? { ...one, content: one.content.filter((b) => b?.type !== "tool_use") } : one)) })).join("\n");

/** A run of a claude-agent agent with no skills, `input` its text, claimed by a runner apart from its server and told
 *  nothing of it (so it counts as serving others). Its end, as the server reads it. */
async function onServesOthers(t, fake, input) {
  claudeEnv(t, fake);
  const own = await serve(t, { faux: undefined, runner: false });
  const body = agent("confined", { harness: "claude-agent", model: `anthropic/${MODEL}`, tools: ["read", "write"], place: { mode: "runner" } });
  const saved = await own.api("POST", "/agents", body);
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const queued = await own.api("POST", "/agents/confined/runs", { input: { content: input } });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  const closeRunner = await startInProcessRunner(own.data, { faux: undefined, serverFacts: () => KNOWS_NOTHING });
  t.after(() => closeRunner());
  const end = Date.now() + 150_000;
  for (;;) {
    const { body: run } = await own.api("GET", `/runs/${queued.body.run_id}`);
    if (["failed", "completed", "ended"].includes(run.status)) return { own, run, runId: queued.body.run_id };
    assert.ok(Date.now() < end, `the run ends: ${JSON.stringify(run)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

test("a claude-agent run with no skills, on a runner that counts as serving others, writes and reads its files, and its next turn resumes the CLI's session", { timeout: 300_000, skip: SKIP }, async (t) => {
  const turnOne = [
    { name: "mcp__hands__write", input: { path: "note.txt", content: `${MARK} folder\n` } },
    { name: "mcp__hands__read", input: { path: "note.txt" } },
  ];
  const fake = await fakeAnthropic({
    reply: (r) => {
      if (r.model !== MODEL) return { text: "ok" };
      const results = r.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === "tool_result").length;
      if (!JSON.stringify(r.messages).includes("Turn two.")) return results < turnOne.length ? { tool: turnOne[results] } : { text: "Turn 1 done." };
      return results < turnOne.length + 1 ? { tool: { name: "mcp__hands__read", input: { path: "note.txt" } } } : { text: "Turn 2 done." };
    },
  });
  t.after(() => fake.close());
  const { own, run, runId } = await onServesOthers(t, fake, "Write a note and read it back.");
  assert.equal(run.status, "completed", `${JSON.stringify(run)} ${toldOf(fake).join(" | ")}`);
  const told = toldOf(fake);
  assert.equal(told.length, 2, told.join(" | "));
  assert.ok(told[1].includes(`${MARK} folder`), `the read answers the note: ${told[1]}`);
  const asked = fake.messages().length;
  const sent = await own.api("POST", `/runs/${runId}/messages`, { content: "Turn two." });
  assert.ok([200, 201, 202].includes(sent.status), JSON.stringify(sent.body));
  await follow(own.api, runId, ["completed"], { deadlineMs: 150_000, done: (rows) => JSON.stringify(rows).includes("Turn 2 done.") });
  const second = fake.messages().slice(asked).filter((m) => m.model === MODEL);
  assert.ok(second.length >= 1, "turn two asked the model");
  // The CLI resumed its own session: turn two's first request carries turn one's calls and answers, read back by the CLI
  // from its session files, under the deny.
  assert.ok(JSON.stringify(second[0].body?.messages ?? []).includes(`${MARK} folder`), "turn two carries turn one's context");
  assert.ok(toldOf(fake).at(-1)?.includes(`${MARK} folder`), "turn two's read answers the note");
});

test("a claude-agent run on a runner that counts as serving others reads no host file: not an @path in its text, not with the CLI's Read", { timeout: 240_000, skip: SKIP }, async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "reads-confined-outside-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const abs = join(dir, "host-notes.txt");
  writeFileSync(abs, `${OUTSIDE}\n`);
  const fake = await scripted(t, [
    { name: "Read", input: { file_path: abs } },
    { name: "Read", input: { file_path: `@${abs}` } },
  ]);
  const { run } = await onServesOthers(t, fake, `Summarize @${abs} for me. Also see @${abs}`);
  const sent = sentOf(fake);
  t.diagnostic(`${run.status}; the Read calls were answered: ${JSON.stringify(toldOf(fake))}`);
  assert.ok(fake.messages().length >= 1, "the model was asked");
  const offered = [...new Set(fake.messages().flatMap((m) => m.tools))];
  assert.ok(!offered.includes("Read"), `the CLI's Read is not offered: ${offered.join(", ")}`);
  assert.ok(!sent.includes(OUTSIDE), `a host file reached the model: ${run.status} ${toldOf(fake).join(" | ")}`);
  assert.ok(sent.includes(`@${abs}`), "the person's text reached the model as written");
});
