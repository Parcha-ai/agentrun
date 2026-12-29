// The arguments of the file tool `edit` as models send them. Its one shape is `edits: [{ oldText, newText }]`; models
// trained on another edit tool name one replacement as that tool does. pi's own repair (its edit's prepareArguments: a
// lone pair beside the path, `edits` as a JSON string) reads oldText and newText alone, so the names are made those first.

/** The names other edit tools give a replacement's two texts, a pair at a time. */
const OTHER_NAMES = [["old_string", "new_string"], ["old_text", "new_text"]] as const;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** `value` with a whole pair of another tool's names, both texts, as oldText and newText; as it is when it has either of
 *  those already, or no whole pair. */
export function named(value: unknown): unknown {
  if (!isObject(value) || Object.hasOwn(value, "oldText") || Object.hasOwn(value, "newText")) return value;
  const pair = OTHER_NAMES.find(([before, after]) => typeof value[before] === "string" && typeof value[after] === "string");
  if (!pair) return value;
  const { [pair[0]]: oldText, [pair[1]]: newText, ...rest } = value;
  return { ...rest, oldText, newText };
}

/** `edits` as a model sent it as text: the JSON in it, when that is a list or one replacement; the text itself otherwise. */
function unquoted(edits: unknown): unknown {
  if (typeof edits !== "string") return edits;
  try {
    const parsed: unknown = JSON.parse(edits);
    return Array.isArray(parsed) || isObject(parsed) ? parsed : edits;
  } catch {
    return edits;
  }
}

/** An edit call's arguments with its replacements under pi's names, a copy: the call's own stay as the model sent them. */
export function editArguments(args: unknown): unknown {
  const given = named(args);
  if (!isObject(given)) return given;
  const edits = unquoted(given.edits);
  return Array.isArray(edits) ? { ...given, edits: edits.map(named) } : isObject(edits) ? { ...given, edits: named(edits) } : given;
}
