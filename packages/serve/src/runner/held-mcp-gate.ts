// The run's tool settings, held by the runner over each MCP call a run's own process makes through it (mcp-run.ts
// heldMcpOf). The run's gate (tool-gate.ts RunGate, its asks parked and answered by the adapter loop) runs in the run's
// process, and the runner holds the servers' credentials: a call the process sends straight to the runner's tool would
// otherwise skip a deny, a pin or a person's approval. So the runner asks the same gate here, over the run's revision
// and the server's settings as it reads them from the store, before the call goes:
// - a deny, a pin or a refusal of the gate's refuses the call unsent, in the gate's words;
// - an allow lets it go;
// - an ask lets it go only on a person's approval of that very call: an approve command for the call's id in the store
//   (not refused) whose card (approval-card.ts: the digest of the card the server showed the person, recorded on the
//   command when they answered) is the call's own tool and arguments; or, for a call nested in a learned_workflow call,
//   that outer call's approval for a step of the workflow selected by the runner. Its nested id, tool and argument
//   template must match that step (learned-workflow.ts learnedStepApproved). What the
//   run's process writes in its journal never decides what was approved: only an ask whose digest is the one the server
//   recorded is read. Each approved call goes once, its approval spent right before it leaves (mcp-gateway.ts `sending`), so a call the gateway refuses unsent first (its price past the cap) keeps it: the
//   runner keeps the calls it let go on approvals in a store row of its own (runnerApprovalsKey), which the run's process
//   can neither read nor write, so neither another call nor a later claim spends one again.
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { approvalCardDigest } from "../approval-card.js";
import { LEARNED_WORKFLOW_TOOL, learnedStepApproved } from "../learned-workflow.js";
import type { LearnedWorkflow } from "../learning.js";
import { readApprovers } from "../server-approvers.js";
import type { Store } from "../store/store.js";
import { type ArgumentsOf, type RunGate, runGate, type ToolEffect } from "../tool-gate.js";
import { COMPUTER_ROOT } from "../workspace/paths.js";
import { storeSettings } from "./adapter-run-spec.js";
import { type AskData, KINDS } from "./journal-kinds.js";
import type { Claim } from "./loop-contract.js";
import { approvalOf, entriesOf } from "./loop.js";

/** The store row of the calls the runner let through for run `runId` on a person's approval. */
export const runnerApprovalsKey = (runId: string): string => `runner-approvals.${runId}`;

/** The runner's answer for a held MCP call of the run's process: refused in words; or let go, on a person's approval
 *  when `spend` is given, which is run right before the call leaves (mcp-gateway.ts `sending`) and answers the words of a
 *  refusal when the approval was spent already (by another call, or on an earlier claim) or could not be recorded. A
 *  call refused before it would leave never spends its approval. */
export type HeldCallCheck = (call: { readonly catalog: string; readonly args: unknown; readonly callId?: string }) => Promise<{ readonly refused: string } | { readonly spend?: () => Promise<string | undefined>; readonly release?: () => Promise<void> }>;

/** The words of an asked call that no person approved. */
export const unapprovedText = (tool: string): string => `${tool} needs a person's approval for this call, and none was given for it; it was not run.`;

/** The card digest an approve command records (runs-over-store.ts approve); none on one that records none. */
const cardOf = (command: { readonly body: unknown } | undefined): string | undefined => {
  const card = (command?.body as { card?: unknown } | null | undefined)?.card;
  return typeof card === "string" ? card : undefined;
};

/** Whether the run may use its own tool `name` with no ask, as its revision and the server's settings say now; settings
 *  that can't be read are no yes. */
export async function plainlyAllowed(store: Pick<Store, "settings">, claim: Claim, revision: { readonly kind: string; readonly body: Record<string, unknown> }, name: string): Promise<boolean> {
  const [settings, approvers] = [await storeSettings(store), await readApprovers(store.settings)];
  return runGate({ root: COMPUTER_ROOT, work: COMPUTER_ROOT, facts: undefined }, claim.runId, revision as never, () => settings, approvers).policy(name) === "allow";
}

export function heldMcpGate(options: { readonly store: Pick<Store, "settings" | "commands" | "readJournal">; readonly claim: Claim; readonly revision: { readonly kind: string; readonly body: Record<string, unknown> }; readonly effectOf: (name: string) => ToolEffect | undefined; readonly argumentsOf: ArgumentsOf; readonly workflows?: () => readonly LearnedWorkflow[]; readonly log?: (line: string) => void }): HeldCallCheck {
  const { store, claim, revision } = options;
  const key = runnerApprovalsKey(claim.runId);
  let current: Awaited<ReturnType<typeof storeSettings>> = { settings: {}, problems: [], unreadable: true };
  let gate: Promise<RunGate> | undefined;
  const gateOf = () => (gate ??= readApprovers(store.settings).then((approvers) => runGate({ root: COMPUTER_ROOT, work: COMPUTER_ROOT, effectOf: options.effectOf, argumentsOf: options.argumentsOf, facts: undefined }, claim.runId, revision as never, () => current, approvers))).catch((error: unknown) => {
    gate = undefined;
    throw error;
  });
  /** Each spend of an approval (spend) runs in turn after the one before. */
  let spending: Promise<unknown> = Promise.resolve();

  /** Whether a person approved `callId` (a call of `tool` with `args`), as the run's journal and the store read now. */
  const approved = async (run: RunGate, catalog: string, args: unknown, callId: string): Promise<boolean> => {
    const commands = await store.commands(claim.runId, 0);
    const answerOf = (id: string) => commands.find((command) => (command.kind === "approve" || command.kind === "deny") && command.refused === null && approvalOf(command) === id);
    // A direct answer takes precedence. An outer approval cannot override a denial or a different card.
    const direct = answerOf(callId);
    if (direct) return direct.kind === "approve" && cardOf(direct) === approvalCardDigest(run.askedAs(catalog), args);
    // Nested in a learned_workflow call: the outer call's approve command's card is an ask of that call, read from the
    // journal only by that digest, and it names this action: the tool, its arguments as the workflow writes them.
    const at = callId.lastIndexOf("/");
    if (at <= 0) return false;
    const outer = callId.slice(0, at);
    const answered = answerOf(outer);
    const card = cardOf(answered);
    if (answered?.kind !== "approve" || card === undefined) return false;
    const learnedAs = run.askedAs(LEARNED_WORKFLOW_TOOL);
    // A run with no root yet asked nothing.
    const entries = await entriesOf(store.readJournal(claim.runId) as never, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT).catch(() => []);
    const shown = entries.filter((entry) => entry.kind === KINDS.ask).map((entry) => entry.data as unknown as AskData).find((ask) => ask?.callId === outer && ask.tool === learnedAs && approvalCardDigest(ask.tool, ask.args) === card);
    return shown !== undefined && learnedStepApproved(options.workflows?.() ?? [], shown.args, callId.slice(at + 1), catalog, args);
  };

  /** The calls in the approvals row as read now, and the row itself (the compare of the next write). */
  const readCalls = async (): Promise<{ was: unknown; calls: string[] }> => {
    const was = await store.settings.get(key);
    const listed = (was as { calls?: unknown } | undefined)?.calls;
    return { was, calls: Array.isArray(listed) ? listed.filter((one): one is string => typeof one === "string") : [] };
  };
  /** Writes `calls` over the row read as `was`, once: true when it landed. Each write carries a token of its own, so a
   *  first write that landed is told apart from another writer's of the same calls; a later one is a compare-and-set. */
  const writeCalls = async (was: unknown, calls: string[]): Promise<boolean> => {
    const next = { calls, write: randomUUID() };
    if (was === undefined) return (await store.settings.putIfAbsent(key, next, undefined, claim) as { write?: unknown } | undefined)?.write === next.write;
    return store.settings.replaceIf(key, was, next, claim);
  };
  /** How many times a spend or a give-back reads the row again after another write landed first: the row is shared by
   *  every check of the claim (each MCP handle's, the monid calls'), so a write for another call may come between. */
  const TRIES = 8;

  /** Keeps `callId` as let through on its approval, once: false when it was let through already (its id in the row).
   *  Written under the claim; a write for another call that lands first is read and written over again. */
  const spend = (callId: string): Promise<boolean> => {
    const turn = spending.then(async () => {
      for (let tries = 0; tries < TRIES; tries += 1) {
        const { was, calls } = await readCalls();
        if (calls.includes(callId)) return false;
        if (await writeCalls(was, [...calls, callId])) return true;
      }
      throw new Error("the record of its approval kept being written meanwhile");
    });
    spending = turn.catch(() => undefined);
    return turn;
  };

  /** Gives `callId`'s spent approval back, for a call its spend let go that is then known not to have run (monid's
   *  estimate read, refused unrun, then the call refused for room): a later go of it may spend it again. Its own turn
   *  after every spend asked before it; a write for another call that lands first is read and written over again. */
  const release = (callId: string): Promise<void> => {
    const turn = spending.then(async () => {
      for (let tries = 0; tries < TRIES; tries += 1) {
        const { was, calls } = await readCalls();
        if (was === undefined || !calls.includes(callId)) return;
        if (await writeCalls(was, calls.filter((one) => one !== callId))) return;
      }
      throw new Error("the record of its approval kept being written meanwhile");
    });
    spending = turn.catch(() => undefined);
    return turn.catch((error: unknown) => options.log?.(`run ${claim.runId}: the approval of call ${callId} could not be given back (${String((error as Error)?.message ?? error).slice(0, 200)})`));
  };

  return async ({ catalog, args, callId }) => {
    current = await storeSettings(store);
    const run = await gateOf();
    const decision = await run.decide(catalog, args ?? {});
    if (typeof decision === "object") return { refused: decision.deny };
    if (decision === "allow") return {};
    const asked = run.askedAs(catalog);
    let given: boolean;
    try {
      given = callId !== undefined && (await approved(run, catalog, args, callId));
      // Reject replays before a shared web cache can answer. The atomic spend
      // at dispatch still decides between concurrent calls.
      if (given && callId && (catalog === "web_search" || catalog === "web_fetch") &&
          (await readCalls()).calls.includes(callId)) given = false;
    } catch (error) {
      options.log?.(`run ${claim.runId}: the approval of a call could not be read (${String((error as Error)?.message ?? error).slice(0, 200)})`);
      return { refused: `${asked} needs a person's approval for this call, which could not be read just now; it was not run.` };
    }
    if (!given || callId === undefined) return { refused: unapprovedText(asked) };
    return {
      spend: async () => {
        try {
          return (await spend(callId)) ? undefined : `${asked} was approved for one call, which has run; it was not run again.`;
        } catch (error) {
          options.log?.(`run ${claim.runId}: the approval of call ${callId} could not be recorded (${String((error as Error)?.message ?? error).slice(0, 200)})`);
          return `${asked} was approved, but its approval could not be recorded just now; it was not run.`;
        }
      },
      release: () => release(callId),
    };
  };
}
