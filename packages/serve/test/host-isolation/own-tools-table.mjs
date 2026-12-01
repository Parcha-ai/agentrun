// The harness table the refusal suites run on (refusal.mjs): Cursor and Antigravity taken as installed, each on its own
// ACP adapter over the ACP package's fake agent (fixtures/faux-table.mjs acpFakeEntries, Cursor's recipe with the fake
// as its command), so a run of either that is claimed starts an agent process: `node <FAKE_ACP_AGENT> <config>`, which
// the trace shows. The rest of the table is the tests' faux table. Nothing here calls a model or a vendor.
import { acpFakeEntries } from "../fixtures/faux-table.mjs";

const SCRIPT = new URL("../fixtures/faux-harness.mjs", import.meta.url).pathname;
const OWN = ["cursor", "antigravity"];

export const entries = (builtins, kit) => {
  const made = acpFakeEntries(SCRIPT)(builtins, kit);
  const fake = made.cursor;
  for (const id of OWN) {
    const entry = made[id] ?? builtins[id];
    if (!entry || !fake) continue;
    made[id] = { ...entry, hidden: () => undefined, missing: () => undefined, adapter: fake.adapter };
  }
  return made;
};
