import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { type Conversation, type ConversationId, type ConversationRecord, defineDoc, type Harness, ROOT_CONVERSATION_ID, type Tx } from "@earendil-works/pi-durable";
import type { PassingRefusal } from "../../computer-capacity.js";
import type { SandboxEvent } from "../../sandbox-policy.js";
import { HOST_PHASE, type HostStep } from "../../timeline/index.js";
import { KINDS } from "../journal-kinds.js";

type Entry = { kind: string; data: JsonValue };

type ConversationSpec = {
  readonly lifecycle?: {
    readonly onConversation: readonly ((tx: Tx, conversationId: number) => void | Promise<void>)[];
  };
};

/** The conversations a tool host sees (onConversation), as main's harness gives them: the agent's, the root and any
 *  subagent's pi opens (its record names its owner: the task, and the conversation it ran in), never the loop's own
 *  session records (no owner, and not the root). */
export function agentConversation(record: { readonly id: number | ConversationId; readonly owner?: { readonly taskId: unknown } }): boolean {
  return Number(record.id) === Number(ROOT_CONVERSATION_ID) || record.owner !== undefined;
}

/** On the run's root: the spec's onConversation writes for it are owed (a phase made the root while the spec was built,
 *  before the spec's lifecycle was known). Set in the root's creating commit, cleared in the commit that makes them, so a
 *  claim lost in between leaves them to the next claim. */
const RootWritesOwed = defineDoc<{ owed: boolean }>({ kind: "agentrun.root-writes-owed", version: 1, scope: "conversation", history: "latest", fork: "initial", initial: () => ({ owed: false }), checkpointWhen: () => false });

/** A restart replaces the pass's harness and pending writes. The
 *  computer belongs to the claim across all of those passes. */
export function createClaimOpen(live: {
  readonly context: Context;
  readonly specNow: ConversationSpec | undefined;
  said(error: unknown): string;
}) {
  /** The run's own computer was recorded in its journal on this claim (AdapterRun.computerMade): once per claim. */
  let computerTold = false;

  return function beginPass() {
    // The root entries told before the run's root exists (AdapterRun.phase, computerMade), written in the root's
    // creating commit.
    const beforeRoot: Entry[] = [];
    let rootMade = false;
    /** The root a phase is making, awaited before the owed writes are read. */
    let rootMaking: Promise<unknown> | undefined;
    /** The phases still being written: a spec that fails waits for them, so its end lands after them, on the root the
     *  first made (a computer that could not start says why on a phase the moment before). */
    const phaseWrites = new Set<Promise<void>>();

    // A root made by a phase while the spec was built, before the spec's own lifecycle was known: its
    // onConversation writes for the root are owed (RootWritesOwed, on the root), made once the spec is (after specOf).
    let specKnown = false;

    function publishSpec() {
      specKnown = true;
    }

    function waitForRoot() {
      return rootMaking?.catch(() => undefined);
    }

    // The caller skips the lookup once the root is made. Check again
    // here because its creating commit may have run during the lookup.
    function queueIfMissing(found: Conversation | undefined, entry: Entry): boolean {
      if (found || rootMade) return false;
      beforeRoot.push(entry);
      return true;
    }

    function takeForCreation() {
      rootMade = true;
      return beforeRoot.splice(0);
    }

    async function conversationCreated(tx: Tx, record: ConversationRecord): Promise<void> {
      if (!agentConversation(record)) return;
      if (Number(record.id) === Number(ROOT_CONVERSATION_ID)) {
        for (const entry of takeForCreation()) await tx.appendEntry(record.id, entry);
        if (!specKnown) {
          (await tx.doc(RootWritesOwed, record.id)).owed = true;
          return;
        }
      }
      for (const write of live.specNow?.lifecycle?.onConversation ?? []) await write(tx, Number(record.id));
    }

    // Read the opening pass’s own hooks after checking the document.
    // A restart can replace the live spec while the commit waits.
    function writeOwed(spec: ConversationSpec) {
      return async (tx: Tx): Promise<void> => {
        const owed = await tx.doc(RootWritesOwed, ROOT_CONVERSATION_ID);
        if (!owed.owed) return;
        owed.owed = false;
        for (const write of spec.lifecycle?.onConversation ?? []) await write(tx, Number(ROOT_CONVERSATION_ID));
      };
    }

    function bind(phasing: Harness) {
      // A phase of the host's, on the run's timeline while its step runs. Said before the root exists (the claim's computer
      // waiting on its image build, inside specOf), it makes the root then, the row in its creating commit (above), so a
      // person sees the row during the wait, and a failed step keeps it (run()'s catch writes the end on that root). The
      // session opens onto that root later and sets its agent there (pi.ts configures it on every open). Else at once.
      const phase = (summary: string, sandbox?: SandboxEvent, tells?: HostStep): void => {
        // Keep the opening row and its position. A setup step can already have committed it
        // (for example, while starting a computer), in which case the report needs its own row.
        if (sandbox?.surface === "runner") {
          for (const entry of beforeRoot) {
            const { kind, data } = entry;
            if (kind !== HOST_PHASE || !data || typeof data !== "object" || !("runner" in data)) continue;
            entry.data = { ...data, sandbox };
            return;
          }
        }
        const data = { summary, at: Date.now(), ...(sandbox ? { sandbox } : {}), ...(tells ? { tells } : {}) };
        const write = (async () => {
          if (!rootMade && queueIfMissing(await phasing.conversation(ROOT_CONVERSATION_ID, live.context), { kind: HOST_PHASE, data })) {
            rootMaking = phasing.root(live.context);
            await rootMaking;
            // The root was made by another write meanwhile (its creating commit took none of these): written now.
            const left = beforeRoot.splice(0);
            if (left.length === 0) return;
            await phasing.commit(async (tx) => {
              for (const one of left) await tx.appendEntry(ROOT_CONVERSATION_ID, one);
            }, live.context);
            return;
          }
          await phasing.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind: HOST_PHASE, data }), live.context);
        })().catch((error: unknown) => console.warn(`[runner] a phase row was not written: ${live.said(error)}`));
        phaseWrites.add(write);
        void write.finally(() => phaseWrites.delete(write));
      };
      // The claim's own computer, recorded once per claim (AdapterRun.computerMade): in the root's creating commit when
      // there is no root yet (each request's flush makes it durable first), else at once.
      const computerMade = async (kind: string): Promise<void> => {
        if (computerTold) return;
        computerTold = true;
        const entry = { kind: KINDS.computerMade, data: { computer: kind } };
        if (!rootMade && queueIfMissing(await phasing.conversation(ROOT_CONVERSATION_ID, live.context), entry)) return;
        await phasing.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, entry), live.context);
      };
      /** The claim's computer was refused at its start, for its provider's moment (AdapterRun.computerRefused): a phase row,
       *  which every runner reads past. */
      const computerRefused = async (summary: string, reason: PassingRefusal, calls: readonly string[]): Promise<void> => {
        const entry = { kind: HOST_PHASE, data: { summary, at: Date.now(), refused: { reason, ...(calls.length > 0 ? { calls: [...calls] } : {}) } } };
        if (!rootMade && queueIfMissing(await phasing.conversation(ROOT_CONVERSATION_ID, live.context), entry)) {
          rootMaking = phasing.root(live.context);
          await rootMaking;
          if (!beforeRoot.includes(entry)) return;
          beforeRoot.splice(beforeRoot.indexOf(entry), 1);
        }
        await phasing.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, entry), live.context);
      };
      return { phase, computerMade, computerRefused };
    }

    return {
      bind, queueIfMissing, takeForCreation, phaseWrites,
      conversationCreated, publishSpec, waitForRoot, writeOwed,
      get rootMade() { return rootMade; },
    };
  };
}
