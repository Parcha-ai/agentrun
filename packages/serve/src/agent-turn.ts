// One change of an agent at a time across the servers on a store: a delete, or a write to the agent's definition, home or
// learning, holds the agent's turn as a row of the store's settings while it works. A server that finds another's turn
// there waits for it, then reads the agent afresh, so a write sent through one server while a DELETE runs on another finds
// the agent gone, as it does on one server (agent-delete.ts agentWriteTurns, whose queue orders this server's own first).
//
// The turn is kept alive while its work goes on, and runs out TURN_MS after its server last did so: one a killed server
// left holds the agent no longer. It is a lease, not a fence: a server stalled past TURN_MS may find its turn taken with
// its work still under way. What must never be lost to that is refused by the store in the write's own transaction (a
// message or a grade on a purged run), and a delete finishes what is left when it is sent again.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ApiError } from "./errors.js";
import type { SealedKeys, Settings } from "./store/index.js";
import { isObject } from "./validate.js";

/** How long a turn stands after its server last kept it, and how often a server at work keeps it. */
const TURN_MS = 20_000;
const KEEP_EVERY_MS = 5_000;
/** The longest a request waits for another server's turn: longer than one left behind stands. */
const WAIT_MS = 30_000;
const POLL_MS = 100;

/** The setting that holds agent `agentId`'s turn. */
export const agentTurnKey = (agentId: string): string => `agent.turn.${agentId}`;

type Turn = { readonly holder: string; readonly until: number };
const isTurn = (value: unknown): value is Turn => isObject(value) && typeof value.holder === "string" && typeof value.until === "number";

export type AgentTurnStore = {
  readonly settings: Pick<Settings, "putIfAbsent" | "replaceIf" | "removeIf">;
  /** The store's own clock, so servers whose clocks differ judge a turn alike. */
  readonly sealedKeys: Pick<SealedKeys, "clock">;
};

/** `work` in agent `agentId`'s turn on `store`. One caller here at a time for each agent: this server's own queue orders
 *  them. `waitMs`, `turnMs` and `keepEveryMs`: a test's. */
export function agentTurns(store: AgentTurnStore, { waitMs = WAIT_MS, turnMs = TURN_MS, keepEveryMs = KEEP_EVERY_MS } = {}) {
  const holder = randomUUID();
  const next = async (): Promise<Turn> => ({ holder, until: (await store.sealedKeys.clock()) + turnMs });

  const take = async (agentId: string): Promise<Turn> => {
    const key = agentTurnKey(agentId);
    const deadline = Date.now() + waitMs;
    for (;;) {
      const mine = await next();
      const there = await store.settings.putIfAbsent(key, mine);
      if (isTurn(there) && there.holder === holder && there.until === mine.until) return mine;
      // One this server left (its removal failed), one run out, or a row that is no turn: taken over as it reads.
      const free = !isTurn(there) || there.holder === holder || there.until <= mine.until - turnMs;
      if (free && (await store.settings.replaceIf(key, there, mine))) return mine;
      if (Date.now() >= deadline) {
        throw new ApiError("unavailable", `Another change of the agent ${agentId} is under way: send this again once it has ended. Nothing was changed.`, { retry_after_ms: 2_000 });
      }
      if (!free) await sleep(POLL_MS);
    }
  };

  return async <T>(agentId: string, work: () => Promise<T>): Promise<T> => {
    const key = agentTurnKey(agentId);
    let mine = await take(agentId);
    const done = new AbortController();
    const keeping = (async () => {
      for (;;) {
        await sleep(keepEveryMs, undefined, { ref: false, signal: done.signal }).catch(() => undefined);
        if (done.signal.aborted) return;
        try {
          const kept = await next();
          // Taken by another server once it ran out: that one's now, and left as it is.
          if (!(await store.settings.replaceIf(key, mine, kept))) return;
          mine = kept;
        } catch {
          // The store did not answer: tried again while the turn stands.
        }
      }
    })();
    try {
      return await work();
    } finally {
      done.abort();
      await keeping;
      // The work's answer stands whatever comes of this: a turn that stays is this server's to take again, and runs out for
      // any other.
      await store.settings.removeIf(key, mine).catch(() => undefined);
    }
  };
}
