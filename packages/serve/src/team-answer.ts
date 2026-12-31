// What `list` and `read` of the team tool answer, held under the host's bound on a result (host-bounds.test.mjs measures
// each at its largest). Another run's words are of any length: each field is cut by the room it takes as JSON, and an
// answer that leaves something out says so, with how to get the rest.
import { cutJson } from "./email/answer.js";

/** The most characters, as JSON, of a file one `read` answers. */
export const FILE_PART = 48_000;
const WORDS_ROOM = 24_000;
const QUESTION_ROOM = 8_000;
const LETTER_ROOM = 8_000;
const LETTERS_ROOM = 24_000;
const FILES_ROOM = 24_000;
/** The most of a worker's last words `list` shows, of its state, of an agent's name and description, and of why a
 *  message came to nothing, and how many of those reasons. */
const SAID_SHOWN = 400;
const FIELD_SHOWN = 300;
const REASONS_SHOWN = 3;
/** The most workers `list` shows that much of each: past it, each worker's state, words and reasons share the same room. */
const WORKERS_WHOLE = 20;

const sizeOf = (text: string) => JSON.stringify(text).length - 2;

/** Those of `texts` that fit `room` from the first on, each cut to `each`. */
function fitting(texts: readonly string[], room: number, each: number): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const text of texts) {
    const cut = cutJson(text, each);
    if ((used += sizeOf(cut) + 3) > room) break;
    kept.push(cut);
  }
  return kept;
}

export type ReadOf = { readonly name: string; readonly runId: string; readonly state: string; readonly words: string; readonly question?: string; readonly letters: readonly string[]; readonly files: readonly string[] };
/** `read` with no path: of its messages the newest are kept, in the order they were written. */
export function readAnswer({ name, runId, state, words, question, letters, files }: ReadOf): string {
  const [last, asked] = [cutJson(words, WORDS_ROOM), question === undefined ? undefined : cutJson(question, QUESTION_ROOM)];
  const newest = fitting([...letters].reverse(), LETTERS_ROOM, LETTER_ROOM).reverse();
  const named = fitting(files, FILES_ROOM, FILES_ROOM);
  const whole = last === words && asked === question && newest.length === letters.length && newest.every((text, i) => text === letters[i]);
  return JSON.stringify({
    name, run_id: runId, state: cutJson(state, FIELD_SHOWN), last_words: last, ...(asked === undefined ? {} : { question: asked }), letters: newest, files: named,
    ...(newest.length < letters.length ? { older_letters_left_out: letters.length - newest.length } : {}),
    ...(named.length < files.length ? { files_left_out: files.length - named.length } : {}),
    ...(whole ? {} : { note: "Not all of its words fit here: have it write them to a file, and read that." }),
  });
}

/** `read` of one file, from place `from` on: a part that ends between two characters, and where the next one starts. */
export function filePartAnswer({ name, path, from, text }: { readonly name: string; readonly path: string; readonly from: number; readonly text: string }): string {
  let next = from;
  for (let used = 0; next < text.length;) {
    const ch = String.fromCodePoint(text.codePointAt(next)!);
    if ((used += sizeOf(ch)) > FILE_PART) break;
    next += ch.length;
  }
  return JSON.stringify({ name, path, from, text: text.slice(from, next), ...(next < text.length ? { next_from: next } : {}) });
}

export type ListedWorker = { readonly name: string; readonly agent?: string; readonly state: string; readonly run?: { readonly id: string; readonly costUsd: number | null; readonly lost: readonly string[]; readonly words: string } };
/** The lead's `list`: its workers, and the agents it may start. */
export function listAnswer(workers: readonly ListedWorker[], startable: readonly { readonly id: string; readonly name: string; readonly description?: string | null; readonly refused?: string | undefined }[], cap?: string): string {
  const short = (text: string) => cutJson(text, FIELD_SHOWN);
  const share = Math.min(1, WORKERS_WHOLE / workers.length);
  const [field, said] = [Math.floor(FIELD_SHOWN * share), Math.floor(SAID_SHOWN * share)];
  const own = (text: string) => cutJson(text, field);
  return JSON.stringify({
    ...(cap === undefined ? {} : { your_cap: cap }),
    workers: workers.map(({ name, agent, state, run }) => !run ? { name, agent, state: own(state) } : {
      name, run_id: run.id, agent, state: own(state), cost_usd: run.costUsd, ...(run.lost.length ? { messages_not_delivered: run.lost.slice(0, REASONS_SHOWN).map(own) } : {}), last_words: cutJson(run.words, said),
    }),
    you_may_start: startable.map((one) => ({ agent_id: one.id, name: short(one.name), ...(one.description ? { description: short(one.description) } : {}), ...(one.refused === undefined ? {} : { last_start_refused: short(one.refused) }) })),
  });
}
