import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { AdapterSession, OwnCalls } from "@parcha/agentrun-kernel";
import { closeRace, type Gate, Interrupted } from "../loop.js";
import type { LoopEnd } from "../loop-contract.js";

interface CallRecord {
  start(id: string, name: string, input: unknown, replaySafe: false, nests: true): Promise<void>;
  nestedIn(id: string, parent: string): void;
  end(id: string, status: "done" | "failed", output: string): Promise<void>;
  inChild(callId: string, child: string): void;
}

export function createSessionIO(live: {
  readonly gate: Gate | undefined;
  session: AdapterSession | undefined;
  readonly harness: Harness | undefined;
  readonly askCut: { done(): void };
  readonly mcp: { close(): void };
  set phaseNow(value: undefined);
  endWait(): void;
  readonly releaseWindow: { releasePass(said: (error: unknown) => string): Promise<void> | undefined };
  said(error: unknown): string;
}) {
  const { endWait, releaseWindow, said } = live;
  /** The writes of the harness's own calls (SessionIO.ownCalls) not yet settled: the run's end waits for them, so it never
   *  closes interrupted an exec whose own end is on its way. */
  const ownWrites = new Set<Promise<void>>();

  // A call of the CLI's own that its host tool calls run inside (Codex's code-mode `exec`): on its record as a call, and
  // each call it makes named under it, so its rows read as a codemode script's do on every other harness. Its start is
  // marked `nests`, so a crash leaves it open: its harness ends it (ownCalls.ended) from its CLI's own answer to it after
  // the resume, which comes after the rows of the calls it made, never as an interrupted end ahead of them. One no answer
  // of its CLI ends (a stop while it waits, a crash no resume follows) the run's end closes, interrupted (openCalls).
  function ownCallsOf(record: CallRecord | undefined, unlessSealed: (error: unknown) => void): OwnCalls | undefined {
    if (!record) return undefined;
    function track(write: Promise<void>) {
      const pending = write.catch(unlessSealed);
      ownWrites.add(pending);
      const settled = () => void ownWrites.delete(pending);
      pending.then(settled, settled);
      return pending;
    }
    return {
      opened: (callId, name, input, conversation) => {
        if (conversation !== undefined) record.inChild(callId, conversation);
        return track(record.start(callId, name, input, false, true));
      },
      nestedIn: (callId, parent) => record.nestedIn(callId, parent),
      ended: (callId, output, failed) => track(record.end(callId, failed ? "failed" : "done", output)),
    };
  }

  /** An interrupted end (a lost claim, a shutdown, the Session closed): the journal sealed first, so nothing written after
   *  reaches the store, then the adapter's interrupt() (where a CLI adapter stops its process), bounded; the session's
   *  close() follows in run()'s finally. */
  async function interrupted(reason: string): Promise<LoopEnd> {
    live.gate?.seal(new Interrupted(reason));
    if (live.session) {
      const { race, clear } = closeRace(live.session.interrupt().catch(() => {}));
      await race;
      clear();
    }
    return { state: "interrupted" };
  }

  /** The session and its Harness closed behind the journal's seal: nothing they write after reaches the store. */
  /** The CLI's session closed, at most CLOSE_MS, before its run's end lets the claim go (writeEnd); closeSession then
   *  finds none to close. A message taken after it waits for the next claim, as one taken while the run stops does. */
  async function closeCliSession(): Promise<void> {
    const open = live.session;
    if (!open) return;
    live.session = undefined;
    const { race, clear } = closeRace(open.close().catch(() => {}));
    await race;
    clear();
  }

  async function closeSession(): Promise<void> {
    live.gate?.seal(new Interrupted("the Session is closing"));
    endWait();
    // A request held at a cut turn goes with its session, refused, never left pending.
    live.askCut.done();
    const closing = Promise.all([live.session?.close().catch(() => {}), live.harness?.close(BACKGROUND_CONTEXT).catch(() => {})]);
    const { race, clear } = closeRace(closing);
    await race;
    clear();
    live.session = undefined;
    // The pass's MCP credentials go with it.
    live.mcp.close();
    live.phaseNow = undefined;
    await releaseWindow.releasePass(said);
  }

  return { ownWrites, ownCallsOf, interrupted, closeCliSession, closeSession };
}
