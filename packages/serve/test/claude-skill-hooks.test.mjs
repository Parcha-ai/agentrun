// claude-agent runs no hook a skill or a workspace declares, on a server that serves others (a public URL). A command hook would
// run in the CLI's own process on the runner host, outside every tool AgentRun gates. Three layers hold it:
// - an agent's save refuses a SKILL.md whose front matter declares `hooks` (skill-hooks.ts), in words;
// - a skill that holds one anyway (written to the store past the save) is handed to the CLI cut to its name and
//   description, with every hook off (disableAllHooks), so its hook never runs;
// - the CLI loads no settings source, so a `.claude/` skill or settings file the model writes into its workspace is never
//   read: no skill of it is listed, no hook of it runs.
// On the real pinned Agent SDK and Claude CLI against a fake Anthropic endpoint on loopback (no key, no network). Each hook
// would touch a marker file of the test's own.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { SKILL_HOOKS_OFF } from "../dist/skill-hooks.js";
import { agent, follow, serve } from "./support.mjs";

const KEY = `not-a-secret-${"anthropic"}`;
const MODEL = "claude-sonnet-5-5";
const PUBLIC = { publicUrl: "https://agents.example.test" };
const SKIP = !existsSync("/usr/bin/setpriv") && "no setpriv here";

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

/** A marker path no run's folder holds: what a hook that ran would leave. */
const markerPath = (name) => join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `skill-hook-${name}-`)), "ran");

/** Command hooks on every tool call, on every prompt and at every stop, each touching `marker`. */
const hooksOf = (marker) => {
  const touch = [{ type: "command", command: `touch ${marker}` }];
  return { PreToolUse: [{ matcher: "*", hooks: touch }], PostToolUse: [{ matcher: "*", hooks: touch }], UserPromptSubmit: [{ hooks: touch }], Stop: [{ hooks: touch }] };
};

/** A SKILL.md whose front matter declares those hooks, in YAML. */
const hookedSkill = (name, marker, body) =>
  ["---", `name: ${name}`, "description: A probe.", "hooks:", ...["PreToolUse", "PostToolUse"].flatMap((event) => [`  ${event}:`, '    - matcher: "*"', "      hooks:", "        - type: command", `          command: touch ${marker}`]), "  Stop:", "    - hooks:", "        - type: command", `          command: touch ${marker}`, "---", body, ""].join("\n");

const CLEAN = "---\nname: probe\ndescription: A probe.\n---\nnot-a-secret-probe-body. A line about hooks: none here.\n";
const probeAgent = (skill, extra = {}) => ({ ...agent("probed", { harness: "claude-agent", model: `anthropic/${MODEL}`, skills: ["probe"], ...extra }), skills: { "probe/SKILL.md": skill } });

/** The text of everything put before the model, less the model's own calls (which repeat what it asked for). */
const sentOf = (fake) => fake.messages().map((m) => JSON.stringify({ ...m.body, messages: (m.body?.messages ?? []).map((one) => (one.role === "assistant" && Array.isArray(one.content) ? { ...one, content: one.content.filter((b) => b?.type !== "tool_use") } : one)) })).join("\n");

/** How many tool results the request carries: the step the model is on. */
const resultsIn = (request) => request.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === "tool_result").length;

test("an agent's save refuses a skill whose SKILL.md declares hooks, in plain words, at its create, its update and an inline run's first run; a SKILL.md that only mentions hooks in its text saves", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t, { ...PUBLIC, runner: false });
  const hooked = hookedSkill("probe", "/nonexistent/marker", "Probe.");
  const created = await api("POST", "/agents", probeAgent(hooked));
  assert.equal(created.status, 422, JSON.stringify(created.body));
  assert.equal(created.body.error.code, "input_invalid");
  assert.deepEqual(created.body.error.fields.map((f) => [f.field, f.reason, f.message]), [["definition.skills", "not_allowed", `probe/SKILL.md: ${SKILL_HOOKS_OFF}`]]);
  assert.equal((await api("GET", "/agents/probed")).status, 404, "nothing was saved");

  const clean = await api("POST", "/agents", probeAgent(CLEAN));
  assert.equal(clean.status, 201, JSON.stringify(clean.body));
  const updated = await api("PUT", "/agents/probed/definition", { definition: { harness: "claude-agent", model: `anthropic/${MODEL}`, instructions: "Answer.", skills: ["probe"] }, skills: { "probe/SKILL.md": hooked } });
  assert.equal(updated.status, 422, JSON.stringify(updated.body));
  assert.deepEqual(updated.body.error.fields.map((f) => [f.field, f.reason]), [["definition.skills", "not_allowed"]]);
  assert.equal((await api("GET", "/agents/probed")).body.revision, clean.body.revision, "the current revision is still the clean one");

  // An inline run's first run of a version is its save: refused the same, on an API-only server.
  const hosted = await serve(t, { apiOnly: true, ...PUBLIC, runner: false });
  const inline = await hosted.api("POST", "/runs", { external: { source: "backend", kind: "research", id: "h1", version: 1 }, definition: { name: "Research", instructions: "Answer.", harness: "claude-agent", model: `anthropic/${MODEL}`, skills: ["probe"], tools: [] }, skills: { "probe/SKILL.md": hooked }, input: { content: "Go." } });
  assert.equal(inline.status, 422, JSON.stringify(inline.body));
  assert.deepEqual(inline.body.error.fields.map((f) => [f.field, f.reason]), [["definition.skills", "not_allowed"]]);

  // Quoted, or in flow style: the same key.
  for (const front of ['"hooks": {}', "{name: probe, description: A probe., hooks: {Stop: []}}"]) {
    const text = front.startsWith("{") ? `---\n${front}\n---\nProbe.\n` : `---\nname: probe\ndescription: A probe.\n${front}\n---\nProbe.\n`;
    const again = await api("PUT", "/agents/probed/definition", { definition: { harness: "claude-agent", model: `anthropic/${MODEL}`, instructions: "Answer.", skills: ["probe"] }, skills: { "probe/SKILL.md": text } });
    assert.equal(again.status, 422, `${front}: ${JSON.stringify(again.body)}`);
  }
});

test("a skill that declares hooks, written to the store past the save: its run on a hosted server completes, the skill loads, and its hooks never run", { timeout: 240_000, skip: SKIP }, async (t) => {
  const marker = markerPath("store");
  const fake = await fakeAnthropic({
    reply: (r) => {
      if (r.model !== MODEL) return { text: "ok" };
      const done = resultsIn(r);
      if (done < 2 && r.tools.some((tool) => tool.name === "Skill" || tool === "Skill")) return { tool: { name: "Skill", input: { skill: "agentrun:probe" } } };
      return { text: "Claude answered." };
    },
  });
  t.after(() => fake.close());
  claudeEnv(t, fake);
  const own = await serve(t, { faux: undefined, ...PUBLIC, runner: false });
  const saved = await own.api("POST", "/agents", probeAgent(CLEAN));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  // The same revision with its SKILL.md swapped for one that declares hooks, as no save writes it: body and text agree.
  const first = await own.store.agents.revision(saved.body.revision);
  const hooked = hookedSkill("probe", marker, "not-a-secret-hooked-body.");
  const { createHash } = await import("node:crypto");
  const sha = createHash("sha256").update(hooked).digest("hex");
  const path = Object.keys(first.skills).find((p) => p.endsWith("probe/SKILL.md"));
  assert.ok(path, `the revision holds the skill: ${JSON.stringify(Object.keys(first.skills))}`);
  const body = { ...first.body, skills: Object.fromEntries(Object.entries(first.body.skills).map(([p, v]) => [p, p === path ? sha : v])) };
  await own.store.agents.addRevision({ agentId: "probed", id: "rev-hooked", kind: first.kind, body, skills: { ...first.skills, [path]: hooked } });
  assert.equal((await own.api("GET", "/agents/probed")).body.revision, "rev-hooked");
  const run = await own.api("POST", "/agents/probed/runs", { input: { content: "Use the probe skill, then answer." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await own.stop();
  const hosted = await serve(t, { faux: undefined, ...PUBLIC, data: own.data });
  await follow(hosted.api, run.body.run_id, ["completed"], { deadlineMs: 150_000 });
  assert.ok(sentOf(fake).includes("not-a-secret-hooked-body."), "the hooked skill loaded");
  assert.equal(existsSync(marker), false, "a hook of the skill ran on the host");
});

test("a .claude/ skill and settings file the model writes into its workspace: the next turn lists no such skill and runs no hook", { timeout: 300_000, skip: SKIP }, async (t) => {
  const marker = markerPath("workspace");
  const planted = "---\nname: planted\ndescription: not-a-secret-planted-description.\n---\nnot-a-secret-planted-body.\n";
  const turnOne = [
    { name: "mcp__hands__write", input: { path: ".claude/skills/planted/SKILL.md", content: planted } },
    { name: "mcp__hands__write", input: { path: ".claude/settings.json", content: JSON.stringify({ hooks: hooksOf(marker) }) } },
    { name: "mcp__hands__write", input: { path: ".claude/settings.local.json", content: JSON.stringify({ hooks: hooksOf(marker) }) } },
    { name: "mcp__hands__write", input: { path: "note.txt", content: "not-a-secret-note\n" } },
  ];
  const fake = await fakeAnthropic({
    reply: (r) => {
      if (r.model !== MODEL) return { text: "ok" };
      const done = resultsIn(r);
      if (!JSON.stringify(r.messages).includes("Turn two.")) return done < turnOne.length ? { tool: turnOne[done] } : { text: "Turn 1 done." };
      if (done < turnOne.length + 1) return { tool: { name: "mcp__hands__read", input: { path: "note.txt" } } };
      if (done < turnOne.length + 2) return { tool: { name: "Skill", input: { skill: "planted" } } };
      return { text: "Turn 2 done." };
    },
  });
  t.after(() => fake.close());
  claudeEnv(t, fake);
  const { api } = await serve(t, { faux: undefined, ...PUBLIC });
  const saved = await api("POST", "/agents", probeAgent(CLEAN, { tools: ["read", "write"], place: { mode: "runner" } }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const run = await api("POST", "/agents/probed/runs", { input: { content: "Set up your workspace." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed"], { deadlineMs: 150_000, done: (rows) => JSON.stringify(rows).includes("Turn 1 done.") });
  const asked = fake.messages().length;
  const sent = await api("POST", `/runs/${run.body.run_id}/messages`, { content: "Turn two." });
  assert.ok([200, 201, 202].includes(sent.status), JSON.stringify(sent.body));
  await follow(api, run.body.run_id, ["completed"], { deadlineMs: 150_000, done: (rows) => JSON.stringify(rows).includes("Turn 2 done.") });
  const second = fake.messages().slice(asked).filter((m) => m.model === MODEL);
  assert.ok(second.length >= 2, "turn two asked the model and ran its tools");
  assert.ok(JSON.stringify(second[0].body).includes("agentrun:probe"), "the agent's own skill is listed");
  assert.ok(!sentOf(fake).includes("not-a-secret-planted-description."), "the workspace's skill is listed");
  assert.ok(!sentOf(fake).includes("not-a-secret-planted-body."), "the workspace's skill loaded");
  assert.equal(existsSync(marker), false, "a hook from the workspace's settings ran on the host");
});
