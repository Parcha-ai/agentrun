// OpenCode's request for a summary: the conversation as one text, written by OpenCode (1.19.5) with a label before each
// message, call and result. Read here as the items the text stands for, so it is shortened as any other conversation is
// (summaryFit), and written back: with nothing changed, the text is the same, character for character.
type Item = Record<string, unknown>;

const OPENS = "Here is the conversation so far:\n\n<conversation>\n";
const CLOSES = "\n</conversation>";
const PRIOR = "<prior-summary>\n";
const PRIOR_ENDS = "\n</prior-summary>";
/** Where a labelled piece begins, the lines before its label included. */
const PIECES = /(?<!\n)(?=\n+\[(?:User|Assistant|Assistant reasoning|Assistant tool call|Tool result|Tool error|System update|Synthetic context|Shell)\]: )/;

const textOf = (content: unknown): string | undefined => {
  if (typeof content === "string") return content;
  const part: unknown = Array.isArray(content) && content.length === 1 ? content[0] : undefined;
  return part && typeof (part as Item).text === "string" ? ((part as Item).text as string) : undefined;
};
const conversationIn = (input: unknown): string | undefined => {
  const last = Array.isArray(input) ? (input.at(-1) as Item | undefined) : undefined;
  const text = last?.role === "user" ? textOf(last.content) : undefined;
  return text?.startsWith(OPENS) && text.includes(CLOSES) ? text : undefined;
};

/** Whether `body` is OpenCode's request for a summary: the conversation as one text, and no tools. */
export const asksForSummary = (body: Item): boolean => !(Array.isArray(body.tools) && body.tools.length > 0) && conversationIn(body.input) !== undefined;

/** Whether an item of `summaryItems` is the summary before this one. */
export const isPriorSummary = (item: unknown): boolean => (item as Item | null)?.prior === true;

/** The items `input`'s text stands for, the last of them what asks for the summary, and the input made of such items. */
export function summaryItems(input: readonly unknown[]): { items: unknown[]; input(items: readonly unknown[]): unknown[] } | undefined {
  const text = conversationIn(input);
  if (text === undefined) return undefined;
  const end = text.lastIndexOf(CLOSES);
  const fixed = (content: string): Item => ({ role: "developer", content });
  let calls = 0;
  let open: string | undefined;
  const pieces = text.slice(OPENS.length, end).split(PIECES).map((piece): Item => {
    const label = /^\n*\[([A-Za-z ]+)\]: /.exec(piece)?.[1];
    const call = open;
    open = undefined;
    if (label === "Assistant tool call") return { type: "custom_tool_call", call_id: (open = String(++calls)), input: piece };
    if (label === "Tool result" || label === "Tool error") return { type: "custom_tool_call_output", call_id: call ?? "", output: piece };
    if (label === "Shell" || label === "Synthetic context") return { type: "custom_tool_call_output", call_id: "", output: piece };
    if (label === "System update") return fixed(piece);
    return { role: label === "Assistant" || label === "Assistant reasoning" ? "assistant" : "user", content: piece };
  });
  const after = text.slice(end);
  const from = after.indexOf(PRIOR);
  const to = after.lastIndexOf(PRIOR_ENDS);
  const tail = from >= 0 && to > from ? [fixed(after.slice(0, from + PRIOR.length)), { role: "user", content: after.slice(from + PRIOR.length, to), prior: true }, fixed(after.slice(to))] : [fixed(after)];
  const others = input.slice(0, -1);
  const last = input.at(-1) as Item;
  return {
    items: [...others, fixed(OPENS), ...pieces, ...tail],
    input(items) {
      const written = items.slice(others.length).map((each) => {
        const item = each as Item;
        // A line in the place of calls left out is a message of its own.
        return Array.isArray(item.content) ? `\n\n${textOf(item.content) ?? ""}` : String(item.input ?? item.output ?? item.content);
      }).join("");
      return [...items.slice(0, others.length), { ...last, content: typeof last.content === "string" ? written : [{ ...(last.content as Item[])[0], text: written }] }];
    },
  };
}
