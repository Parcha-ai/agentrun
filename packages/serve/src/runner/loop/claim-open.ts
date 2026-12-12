import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { type Conversation, type Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { HOST_PHASE } from "../../timeline/index.js";
import { KINDS } from "../journal-kinds.js";

type Entry = { kind: string; data: JsonValue };

/** A restart replaces the pass's harness and pending writes. The
 *  computer belongs to the claim across all of those passes. */
export function createClaimOpen(live: { readonly context: Context; said(error: unknown): string }) {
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

    function bind(phasing: Harness) {
      // A phase of the host's, on the run's timeline while its step runs. Said before the root exists (the claim's computer
      // waiting on its image build, inside specOf), it makes the root then, the row in its creating commit (above), so a
      // person sees the row during the wait, and a failed step keeps it (run()'s catch writes the end on that root). The
      // session opens onto that root later and sets its agent there (pi.ts configures it on every open). Else at once.
      const phase = (summary: string): void => {
        const data = { summary, at: Date.now() };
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
      return { phase, computerMade };
    }

    return {
      bind, queueIfMissing, takeForCreation, phaseWrites,
      get rootMade() { return rootMade; },
      get rootMaking() { return rootMaking; },
    };
  };
}
