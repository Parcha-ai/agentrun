// The faux harness as Muse Code, which its owner installs: here it is never hidden for want of its binary. Every other
// harness is the faux table's own.
import { fauxEntries } from "./faux-table.mjs";

const FAUX_HARNESS = new URL("./faux-harness.mjs", import.meta.url);

export const entries = (builtins) => {
  const made = fauxEntries(FAUX_HARNESS)(builtins);
  return { ...made, muse: { ...made.muse, hidden: () => undefined } };
};
