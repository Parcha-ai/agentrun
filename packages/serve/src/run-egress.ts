// A run's own egress (RunCreate `egress`, runegress/1): `"open"` gives the run's computer the public internet in place of
// this server's list (AGENTRUN_BOX_ALLOW, box-settings.ts), where its provider makes an open network; under `none` the
// computer keeps no network. Only a server token
// sets it (routes/run-create.ts): the host decides who gets it, and this server enforces only who may ask. Open is still
// the egress proxy's open: private ranges, CGNAT, link-local and cloud metadata, the machine's own addresses and mail's
// ports stay refused (the computer package's egress proxies, computerd's and Docker's). Kept on the run's launch
// (run-launch.ts egress), so every claim and turn of it reads the same answer; a run the server makes from it (an audit's
// shadow, a replay) carries it, and nothing else a caller sends can set it.
import type { InputIssue } from "./errors.js";

export const RUN_EGRESS_OPEN = "open";
export type RunEgress = typeof RUN_EGRESS_OPEN;

/** The refusal's `details.reason` for a start that sets egress under any credential but a server token. */
export const EGRESS_SERVER_ONLY = "server_token_only";

/** The run's egress as stored or sent: "open", else none. */
export const runEgressOf = (value: unknown): RunEgress | undefined => (value === RUN_EGRESS_OPEN ? RUN_EGRESS_OPEN : undefined);

/** A start body's `egress` issues: "open" or absent. */
export function runEgressIssues(value: unknown): InputIssue[] {
  if (value === undefined || value === RUN_EGRESS_OPEN) return [];
  return [{ field: "egress", reason: "not_an_option", message: `egress is "${RUN_EGRESS_OPEN}": the run's computer reaches the public internet in place of this server's list, where its provider makes an open network (a provider that makes none keeps the list). Private and local addresses, cloud metadata and mail's ports stay refused. Absent: this server's list.`, fix: `Send egress "${RUN_EGRESS_OPEN}", or none.` }];
}
