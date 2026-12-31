// What a question can want from the person's device, one file a kind beside this one and one table of them (index.ts).
// Pure: the console reads questions.ts, which reads these.

type Json = Record<string, unknown>;

/** What is wrong with a `given`: its field (empty: the whole of it) and why. */
export type GivenIssue = { readonly field: string; readonly reason: "missing" | "wrong_type" | "not_allowed" };

export interface DeviceKindSpec<Asks extends object = object> {
  /** What the agent's tool says of it. */
  readonly tool: string;
  /** The fields a question of this kind may carry beside `wants`, for the agent's tool and in the served document, and
   *  how they are read from the agent's call: what is no such field is left out. Undefined: nothing could be given to
   *  a question like that. The tool then asks nobody and tells the agent what the kind `needs`.
   *  `redact` covers what a question must not show: words of the agent that it changes are not carried. */
  readonly asks?: { readonly needs?: string; readonly tool: Json; readonly served: Json; read(item: Json, redact: (words: string) => string): Asks | undefined };
  /** What a question may carry beside those where the server also takes this kind while the agent works (`live`): the
   *  tool's field, and as the served document says it in a question and in an answer. */
  readonly live?: { readonly tool: Json; readonly served: Json; readonly given: Json };
  /** The answer is to the question's own words. One the person can't read whole, for it was covered or cut, goes out
   *  without `wants`, to be answered in words. */
  readonly whole?: true;
  /** What the answer gives, as the served document says it. */
  readonly given: Json;
  /** The most characters a `given` has as JSON, where the kind needs more than GIVEN_MAX. */
  readonly size?: number;
  /** The field that says a `given` is of this kind. */
  readonly mark: string;
  check(given: Json, asks: Asks): GivenIssue | undefined;
  /** What the agent reads. */
  line(given: Json, asks: Asks): string;
  /** What the agent reads under an answer that gave nothing of this kind, where words must not count for it: made by the
   *  server from what the answer carries, never from what it says. */
  readonly otherwise?: string;
  /** A run it was given to is its people's alone from then on: it is not exported and nothing is learned from it. In words,
   *  what such a run was given. */
  readonly stays?: string;
}

/** Signs that are not drawn, that end a line or that turn it around. */
export const invisible = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/gu;

/** A field that is there and not one of `known`. */
export const unknownField = (given: Json, known: readonly string[]): GivenIssue | undefined =>
  Object.keys(given).some((key) => !known.includes(key)) ? { field: "", reason: "not_allowed" } : undefined;

const TIME = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
/** A time with its zone, of a day the calendar has and an hour a day has (Date.parse takes 31 February as a day in
 *  March, and 24:00 as the next midnight). */
export const isTime = (value: unknown): value is string => {
  if (typeof value !== "string" || !TIME.test(value) || !Number.isFinite(Date.parse(value))) return false;
  const day = value.slice(0, 10);
  return new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);
};
