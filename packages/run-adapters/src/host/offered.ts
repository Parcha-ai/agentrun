// The names of the tools a model request offers, read from the body as it is sent on: names alone, never a description,
// a schema or an argument. A reader of the run's record can so tell what the model could have called from what it called.

/** Past this many a list is not noted at all: a cut one would read as the whole of what was offered. */
export const OFFERED_MAX = 1_000;
const NAME_MAX = 200;

const nameOf = (tool: Record<string, unknown>): string | undefined => {
  // Chat Completions keeps a function's name one level down; a provider's own tool may carry only its type.
  const inner = tool.function as { name?: unknown } | null | undefined;
  return [tool.name, inner?.name, tool.type].find((name): name is string => typeof name === "string" && name !== "");
};

/** The tools `body` offers its model, each name once and sorted; none, when it lists none. Undefined past OFFERED_MAX. */
export function offeredTools(body: Readonly<Record<string, unknown>>): string[] | undefined {
  const names = new Set<string>();
  const take = (tools: unknown, under = ""): void => {
    if (!Array.isArray(tools)) return;
    for (const tool of tools) {
      if (tool === null || typeof tool !== "object") continue;
      const entry = tool as Record<string, unknown>;
      // Gemini lists its functions in groups with no name of their own, and its built-in tools as a key each.
      const declared = entry.functionDeclarations ?? entry.function_declarations;
      if (Array.isArray(declared)) {
        take(declared, under);
        continue;
      }
      const name = nameOf(entry);
      // Responses' namespaces hold tools of their own.
      if (Array.isArray(entry.tools)) take(entry.tools, name === undefined ? under : `${under}${name}.`);
      else for (const one of name === undefined ? Object.keys(entry) : [name]) names.add(`${under}${one}`.slice(0, NAME_MAX));
    }
  };
  take(body.tools);
  return names.size > OFFERED_MAX ? undefined : [...names].sort();
}

/** `value`, a record's list of offered tools, or undefined when it is none. */
export function offeredOf(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((name) => typeof name === "string") ? value : undefined;
}

/** What tells one conversation's requests from another's on their records: a list stands for each later request of its
 *  conversation until the next one noted. */
export const offeredKey = (host: unknown, conversation: unknown): string => JSON.stringify([host ?? null, conversation ?? null]);
