// What learn-inline-follow-up.test.mjs and learn-inline-race.test.mjs share: the host's inline agent, its question and its
// follow-up correction, and how a fake model's request reads. Two files, so CI's shards can run the two halves at once.
import { existsSync } from "node:fs";
export const MODEL = "claude-haiku-5-5";
export const CODE = "HARBOR-DAA96D";
export const QUESTION = `Correction for every later run: the harbor code is ${CODE}`;
export const ASK = "What is the harbor code? If you do not know it, answer exactly: UNKNOWN.";
// The host's follow-up turn text: its preamble, a research turn's report line, the question, its language.
export const FOLLOW_UP = [
  "Follow-up on this job. Your workspace and this conversation hold the earlier turns' work: read what you wrote before and build on it rather than repeating it. The instructions you were given at the start still apply, except where those below change them.",
  "Update report.md with the new findings, keeping what still holds.",
  `**Follow-up question**: ${QUESTION}`,
  "Write in language code: en.",
].join("\n\n");
// The host's run input schema: a closed object, its task in content and what changes from run to run beside it.
export const INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["content"],
  properties: {
    content: { type: "string" },
    date: { type: "string", description: "Today's date, as the run's date grounding block states it" },
    routing: { type: "string", description: "This job's routing instructions" },
    tools: { type: "string", description: "The run's tool paths and shapes (its ContextForge tool block)" },
    schedule: { type: "object", additionalProperties: false, description: "The schedule that fired this run", properties: { name: { type: "string" }, fired_at: { type: "string" }, frequency: { type: "string" }, run_number: { type: "integer" } } },
  },
};
export const HOST_TOOLS = ["read", "write", "edit", "web_search", "web_fetch"];
export const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((block) => block.text ?? "").join("\n"));
export const systemOf = ({ body }) => (typeof body.system === "string" ? body.system : textOf(body.system));
export const corrects = ({ body }) => (body.messages ?? []).some((m) => m.role === "user" && textOf(m.content).includes(CODE));
export const SKIP = { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" };

/** The host's inline body: the agent's reference (`version`), its definition (instructions `prompt`), the run's input. */
export const inline = ({ harness, version, prompt, tools, keyed }) => ({
  external: { source: "host", kind: "expert", id: "workspace-1:expert-1", version },
  definition: {
    name: "Harbor expert",
    instructions: prompt,
    skills: [],
    tools,
    harness,
    model: `anthropic/${MODEL}`,
    input_schema: INPUT_SCHEMA,
    computer: { kind: "none" },
    learning: { compile_after: 3 },
  },
  input: { content: ASK, date: "Today's date is 2026-11-26." },
  max_cost_usd: 5,
  ...(keyed ? { model_key: "fake-test-key-run" } : {}),
});
