// A run's computer that dials this server, handed from the runner that stops to the run's next runner, with what runs on
// it. Such a computer is reached over the socket it dialed, which sits in one runner's hub, and its token's row names that
// runner (dial-relay.ts); so a runner's stop used to end it, and the run went on on a new one.
//
// With AGENTRUN_DIAL_HANDOVER on, the stopping runner writes the run's kept row (computer-kept.ts Kept.from) and lets the
// machine's socket go: closed with 1001, and its redial turned away with 503. The run's next claim marks the row taking
// and moves the token to its own runner in one transaction, under its fence (MintedTokens.move). From then on the
// server relays the machine's redial there, since both listeners read the token's row and neither goes by what it
// remembers. The claim waits for that redial (handedOver), checks that it is the same machine, not started again, its
// folder held as before, and goes on on it. One nobody claims, or that never comes, ends by any runner's janitor 2 minutes
// after the stop (HANDOVER_KEEP_MS).
//
// The token itself is never read, moved or said: the store keeps its SHA-256, and the machine alone holds it.
import type { HostedDial } from "@parcha/agentrun-computer";
import type { Claim, MintedTokenHolder } from "./store/index.js";

/** A runner's part in the hand-over, over its own attach listener (computer-attach.ts). */
export interface DialHandover {
  /** The runner and process its listener takes machines for: what a kept row it writes names. */
  readonly holder: MintedTokenHolder;
  /** Closes `machine`'s socket here and turns its redial away, until a claim here takes it back. */
  letGo(machine: string): void;
  /** The kept row and the machine's token moved to this runner, both or neither (MintedTokens.move). */
  take(move: { readonly key: string; readonly was: unknown; readonly value: unknown; readonly machine: string; readonly from: MintedTokenHolder }, claim: Claim): Promise<boolean>;
}

/** A runner's dial, with its part in the hand-over where AGENTRUN_DIAL_HANDOVER is on. */
export type RunnerDial = HostedDial & { readonly handover?: DialHandover };
