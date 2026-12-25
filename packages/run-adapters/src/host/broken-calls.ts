// The end of a turn whose model keeps sending a tool call broken off before its arguments end. The agent runs none of
// them, tells the model so and asks again, each try paid, with no bound of its own. So the model proxy counts the answers
// in a row, up to the end of a request's conversation, whose tool calls are all broken: past BROKEN_CALLS_MOST the next
// request is refused, unsent and unbooked. The count is read from the request itself, so it holds across processes, and a
// sub-agent's or a summary's conversation has its own. A call is broken by its form alone, never by what a tool said of it.

/** The most answers in a row that may hold only broken tool calls. */
export const BROKEN_CALLS_MOST = 5;
export const BROKEN_CALLS_CODE = "BROKEN_TOOL_CALLS";
export const BROKEN_CALLS = "The model kept sending an incomplete tool call. None of these calls was run. Try again in a few minutes.";

type Item = { readonly [key: string]: unknown };
/** One piece of a conversation: a call of the model's, its words, or an `edge` between two of its answers. */
type Piece = "whole" | "broken" | "words" | "edge" | undefined;
const itemOf = (value: unknown): Item => (typeof value === "object" && value !== null ? (value as Item) : {});

/** The row at the end of `pieces`, given last first. An answer with a broken call and no whole one counts, words beside it
 *  or not; one with a whole call, or with words and no call, ends the row. */
function rowOf(pieces: Iterable<Piece>): number {
  let row = 0;
  let broken = false;
  let words = false;
  for (const piece of pieces) {
    if (piece === "whole") return row;
    if (piece === "broken") broken = true;
    if (piece === "words") words = true;
    if (piece !== "edge") continue;
    if (words && !broken) return row;
    if (broken) row++;
    broken = words = false;
  }
  return broken ? row + 1 : row;
}

/** Whether a call's arguments, as text, do not parse. Empty ones are how some models call a tool that takes none. */
export function unparsed(text: unknown): boolean {
  if (typeof text !== "string" || text.trim() === "") return false;
  try {
    JSON.parse(text);
    return false;
  } catch {
    return true;
  }
}

/** The row of a Responses body. `broken`: how its client marks a call, by default its arguments sent back as they came. A
 *  custom call's input is plain text, which has no form to be broken: it counts as whole. */
export function responsesBrokenRow(body: Item, broken: (call: Item) => boolean = (call) => unparsed(call.arguments)): number {
  const input = Array.isArray(body.input) ? (body.input as unknown[]) : [];
  function* pieces(): Generator<Piece> {
    for (let i = input.length - 1; i >= 0; i--) {
      const item = itemOf(input[i]);
      const type = item.type ?? "message";
      if (type === "message") yield item.role === "assistant" ? "words" : "edge";
      else if (type === "function_call") yield broken(item) ? "broken" : "whole";
      else if (typeof type === "string" && type.endsWith("_call")) yield "whole";
      else if (typeof type === "string" && type.endsWith("_output")) yield "edge";
    }
  }
  return rowOf(pieces());
}

/** The row of a Messages body. `broken`: how its client marks a call. */
export function messagesBrokenRow(body: Item, broken: (call: Item) => boolean): number {
  const messages = Array.isArray(body.messages) ? body.messages.map(itemOf) : [];
  const blocksOf = (message: Item): readonly unknown[] => (Array.isArray(message.content) ? message.content : [{ type: "text", text: message.content }]);
  function* pieces(): Generator<Piece> {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]!.role !== "assistant") {
        yield "edge";
        continue;
      }
      for (const block of blocksOf(messages[i]!).map(itemOf)) {
        if (block.type === "tool_use") yield broken(block) ? "broken" : "whole";
        else if (block.type === "server_tool_use") yield "whole";
        else if (block.type === "text") yield "words";
      }
    }
  }
  return rowOf(pieces());
}

/** One session's count, by conversation (undefined: the main one). A conversation once refused stays so, whatever its
 *  client writes into it or cuts from it, until the engine says it was given something new. */
export function brokenCallCount(): {
  /** The harness gave its client a message, or one for `conversation` alone: the broken calls before it do not count. */
  given(conversation?: string): void;
  /** Whether a request of `conversation` that ends in `row` broken answers is refused. `task`: the work a sub-agent does
   *  now, as its client names it in each request; another one is something new. */
  refuses(conversation: string | undefined, row: number, task?: string): boolean;
} {
  /** `noted`: the row's part that does not count. `messages`: how many messages it had been given. */
  const known = new Map<string | undefined, { noted: number; messages: number; task?: string; refused: boolean }>();
  const own = new Map<string, number>();
  let all = 0;
  return {
    given: (conversation) => {
      if (conversation === undefined) all++;
      else own.set(conversation, (own.get(conversation) ?? 0) + 1);
    },
    refuses: (conversation, row, task) => {
      const messages = all + (conversation === undefined ? 0 : own.get(conversation) ?? 0);
      const now = known.get(conversation) ?? { noted: 0, messages: 0, refused: false };
      known.set(conversation, now);
      if (messages !== now.messages || task !== now.task) Object.assign(now, { noted: row, messages, task, refused: false });
      now.noted = Math.min(now.noted, row);
      now.refused ||= row - now.noted >= BROKEN_CALLS_MOST;
      return now.refused;
    },
  };
}
