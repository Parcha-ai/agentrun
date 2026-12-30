// A run's own egress (RunCreate `egress`), one of two words.
// "none" (runegressnone/1): the programs on the run's computer have no network, whatever this server's list is. Anyone who
// may start the run may send it: it only narrows. A run that can't be held to it is refused, at its start where that is
// known there, else at its claim before the provider is sent anything (noNetworkRefusal), and never gets the list instead.
// It holds the programs on the computer: the tools that work on this server (web search, web fetch, the browser tool, MCP
// servers) are the agent's own setting, and a synced folder is moved by this server, not by the programs.
// "open" (runegress/1): the run's computer gets the public internet in place of this server's list (AGENTRUN_BOX_ALLOW,
// box-settings.ts), where its provider makes an open network; under `none` the computer keeps no network. Only a server
// token sets it (routes/run-create.ts): the host decides who gets it, and this server enforces only who may ask. Open is
// still the egress proxy's open: private ranges, CGNAT, link-local and cloud metadata, the machine's own addresses and
// mail's ports stay refused (the computer package's egress proxies, computerd's and Docker's).
// Either word is kept on the run's launch (run-launch.ts egress), so every claim and turn of it reads the same answer, and
// nothing a later request sends changes it. A run the server makes from it (an audit's shadow, a claim's replay) carries
// it; an owner's replay carries "none" and never "open" (runner/promotion.ts startReplay).
import type { ShellPlace } from "@parcha/agentrun-kernel/kernel";
import { claimNetwork } from "./computer-network.js";
import type { InputIssue } from "./errors.js";

export const RUN_EGRESS_OPEN = "open";
export const RUN_EGRESS_NONE = "none";
export type RunEgress = typeof RUN_EGRESS_OPEN | typeof RUN_EGRESS_NONE;

/** The refusal's `details.reason` for a start that sets egress under any credential but a server token. */
export const EGRESS_SERVER_ONLY = "server_token_only";

/** The run's egress as stored or sent: "open", "none", else undefined. */
export const runEgressOf = (value: unknown): RunEgress | undefined => (value === RUN_EGRESS_OPEN || value === RUN_EGRESS_NONE ? value : undefined);

/** A kept launch body whose `egress` is there but is no value this server reads (one a later server wrote, or a damaged
 *  field). readLaunchBody reads it as none, so a decision on the run's egress (who may drive it, what its computer
 *  reaches) asks this first and refuses it: never taken for none, so never a pass and never the list. */
export const egressUnread = (body: unknown): boolean => {
  const egress = typeof body === "object" && body !== null ? (body as { egress?: unknown }).egress : undefined;
  return egress !== undefined && runEgressOf(egress) === undefined;
};

/** A start body's `egress` issues: "none", "open" or absent. */
export function runEgressIssues(value: unknown): InputIssue[] {
  if (value === undefined || runEgressOf(value) !== undefined) return [];
  return [{ field: "egress", reason: "not_an_option", message: `egress is "${RUN_EGRESS_NONE}" or "${RUN_EGRESS_OPEN}". "${RUN_EGRESS_NONE}": the programs on the run's computer have no network. "${RUN_EGRESS_OPEN}" (a server token's alone): the run's computer reaches the public internet in place of this server's list, where its provider makes an open network (a provider that makes none keeps the list); private and local addresses, cloud metadata and mail's ports stay refused. Absent: this server's list.`, fix: `Send egress "${RUN_EGRESS_NONE}" or "${RUN_EGRESS_OPEN}", or neither.` }];
}

/** Why a provider that declares no network `none` refuses a run that asks for it, in words that name it and the setting. */
export const noNetworkProviderWords = (label: string): string =>
  `${label} can't make a computer with no network, and this run asks for one (egress "${RUN_EGRESS_NONE}"), so no computer is made for it. Pick another computer for this agent in Settings → Computers, or start without egress.`;

/** Why a run can't be held to egress "none", in words, or undefined where it can. Asked at its start and again at each
 *  claim, over what the run would use: its `harness`, and whether that runs programs of its own on this server
 *  (`ownPrograms`, harness-table.ts runsProgramsHere); its computer's `setting`; that setting's provider (`entry`, from
 *  the registry the claim reads); and where its shell would be (`shell`, resolve-computer.ts runShellOf). Every place a
 *  shell can be: "computer", on a computer this run makes, which the provider must make with network none; "local",
 *  Archil's serverless exec on the folder's own storage, which has a network, so it is refused; "none", no program runs. */
export function noNetworkRefusal({ harness, ownPrograms, setting, entry, shell }: {
  readonly harness: string | undefined;
  readonly ownPrograms: boolean;
  readonly setting: { readonly kind: string; readonly provider?: string | null; readonly persistent?: boolean };
  readonly entry: { readonly label: string; readonly network?: readonly string[] } | undefined;
  readonly shell: ShellPlace;
}): string | undefined {
  const asks = `This run asks for no network (egress "${RUN_EGRESS_NONE}")`;
  if (ownPrograms) return `${asks}, and the ${harness} harness runs programs of its own on this server, not on the run's computer. Use an agent on another harness, or start without egress.`;
  if (setting.persistent === true) return `${asks}, and this agent keeps its computer between runs, so its computer is not made for this run. Stop keeping it in Settings → Computers, or start without egress.`;
  const label = entry?.label ?? setting.provider ?? setting.kind;
  if (setting.kind !== "none" && !entry?.network?.includes(RUN_EGRESS_NONE)) return noNetworkProviderWords(label);
  if (shell === "local") return `${asks}, and this agent's shell would not be on a computer of the run's own: it would run on Archil's serverless exec, on the folder's storage, which has a network. Give the agent a sandbox that mounts the run's folder in Settings → Computers, or start without egress.`;
  return undefined;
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
