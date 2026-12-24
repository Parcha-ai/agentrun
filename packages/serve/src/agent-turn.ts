// One change of an agent at a time across the servers on a store: a delete, or a write to the agent's definition, home or
// learning, holds the agent's turn (store-turn.ts) while it works. So a write sent through one server while a DELETE runs
// on another finds the agent gone, as it does on one server (agent-delete.ts agentWriteTurns, whose queue orders this
// server's own first). What a stalled server's lapsed turn must never lose is refused by the store in the write's own
// transaction (a message or a grade on a purged run), and a delete finishes what is left when it is sent again.
import { storeTurns, type TurnStore } from "./store-turn.js";

/** The setting that holds agent `agentId`'s turn. */
export const agentTurnKey = (agentId: string): string => `agent.turn.${agentId}`;

/** `work` in agent `agentId`'s turn on `store`. */
export const agentTurns = (store: TurnStore, options?: Parameters<typeof storeTurns>[2]) => storeTurns(store, { keyOf: agentTurnKey, what: "the agent" }, options);
