// The words an agent says in the lines of its CLI's session files (rollouts.ts), read as one over the lines of a file: a
// value that runs over several of them is covered in each, as the timeline covers it (store-reads/journal.ts).
import { edgesIn, speakerOf } from "./runner/redact.js";
import { coveredRuns } from "./store-reads/journal.js";

type Json = Record<string, unknown>;
const isRecord = (one: unknown): one is Json => one !== null && typeof one === "object" && !Array.isArray(one);
/** A text in a line, by what says it (`of`): each is read by itself. `again`: it repeats one said before. */
type Slot = { readonly of: string; readonly holder: Json; readonly key: string; readonly again?: boolean };
/** The fields a block of a message or of a reasoning summary says its words in, by its type. */
const FIELD: Readonly<Record<string, string>> = { text: "text", output_text: "text", thinking: "thinking", summary_text: "text", reasoning_text: "text" };

/** What an agent says in `line`: a message's blocks (pi's and Claude Code's `message`, Codex's `payload`), Codex's
 *  reasoning, and the events Codex writes beside both. */
function slotsOf(line: Json): Slot[] {
  const slots: Slot[] = [];
  const blocks = (of: string, content: unknown): void => {
    if (!Array.isArray(content)) return;
    for (const block of content) {
      const key = isRecord(block) ? FIELD[String(block.type)] : undefined;
      if (key !== undefined && typeof (block as Json)[key] === "string") slots.push({ of: `${of} ${key}`, holder: block as Json, key });
    }
  };
  const message = [line.message, line.payload, line].find((one): one is Json => isRecord(one) && one.role === "assistant");
  if (message) blocks(`message ${speakerOf(line, message.id)}`, message.content);
  const { payload } = line;
  if (!isRecord(payload)) return slots;
  if (payload.type === "reasoning") for (const part of ["summary", "content"]) blocks(`reasoning ${part}`, payload[part]);
  for (const [type, key, again] of [["agent_message", "message"], ["agent_reasoning", "text"], ["agent_reasoning_raw_content", "text"], ["task_complete", "last_agent_message", true]] as const) {
    if (payload.type === type && typeof payload[key] === "string") slots.push({ of: type, holder: payload, key, ...(again ? { again } : {}) });
  }
  return slots;
}

function lineOf(text: string): Json | undefined {
  if (!text.startsWith("{")) return undefined;
  try {
    const line: unknown = JSON.parse(text);
    return isRecord(line) ? line : undefined;
  } catch {
    return undefined;
  }
}

/** The two forms Codex writes a message in, by what says it: a file has it in both or in one. */
const FORMS: readonly string[] = ["agent_message", "message main: output_text"];

/** What speaks in `text`, and how many letters each of them must have said before it for what it repeats of itself to be
 *  among them: a turn's end repeats its last message, in either form. */
export function speakersIn(text: string): Map<string, number> {
  const speakers = new Map<string, number>();
  for (const one of text.split("\n")) {
    const line = lineOf(one);
    if (!line) continue;
    for (const { of, holder, key, again } of slotsOf(line)) {
      const repeats = again ? (holder[key] as string).length : 0;
      for (const speaker of again ? FORMS : [of]) speakers.set(speaker, Math.max(speakers.get(speaker) ?? 0, repeats));
    }
  }
  return speakers;
}

/** How many letters each thing said in `text` has, by what says it. */
export function saidIn(text: string): Map<string, number> {
  const said = new Map<string, number>();
  for (const one of text.split("\n")) {
    const line = lineOf(one);
    if (line) for (const { of, holder, key, again } of slotsOf(line)) if (!again) said.set(of, (said.get(of) ?? 0) + (holder[key] as string).length);
  }
  return said;
}

/** `texts`, the pieces of one file in their order, with each of `values` that runs over several of an agent's texts
 *  covered in each of them (coveredRuns). A line nothing is covered in stays byte for byte, and one that is not JSON is
 *  left. `more`: the agent may go on. */
export function coveredLines(texts: readonly string[], values: readonly string[], more: boolean): string[] {
  const pieces = texts.map((text) => text.split("\n"));
  const lines: { piece: number; at: number; line: Json; slots: Slot[] }[] = [];
  pieces.forEach((own, piece) => own.forEach((text, at) => {
    const line = lineOf(text);
    const slots = line ? slotsOf(line) : [];
    if (slots.length) lines.push({ piece, at, line: line!, slots });
  }));
  const streams = new Map<string, Slot[]>();
  for (const { slots } of lines) for (const slot of slots) if (!slot.again) (streams.get(slot.of) ?? streams.set(slot.of, []).get(slot.of)!).push(slot);
  const runsOver = edgesIn(values);
  const went = new Map<Json, string>();
  const byText = new Map<string, string>();
  for (const slots of streams.values()) {
    const said = slots.map(({ holder, key }) => holder[key] as string);
    coveredRuns(said, values, runsOver, more)?.forEach((text, n) => {
      if (text === said[n]) return;
      went.set(slots[n]!.holder, text);
      byText.set(said[n]!, text);
    });
  }
  if (!went.size) return [...texts];
  for (const { piece, at, line, slots } of lines) {
    let changed = false;
    for (const { holder, key, again } of slots) {
      const text = again ? byText.get(holder[key] as string) : went.get(holder);
      if (text === undefined) continue;
      holder[key] = text;
      changed = true;
    }
    if (changed) pieces[piece]![at] = JSON.stringify(line);
  }
  return pieces.map((own) => own.join("\n"));
}
