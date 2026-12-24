// The runner's cuts of what a run writes to its journal (a commit's carried cut, runner.ts carriedOut; a stage from the
// run's process, run-child-host.ts journalTarget), off the runner's event loop. That loop renews every claim the runner
// holds: a cut of a write of megabytes made on it (a run's tool result, a script's output) held it for tens of seconds,
// every claim ran out unrenewed, and every run the runner held was lost with the one that wrote it.
//
// Only text crosses to the worker. The cut is made by the function that always made it (cutCarriedWrites, stagedCut),
// run twice here: first with redactors that change nothing and note each text they are asked to cut (a walk of the
// write, no cut made), then, once the worker (run-cut-worker.ts) has cut each of those texts with the same redactors
// made again from their values, with redactors that answer each text with the worker's cut. So the write comes out as
// the cut made here would make it, every non-text value of it as it came (a Buffer stays a Buffer). A text the worker
// was not given is never let through: the second pass throws.
//
// A write whose texts are at most INLINE_CUT_CHARS in all is cut here at once, as before: a cut that small takes
// milliseconds. Fail closed: a cut the worker does not finish within RUN_CUT_MS, or fails, refuses the write
// (RunCutUnserved); nothing of it is written, cut or uncut.
import { WorkerPool } from "../worker-pool.js";
import { serveFile } from "../serve-file.js";
import type { HeldRedact, Redact } from "./redact.js";
import type { RunCutReply } from "./run-cut-worker.js";

/** A redactor as the worker makes it again: the runner's (heldRedactor over a base of `base` with `held` held), that
 *  one's cut of a take's answers (answersCutOf), or a run's carried cut over `values` (carriedCutOf). */
export type CutSpec =
  | { readonly kind: "held"; readonly base: readonly string[]; readonly held: readonly string[] }
  | { readonly kind: "answers"; readonly base: readonly string[]; readonly held: readonly string[] }
  | { readonly kind: "carried"; readonly values: readonly string[] };

/** A redactor a cut uses: `local`, the one made here, and the spec the worker makes it again from (none when `local`
 *  cannot be made again: its values unknown, a test's own redactor; then it cuts here, as before). */
export type CutUse = { readonly local: Redact; readonly spec?: CutSpec };

/** The most characters of text a write may hold and still be cut on the runner's event loop. */
export const INLINE_CUT_CHARS = 16_384;

/** How long a write waits for its cut in the worker, its wait behind another write's included, before it is refused. */
export const RUN_CUT_MS = 120_000;

/** A write's cut not made: past RUN_CUT_MS, or the worker failed. The write is refused; its message names why, never a
 *  text of it. */
export class RunCutUnserved extends Error {
  override readonly name = "RunCutUnserved";
}

/** Counts of the cuts made, for a test: `inline` cut on the event loop and `pooled` in the worker, each with the most
 *  characters of text one write held (`inlineMost`, `pooledMost`). */
export const runCuts = { inline: 0, pooled: 0, inlineMost: 0, pooledMost: 0 };

/** The runner's own redactor as a cut use: made again from its layers when it knows them. */
export function heldUse(cut: HeldRedact): CutUse {
  const layers = cut.layers?.();
  return layers?.base ? { local: cut, spec: { kind: "held", base: layers.base, held: layers.held } } : { local: cut };
}

/** The cut use of the runner's redactor's cut of a take's answers (stagedCut): `answers`, made here of `cut`. */
export function answersUse(cut: HeldRedact, answers: Redact): CutUse {
  const layers = cut.layers?.();
  return layers?.base ? { local: answers, spec: { kind: "answers", base: layers.base, held: layers.held } } : { local: answers };
}

/** A run's carried cut (HeldRedact.carried) as a cut use: made again from its values. */
export function carriedUse(carried: Redact): CutUse {
  const values = carried.heldValues?.();
  return values ? { local: carried, spec: { kind: "carried", values } } : { local: carried };
}

type RunCutAsk = { specs: readonly CutSpec[]; texts: readonly (readonly string[])[] };
type RunCutDone = readonly (readonly string[])[];
let pool: WorkerPool<RunCutAsk, RunCutDone> | undefined;
const poolOf = () =>
  (pool ??= new WorkerPool<RunCutAsk, RunCutDone>(serveFile("dist/runner/run-cut-worker.js"), {
    noun: "journal cut",
    unserved: (why) => new RunCutUnserved(why),
    answer: (reply) => {
      const cut = reply as RunCutReply;
      return "failed" in cut ? { failed: cut.failed } : { value: cut.cut };
    },
  }));

/** Start imports while a computer boots. No journal text or redactor is handed to the worker here. */
export function warmRunCuts(): void {
  poolOf().warm();
}

/** `make(cuts)` with `uses`' redactors, its texts cut off the event loop when they are more than INLINE_CUT_CHARS in all
 *  and every use can be made again; else here, as before. `make` must ask for the same texts whatever its redactors
 *  answer (cutCarriedWrites and stagedCut do: what they cut is read from the write, never from a cut). */
export async function cutOffLoop<T>(uses: readonly CutUse[], make: (cuts: readonly Redact[]) => T, timeMs: number = RUN_CUT_MS): Promise<T> {
  const asked = uses.map(() => new Set<string>());
  let chars = 0;
  make(uses.map((use, at) => sameAs(use.local, (text) => {
    if (text && !asked[at]!.has(text)) {
      asked[at]!.add(text);
      chars += text.length;
    }
    return text;
  })));
  if (chars <= INLINE_CUT_CHARS || uses.some((use) => !use.spec)) {
    runCuts.inline += 1;
    runCuts.inlineMost = Math.max(runCuts.inlineMost, chars);
    return make(uses.map((use) => use.local));
  }
  runCuts.pooled += 1;
  runCuts.pooledMost = Math.max(runCuts.pooledMost, chars);
  const texts = asked.map((seen) => [...seen]);
  const cut = await poolOf().run({ specs: uses.map((use) => use.spec!), texts }, timeMs);
  const answers = texts.map((list, at) => new Map(list.map((text, i) => [text, cut[at]?.[i]] as const)));
  return make(uses.map((use, at) => sameAs(use.local, (text) => {
    if (!text) return text;
    const answer = answers[at]!.get(text);
    if (typeof answer !== "string") throw new RunCutUnserved("a text of the write was not among those cut");
    return answer;
  })));
}

/** How many times cutAhead makes an answer again before it is refused: each time adds the cut of what the last one asked. */
const AHEAD_ROUNDS = 8;

/** `make(redact)` with `redact` the cut of every one of `layers` in turn, its texts cut off the event loop (cutOffLoop):
 *  `make` runs with the cuts made so far, and again with those of the texts it asked for beside them, until it asks for
 *  none that is not among them. Only that last answer is given, so nothing uncut is ever in it. `make` must be pure; what
 *  it asks for may depend on a cut, as cutOffLoop's may not. */
export async function cutAhead<T>(layers: readonly HeldRedact[], make: (redact: Redact) => T): Promise<T> {
  const cuts = new Map<string, string>();
  for (let round = 0; round < AHEAD_ROUNDS; round += 1) {
    const asked = new Set<string>();
    const made = make((text) => {
      const cut = cuts.get(text);
      if (cut === undefined && text) asked.add(text);
      return cut ?? text;
    });
    if (!asked.size) return made;
    const texts = [...asked];
    let cut: readonly string[] = texts;
    for (const layer of layers) {
      const from = cut;
      cut = await cutOffLoop([heldUse(layer)], ([held]) => from.map((text) => held!(text)));
    }
    texts.forEach((text, at) => cuts.set(text, cut[at]!));
  }
  throw new RunCutUnserved("the texts to cut did not settle");
}

/** `cut` answering as `like` does to heldValues (what cutDeep reads a number by), not enumerable. */
function sameAs(like: Redact, cut: (text: string) => string): Redact {
  const values = like.heldValues;
  return values ? Object.defineProperty(cut, "heldValues", { value: values, enumerable: false }) : cut;
}

/** The stages already cut with the run's carried cut too (run-child-host.ts journalTarget, in the worker): the runner's
 *  fenced journal (runner.ts) writes these as they are, and cuts every other stage of the run's itself. */
const journalCuts = new WeakSet<object>();
/** `staged` (an object) marked as cut with its run's carried cut already. */
export function markCarriedCut<T>(staged: T): T {
  if (staged !== null && typeof staged === "object") journalCuts.add(staged);
  return staged;
}
/** Whether `staged` was marked by markCarriedCut. */
export const carriedCutAlready = (staged: unknown): boolean => staged !== null && typeof staged === "object" && journalCuts.has(staged);
