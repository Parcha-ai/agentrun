// The names of the tools a model request offers, read from the body as it is sent on: names alone, never a description,
// a schema or an argument. A reader of the run's record can so tell what the model could have called from what it called.

/** Past this many a list is not noted at all: a cut one would read as the whole of what was offered. */
export const OFFERED_MAX = 1_000;
/** The most names one session's records note, and one trace serves, over all its lists: past it a list is not known. A
 *  request's body is its client's, which could offer other tools on every request. */
export const OFFERED_TOTAL_MAX = 10_000;
/** A tool's name past this is not noted, never cut: a cut name would no longer be one the reader knows. */
const NAME_MAX = 200;

type Fields = Readonly<Record<string, unknown>>;
const fieldsOf = (value: unknown): Fields | undefined => (value !== null && typeof value === "object" ? (value as Fields) : undefined);

const nameOf = (tool: Fields): string | undefined =>
  // Chat Completions keeps a function's name one level down; a provider's own tool may carry only its type.
  [tool.name, fieldsOf(tool.function)?.name, tool.type].find((name): name is string => typeof name === "string" && name !== "");

/** Responses' input items that offer tools beside the body's own list: code mode's, and those a tool search found. */
const CARRIERS: ReadonlySet<unknown> = new Set(["additional_tools", "tool_search_output"]);

/** The tools `body` offers its model, each name once and sorted; none, when it lists none. Null where that cannot be
 *  said: past OFFERED_MAX, a name past NAME_MAX, or a group inside a group, which no provider has (a body's depth is its
 *  client's to choose). */
export function offeredTools(body: Fields): string[] | null {
  const names = new Set<string>();
  let known = true;
  const take = (tools: unknown, group?: string): void => {
    if (!Array.isArray(tools)) return;
    for (const tool of tools) {
      if (!known) return;
      const entry = fieldsOf(tool);
      if (!entry) continue;
      const name = nameOf(entry);
      // Gemini lists its functions in groups with no name of their own; Responses' namespaces hold tools of theirs.
      const held = [entry.functionDeclarations, entry.function_declarations, entry.tools].find(Array.isArray);
      if (held) {
        if (group !== undefined) known = false;
        else take(held, name === undefined ? "" : `${name}.`);
        continue;
      }
      // Gemini's built-in tools are a key each.
      for (const one of name === undefined ? Object.keys(entry) : [name]) {
        const full = `${group ?? ""}${one}`;
        names.add(full);
        if (full.length > NAME_MAX || names.size > OFFERED_MAX) known = false;
      }
    }
  };
  take(body.tools);
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      const entry = fieldsOf(item);
      if (entry && CARRIERS.has(entry.type)) take(entry.tools);
    }
  }
  return known ? [...names].sort() : null;
}

/** What a record says of its tools: a list, null where it says they are not known, undefined where it says nothing. */
export function offeredOf(value: unknown): string[] | null | undefined {
  return value === null || (Array.isArray(value) && value.every((name) => typeof name === "string")) ? value : undefined;
}

/** What tells one conversation's requests from another's on their records: a list stands for each later request of its
 *  conversation until the next one noted. */
export const offeredKey = (host: unknown, conversation: unknown): string => JSON.stringify([host ?? null, conversation ?? null]);
