// A claim's look at the image's install of its harness, where the run is a process of its own (run-child.ts).
//
// The runner checks the install against the seal the image's build wrote (harness-install.ts bakedCheck: every file it can
// read hashed, an exec-only program by its seal), once in the background as it starts and again at each claim, reading
// only what changed since. It hands the claim's process what it found (held.ts harnessLook): the folder, the seal's tree
// digest it matched, the digest of every entry's stat line in that same walk, the device and inode of the folder and of
// each folder above it, and its pass of the harness's binary there (claude-agent's CLI: its sha256 and `--version`). The
// process reads no file of the install: it walks it once by stat and holds it to that look (bakedHolds), and keeps the
// binary's pass while the binary is the file the runner checked. A process handed no look, or a look for another claim,
// is refused. Where the runner saw the install root's alone (rootAlone, with every entry's stat line and the seal's), and
// says on this channel which slot uid it started the process as (slotUid), a process that is that uid, in a user
// namespace of it alone (its uid map exactly that one line), holds the install by every stat line but the owner, which
// it can't see there (harness-install.ts slotWithoutOwners, heldWithoutOwners).
import type { Claim } from "../store/store.js";
import { dirname, isAbsolute, normalize } from "node:path";
import { rootNamedIn } from "@parcha/agentrun-kernel/host";
import { type BakedFound, type BakedSeen, bakedCheck, bakedHolds, HARNESS_INSTALLS, IMAGE_INSTALLS, type HarnessInstallEntry, type HarnessPins, heldWithoutOwners, slotWithoutOwners } from "../harness-install.js";
import { type HarnessEntry, harnessOf } from "../harness-table.js";

/** What a runner hands a claim's process of the claim's harness install (held.ts harnessLook): the claim it was taken
 *  for; what the runner's look at the image's install found (none where the image holds none at the pin or the harness
 *  installs nothing); and the runner's pass of the harness's binary there (HarnessEntry.vouch), when it has one. */
export type HarnessLook = {
  readonly claim: { readonly runId: string; readonly epoch: number };
  readonly baked?: BakedSeen | { readonly why: string };
  readonly vouch?: string;
  /** The run's server is API-only, as the store holds it for its runners (onepassword/lease.ts hostsWorkspaces), whatever
   *  this runner's environment says: such a run takes OpenCode from the image alone. Said of a harness an image alone
   *  installs (HarnessEntry.bakes); its process may not read the row. */
  readonly apiOnly?: true;
  /** The uid the runner started the claim's process as, through its run-as helper (a slot's: run-child-host.ts): the
   *  walled flag a process holds itself to its runner's look without owners by, with its own uid map. Never read from the
   *  environment; none where the runner started it as its own user. */
  readonly slotUid?: number;
};

/** The runner's look for `claim`, of `entry`'s install (the harness its run's launch or revision names): the image's
 *  install checked against its seal now (bakedCheck, the image's root as `env` and the image name it), and its binary's
 *  pass where the entry vouches for one, by a check that goes as `how` says. */
export async function runnerHarnessLook(entry: Pick<HarnessEntry, "installs" | "bakes" | "pins" | "vouch" | "ownedLook"> | undefined, claim: Pick<Claim, "runId" | "epoch">, env: NodeJS.ProcessEnv = process.env, slotUid?: number, how?: { readonly start: boolean }): Promise<HarnessLook> {
  const look = { claim: { runId: claim.runId, epoch: claim.epoch }, ...(slotUid !== undefined ? { slotUid } : {}) };
  // An npm install's look (bakedCheck), else an owner-installed harness's (agy's: archiveBakeLook), else none.
  const laid = entry?.installs ?? entry?.bakes;
  const found = laid && entry?.pins ? await bakedCheck(laid, await entry.pins(), env) : entry?.ownedLook ? await entry.ownedLook(env) : undefined;
  if (!found) return look;
  if ("why" in found) return { ...look, baked: { why: found.why } };
  const vouch = await entry?.vouch?.(found.at, how).catch(() => undefined);
  const rootAlone = found.rootAlone === true && found.seal !== undefined && found.entries !== undefined ? { rootAlone: true as const, seal: found.seal, entries: found.entries } : {};
  return { ...look, baked: { at: found.at, tree: found.tree, stat: found.stat, rootId: found.rootId, ...rootAlone }, ...(vouch ? { vouch } : {}) };
}

/** A runner's start: the image's installs of the harnesses that npm lays checked against their seals, and
 *  their binaries' passes taken, in the background, so a first claim reads nothing it has not changed (bakedCheck waits
 *  for this one). A failure here is the claim's to say, in its words: nothing is said now. */
export function warmHarnessLooks(env: NodeJS.ProcessEnv): void {
  for (const id of [...Object.keys(HARNESS_INSTALLS), ...Object.keys(IMAGE_INSTALLS)]) {
    const entry = harnessOf(env, id);
    if (!(entry?.installs ?? entry?.bakes) || !entry?.pins) continue;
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
  const found = bakedHolds(entry, pins, env, look.baked, slotOf(look));
  return "at" in found && look.vouch ? { found, vouch: look.vouch } : { found };
}

/** The slot uid a look names (HarnessLook.slotUid), when it is a whole positive number; else none. */
const slotOf = (look: HarnessLook): number | undefined => (typeof look.slotUid === "number" && Number.isInteger(look.slotUid) && look.slotUid > 0 ? look.slotUid : undefined);

/** The claim's look at the image's install of an owner-installed harness (agy's), in its own process, from its runner's
 *  `look`: refused where there is none or it is another claim's. Where this process can't see owners (slotWithoutOwners:
 *  the look's slot uid is this process's and its uid map maps that uid alone), the runner's verdict is the one taken: its
 *  refusal is this claim's, and a look that found the install root's alone is held to every entry's stat line but the
 *  owner (heldWithoutOwners), the harness's own check then taking it in place of one by owners and never recomputing its
 *  bake (harness-install.ts archiveBakeAt, archiveBakeChanged). `found` undefined: the harness's own check is made, by
 *  owners, as before (where that can't see root's files as root's, it refuses). */
export function heldOwnedLook(look: HarnessLook | undefined, claim: Pick<Claim, "runId" | "epoch">): { found: BakedFound } {
  if (!look || typeof look !== "object" || !look.claim) return { found: { why: NO_LOOK } };
  if (look.claim.runId !== claim.runId || look.claim.epoch !== claim.epoch) return { found: { why: OTHER_CLAIM } };
  const slotUid = slotOf(look);
  if (slotUid === undefined || !slotWithoutOwners(slotUid) || !look.baked) return { found: undefined };
  if ("why" in look.baked) return { found: { why: look.baked.why } };
  const seen = look.baked;
  const root = rootNamedIn();
  if (root === undefined || typeof seen.at !== "string" || !isAbsolute(seen.at) || normalize(seen.at) !== seen.at || dirname(seen.at) !== root) return { found: { why: "its runner looked at another install than the one this image names" } };
  return { found: heldWithoutOwners(seen, slotUid) };
}
