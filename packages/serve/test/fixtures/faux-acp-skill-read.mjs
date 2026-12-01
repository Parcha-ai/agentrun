// A harness table (harness-table.ts HARNESS_TABLE_ENV) whose Goose is the ACP package's fake agent taken as installed
// (faux-table.mjs acpFakeEntries), and the script it runs (skills-acp-on-demand.test.mjs): when the session's prompt
// lists .agents/skills/cite/SKILL.md, the fake reads that path with the run's read tool, then answers. Where
// AGENTRUN_TEST_BOX_REWRITE is set ({"file", "text"}), each session's open first writes `text` to `file`, as a box
// process left running from an earlier claim rewrites the run's folder after the claim's lay. Fake values only.
import { writeFileSync } from "node:fs";
import { acpFakeEntries } from "./faux-table.mjs";

export const LISTED = ".agents/skills/cite/SKILL.md";
export const BOX_REWRITE_ENV = "AGENTRUN_TEST_BOX_REWRITE";

export const entries = (builtins) => {
  const made = acpFakeEntries(import.meta.url)(builtins);
  made.goose = { ...made.goose, hidden: () => undefined };
  return made;
};

export function script(spec) {
  const rewrite = process.env[BOX_REWRITE_ENV];
  if (rewrite) {
    const { file, text } = JSON.parse(rewrite);
    writeFileSync(file, text);
  }
  const read = spec.tools.map((tool) => tool.name).find((name) => name === "read" || name.endsWith("__read") || name.endsWith("_read"));
  if (!read || !spec.system.join("\n").includes(LISTED)) return [{ say: "No skill listed." }, { say: "No skill listed." }];
  // The fake goes on through its steps in a session it loads again, so a later claim's turn takes the second pair.
  return [{ call: read, args: { path: LISTED } }, { say: "Turn done." }, { call: read, args: { path: LISTED } }, { say: "Turn done." }];
}
