// An answer a person gives from the device they hold, beside their words: the kinds this server takes, which a question
// may ask for (`wants`) and an answer hands over (`given`). Off by default. The server alone reads the setting: it keeps
// the kinds on each run it starts, so the run's tool names them on every claim, and it shows and takes only those that
// are on now. A question that wants something can always be answered in words, so a client that knows none of this can too.
//
// A file given as an answer is one of the message's files (runner/message-files.ts) and goes in with them. What is its own
// is kept here: it answers one question of one run, for good, and only for the caller who sent its bytes.
import { isDeepStrictEqual } from "node:util";
import { type InputIssue, invalid } from "./errors.js";
import type { Settings } from "./store/index.js";
import type { UploadStore } from "./uploads.js";

export const DEVICE_ANSWERS_ENV = "AGENTRUN_DEVICE_ANSWERS";
export const DEVICE_KINDS = ["file", "photo", "scan"] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

/** The content_type of a file each kind takes, as the upload named it. */
const TAKES: Record<DeviceKind, RegExp> = { file: /^/, photo: /^image\//i, scan: /^(image\/|application\/pdf\b)/i };

const known = (kind: unknown): kind is DeviceKind => (DEVICE_KINDS as readonly unknown[]).includes(kind);

/** The kinds in `value`, each once and in one order; any other entry is left out. */
export const deviceKindsOf = (value: unknown): readonly DeviceKind[] =>
  Array.isArray(value) ? DEVICE_KINDS.filter((kind) => value.includes(kind)) : [];

/** The kinds the operator turned on, separated by commas; none when unset. Throws, in words that name the setting, for a
 *  kind there is none of, and where the server takes no files on a message: every kind here is a file. */
export function deviceAnswersFrom(text: string | undefined, messageFiles: boolean): readonly DeviceKind[] {
  const named = (text ?? "").split(",").map((kind) => kind.trim()).filter(Boolean);
  const unknown = named.find((kind) => !known(kind));
  if (unknown !== undefined) throw new Error(`${DEVICE_ANSWERS_ENV} names ${JSON.stringify(unknown)}: the kinds are ${DEVICE_KINDS.join(", ")}`);
  if (named.length && !messageFiles) throw new Error(`${DEVICE_ANSWERS_ENV} is set, and files on a message are off: set AGENTRUN_MESSAGE_FILES=1 too, or unset it`);
  return deviceKindsOf(named);
}

/** A file an answer gives: the question's place, what it wants, and where the answer stands in the body, for a refusal. */
export type GivenFile = { readonly file: string; readonly question: number; readonly kind: DeviceKind; readonly at: number };

/** Checks each file `caller` gives as an answer to the question run `runId` asked at `askedAt`: ready, sent by them, a
 *  file of the type its kind takes. A file somebody else sent reads as one that is not there. Answers what ties each to its
 *  question, called right before the message is written: a file tied to another question before is refused, nothing
 *  written. The tie stays when the message is then not written: whether an answer that was lost arrived is not known, so
 *  its file never goes to another question. */
export async function answerFiles(uploads: UploadStore, settings: Pick<Settings, "putIfAbsent">, caller: string | undefined, runId: string, askedAt: string, given: readonly GivenFile[]): Promise<() => Promise<void>> {
  const field = (one: GivenFile) => `answers[${one.at}].given.file`;
  const issues = (await Promise.all(given.map(async (one): Promise<InputIssue | undefined> => {
    const [file, by] = await Promise.all([uploads.get(one.file), uploads.sentBy(one.file)]);
    if (!file || (file.status === "ready" && by !== (caller ?? ""))) return { field: field(one), reason: "not_an_option", message: "There is no such file of yours: send it with POST /v2/files, then answer with the id that gives." };
    if (file.status !== "ready") return { field: field(one), reason: "invalid", message: "The file is not ready: send its bytes first." };
    if (!TAKES[one.kind].test(file.content_type)) return { field: field(one), reason: "invalid", message: `The question wants a ${one.kind}: ${one.kind === "photo" ? "a file whose content_type starts with image/" : "a PDF, or a file whose content_type starts with image/"}.` };
    return undefined;
  }))).filter((issue) => issue !== undefined);
  if (issues.length) throw invalid(issues);
  return async () => {
    for (const one of given) {
      const tie = { run_id: runId, asked_at: askedAt, question: one.question };
      if (!isDeepStrictEqual(await settings.putIfAbsent(`answer_file|${one.file}`, tie), tie)) {
        throw invalid([{ field: field(one), reason: "not_allowed", message: "This file was given as the answer to another question: send it again as a new file." }]);
      }
    }
  };
}
