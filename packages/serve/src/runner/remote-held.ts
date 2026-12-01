// A run's seal-backed calls when its runner is in remote mode (design 4.4): the runner holds no seal key, so the claim's
// envelope (its run's own keys, opened by the server) and each Held call that opens or seals a row of the claim come from
// the server's runner API (runner-api/envelope.ts), under the claim's token. What only the runner has (its harness
// installs, its disk) stays here, and so do a Mode 2 claim's Archil disk and its MCP servers, each over the server's proxy
// (remote-archil.ts, remote-mcp.ts), which holds their keys. A call that would hand the run a handle the server can't send
// (a plan reader, a browser's sign-in) is refused in words: never answered with a key the runner does not hold, never
// quietly skipped.
import type { Envelope } from "../runner-api/envelope.js";
import { SERVED_HELD } from "../runner-api/envelope.js";
import { encodeWire } from "../runner-api/wire.js";
import type { Claim } from "../store/store.js";
import type { Held } from "./held.js";
import { ClaimRefused } from "./loop-contract.js";
import type { RemoteRunnerPort } from "./runner-port.js";
import { mcpServerOf } from "../tool-names.js";
import type { RemoteProxies } from "./run-child-host.js";
import { remoteArchilClaim } from "./remote-archil.js";
import { remoteMcp } from "./remote-mcp.js";

/** The Held calls the runner answers itself in remote mode: its own disk, its installs and its computers (a vendor's key is
 *  the runner's own, design D3), none of them opened with the seal key; and the claim's Archil disk and MCP, each over the
 *  server's proxy (remote-archil.ts, remote-mcp.ts), which holds their keys. */
const LOCAL_HELD = new Set(["install", "projectCheckpoint", "hadComputer", "computer", "archil", "mcp"]);

/** What a runner in remote mode reads of a claim from its server: its envelope and its Held calls. */
export interface RemoteClaims {
  envelope(claim: Pick<Claim, "runId" | "epoch">): Promise<Envelope>;
  /** The claim this runner holds of `runId`, if any. */
  claimOf(runId: string): Pick<Claim, "runId" | "epoch"> | undefined;
  /** `local`'s Held for the claim, with every seal-backed call answered by the server and every other refused. `grants`:
   *  the tools its revision grants, by which a claim that grants no MCP tool is answered it has no MCP. */
  held(claim: Claim, local: Held, grants: readonly string[]): Held;
  /** The claim's Archil disk and MCP servers through the server (design D3a, D5). */
  proxies(claim: Pick<Claim, "runId" | "epoch">, log: (line: string) => void): RemoteProxies;
}

/** RemoteClaims over `port`: each claim's envelope read once and kept for the claim. */
export function remoteClaims(port: RemoteRunnerPort): RemoteClaims {
  const envelopes = new Map<string, Promise<Envelope>>();
  return {
    claimOf: (runId) => port.claimOf(runId),
    proxies: (claim, log) => ({ archil: () => remoteArchilClaim(port, claim, log), mcp: remoteMcp(port, claim) }),
    envelope(claim) {
      const key = `${claim.runId}:${claim.epoch}`;
      let got = envelopes.get(key);
      if (!got) {
        for (const kept of envelopes.keys()) if (kept.startsWith(`${claim.runId}:`)) envelopes.delete(kept);
        got = port.callClaim(claim, "/envelope", {}, "envelope", false) as Promise<Envelope>;
        got.catch(() => envelopes.delete(key));
        envelopes.set(key, got);
      }
      return got;
    },
    held(claim, local, grants) {
      // A claim that grants no MCP tool has no MCP: answered here, as the runner's own Held answers it, with nothing opened.
      const mcpGranted = grants.some((tool) => mcpServerOf(tool) !== undefined);
      return new Proxy(local, {
        get(target, prop, receiver) {
          if (typeof prop !== "string") return Reflect.get(target, prop, receiver);
          if ((SERVED_HELD as readonly string[]).includes(prop)) {
            return (...args: unknown[]) => port.callClaim(claim, `/held/${prop}`, { args: encodeWire(args) }, "answer", prop === "liveViewerPut" || prop === "liveViewerDrop" || prop === "handOn");
          }
          // The run's live view, in remote mode, comes with the relay's proofs (live-reach.ts): none from here until then.
          if (prop === "liveAt") return async () => undefined;
          if (prop === "mcp" && !mcpGranted) return async () => undefined;
          if (LOCAL_HELD.has(prop)) return Reflect.get(target, prop, receiver);
          const value = Reflect.get(target, prop, receiver);
          if (typeof value !== "function") return value;
          return () => {
            throw new ClaimRefused(`this run asked its runner for ${prop}, which a runner in remote mode does not serve yet: run it on a runner that holds the store`);
          };
        },
      }) as Held;
    },
  };
}
