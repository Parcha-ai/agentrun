// The held-files cut (held-files.ts heldCuts) of a run's big write, or of a piece a sync streams, in a worker thread: a
// file of megabytes that is not text is read for every held value in one pass (bytesHold), seconds a MiB of it, and on
// the runner's thread that pass held its event loop, its heartbeat and every claim it held, until a supervisor killed it.
// One job at a time, each answered by its id: the data as it came (`same`), its cut, a refusal's words, whether bytes
// hold a value, or the name of what it threw (never its message, which may quote the data).
import { createHash } from "node:crypto";
import { parentPort } from "node:worker_threads";
import { cutSecrets } from "../redact/secrets.js";
import type { heldCuts } from "./held-files.js";

/** The redactor the worker makes again: the runner's (heldRedactor over a base of `base` with `held` held). */
export type HeldCutSpec = { readonly base: readonly string[]; readonly held: readonly string[] };

export type HeldCutJob =
  | { readonly id: number; readonly kind: "image"; readonly data: string; readonly values: readonly string[] }
  | { readonly id: number; readonly kind: "data"; readonly spec: HeldCutSpec; readonly data: Uint8Array | string }
  | { readonly id: number; readonly kind: "holds"; readonly spec: HeldCutSpec; readonly bytes: Uint8Array };

export type HeldCutReply =
  | { readonly id: number; readonly same: true }
  | { readonly id: number; readonly data: Uint8Array | string }
  | { readonly id: number; readonly refused: string }
  | { readonly id: number; readonly holds: boolean }
  | { readonly id: number; readonly failed: string };

/** The cuts made for the specs seen lately, by a digest of each spec. */
const made = new Map<string, ReturnType<typeof heldCuts>>();
const MADE_MAX = 8;

async function cutsOf(spec: HeldCutSpec): Promise<ReturnType<typeof heldCuts>> {
  const key = createHash("sha256").update(JSON.stringify(spec)).digest("hex");
  const had = made.get(key);
  if (had) return had;
  // An image-only worker needs just the matcher, including in a short-lived run process.
  const { heldCuts } = await import("./held-files.js");
  const { heldRedactorOf } = await import("../runner/redact.js");
  const cuts = heldCuts(heldRedactorOf(spec.base, spec.held));
  if (made.size >= MADE_MAX) made.delete(made.keys().next().value!);
  made.set(key, cuts);
  return cuts;
}

/** `job` answered: never throws. */
export async function heldCutAnswer(job: HeldCutJob): Promise<HeldCutReply> {
  try {
    if (job.kind === "image") {
      // The observer already bounds the image. Apply the answer matcher to the whole byte string
      // so split values and credential shapes count, but a long run of padding alone does not.
      const text = Buffer.from(job.data, "base64").toString("latin1");
      const cut = cutSecrets(text, job.values, Buffer.byteLength(text));
      return { id: job.id, holds: cut === "whole" || cut.spans.length > 0 };
    }
    const cuts = await cutsOf(job.spec);
    if (job.kind === "holds") return { id: job.id, holds: cuts.holds(Buffer.from(job.bytes.buffer, job.bytes.byteOffset, job.bytes.byteLength).toString("latin1")) };
    const got = cuts.data(job.data);
    if ("refused" in got) return { id: job.id, refused: got.refused };
    return got.data === job.data ? { id: job.id, same: true } : { id: job.id, data: got.data };
  } catch (error) {
    return { id: job.id, failed: error instanceof Error ? error.name : "unknown" };
  }
}

parentPort?.on("message", async (job: HeldCutJob) => parentPort!.postMessage(await heldCutAnswer(job)));
