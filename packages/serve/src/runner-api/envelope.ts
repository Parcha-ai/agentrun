// What the server opens for one claim, so a runner in remote mode never holds the seal key (design 4.4): the claim's
// envelope (its run's own keys, laid as a runner on the store lays them: claim-secrets.ts, harness-loops.ts) and the
// Held calls a run's process makes in place of a seal key (held.ts), answered by the server's own Held for the claim
// (run-child-host.ts heldFor), built from the server's reads of the claim's run, launch and revision. Nothing a request
// names chooses what is opened: the claim the token proved does. A call whose answer would be a handle (a plan reader,
// an MCP session, a computer, a disk) is not served this way: the runner refuses it in words (remote-held.ts).
import { readLaunchBody, launchOnItsDisk } from "../run-launch.js";
import { SECRET_NAMES } from "../secrets.js";
import { GATEWAY_KEY_ENV } from "../model.js";
import { savedGatewayIn } from "../model-gateway.js";
import type { Held } from "../runner/held.js";
import { heldRedactor, runnerSecrets, secretRedactor } from "../runner/redact.js";
import type { AdapterSpecDeps } from "../runner/adapter-run-spec.js";
import type { Claim, Store } from "../store/store.js";
import { ClaimRefused } from "../runner/loop-contract.js";
import { runLiveKey } from "../live-reach.js";

/** The claim's envelope: its run's secrets by name (only the names a run's process may be handed), whether it brings
 *  its own model key, the saved gateway's key for its model routes, the plane its keys were chosen by, and the values the
 *  runner's redactor holds for it. */
export interface Envelope {
  readonly secrets: Readonly<Record<string, string>>;
  readonly keyed: boolean;
  readonly gatewayKey?: string;
  readonly plane?: unknown;
  readonly redaction: readonly string[];
}

/** What the server opens a claim's material with: its store, its seal key, its run environment (its own secrets readable
 *  by name), and its data directory. */
export interface EnvelopeDeps {
  readonly store: Store;
  readonly sealKey: Buffer;
  readonly env: NodeJS.ProcessEnv;
  readonly data: string;
  readonly log: (line: string) => void;
}

/** The claim's run, launch and revision, read on the server. */
async function claimReads(store: Store, claim: Claim) {
  const run = await store.runs.get(claim.runId);
  if (!run) throw new ClaimRefused(`run ${claim.runId}: its row is gone from the store`);
  const read = readLaunchBody((await store.runs.launch(claim.runId)).body);
  const launch = read && launchOnItsDisk(read);
  if (!launch) throw new ClaimRefused(`run ${claim.runId}: its launch record could not be read as a launch`);
  const revision = await store.agents.revision(run.revisionId);
  if (!revision) throw new ClaimRefused(`run ${claim.runId}: its revision ${run.revisionId} is gone from the store`);
  return { run, launch, revision };
}

/** The runner's claim code, loaded when the server first opens a claim (never at its start: the runner's modules load
 *  the server's in turn). */
const runnerCode = async () => {
  const [secrets, loops, route, host] = await Promise.all([import("../runner/claim-secrets.js"), import("../runner/harness-loops.js"), import("../runner/model-route.js"), import("../runner/run-child-host.js")]);
  return { ...secrets, ...loops, routeOf: route.routeOf, heldFor: host.heldFor };
};

/** The deps a runner's claim code reads, on the server: the store, the seal key, the server's run environment. */
const specDeps = (deps: EnvelopeDeps, routeOf: unknown): AdapterSpecDeps & { readonly sealKey: Buffer } => ({
  env: deps.env, data: deps.data, store: deps.store as AdapterSpecDeps["store"], sealKey: deps.sealKey, routeOf, log: deps.log,
  journal: (claim: Claim) => deps.store.journal(claim),
  computerForClaim: () => {
    throw new ClaimRefused("a run's computer is not opened by the server for a runner in remote mode");
  },
} as unknown as AdapterSpecDeps & { readonly sealKey: Buffer });

/** The claim's envelope, opened on the server as a runner on the store opens it at the claim (run-child-host.ts childLoop):
 *  its keys under its capped plane, its own model key, the saved gateway's key. Only this claim's material. */
export async function envelopeFor(deps: EnvelopeDeps, claim: Claim): Promise<Envelope> {
  const { claimSecrets, openRunModelKey, savedModelKeys, sendsNoModelKey, underServerCeilings, withSavedGatewayDeps, routeOf } = await runnerCode();
  const { launch, revision } = await claimReads(deps.store, claim);
  const claimDeps = await withSavedGatewayDeps(specDeps(deps, routeOf));
  const claimEnv = claimDeps.env ?? {};
  const capped = await underServerCeilings(claimDeps, launch, revision as never);
  const redact = heldRedactor(secretRedactor(runnerSecrets(claimEnv)));
  const claimed = await claimSecrets({ store: deps.store, sealKey: deps.sealKey, env: claimEnv, redact, handBack: undefined, signal: undefined }, revision as never, capped, claim.runId);
  const keyed = (await openRunModelKey({ store: deps.store, sealKey: deps.sealKey, env: claimEnv }, claim.runId)) !== undefined;
  const savedGateway = savedGatewayIn(claimEnv);
  const gatewayKey = savedGateway && !sendsNoModelKey(launch, claimEnv) && !keyed ? (await savedModelKeys({ store: deps.store, sealKey: deps.sealKey, env: claimEnv }))[GATEWAY_KEY_ENV] || undefined : undefined;
  const secrets: Record<string, string> = {};
  for (const name of SECRET_NAMES) {
    const value = claimed[name];
    if (typeof value === "string" && value !== "") secrets[name] = value;
  }
  const redaction = [...new Set([...Object.values(secrets), ...(gatewayKey ? [gatewayKey] : [])])];
  return { secrets, keyed, ...(gatewayKey ? { gatewayKey } : {}), ...(capped.plane !== undefined ? { plane: capped.plane } : {}), redaction };
}

/** The Held calls the server answers for a claim: each takes and gives data alone, and opens or seals only the claim's
 *  own rows (heldFor reads the claim, never an argument, for whose row it is). */
export const SERVED_HELD = ["runModelKey", "serverKeyless", "runZone", "subagentTierKeys", "harnessKeys", "decisionKeys", "handOn", "keyedBeside", "signInPeek", "signInForgotten", "emailAccount", "calendar", "signInReadsBack", "verifySignIn", "githubAppAccess", "liveViewerPut", "liveViewerDrop", "liveKey", "learnedFirst"] as const;
export type ServedHeld = (typeof SERVED_HELD)[number];

/** The server's Held for each claim it answers for, by run and epoch: built once from its reads of the claim, let go
 *  when the claim is (release, the run's end, a later claim). */
export class ServedHelds {
  readonly #deps: EnvelopeDeps;
  readonly #held = new Map<string, Promise<Held & { readonly liveKey: () => Promise<Uint8Array> }>>();
  constructor(deps: EnvelopeDeps) {
    this.#deps = deps;
  }

  /** Answers Held's `method` for `claim` with `args`. */
  async call(claim: Claim, method: string, args: readonly unknown[]): Promise<unknown> {
    if (!(SERVED_HELD as readonly string[]).includes(method)) throw new ClaimRefused(`the server answers no Held call ${JSON.stringify(method)} for a runner in remote mode`);
    const held = await this.#of(claim);
    const fn = (held as unknown as Record<string, (...a: unknown[]) => unknown>)[method];
    if (typeof fn !== "function") throw new ClaimRefused(`the claim's Held has no ${method}`);
    return fn.apply(held, [...args]);
  }

  /** Lets go of the Held of every claim of `runId` but the one at `epoch` (none: all of them). */
  forget(runId: string, epoch?: number): void {
    for (const key of this.#held.keys()) if (key.startsWith(`${runId}:`) && key !== `${runId}:${epoch}`) this.#held.delete(key);
  }

  #of(claim: Claim) {
    const key = `${claim.runId}:${claim.epoch}`;
    let made = this.#held.get(key);
    if (!made) {
      this.forget(claim.runId, claim.epoch);
      made = (async () => {
        const { heldFor, routeOf } = await runnerCode();
        const { run, launch, revision } = await claimReads(this.#deps.store, claim);
        const deps = specDeps(this.#deps, routeOf);
        const envelope = await envelopeFor(this.#deps, claim);
        const cut = heldRedactor(secretRedactor(runnerSecrets(this.#deps.env, envelope.redaction)));
        const { held } = heldFor(deps, { claim, run: { agentId: run.agentId, revisionId: run.revisionId, signInHanded: run.signInHanded ?? null }, launch, revision: { kind: revision.kind, body: (revision.body ?? {}) as Record<string, unknown> }, claimed: { ...envelope.secrets }, login: undefined }, cut, this.#deps.log);
        // The run's live-view key, derived on the server (live-reach.ts runLiveKey): the runner lays its own host on it.
        return Object.assign(held, { liveKey: async () => new Uint8Array(runLiveKey(this.#deps.sealKey, claim.runId)) });
      })();
      made.catch(() => this.#held.delete(key));
      this.#held.set(key, made);
    }
    return made;
  }
}
