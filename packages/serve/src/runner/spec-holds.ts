// What a run's spec holds from its claim until its release: the run's tools, its pull request's checkout, its computer,
// its Archil mount credential and its Workspace, each kept here as the spec builder makes it (adapter-run-spec.ts and
// cli-run-spec.ts). A computer's release returns its outcome to the caller. The remaining steps still run and report
// their own failures.
// A builder that throws part-way never hands the loop a spec to release, so specBuilt lets go what was made by then, the
// same way, and throws the builder's own error unchanged: a credential minted for the run is revoked and a computer made
// for it let go, never left to the credential's 24 h ttl or the computer's lifetime. Each is let go at most once.
//
// The tools' end sweeps the run's scratch only while the claim still holds (`stillHolds`, the runner's fence on the claim:
// LoopDeps.stillHolds), asked by the end at its sweep, after its background processes are ended: a lost claim's run
// folder may be a later claim's by then, its scratch at the same paths. A fence not given, or one that throws, sweeps
// nothing: unknown is never taken for held. Background processes are ended either way, but where the computer they run
// on is kept at a park, or left at a lost claim for the runner's next claim of the run.
import type { ParkCause } from "../workspace/computer-kept.js";
import { logLine } from "../print.js";
import { BEFORE_LET_GO_MS } from "./loop-contract.js";
import type { Unanswered } from "../computer-calls.js";
import type { LetGoFound } from "../workspace/computer-for-claim.js";

/** One part a spec holds, by how it is let go. */
type Held = {
  /** `sweep`: asked by the end at its sweep, whether it sweeps the run's scratch (RunTools.end): only where the claim
   *  still holds. */
  readonly tools?: { end(options: { readonly sweep: () => Promise<boolean>; readonly cut?: AbortSignal; readonly givenUp?: AbortSignal }): Promise<void>; unanswered?(): Unanswered | undefined; waiting?(): boolean };
  /** The close's cut of the step before a computer is let go (AdapterRun.letGoCut). */
  readonly letGoCut?: () => AbortSignal;
  /** In a close, how long at most the computer's sign of life is waited for after that step (AdapterRun.letGoAskMs). */
  readonly letGoAskMs?: () => number | undefined;
  /** The runner's fence on the claim (LoopDeps.stillHolds): whether this runner still holds it, read at the tools' end. */
  readonly stillHolds?: () => boolean | Promise<boolean>;
  /** The run's checkout of its pull request (pr-checkout.ts), removed from its folder while the Workspace still answers. */
  readonly checkout?: { end(): Promise<void>; readonly needsNewComputer?: true } | undefined;
  /** `park`: its release at the run's park, for its cause, true when it kept the computer (computer-for-claim.ts
   *  ClaimComputer.park). `leave`: its release at a claim lost while the runner goes on, true when it left the computer
   *  running for the runner's next claim (ClaimComputer.leave). Each runs `beforeLetGo` before it lets a computer go
   *  because it keeps nothing. `release`: given `beforeLetGo`, one that reads it asks it what was found. `computer`: the
   *  computer the claim has, absent where it has none. */
  readonly computer?: { readonly computer?: unknown; release(why?: "released", beforeLetGo?: () => Promise<LetGoFound>): Promise<void>; park?(cause: ParkCause, beforeLetGo?: () => Promise<LetGoFound>, cut?: AbortSignal): Promise<boolean>; parkUnsaved?(): Promise<boolean>; leave?(beforeLetGo?: () => Promise<LetGoFound>): Promise<boolean>; readonly keeps?: string };
  /** The runner's word that it lost the claim while it goes on claiming (LoopDeps.claimLost), read at the release. */
  readonly lost?: () => boolean;
  /** Whether this claim's gate turned the run's computer off for the rest of the run (RunGate.computerOff): a park lets
   *  it go instead of keeping it, since no later claim of the run attaches it. */
  readonly computerOff?: () => boolean;
  /** The claim's Archil step: its revoke at an end that keeps nothing, and where that fails, its remove left for the
   *  janitor (ArchilClaim.leave). */
  readonly archil?: { revoke(): Promise<void>; leave?(): Promise<void> } | undefined;
  /** Project folder sync-back on claim release, running while the workspace still answers. */
  readonly project?: { end(): Promise<void> } | undefined;
  readonly ws?: { end(): Promise<void> };
  /** The claim's Archil keys, dropped from memory last, once nothing more reads the disk (pi's spec: only those a
   *  runner's close left for the park). */
  readonly keys?: { release(): void } | undefined;
  /** The run's model login its host supplied (host-model-login.ts), dropped at every release: a later claim asks anew,
   *  with a key pair of its own. */
  readonly hostLogin?: { release(): void } | undefined;
  /** The CLI's files on this machine for this claim (its private folder in the run's scratch), swept once the rest is let
   *  go: every claim lays its own again, the harness's state coming back from the run's journal. */
  readonly scratch?: { sweep(): Promise<void> } | undefined;
  /** The claim's GitHub tokens from its operator (operator-github.ts): revoked at every release, a park's too (a later
   *  claim asks for its own). */
  readonly github?: { release(): Promise<void> } | undefined;
  /** What the spec hands the loop, which lets it go itself (the claim's MCP): let go here only when the build throws. */
  readonly passed?: { release(): void } | undefined;
};

const words = (error: unknown): string => (error as Error)?.message ?? String(error);

export type ClaimReleaseOutcome =
  | { readonly kind: "none" | "released" | "kept" | "left" }
  | { readonly kind: "failed"; readonly reason: string };

/** The parts a run's spec holds, and their one release. */
export class SpecHolds {
  #held: Held = {};
  #log: (line: string) => void = () => {};
  #released: Promise<ClaimReleaseOutcome> | undefined;
  #releaseReported = false;
  #checkoutEnded: Promise<void> | undefined;
  #toolsEnded: Promise<void> | undefined;
  /** The checkout removed (or none to remove) and the tools' end over: nothing is left to ask of the computer. */
  #removed = false;
  /** Pulled as the tools' end is given up (#giveUp): its calls are cut, and what it does after is not acted on. */
  readonly #givenUp = new AbortController();
  /** The claim has a pull request's checkout: the release removes it and only a claim on a new computer can make it
   *  again (the spec holds the checkout's answer after, unmarked). */
  #checkoutNeedsNewComputer = false;

  /** Where a step that fails is said: the spec's own log. */
  logTo(log: (line: string) => void): void {
    this.#log = log;
  }

  /** `parts`, held from now until the release. */
  hold(parts: Held): void {
    if (parts.checkout?.needsNewComputer) this.#checkoutNeedsNewComputer = true;
    this.#held = { ...this.#held, ...parts };
  }

  /** Everything held let go, once: the tools' end (background processes ended, scratch swept while the claim holds),
   *  the pull request's checkout removed, the computer, the Archil mount credential (idempotent: the computer's release
   *  revokes it too), the Workspace's end, the CLI's scratch, then the claim's keys where they are held. A second call
   *  waits for the first and does nothing more. At a park (`parked`, its cause: a runner's shutdown is one, the run going
   *  to another runner's claim, loop/release.ts), a computer that keeps (a desktop, a
   *  phone or a sandbox) is kept for the resume first: the tools' end is left out (the processes they started and their
   *  output live on it) and so is the revoke (its mount writes on); a keep that fails lets it go as above, the tools'
   *  end and the checkout's removal before the computer (ClaimComputer.park's `beforeLetGo`, waited for
   *  BEFORE_LET_GO_MS at most). Every computer that may not be kept gets the same step before its release, at a park
   *  (a shutdown is one) or a lost claim: one no park keeps, one this claim's gate turned off (computerOff), and one a
   *  shutdown lets go for the run's pull request checkout. A claim the runner lost while it goes on claiming (`lost`)
   *  leaves such a computer running for the runner's next claim of the run instead, the same way (ClaimComputer.leave):
   *  that claim may take it back with what runs on it. */
  release(how?: { readonly parked?: ParkCause }): Promise<ClaimReleaseOutcome> {
    return (this.#released ??= this.#releaseAll(how?.parked));
  }

  /** Report a failed release once through the spec's redacted log. */
  reportRelease(outcome: ClaimReleaseOutcome): void {
    if (outcome.kind !== "failed" || this.#releaseReported) return;
    this.#releaseReported = true;
    this.#log(logLine("claim_computer_release_failed", { level: "warn", reason: outcome.reason }));
  }

  /** The tools' end, once: the run's background commands stopped, scratch swept while the claim still holds. The end and
   *  the release share it. */
  #endTools(cut?: AbortSignal): Promise<void> {
    return (this.#toolsEnded ??= (async () => {
      const tools = this.#held.tools;
      const givenUp = this.#givenUp.signal;
      if (tools) await tools.end({ sweep: async () => (await this.stillHolds()) && !givenUp.aborted, ...(cut ? { cut } : {}), givenUp });
    })().catch((error: unknown) => {
      if (!this.#givenUp.signal.aborted) this.#log(`the run's tools' end failed: ${words(error)}`);
    }));
  }

  /** Whether the claim still holds, by the runner's fence: false where none was given or it throws (logged). What the
   *  tools' end and a project capture's settle ask at their sweeps. */
  async stillHolds(): Promise<boolean> {
    const fence = this.#held.stillHolds;
    if (fence === undefined) return false;
    try {
      return (await fence()) === true;
    } catch (error) {
      this.#log(`the claim's fence could not be read, so the run's scratch is left: ${words(error)}`);
      return false;
    }
  }

  /** Whether the runner lost the claim while it goes on claiming: false where it gave no word, or its word throws. */
  #lost(): boolean {
    try {
      return this.#held.lost?.() === true;
    } catch {
      return false;
    }
  }

  /** The pull request's checkout removed: the run's end calls it before it commits, so a run never reads final while
   *  its folder still holds the pull request's code. The run's commands are stopped first (a background command still
   *  writing under repo/ would race the removal). The release finds it done and waits for it. A removal that fails is
   *  logged and not kept as done: the release tries it again. */
  endCheckout(): Promise<void> {
    return this.#endCheckout();
  }

  #endCheckout(cut?: AbortSignal): Promise<void> {
    if (this.#checkoutEnded) return this.#checkoutEnded;
    // One given up (#giveUp) is no longer the run's: it removes nothing and says nothing from then on.
    const ending: Promise<void> = this.#endTools(cut)
      .then(async () => {
        if (this.#checkoutEnded !== ending) return;
        await this.#held.checkout?.end();
        if (this.#checkoutEnded === ending) this.#removed = true;
      })
      .catch((error: unknown) => {
        if (this.#checkoutEnded !== ending) return;
        this.#log(words(error));
        this.#checkoutEnded = undefined;
      });
    return (this.#checkoutEnded = ending);
  }

  /** What the tools' end and the checkout's removal did not reach goes with the computer: their calls of it are cut, so
   *  nothing more is sent to it for them, their late answers log and sweep nothing, and the removal tried after the
   *  release (#removeAgain) does not wait for them. */
  #giveUp(): void {
    this.#givenUp.abort(new Error("the step before the computer is let go was given up"));
    this.#toolsEnded = Promise.resolve();
    this.#checkoutEnded = undefined;
  }

  /** What the release is told of the computer after the step (LetGoFound): `silent`, and in a close how long its sign of
   *  life is waited for. */
  #found(silent: boolean): LetGoFound {
    const askMs = this.#held.letGoAskMs?.();
    return { ...(silent ? { silent: true } : {}), ...(askMs === undefined ? {} : { askMs }) };
  }

  /** The step run before a computer that is not kept is let go at a park or a lost claim: endCheckout, waited for
   *  BEFORE_LET_GO_MS at most, and in a close only until its cut (Held.letGoCut), which cuts the end's calls too. Past
   *  either it rejects, its error holding `found`, and the end is given up (#giveUp). Where the run's end got no answer,
   *  or no time is left before the cut, the computer is not asked for the step: one line says whether the tools ended is
   *  not known. The computer is silent only where a call ran out of its own time or found its connection gone, one still
   *  out at BEFORE_LET_GO_MS among them: never for a cut of ours, a call not made, or an error it answered. */
  async #endBeforeLetGo(): Promise<LetGoFound> {
    const { tools } = this.#held;
    const silent = (): boolean => tools?.unanswered?.() === "silent";
    const cut = this.#held.letGoCut?.();
    const unasked = tools?.unanswered?.()
      ? "the run's end got no answer from its computer, so it is not asked to end the run's tools again"
      : cut?.aborted && !this.#removed ? "no time is left before the close's cut to end the run's tools on its computer" : undefined;
    if (unasked !== undefined) {
      const unheard = silent();
      if (!this.#removed) this.#giveUp();
      this.#log(`${unasked}: whether they ended is not known`);
      return this.#found(unheard);
    }
    if (this.#removed) return this.#found(false);
    let timer: NodeJS.Timeout | undefined;
    let onCut = (): void => {};
    const late = new Promise<never>((_, reject) => {
      const giveUp = (within: string, unheard: boolean): void => {
        this.#giveUp();
        reject(Object.assign(new Error(`the run's tools and checkout did not end ${within}`), { found: this.#found(unheard) }));
      };
      timer = setTimeout(() => giveUp(`within ${BEFORE_LET_GO_MS / 1000} s`, silent() || tools?.waiting?.() === true), BEFORE_LET_GO_MS);
      onCut = () => giveUp("before the close's cut", silent());
      // Heard before the end's calls hear it: a call it cuts is answered after the end is given up.
      cut?.addEventListener("abort", onCut, { once: true });
    });
    try {
      await Promise.race([this.#endCheckout(cut), late]);
    } finally {
      clearTimeout(timer);
      cut?.removeEventListener("abort", onCut);
    }
    return this.#found(silent());
  }

  /** The checkout's removal tried once more, the computer let go, where the step before it did not remove it, whoever ran
   *  that step (a park, a leave or the release): only while the claim still holds (one that does not may share the run's
   *  folder with the next claim, so nothing is done). Waited for BEFORE_LET_GO_MS at most, in a close no longer than the
   *  computer's sign of life is (Held.letGoAskMs): it may queue behind the removal given up, and the release does not
   *  wait that out. One line says where the folder stayed. */
  async #removeAgain(): Promise<void> {
    const { checkout } = this.#held;
    if (this.#removed || !checkout || !(await this.stillHolds())) return;
    const ms = this.#held.letGoAskMs?.() ?? BEFORE_LET_GO_MS;
    let over = false;
    const stayed = (why?: string): void => {
      if (!over && why !== undefined) this.#log(`the run's checkout stayed in its folder: ${why}`);
      over = true;
    };
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.resolve().then(() => checkout.end()).then(() => stayed(), (error: unknown) => stayed(words(error))),
      new Promise<void>((resolve) => void (timer = setTimeout(() => (stayed(`its removal did not end within ${ms / 1000} s`), resolve()), ms))),
    ]);
    clearTimeout(timer);
  }

  async #releaseAll(parked: ParkCause | undefined): Promise<ClaimReleaseOutcome> {
    const { computer, archil, project, ws, scratch, keys, github, hostLogin } = this.#held;
    // Its host's login dropped first: nothing more is handed from it, whatever the rest of the release does.
    hostLogin?.release();
    const log = this.#log;
    // Nothing more asked of the operator, and every token it gave revoked, best effort: started first, beside the rest of
    // the release, and waited on at its end (each revoke is bounded, operator-github.ts REVOKE_MS), so a runner that
    // exits once its claims are let go has sent every revoke first.
    const revoked = github?.release().catch((error: unknown) => log(`the run's GitHub tokens could not be revoked: ${words(error)}`));
    // At a shutdown, a run with a pull request's checkout lets its computer go: the release removes the checkout, and
    // beside a kept one it may not be made again (a kept computer is given no token, and its mount holds the folder).
    const newComputer = parked === "shutdown" && this.#checkoutNeedsNewComputer;
    const off = this.#held.computerOff?.() === true;
    const keepable = computer?.keeps !== undefined && !off && !newComputer;
    // For a park or a leave that finds it keeps nothing: it lets the computer go itself, which the tools' end asks.
    let stepRan = false;
    const beforeLetGo = (): Promise<LetGoFound> => ((stepRan = true), this.#endBeforeLetGo());
    // The run's end got no answer from the computer: it is not kept for files the last save left, and goes as any other
    // that doesn't answer (the release takes that keep's row and note off).
    const silent = this.#held.tools?.unanswered?.() === "silent";
    const parkedHere = parked !== undefined && keepable && computer?.park
      ? await computer.park(parked, beforeLetGo, parked === "shutdown" ? this.#held.letGoCut?.() : undefined).catch((error: unknown) => {
          log(`the run's computer could not be kept: ${words(error)}`);
          return false;
        })
      // At the run's end: kept only where the end's last save failed and it was kept for that (finalSync.keepUnsaved).
      : parked === undefined && keepable && !silent && !this.#checkoutNeedsNewComputer && computer?.parkUnsaved
        ? await computer.parkUnsaved().catch((error: unknown) => {
            log(`the run's computer could not be kept for its files: ${words(error)}`);
            return false;
          })
        : false;
    const left = !parkedHere && parked === undefined && keepable && computer?.leave && this.#lost()
      ? await computer.leave(beforeLetGo).catch((error: unknown) => {
          log(`the run's computer could not be left for the runner's next claim: ${words(error)}`);
          return false;
        })
      : false;
    const kept = parkedHere || left;
    // A computer that may not be kept is asked for no park or leave: at a park (a shutdown is one) or a lost claim the
    // same step runs here, and the release is handed what it found. With no computer there is none to let go, and the
    // checkout's removal is waited for.
    const has = computer?.keeps !== undefined || computer?.computer !== undefined;
    const step = has && !keepable && (parked !== undefined || this.#lost()) ? this.#endBeforeLetGo() : undefined;
    // A park that keeps the computer, or a lost claim that leaves it, leaves the tools' end out (and its checkout is
    // removed here, with no tools' end).
    if (kept) await (this.#checkoutEnded ?? this.#held.checkout?.end())?.catch((error: unknown) => log(words(error)));
    // A step past its limit is the release's to say, as a park's is.
    else if (step) await step.catch(() => undefined);
    // A park or a leave that kept nothing ran the step itself, and its computer is let go by now.
    else if (stepRan) await this.#removeAgain();
    else await this.endCheckout();
    let stepTaken = false;
    const failed = await (step ? computer?.release("released", () => ((stepTaken = true), step)) : computer?.release())?.then(
      () => undefined,
      (error: unknown) => ({ kind: "failed", reason: words(error) } as const),
    );
    // A release that asks for no step (a machine somebody else made) says nothing of one that failed: said here.
    if (!stepTaken) await step?.catch((error: unknown) => log(words(error)));
    // What a step given up, or one that failed, had not removed goes now that the computer has.
    if (step) await this.#removeAgain();
    if (!kept) {
      await archil?.revoke().catch(async (error: unknown) => {
        log(`the run's Archil mount credential could not be revoked: ${words(error)} (its remove is left for the janitor's next pass)`);
        await archil.leave?.().catch((left: unknown) => log(`the run's Archil mount credential's remove could not be left for the janitor, so it lapses at its ttl: ${words(left)}`));
      });
    }
    await project?.end().catch((error: unknown) => log(`the run's project folder sync failed: ${words(error)}`));
    await ws?.end().catch((error: unknown) => log(`the run's workspace end failed: ${words(error)}`));
    await scratch?.sweep().catch((error: unknown) => log(`the run's scratch folder could not be swept: ${words(error)}`));
    keys?.release();
    await revoked;
    return failed ?? { kind: parkedHere ? "kept" : left ? "left" : computer ? "released" : "none" };
  }

  /** What the spec would have handed the loop, let go: only a build that throws calls it. */
  releasePassed(): void {
    try {
      this.#held.passed?.release();
    } catch (error) {
      this.#log(`the run's MCP could not be let go: ${words(error)}`);
    }
  }
}

/** A spec built by `build`, which holds what it makes in the SpecHolds it is given; when it throws, everything held by
 *  then is let go (SpecHolds.release, then what it would have handed the loop) and its own error thrown, unchanged. */
export async function specBuilt<T>(build: (holds: SpecHolds) => Promise<T>): Promise<T> {
  const holds = new SpecHolds();
  try {
    return await build(holds);
  } catch (error) {
    holds.reportRelease(await holds.release());
    holds.releasePassed();
    throw error;
  }
}
