// A claim's look at the image's install of its harness, where the run is a process of its own (run-child.ts).
//
// The runner checks the install against the seal the image's build wrote (harness-install.ts bakedCheck: every file it can
// read hashed, an exec-only program by its seal), once in the background as it starts and again at each claim, reading
// only what changed since. It hands the claim's process what it found (held.ts harnessLook): the folder, the seal's tree
// digest it matched, the digest of every entry's stat line in that same walk, the device and inode of the folder and of
// each folder above it, and its pass of the harness's binary there (claude-agent's CLI: its sha256 and `--version`). The
// process reads no file of the install: it walks it once by stat and holds it to that look (bakedHolds), and keeps the
// binary's pass while the binary is the file the runner checked. A process handed no look, or a look for another claim,
// is refused. Where the runner saw the install root's alone (rootAlone, with its seal's stat line), a process whose user
// namespace maps no id onto root's (a run sandboxed in a user namespace of its own uid) holds it by every line but the owner, which it can't
// see (harness-install.ts heldWithoutOwners).
import type { Claim } from "../store/store.js";
import { type BakedFound, type BakedSeen, bakedCheck, bakedHolds, HARNESS_INSTALLS, type HarnessInstallEntry, type HarnessPins } from "../harness-install.js";
import { type HarnessEntry, harnessOf } from "../harness-table.js";

/** What a runner hands a claim's process of the claim's harness install (held.ts harnessLook): the claim it was taken
 *  for; what the runner's look at the image's install found (none where the image holds none at the pin or the harness
 *  installs nothing); and the runner's pass of the harness's binary there (HarnessEntry.vouch), when it has one. */
export type HarnessLook = {
  readonly claim: { readonly runId: string; readonly epoch: number };
  readonly baked?: BakedSeen | { readonly why: string };
  readonly vouch?: string;
};

/** The runner's look for `claim`, of `entry`'s install (the harness its run's launch or revision names): the image's
 *  install checked against its seal now (bakedCheck, the image's root as `env` and the image name it), and its binary's
 *  pass where the entry vouches for one. */
export async function runnerHarnessLook(entry: Pick<HarnessEntry, "installs" | "pins" | "vouch"> | undefined, claim: Pick<Claim, "runId" | "epoch">, env: NodeJS.ProcessEnv = process.env): Promise<HarnessLook> {
  const look = { claim: { runId: claim.runId, epoch: claim.epoch } };
  if (!entry?.installs || !entry.pins) return look;
  const found = await bakedCheck(entry.installs, await entry.pins(), env);
  if (!found) return look;
  if ("why" in found) return { ...look, baked: { why: found.why } };
  const vouch = await entry.vouch?.(found.at).catch(() => undefined);
  const rootAlone = found.rootAlone === true && found.seal !== undefined ? { rootAlone: true as const, seal: found.seal } : {};
  return { ...look, baked: { at: found.at, tree: found.tree, stat: found.stat, rootId: found.rootId, ...rootAlone }, ...(vouch ? { vouch } : {}) };
}

/** A runner's start: the image's installs of the harnesses that install on first use checked against their seals, and
 *  their binaries' passes taken, in the background, so a first claim reads nothing it has not changed (bakedCheck waits
 *  for this one). A failure here is the claim's to say, in its words: nothing is said now. */
export function warmHarnessLooks(env: NodeJS.ProcessEnv): void {
  for (const id of Object.keys(HARNESS_INSTALLS)) {
    const entry = harnessOf(env, id);
    if (!entry?.installs || !entry.pins) continue;
    void runnerHarnessLook(entry, { runId: "", epoch: 0 }).catch(() => undefined);
  }
}

/** Why a claim's process takes no install from its runner's look. */
export const NO_LOOK = "its runner handed this run's process no look at it";
export const OTHER_CLAIM = "its runner's look at it was taken for another claim";

/** The claim's look at the image's install of `entry` at `pins`, in its own process, from its runner's `look`: refused
 *  where there is none or it is another claim's; else what the runner found, held to by a walk of the install's stat
 *  lines here (bakedHolds), and the runner's pass of its binary. Asked once a claim: `found` is what installLacking takes
 *  as its look (harness-install.ts), `vouch` what the adapter keeps (AdapterNeeds.cliVouch). */
export function heldHarnessLook(look: HarnessLook | undefined, claim: Pick<Claim, "runId" | "epoch">, entry: HarnessInstallEntry, pins: HarnessPins, env: NodeJS.ProcessEnv): { found: BakedFound; vouch?: string } {
  if (!look || typeof look !== "object" || !look.claim) return { found: { why: NO_LOOK } };
  if (look.claim.runId !== claim.runId || look.claim.epoch !== claim.epoch) return { found: { why: OTHER_CLAIM } };
  if (!look.baked) return { found: undefined };
  if ("why" in look.baked) return { found: { why: look.baked.why } };
  const found = bakedHolds(entry, pins, env, look.baked);
  return "at" in found && look.vouch ? { found, vouch: look.vouch } : { found };
}
