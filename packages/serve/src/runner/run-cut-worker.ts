// The cuts of a run's journal writes (run-cut-pool.ts), in a worker thread: each text a write holds, cut by the redactor
// its spec makes again from its values, so a write of megabytes holds this thread and never the runner's, whose event
// loop renews every claim it holds. One job at a time, each answered by its id: each text's cut, in the order given, or
// the name of what it threw (never its message, which may quote a text).
import { parentPort } from "node:worker_threads";
import { createHash } from "node:crypto";
import { answersCutOf, carriedCutOf, heldRedactorOf, type Redact } from "./redact.js";
import type { CutSpec } from "./run-cut-pool.js";

export type RunCutJob = { readonly id: number; readonly specs: readonly CutSpec[]; readonly texts: readonly (readonly string[])[] };
export type RunCutReply = { readonly id: number; readonly cut: readonly (readonly string[])[] } | { readonly id: number; readonly failed: string };

/** The redactors made for the specs seen lately, by a digest of each spec: a carried cut keeps the cuts it made of texts
 *  it reads again (requestCut), as the runner's own did. */
const made = new Map<string, Redact>();
const MADE_MAX = 32;

function redactorOf(spec: CutSpec): Redact {
  const key = createHash("sha256").update(JSON.stringify(spec)).digest("hex");
  const had = made.get(key);
  if (had) return had;
  const cut = spec.kind === "carried" ? carriedCutOf(spec.values) : spec.kind === "answers" ? answersCutOf(heldRedactorOf(spec.base, spec.held)) : heldRedactorOf(spec.base, spec.held);
  if (made.size >= MADE_MAX) made.delete(made.keys().next().value!);
  made.set(key, cut);
  return cut;
}

parentPort?.on("message", (job: RunCutJob) => {
  let reply: RunCutReply;
  try {
    reply = { id: job.id, cut: job.specs.map((spec, at) => (job.texts[at] ?? []).map(redactorOf(spec))) };
  } catch (error) {
    reply = { id: job.id, failed: error instanceof Error ? error.name : "unknown" };
  }
  parentPort!.postMessage(reply);
});
