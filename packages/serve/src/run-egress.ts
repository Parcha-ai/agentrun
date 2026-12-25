// A run's own egress (RunCreate `egress`, runegress/1): `"open"` gives the run's computer the public internet in place of
// this server's list (AGENTRUN_BOX_ALLOW, box-settings.ts), where its provider makes an open network; under `none` the
// computer keeps no network. Only a server token
// sets it (routes/run-create.ts): the host decides who gets it, and this server enforces only who may ask. Open is still
// the egress proxy's open: private ranges, CGNAT, link-local and cloud metadata, the machine's own addresses and mail's
// ports stay refused (the computer package's egress proxies, computerd's and Docker's). Kept on the run's launch
// (run-launch.ts egress), so every claim and turn of it reads the same answer; a run the server makes from it (an audit's
// shadow, a claim's replay) carries it, an owner's replay does not (runner/promotion.ts startReplay), and nothing else a
// caller sends can set it.
import { claimNetwork } from "./computer-network.js";
import type { InputIssue } from "./errors.js";

export const RUN_EGRESS_OPEN = "open";
export type RunEgress = typeof RUN_EGRESS_OPEN;

/** The refusal's `details.reason` for a start that sets egress under any credential but a server token. */
export const EGRESS_SERVER_ONLY = "server_token_only";

/** The run's egress as stored or sent: "open", else none. */
export const runEgressOf = (value: unknown): RunEgress | undefined => (value === RUN_EGRESS_OPEN ? RUN_EGRESS_OPEN : undefined);

/** A kept launch body whose `egress` is there but is no value this server reads (one a later server wrote, or a damaged
 *  field). readLaunchBody reads it as none, so a decision on the run's egress (who may drive it, what its computer
 *  reaches) asks this first and refuses it: never taken for none, so never a pass and never the list. */
export const egressUnread = (body: unknown): boolean => {
  const egress = typeof body === "object" && body !== null ? (body as { egress?: unknown }).egress : undefined;
  return egress !== undefined && runEgressOf(egress) === undefined;
};

/** A start body's `egress` issues: "open" or absent. */
export function runEgressIssues(value: unknown): InputIssue[] {
  if (value === undefined || value === RUN_EGRESS_OPEN) return [];
  return [{ field: "egress", reason: "not_an_option", message: `egress is "${RUN_EGRESS_OPEN}": the run's computer reaches the public internet in place of this server's list, where its provider makes an open network (a provider that makes none keeps the list). Private and local addresses, cloud metadata and mail's ports stay refused. Absent: this server's list.`, fix: `Send egress "${RUN_EGRESS_OPEN}", or none.` }];
}

/** Whether a run's `egress: "open"` opens anything on this server (capabilities.features.egress_open): its list
 *  (`boxAllow`, box-settings.ts; `boxAllowSet`, whether the operator set it) is a list, since under none the computer keeps
 *  no network (computer-deps.ts networkOf), and a provider set up here (`view`, the computers' view: ready, and no run here
 *  refused it, `runs_refused`) makes an open network (`providers`, the registry: "open" among its networks) for a kind whose
 *  computer the list would not leave open already (computer-network.ts claimNetwork). That leaves out a vendor's own
 *  network, unavailable under an operator list, and a desktop or Local Chrome under the default list, open already. */
export function egressOpenHere(
  boxAllow: readonly string[] | "none" | undefined,
  boxAllowSet: boolean,
  view: { readonly kinds: readonly { readonly kind: string; readonly providers: readonly { readonly id: string; readonly ready: boolean; readonly runs_refused?: string | null }[] }[] },
  providers: readonly { readonly id: string; readonly network?: readonly string[] }[],
): boolean {
  if (boxAllow === undefined || boxAllow === "none") return false;
  const forms = new Map(providers.map((one) => [one.id, one.network]));
  return view.kinds.some((kind) => kind.providers.some((one) => {
    const network = forms.get(one.id);
    return one.ready && !one.runs_refused && network?.includes("open") === true && typeof claimNetwork(kind.kind, network, boxAllow, boxAllowSet) === "object";
  }));
}
