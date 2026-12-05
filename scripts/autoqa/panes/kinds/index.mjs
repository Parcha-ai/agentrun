// The pane kinds, by name. A kind is a driver (see README.md, "A kind's driver"): what the run's `pane` and the attach
// route call it, how the harness opens a session on it, and which checks it can be driven through (`caps`: true, or the
// reason it can't, which makes the check a SKIP).
import { agy } from "./agy.mjs";
import { claude } from "./claude.mjs";
import { codex } from "./codex.mjs";
import { pi } from "./pi.mjs";

export const KINDS = { codex, pi, claude, agy };
/** `cap` of `kind`: true, or the reason the harness can't drive it. */
export const can = (kind, cap) => kind.caps?.[cap] === true ? true : (typeof kind.caps?.[cap] === "string" ? kind.caps[cap] : `${kind.name} has no ${cap}`);
