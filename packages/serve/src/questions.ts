import { ASKS, type Asks, asksOf, DEVICE_KINDS, type DeviceKind, type Given, kindSpec, LIVE, type Offer } from "./device-kinds/index.js";
import { visibleQuestionPlaces } from "./timeline/question-places.js";

export { DEVICE_KINDS, type DeviceKind, type Given, type Offer } from "./device-kinds/index.js";
export type Answer = { question: number; picked?: string[]; given?: Given; text?: string; note?: string };
export type Choice = { label: string; description?: string; preview?: string; left_out?: ("description" | "preview")[] };
export type Question = { question: string; header?: string; multiSelect: boolean; options?: Choice[]; wants?: DeviceKind } & Asks;

const string = { type: "string" };
export const askParameters = {
  type: "object", additionalProperties: false,
  properties: {
    question: { ...string, minLength: 1, description: "The question, in one or two plain sentences." },
    questions: { type: "array", description: "One to four questions. Each may offer two to four choices.", items: {
      type: "object", required: ["question"], additionalProperties: false,
      properties: {
        question: string, header: string, multiSelect: { type: "boolean" },
        options: { type: "array", items: {
          type: "object", required: ["label"], additionalProperties: false,
          properties: { label: string, description: string, preview: string },
        } },
      },
    } },
    answers: {}, annotations: {}, metadata: {},
  },
};

/** askParameters where a question may ask for something from the person's device. */
export function askParametersWith(kinds: readonly Offer[]) {
  if (!kinds.length) return askParameters;
  const parameters = structuredClone(askParameters) as { properties: { questions: { items: { properties: Record<string, unknown> } } } };
  const { properties } = parameters.properties.questions.items;
  const on = DEVICE_KINDS.filter((kind) => kinds.includes(kind));
  const says = [
    "What the person can hand over from their device as the answer, never beside options.",
    ...on.map((kind) => kindSpec(kind).tool),
    "They may answer in words, or say no.",
  ];
  properties.wants = { type: "string", enum: on, description: says.join(" ") };
  for (const kind of on) Object.assign(properties, kindSpec(kind).asks?.tool, kinds.includes(LIVE) ? kindSpec(kind).live?.tool : undefined);
  return parameters;
}

type Fields = Record<string, unknown>;
const record = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const invisible = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/gu;
const clean = (value: unknown, lines = false) => typeof value === "string"
  ? value.replace(invisible, c => lines && /[\r\n]/.test(c) ? c : "") : "";
const length = (text = "") => [...text].length;
const clip = (text: string, max: number) => [...text].slice(0, max).join("");
// A replacement can expand a valid field. Both the input and the displayed text must fit.
function optionalText(text: string, max: number, redact: (s: string) => string): string | undefined {
  if (!text.trim() || length(text) > max) return;
  const shown = redact(text);
  return length(shown) <= max ? shown : undefined;
}

function omit(option: Choice, key: "description" | "preview") {
  delete option[key];
  (option.left_out ??= []).push(key);
}

function choices(list: unknown, multi: boolean, redact: (s: string) => string): Choice[] | undefined {
  if (!Array.isArray(list)) return;
  const seen = new Set<string>();
  const options: Choice[] = [];
  for (const item of list) {
    if (!record(item)) return;
    const label = item.label;
    if (label === "Other") continue;
    if (typeof label !== "string" || label.trim() !== label || clean(label) !== label || !/[^\s\p{P}]/u.test(label)
        || length(label) > 120 || seen.has(label) || redact(label) !== label) return;
    seen.add(label);
    const option: Choice = { label };
    for (const key of ["description", "preview"] as const) {
      if (item[key] === undefined) continue;
      const text = key === "preview" && multi ? undefined
        : optionalText(clean(item[key], true), key === "description" ? 1000 : 8000, redact);
      if (text === undefined) omit(option, key);
      else option[key] = text;
    }
    options.push(option);
    if (options.length > 4) return;
  }
  return options.length >= 2 ? options : undefined;
}

/** Read the original arguments, including on harnesses that keep no result details. `kinds`: what a question may want. */
export function questionsOf(args: Fields, redact: (s: string) => string = s => s, kinds: readonly Offer[] = []): Question[] {
  const questions: Question[] = [];
  const list = Array.isArray(args.questions) ? args.questions : [];
  for (const item of [{ question: args.question }, ...list]) {
    if (!record(item)) continue;
    const text = clean(item.question);
    if (!text.trim()) continue;
    const question = redact(text);
    if (questions.length === 4) {
      const last = questions[3]!;
      last.question = clip(last.question + "\n" + question, 2000);
      continue;
    }
    const multiSelect = item.multiSelect === true;
    const header = optionalText(clean(item.header), 60, redact);
    const q: Question = { question: clip(question, 2000), multiSelect };
    if (header !== undefined) q.header = header;
    const options = length(text) <= 2000 && question === q.question && (item.multiSelect === undefined || typeof item.multiSelect === "boolean")
      ? choices(item.options, multiSelect, redact) : undefined;
    if (options) q.options = options;
    else if (item.wants !== LIVE && kinds.includes(item.wants as DeviceKind)) {
      const kind = item.wants as DeviceKind, read = asksOf(kind, item, kinds, redact);
      if (read) Object.assign(q, { wants: kind }, read);
    }
    questions.push(q);
  }
  return questions;
}

/** Why a question of `args` can't be asked: it wants something from the person's device and lacks what they would need to
 *  give it. The person would stand before a question with nothing to answer, or one whose answer nobody looked up. */
export function unaskable(args: unknown, kinds: readonly Offer[]): string | undefined {
  const list = record(args) && Array.isArray(args.questions) ? args.questions : [];
  for (const item of list) {
    if (!record(item) || item.wants === LIVE || !kinds.includes(item.wants as DeviceKind)) continue;
    const [q] = questionsOf({ questions: [item] }, undefined, kinds), needs = kindSpec(item.wants as DeviceKind).asks?.needs;
    if (q && !q.wants && !q.options && needs) return `Nobody was asked: ${needs} Ask again with that, or in words without wants.`;
  }
  return undefined;
}

/** Pi validates before execute. Repair each entry separately so a malformed choice cannot reject
 *  its question. Leave the grouping of excess questions to execute, just as on the other harnesses. */
export function prepareAsk(input: unknown, kinds: readonly Offer[] = []) {
  if (!record(input)) return {};
  const plain = typeof input.question === "string" && input.question ? { question: input.question } : {};
  if (input.questions === undefined) return plain;
  const list = Array.isArray(input.questions) ? input.questions : [];
  const questions = list.flatMap(item => {
    // One that can't be asked goes on with its `wants` alone, for execute to say so.
    const read = questionsOf({ questions: [item] }, undefined, kinds);
    return unaskable({ questions: [item] }, kinds) ? read.map(q => ({ ...q, wants: (item as Fields).wants as DeviceKind })) : read;
  });
  for (const q of questions) for (const option of q.options ?? []) {
    // An empty field is the schema-valid spelling of an omitted value. Execute records the omission.
    for (const key of option.left_out ?? []) option[key] = "";
    delete option.left_out;
  }
  return { ...plain, questions };
}

/** Apply once across the calls of a round, before taking any call's slice. */
export function fitQuestions(questions: Question[]) {
  let size = 0;
  const optionSize = (o: Choice) => length(o.label) + length(o.description) + length(o.preview);
  for (const [i, q] of questions.entries()) {
    if (i >= 4) {
      delete q.options;
      delete q.wants;
      for (const field of ASKS) delete q[field];
    }
    size += length(q.question) + length(q.header);
    for (const o of q.options ?? []) size += optionSize(o);
  }
  const max = 48_000;
  if (size <= max) return;
  const back = [...questions].reverse();
  for (const q of back) for (const o of [...(q.options ?? [])].reverse()) {
    if (!o.preview) continue;
    size -= length(o.preview);
    omit(o, "preview");
    if (size <= max) return;
  }
  for (const q of back) {
    for (const o of q.options ?? []) size -= optionSize(o);
    delete q.options;
    if (size <= max) return;
  }
  for (const q of back) {
    size -= length(q.header);
    delete q.header;
    if (size <= max) return;
  }
  for (const q of back) {
    const n = length(q.question);
    q.question = clip(q.question, Math.max(1, n - (size - max)));
    size -= n - length(q.question);
    if (size <= max) return;
  }
}

export const questionText = (questions: Question[]) => visibleQuestionPlaces(questions).map((place, i, places) => {
  const q = questions[place]!;
  return (places.length > 1 ? `${i + 1}. ` : "") + q.question + (q.options ? ` [${q.options.map(o => o.label).join(", ")}]` : "");
}).join("\n\n");

/** What a run asks with a call of ask_person, in words: its one `question` as written, or with `questions` their text,
 *  fitted as the run's is. Undefined: the arguments hold no question. `questions`: what questionsOf read of them. */
export function askedWords(args: unknown, questions = record(args) ? questionsOf(args) : []): string | undefined {
  const input = args as Fields;
  if (!questions.length) return;
  if (input.questions === undefined) return input.question as string;
  fitQuestions(questions);
  return questionText(questions);
}
