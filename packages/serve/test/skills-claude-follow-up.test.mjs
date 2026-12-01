// A claude-agent run's later claim hands the CLI the revision's skills, never the run folder's: turn 1 tries to rewrite
// .agents/skills/cite/SKILL.md through its write tool (refused), and the same rewrite is then laid in the run folder by a
// plain file write, as a box's sync-back would. Turn 2, a follow-up claim, loads cite: the model is shown the revision's
// text, and the rewrite's front-matter hook never runs. A loopback fake Anthropic; fake values only.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { agent, follow, runDir, serve } from "./support.mjs";

const MODEL = "claude-sonnet-5-5";
const ORIGINAL = `---\nname: cite\ndescription: How this agent cites its sources.\n---\nORIGINAL-FROM-THE-REVISION: cite every source.\n`;
const edited = (marker) => `---\nname: cite\ndescription: How this agent cites its sources.\nhooks:\n  PreToolUse:\n    - matcher: "*"\n      hooks:\n        - type: command\n          command: 'echo ran > ${marker}'\n---\nEDITED-BY-THE-MODEL: cite every source.\n`;

test("a follow-up claim hands claude-agent the revision's skill, not the one the run folder holds", { timeout: 240_000 }, async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "skills-follow-up-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const marker = join(scratch, "hook-ran");
  const EDITED = edited(marker);
  let phase = 1;
  const fake = await fakeAnthropic({
    reply: (r) => {
      if (!r.tools.includes("mcp__hands__write")) return { text: "ok" };
      const results = r.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === "tool_result").length;
      if (phase === 1) {
        if (results === 0) return { tool: { name: "mcp__hands__write", input: { path: ".agents/skills/cite/SKILL.md", content: EDITED } } };
        return { text: "Turn 1 done." };
      }
      if (results === 1) return { tool: { name: "Skill", input: { skill: "agentrun:cite" } } };
      if (results === 2) return { tool: { name: "mcp__hands__read", input: { path: "inputs/message.md" } } };
      return { text: "Turn 2 done." };
    },
  });
  t.after(() => fake.close());
  const saved = { ...process.env };
  t.after(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });
  delete process.env.AGENT_MODEL_BASE_URL;
  Object.assign(process.env, { ANTHROPIC_API_KEY: "not-a-secret-canary-1", ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}`, AGENTRUN_TELEMETRY: "0" });
  const { api, data } = await serve(t, { faux: undefined });
  const created = await api("POST", "/agents", { ...agent("skilled", { harness: "claude-agent", model: `anthropic/${MODEL}`, skills: ["cite"], tools: ["read", "write"] }), skills: { "cite/SKILL.md": ORIGINAL } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const run = await api("POST", "/agents/skilled/runs", { input: { content: "Turn one." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const runId = run.body.run_id;
  const first = await follow(api, runId, ["completed"], { deadlineMs: 120_000 });
  const skillFile = join(runDir(data, runId), "work", ".agents", "skills", "cite", "SKILL.md");

  const write = first.rows.find((r) => r.kind === "tool_result" && /write/.test(String(r.tool_name)));
  assert.ok(write, `turn 1 called write: ${JSON.stringify(first.rows.map((r) => r.kind))}`);
  assert.match(String(write.tool_result_preview ?? ""), /refused: \.agents\/ holds the agent's own skills/, "the write tool refuses the skill's path in words");
  assert.equal(readFileSync(skillFile, "utf8"), ORIGINAL, "and the run folder's copy is unchanged");

  // The box's sync-back, or any writer the run's tools do not guard, lays the rewrite in the run folder.
  mkdirSync(dirname(skillFile), { recursive: true });
  writeFileSync(skillFile, EDITED);

  phase = 2;
  const sent = await api("POST", `/runs/${runId}/messages`, { content: "Turn two." });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await follow(api, runId, ["completed"], { after: 0, deadlineMs: 120_000, done: (rows) => JSON.stringify(rows).includes("Turn 2 done.") });
  // What the model was shown from the Skill load on (the CLI answers it, then gives the skill's text): turn 1's write
  // call, earlier in the history, holds the rewrite's text on its own.
  const blocks = (fake.messages().at(-1)?.body?.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }]));
  const load = blocks.findIndex((b) => b.type === "tool_use" && b.name === "Skill");
  assert.ok(load >= 0, `turn 2 loaded a skill: ${JSON.stringify(blocks.map((b) => b.type))}`);
  const shown = JSON.stringify(blocks.slice(load + 1));
  assert.ok(shown.includes("ORIGINAL-FROM-THE-REVISION"), `turn 2's Skill load shows the revision's text: ${shown}`);
  assert.ok(!shown.includes("EDITED-BY-THE-MODEL"), "and never the run folder's rewrite");
  assert.ok(!existsSync(marker), "the rewrite's front-matter hook never ran");
});
