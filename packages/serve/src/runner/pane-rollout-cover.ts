// What a pane's mirror writes of its CLI's session files (pane-loop.ts mirrorThreads), read as the agent said it: a
// carried value that runs over several of its messages is covered in each line before the line is journaled, as the
// reads cover it (rollout-words.ts), and so in the file a later claim restores. The runner's cut of the commit reads a
// line by itself (redact.ts rolloutCut).
import { begunIn, coveredLines, saidLines, speakersIn, withEnds } from "../rollout-words.js";
import { MIN_SECRET } from "../redact/secrets.js";

/** How long a line stays unwritten because its text ends in the first letters of a value, fewer than a cover takes
 *  (MIN_SECRET): the agent's next text tells. Past it, or at the claim's last mirror, the line is written as it is. */
export const HOLD_MS = 10_000;

/** By what says it (rollout-words.ts), how many letters of a value its last text ended in where they were covered. A
 *  piece carries it so the next claim, whose file holds the cover alone, knows where the value goes on. */
export type Open = Readonly<Record<string, number>>;

export type RolloutCover = {
  /** What is written of `text`, whole lines of the file at `path` read from byte `from`: its first `bytes`, covered.
   *  `written` is told once they are: until then the same bytes are covered the same again. */
  take(path: string, from: number, text: string, last: boolean): { text: string; bytes: number; open?: Open; written?(): void };
  /** The file at `path` as earlier claims wrote it, and what their pieces said was open, in their order. */
  seed(path: string, text: string, pieces: readonly { readonly text: string; readonly open?: unknown }[]): void;
};

type Told = { said: string; open: Record<string, number>; held?: { at: number; since: number } };

export function rolloutCover(values: () => readonly string[], now: () => number = Date.now): RolloutCover {
  const files = new Map<string, Told>();
  const toldOf = (path: string): Told => files.get(path) ?? files.set(path, { said: "", open: {} }).get(path)!;
  const lettersOf = (held: readonly string[]) => Math.max(MIN_SECRET, ...held.map((value) => value.length));
  return {
    seed(path, text, pieces) {
      const told = toldOf(path);
      for (const piece of pieces) {
        if (piece.open === undefined && !Object.keys(told.open).length) continue;
        for (const of of speakersIn(piece.text).keys()) delete told.open[of];
        if (piece.open !== null && typeof piece.open === "object") {
          for (const [of, count] of Object.entries(piece.open)) if (Number.isSafeInteger(count) && count >= MIN_SECRET) told.open[of] = count as number;
        }
      }
      // From a line's start on, so no part of one is read as a line.
      const from = text.length > SEED_CHARS ? text.indexOf("\n", text.length - SEED_CHARS) + 1 : 0;
      told.said = saidLines(text.slice(from), SEED_LETTERS);
    },
    take(path, from, text, last) {
      const held = values().filter((value) => value.length >= MIN_SECRET);
      if (!held.length) return { text, bytes: Buffer.byteLength(text) };
      const told = toldOf(path);
      // A file restored with a value's beginning covered: each that speaks reads on from the value it can have been.
      let said = told.said;
      for (const [of, count] of Object.entries(told.open)) {
        for (const value of held) {
          const before = count < value.length ? withEnds(said, { [of]: value.slice(0, count) }) : said;
          if (before === said || coveredLines([before, text], [value], true)[1] === coveredLines([said, text], [value], true)[1]) continue;
          said = before;
          break;
        }
      }
      let taken = text;
      if (!last) {
        const line = begunIn(said, text, held).reduce((first, one) => (one.count < MIN_SECRET && one.line !== undefined ? Math.min(first, one.line) : first), Infinity);
        if (line !== Infinity) {
          const before = text.split("\n").slice(0, line).map((one) => `${one}\n`).join("");
          const at = from + Buffer.byteLength(before);
          if (told.held?.at !== at) told.held = { at, since: now() };
          if (now() - told.held.since < HOLD_MS) taken = before;
        }
      }
      if (!taken) return { text: "", bytes: 0 };
      const covered = coveredLines([said, taken], held, true)[1]!;
      const spoke = speakersIn(taken);
      const open = Object.fromEntries(begunIn(said, taken, held).flatMap(({ of, count }) => (count >= MIN_SECRET && spoke.has(of) ? [[of, count]] : [])));
      const written = () => {
        for (const of of spoke.keys()) delete told.open[of];
        told.said = saidLines(said + taken, lettersOf(held));
      };
      return { text: covered, bytes: Buffer.byteLength(taken), ...(Object.keys(open).length ? { open } : {}), written };
    },
  };
}

/** How much of a restored file's end is read, and how many letters of each that speaks are kept of it: its values may
 *  not be known yet. */
const SEED_CHARS = 1024 * 1024;
const SEED_LETTERS = 64 * 1024;
