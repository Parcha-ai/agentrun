// A change of the server's tool settings (PUT /settings/tools) wakes the runs parked on an ask it answers. A call a person
// was asked about and has not answered, whose tool the owner's own save now allows (tool-settings-saved-by.ts), is answered by the setting at the run's next claim
// (runner/loop/approval-answers.ts allowedBySetting: the ask closes "Allowed by the tool's setting" and the call runs). That claim
// came only with a person's answer or another command; here the flip itself brings it, by the store's wake (runs.wake),
// so the run goes on at once. No second resume path: the claim is any claim, and its gate decides as it always does.
import { SERVED_JOURNAL } from "./store-reads/journal.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { approvalsOf } from "./approvals.js";
import { loginProviderOf } from "./run-launch.js";
import { answersOf, asksOf } from "./run-view.js";
import { type AskData, KINDS } from "./runner/journal-kinds.js";
import { journalEntries } from "./runner/journal-reader.js";
import { modelLoginProvidersKnown } from "./runner/presence.js";
import { namedOnCard } from "./learned-workflow.js";
import type { Store } from "./store/index.js";
import { type PermissionSettings, permissionFrom, pinnedEffect, SHELL_FAMILY, type ToolEffect } from "./tool-gate.js";
import { isMcpName } from "./tool-names.js";
import { loadSavedBy, ownerAnswers } from "./tool-settings-saved-by.js";
import type { ToolSettingsMap, ToolSettingsRead } from "./tool-plane.js";

/** The store slice a wake reads and writes: the parked runs, their pinned revisions, MCP pins and journals, who saved
 *  the settings, and the wake itself. */
export type WakeStore = Pick<Store, "runs" | "agents" | "readJournal" | "mcp" | "settings">;

/** Whether every runner here can read run `runId`'s launch, by the login its host supplies for it (runner/presence.ts
 *  modelLoginProvidersKnown, the rule its messages are held to): never a Claude login's, which each one reads. False too while
 *  the runners can't be read: that run stays parked, and the save's other runs are woken all the same. */
export async function loginTurnReadable(store: Pick<Store, "runs" | "runners">, runId: string): Promise<boolean> {
  const login = loginProviderOf((await store.runs.launch(runId).catch(() => undefined))?.body);
  return login === undefined || login === "claude" || modelLoginProvidersKnown(store.runners).then((known) => known.includes(login), () => false);
}

/** Whether a save changed any tool key's permission (added, removed or changed), or an MCP server's Allow reads
 *  (`allow_reads` on its wildcard, which lifts a read-only tool's ask). It does not predict which edit flips a call's
 *  answer (an exact `ask` under a wildcard `deny` flips when only the wildcard moves): it only skips a save that touches
 *  neither (a provider alone, a pin). The per-run decision is permissionFrom's. Approvals live on the run's revision, not
 *  in the server's settings, so a save cannot change them. */
export function permissionsChanged(before: ToolSettingsMap, after: ToolSettingsMap): boolean {
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[key]?.permission !== after[key]?.permission || before[key]?.allow_reads !== after[key]?.allow_reads) return true;
  }
  return false;
}

/**
 * Wakes every parked run with a call waiting on its person that the owner's own saves answer now (ownerAnswers, as the
 * claim's gate reads it; a program's save answers none) on the run's pinned revision: its
 * own tool settings and approvals over the server's `read` (tool-gate.ts permissionFrom, the gate's one rule, a deny set
 * on the server absolute). A run whose waiting calls all still read ask or deny is left parked, never claimed. Answers
 * the runs woken.
 *
 * The run's gate stays the judge: the claim reads the settings again at the call, so a run woken here whose call reads
 * otherwise by then (a pin, a setting changed since) parks again or is refused, in the gate's words. Where the server
 * can't tell the run's answer, nothing is woken: settings that do not read (the gate holds to its last good read), and a
 * shell tool on its default, which is where the run's shell is (no computer: bash asks). Nor a run `readable` says a
 * runner here could claim and not read (loginTurnReadable): it stays parked, its call still its person's to answer.
 */
export async function wakeAnsweredBySetting(store: WakeStore, read: ToolSettingsRead, before: ToolSettingsMap, readable: (runId: string) => Promise<boolean> = async () => true): Promise<string[]> {
  if (read.unreadable) return [];
  // A save that changed no permission (a provider alone, a pin) answers no ask: no run is listed, no journal read.
  if (!permissionsChanged(before, read.settings)) return [];
  const server = read.settings as unknown as PermissionSettings;
  const savedBy = await loadSavedBy(store);
  const woken: string[] = [];
  for (const run of await store.runs.list({ state: "parked" })) {
    const entries = await journalEntries(store.readJournal(run.id, SERVED_JOURNAL), BACKGROUND_CONTEXT);
    const answers = answersOf(entries);
    // The ask names the call by its settings key (a shell tool by its own name), as the gate's askedAs gives it.
    const cards = new Map(entries.filter((entry) => entry.kind === KINDS.ask).map((entry) => entry.data as unknown as AskData).map((ask) => [ask.callId, ask.args]));
    const waiting = [...asksOf(entries).values()].filter((ask) => !ask.resolved && !(ask.id in answers)).map(({ id, tool }) => ({ tool, named: namedOnCard({ tool, args: cards.get(id) }) }));
    if (waiting.length === 0) continue;
    const revision = await store.agents.revision(run.revisionId);
    const body = (revision?.body ?? {}) as { toolSettings?: unknown; approvals?: unknown };
    const agent = (body.toolSettings ?? {}) as PermissionSettings;
    // An MCP call's effect as the run's pin holds it (the gate's ClaimMcp.effectOf reads the same), so Allow reads lifts a
    // read here as the claim's gate will: read once, only for a run with an MCP call waiting.
    const pin = waiting.some((ask) => isMcpName(ask.tool) || ask.named.length > 0) ? ((await store.mcp.pin(run.id))?.body as Parameters<typeof pinnedEffect>[0] | undefined) : undefined;
    const effectOf = (tool: string): ToolEffect | undefined => (pin ? pinnedEffect(pin, tool) : undefined);
    const approvals = approvalsOf(body.approvals);
    const allowed = waiting.some((ask) =>
      ownerAnswers(ask, { server, savedBy, agent, approvals, effectOf })
      && !(Object.hasOwn(SHELL_FAMILY, ask.tool) && permissionFrom(ask.tool, server, agent, approvals).from === "default"));
    if (allowed && (await readable(run.id)) && (await store.runs.wake(run.id))) woken.push(run.id);
  }
  return woken;
}
