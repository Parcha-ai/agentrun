// Who paid for each part of a session's conversation, where that can change between its turns (a person's ChatGPT plan,
// then a model key, then the plan again). A model's answer carries its reasoning sealed (`encrypted_content`), and Codex
// sends it back with every later request; the provider opens it only for the organization it was made under, and refuses
// the whole request otherwise. So a request leaves out the reasoning made under another payer: the messages, the calls
// and their results, which no payer seals, all stay, and so does the rollout, whole.
import { createHash } from "node:crypto";
import { parseLine } from "./rollout.js";

/** The journal stream of the session's payers: a record at its first drive, and at each whose payer is not the last's. */
export const PAYER_STREAM = "codex.payer";

/** One of them: `payer`, as the host names it, paid from line `lines` of thread `threadId`'s rollout on, and for every
 *  thread started since (`threadId` null: the session had none). */
export interface PayerRecord {
  readonly payer: string;
  readonly threadId: string | null;
  readonly lines: number;
}

/** The session's payer now, and what its requests leave out: the hash of each sealed content made under another. */
export interface SessionPayer {
  readonly payer: string;
  readonly others: Set<string>;
}

const hashOf = (content: string): string => createHash("sha256").update(content).digest("base64url");

/** Every `encrypted_content` in `value`, at any depth: a compacted line carries the items it replaced the history with. */
function* sealedIn(value: unknown): Generator<string> {
  if (Array.isArray(value)) for (const one of value) yield* sealedIn(one);
  else if (typeof value === "object" && value !== null) {
    for (const [key, one] of Object.entries(value)) {
      if (key === "encrypted_content" && typeof one === "string") yield one;
      else yield* sealedIn(one);
    }
  }
}

/** Reads `session.others` from thread `threadId`'s rollout `lines` and the session's payer `records`, and answers the
 *  record this drive adds: none while the payer is the last one's. Lines no record covers were made under another payer,
 *  as far as anyone knows. */
export function payerAt(session: SessionPayer, records: readonly PayerRecord[], threadId: string | undefined, lines: readonly string[]): PayerRecord | undefined {
  session.others.clear();
  const from: { payer: string | undefined; line: number }[] = [{ payer: undefined, line: 0 }];
  for (const record of records) {
    // Written before this thread was: its payer paid for the thread's first line on.
    if (record.threadId !== threadId) from.splice(0, from.length, { payer: record.payer, line: 0 });
    else from.push({ payer: record.payer, line: record.lines });
  }
  let at = 0;
  lines.forEach((line, index) => {
    while (at + 1 < from.length && from[at + 1]!.line <= index) at++;
    if (from[at]!.payer === session.payer || !line.includes('"encrypted_content"')) return;
    for (const content of sealedIn(parseLine(line)?.payload)) session.others.add(hashOf(content));
  });
  return records.at(-1)?.payer === session.payer ? undefined : { payer: session.payer, threadId: threadId ?? null, lines: lines.length };
}

/** A request's `input` without the items sealed under another payer (`others`). */
export function withoutOthers(input: unknown[], others: ReadonlySet<string>): unknown[] {
  if (others.size === 0) return input;
  return input.filter((item) => {
    const content = typeof item === "object" && item !== null ? (item as { encrypted_content?: unknown }).encrypted_content : undefined;
    return typeof content !== "string" || !others.has(hashOf(content));
  });
}
