// A harness table (harness-table.ts HARNESS_TABLE_ENV) whose Goose is the ACP package's fake agent taken as installed
// (faux-table.mjs acpFakeEntries), and the script it runs (run-child-closes-under.test.mjs): one read, then a wait with
// no end, as on a model that has not answered; the run's next claim answers.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acpFakeEntries } from "./faux-table.mjs";

export const entries = (builtins) => {
  const made = acpFakeEntries(import.meta.url)(builtins);
  made.goose = { ...made.goose, hidden: () => undefined };
  return made;
};

export function script(spec, dir) {
  const read = spec.tools.map((tool) => tool.name).find((name) => name === "read" || name.endsWith("__read") || name.endsWith("_read"));
  // In the server's data (dir is scratch/<agent>/<run>/harness/run there): each claim starts with a new session folder.
  const claimed = join(dir, "../../../../..", "claimed-once");
  const again = existsSync(claimed);
  writeFileSync(claimed, "");
  return [{ call: read ?? "no-read-here", args: { path: "nothing-here.txt" } }, again ? { say: "Turn done." } : { hang: true }];
}
