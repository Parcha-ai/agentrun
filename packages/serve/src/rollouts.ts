// EXPERIMENTAL: a pane's session files as its CLI wrote them (Codex threads, pi sessions), for a reader that rebuilds
// them elsewhere (a transcript collector). Two reads, both on existing keys alone, so no migration:
//   GET /v2/rollouts                 the pane runs the caller reads (its workspace's, as GET /runs), newest first; `since`
//                                    keeps the runs started since then and the ones still going (Runs.paneRuns).
//   GET /v2/runs/{run_id}/rollouts   one pane run's pieces in the order they were appended, from `after` (an entry id),
//                                    read by the journal's own key (run_id, id): a reader keeps one cursor per run.
// The journal keeps a piece's text exactly as the CLI wrote it (the pane rebuilds its files from it at the next claim,
// runner/pane-loop.ts restoreThreads), so the text is cut here, at the read, by the run's one cut (run-cut.ts
// runCutValues), as its timeline is: a run whose cut cannot be read is refused (403), never answered uncut.
import { SERVED_JOURNAL } from "./store-reads/journal.js";
import type { Context } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type EntryQuery, type EntryRecord } from "@earendil-works/pi-durable";
import { ApiError, invalid } from "./errors.js";
import { MIN_SECRET, redactSecrets } from "./redact/secrets.js";
import { runCutValues } from "./run-cut.js";
import { WITHHELD_SIGN_IN } from "./run-view.js";
import { coveredLines, saidIn, speakersIn } from "./rollout-words.js";
import { ROLLOUT } from "./runner/pane-rollout.js";
import { carriedCutOf } from "./runner/redact.js";
import type { Store } from "./store/index.js";
import { FINAL_STATES } from "./store/store.js";

/** The most text one page of a run's pieces carries (UTF-8 bytes): a page stops before the piece that would pass it, but
 *  always carries at least one piece. */
export const ROLLOUT_PAGE_BYTES = 4 * 1024 * 1024;
/** The most journal entries one read of a run looks through for its pieces: a run whose pieces sit far apart answers a
 *  short page with has_more, never a long scan. */
export const ROLLOUT_SCAN = 5000;
/** How many entries one journal read takes at first, and at most: a piece can be up to the mirror's read (16 MiB), and a
 *  read loads its entries whole, so a read starts small, drops to one entry after a piece of a MiB or more, and doubles
 *  while its pieces stay small. */
const BATCH_FIRST = 4;
const BATCH_MOST = 128;
const BIG_PIECE = 1024 * 1024;
const LIMIT_MAX = 500;

function limitOf(url: URL): number {
  const given = url.searchParams.get("limit");
  if (given === null) return LIMIT_MAX;
  const n = Number(given);
  if (!/^\d+$/.test(given) || n < 1 || n > LIMIT_MAX) throw invalid([{ field: "limit", reason: "out_of_range", message: `limit is a whole number from 1 to ${LIMIT_MAX}` }]);
  return n;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

/** GET /v2/rollouts: the pane runs `scope` reads, newest first. */
export async function listRollouts(store: Store, url: URL, scope: { readonly workspace?: string }): Promise<Record<string, unknown>> {
  const limit = limitOf(url);
  const agent = url.searchParams.get("agent") ?? undefined;
  const sinceText = url.searchParams.get("since");
  const since = sinceText === null ? undefined : Date.parse(sinceText);
  if (since !== undefined && (!Number.isFinite(since) || !/^\d{4}-\d{2}-\d{2}T/.test(sinceText!))) throw invalid([{ field: "since", reason: "invalid", message: "since is a date-time (RFC 3339), such as 2026-12-09T00:00:00Z" }]);
  const afterText = url.searchParams.get("after");
  let after: { startedAt: number; id: string } | undefined;
  if (afterText !== null) {
    try {
      const [startedAt, id] = JSON.parse(Buffer.from(afterText, "base64url").toString("utf8")) as [unknown, unknown];
      if (typeof startedAt !== "number" || typeof id !== "string") throw new Error("shape");
      after = { startedAt, id };
    } catch {
      throw invalid([{ field: "after", reason: "invalid", message: "after is the `cursor` of an earlier page, as it was answered" }]);
    }
  }
  const page = await store.runs.paneRuns({ ...scope, ...(agent ? { agentId: agent } : {}), ...(since !== undefined ? { since } : {}), ...(after ? { after } : {}), limit });
  const last = page.rows.at(-1);
  return {
    runs: page.rows.map((row) => ({ run_id: row.id, agent_id: row.agentId, harness: row.harness, state: row.state, started_at: iso(row.startedAt), ended_at: iso(row.endedAt) })),
    cursor: last ? Buffer.from(JSON.stringify([last.startedAt, last.id]), "utf8").toString("base64url") : afterText,
    has_more: page.more,
  };
}

type Piece = { entry_id: number; path: string; text: string };
const pieceOf = (entry: EntryRecord): Piece => {
  const data = entry.data as { path?: unknown; text?: unknown } | undefined;
  return { entry_id: Number(entry.id), path: typeof data?.path === "string" ? data.path : "", text: typeof data?.text === "string" ? data.text : "" };
};

/** The pieces of a page's files next to it, in the journal's order: those up to entry `beside.before`, or from entry
 *  `beside.from` on, as far as each that speaks on the page (`speakers`, by file: speakersIn) has said `letters` letters more
 *  there, the most a value can run over, and what it repeats. Bounded as a page is (ROLLOUT_SCAN entries, ROLLOUT_PAGE_BYTES). */
async function besides(journal: ReturnType<Store["readJournal"]>, speakers: ReadonlyMap<string, ReadonlyMap<string, number>>, beside: { before: number } | { from: number }, letters: number, context: Context): Promise<Piece[]> {
  const back = "before" in beside;
  const found: Piece[] = [];
  const wanting = new Map([...speakers].filter(([, own]) => own.size > 0).map(([path, own]) => [path, new Map([...own].map(([of, repeats]) => [of, letters + repeats]))]));
  let at = back ? beside.before : beside.from;
  let bytes = 0;
  for (let scanned = 0, batch = BATCH_FIRST; wanting.size > 0 && at >= 1 && scanned < ROLLOUT_SCAN && bytes < ROLLOUT_PAGE_BYTES;) {
    const query = { conversationId: ROOT_CONVERSATION_ID, ...(back ? { maxEntryId: at, order: "descending" } : { minEntryId: at, order: "ascending" }) } as unknown as EntryQuery;
    const page = await journal.scanEntries(query, Math.min(batch, ROLLOUT_SCAN - scanned), undefined, context);
    for (const entry of page.items as readonly EntryRecord[]) {
      at = Number(entry.id) + (back ? -1 : 1);
      scanned++;
      if (entry.kind !== ROLLOUT) continue;
      const piece = pieceOf(entry);
      const left = wanting.get(piece.path);
      if (!left) continue;
      found.push(piece);
      bytes += Buffer.byteLength(piece.text);
      for (const [of, count] of saidIn(piece.text)) {
        const more = left.get(of);
        if (more === undefined) continue;
        if (more > count) left.set(of, more - count);
        else left.delete(of);
      }
      if (left.size === 0) wanting.delete(piece.path);
    }
    if (page.next === undefined || page.items.length === 0) break;
    batch = Math.min(BATCH_MOST, batch * 2);
  }
  return back ? found.reverse() : found;
}

/** GET /v2/runs/{run_id}/rollouts: run `runId`'s pieces after entry `after`, cut by the run's cut. */
export async function runRollouts(deps: Parameters<typeof runCutValues>[0], store: Store, runId: string, url: URL, context: Context): Promise<Record<string, unknown>> {
  const limit = limitOf(url);
  const afterText = url.searchParams.get("after");
  if (afterText !== null && !/^\d{1,15}$/.test(afterText)) throw invalid([{ field: "after", reason: "invalid", message: "after is the `cursor` of an earlier page: a whole number" }]);
  const after = afterText === null ? 0 : Number(afterText);
  const launch = await store.runs.launch(runId).catch(() => undefined);
  const harness = (launch?.body as { pane?: unknown } | undefined)?.pane;
  if (typeof harness !== "string") throw new ApiError("not_found", `run ${runId} is no pane run: it has no rollouts`);
  const journal = store.readJournal(runId, SERVED_JOURNAL);
  const pieces: Piece[] = [];
  let bytes = 0;
  let last = after;
  let scanned = 0;
  // A pane queued and not yet claimed has no conversation: nothing to read yet, an empty page.
  let done = !(await journal.conversation(ROOT_CONVERSATION_ID, context));
  let batch = BATCH_FIRST;
  scan: while (!done && scanned < ROLLOUT_SCAN) {
    const query = { conversationId: ROOT_CONVERSATION_ID, minEntryId: (last + 1) as unknown as EntryQuery["minEntryId"], order: "ascending" } as EntryQuery;
    const page = await journal.scanEntries(query, Math.min(batch, ROLLOUT_SCAN - scanned), undefined, context);
    let biggest = 0;
    if (page.items.length === 0) { done = true; break; }
    for (const entry of page.items as readonly EntryRecord[]) {
      const id = Number(entry.id);
      if (entry.kind === ROLLOUT) {
        const piece = pieceOf(entry);
        const size = Buffer.byteLength(piece.text);
        biggest = Math.max(biggest, size);
        if (pieces.length > 0 && bytes + size > ROLLOUT_PAGE_BYTES) break scan;
        pieces.push(piece);
        bytes += size;
      }
      last = id;
      scanned++;
      if (pieces.length >= limit) break scan;
    }
    if (page.next === undefined) { done = true; break; }
    batch = biggest >= BIG_PIECE ? 1 : Math.min(BATCH_MOST, batch * 2);
  }
  // The cut after the pieces: it only grows, so it holds every value saved before they were read.
  const cut = await runCutValues(deps, store, runId);
  if (cut === "unreadable") throw new ApiError("forbidden", WITHHELD_SIGN_IN);
  // Each piece cut of the run's values in every form found in place, and of a head or tail that is a piece of one (a
  // line longer than the mirror's read goes in pieces, so a value can be split across two: carriedCutOf's ends cut, as
  // the runner's own cut of the journal makes it), then of every secret shape.
  const values = carriedCutOf(cut.values);
  // A value an agent says over several texts is covered in each of them first, with the texts just before this page and
  // just after it: a reader keeps a cursor and reads no page twice.
  const held = cut.values.filter((value) => value.length >= MIN_SECRET);
  if (held.length > 0 && pieces.length > 0) {
    const speakers = new Map<string, Map<string, number>>();
    for (const { path, text } of pieces) {
      const own = speakers.get(path) ?? new Map<string, number>();
      for (const [of, repeats] of speakersIn(text)) own.set(of, Math.max(own.get(of) ?? 0, repeats));
      speakers.set(path, own);
    }
    const letters = Math.max(...held.map((value) => value.length)) - 1;
    const before = after > 0 ? await besides(journal, speakers, { before: after }, letters, context) : [];
    const next = done ? [] : await besides(journal, speakers, { from: last + 1 }, letters, context);
    const over = (FINAL_STATES as readonly string[]).includes((await store.runs.get(runId))?.state ?? "");
    for (const path of speakers.keys()) {
      const own = [before, pieces, next].map((some) => some.filter((piece) => piece.path === path));
      const covered = coveredLines(own.flat().map((piece) => piece.text), held, !over);
      own[1]!.forEach((piece, n) => { pieces[pieces.indexOf(piece)] = { ...piece, text: covered[own[0]!.length + n]! }; });
    }
  }
  return {
    run_id: runId,
    harness,
    rollouts: pieces.map((piece) => {
      // Bounded by the cut text's own length: "[redacted]" is longer than an 8- or 9-byte value, and a text past its
      // bound is answered whole as "[redacted]", which would lose the rest of the piece.
      const once = values(piece.text);
      return { ...piece, text: redactSecrets(once, [], Math.max(1, Buffer.byteLength(once))) };
    }),
    cursor: String(last),
    has_more: !done,
  };
}
