import { ASKS, type Asks, asksOf, DEVICE_KINDS, type DeviceKind, type Given, IN_FILES, kindSpec, LIVE, type Offer, stays, TOLD } from "./device-kinds/index.js";
import { invisible } from "./device-kinds/kind.js";
import { visibleQuestionPlaces } from "./timeline/question-places.js";

export { DEVICE_KINDS, type DeviceKind, type Given, type Offer } from "./device-kinds/index.js";
export type Answer = { question: number; picked?: string[]; given?: Given; told?: typeof IN_FILES; text?: string; note?: string };
export type Choice = { label: string; description?: string; preview?: string; left_out?: ("description" | "preview")[] };
export type Question = { question: string; header?: string; multiSelect: boolean; options?: Choice[]; wants?: DeviceKind; wants_told?: DeviceKind; stays?: typeof IN_FILES } & Asks;
/** What a question wants from the person's device, whether or not it says that the answer may stay in files. */
export const wantedOf = (q: Question): DeviceKind | undefined => q.wants ?? q.wants_told;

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
    ...(kinds.includes(TOLD) ? [`Before they answer one that wants ${on.filter(stays).join(" or ")} they read that the answer may stay in this workspace's files, for its people and agents to use later. If they ask, say the same.`] : []),
    "They may answer in words, or say no.",
  ];
  properties.wants = { type: "string", enum: on, description: says.join(" ") };
  for (const kind of on) Object.assign(properties, kindSpec(kind).asks?.tool, kinds.includes(LIVE) ? kindSpec(kind).live?.tool : undefined);
  return parameters;
}

type Fields = Record<string, unknown>;
const record = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const clean = (value: unknown, lines = false) => typeof value === "string"
  ? value.replace(invisible, c => lines && /[\r\n]/.test(c) ? c : "") : "";
const line = /[\t\v\f\r\n\u0085\u2028\u2029]/;
/** `clean`, with what stood on two lines, or on both sides of a tab, kept apart: by a space, once in a row and at no end.
 *  Text of several `lines` keeps its breaks, and only a tab between two words is a space there. What `redact` finds in the words run
 *  together is returned that way, for it to cover: a value can have been written over two lines. So a reading that others
 *  read `again` leaves the break, or the tab, as the sign of it. */
function apart(value: unknown, redact: (s: string) => string, lines = false, again = false): string {
  const run = clean(value, lines);
  if (typeof value !== "string" || redact(run) !== run) return run;
  if (lines) return value.split(/(?<=[^\r\n\t])\t+(?=[^\r\n\t])/).map(part => clean(part, true)).join(again ? "\t" : " ");
  return value.replace(/[\s\u0085]+/g, gap => line.test(gap) ? "\n" : gap).split("\n").map(part => clean(part)).filter(Boolean).join(again ? "\n" : " ");
}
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

function choices(list: unknown, multi: boolean, redact: (s: string) => string, again: boolean): Choice[] | undefined {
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
        : optionalText(apart(item[key], redact, true, again), key === "description" ? 1000 : 8000, redact);
      if (text === undefined) omit(option, key);
      else option[key] = text;
    }
    options.push(option);
    if (options.length > 4) return;
  }
  return options.length >= 2 ? options : undefined;
}

/** The start of the server's own line under an answered question whose `wants` it dropped (question-answers.ts
 *  answerText): every other line there that holds a person's or an agent's words has them quoted after another start. */
const SERVER = "Server: asked in words, without wants: ";
/** Why it dropped one, in words. Of those that hold for a question, the one listed first is said. */
const REASONS = {
  covered: "something in it was covered.",
  long: "it was too long.",
  added: "other questions were added to it.",
  after: "it came after the fourth question.",
  choices: "it had choices.",
};
type Reason = keyof typeof REASONS;
const ranked = Object.keys(REASONS) as Reason[];
const SERVER_LINES: ReadonlySet<string> = new Set(ranked.map(reason => SERVER + REASONS[reason]));

/** The first line of the text that hands the agent a person's answers. */
export const ANSWERED = "The person answered the agent's questions:";

/** A message as a person's row shows it: an answer to questions without the server's lines to the agent. */
export const withoutServerLines = (text: string) => text.startsWith(ANSWERED)
  ? withoutOtherwise(text.split("\n").filter(part => !SERVER_LINES.has(part)).join("\n")) : text;

/** The questions that lost a `wants`. Kept beside them and never on them, so no document or row says it. `whole`: what
 *  was wanted is of a kind that is `whole`, so cutting the question short is a reason too. */
const lost = new WeakMap<Question, { reason: Reason; whole: boolean; otherwise?: string }>();
function lose(q: Question, reason: Reason, kind?: DeviceKind) {
  const before = lost.get(q);
  const otherwise = before?.otherwise ?? (kind && kindSpec(kind).otherwise);
  lost.set(q, {
    ...(otherwise && { otherwise }),
    reason: before && ranked.indexOf(before.reason) < ranked.indexOf(reason) ? before.reason : reason,
    whole: !!before?.whole || (!!kind && !!kindSpec(kind).whole),
  });
}

/** The server's line under `q`; undefined for one that lost nothing. */
export function serverLine(q: Question): string | undefined {
  const why = lost.get(q);
  return why && SERVER + REASONS[why.reason];
}

/** What the agent reads under an answer to `q` in words, where words don't count for what it asked for: also where that
 *  was dropped, as the person then has no other way to answer. */
export const otherwiseOf = (q: Question): string | undefined => (q.wants ? kindSpec(q.wants).otherwise : undefined) ?? lost.get(q)?.otherwise;

/** How the names of a message's files begin, after its words (runner/message-files.ts). */
const FILES_AFTER = /^\n\nFiles (?:for this message|attached to this run)/;

/** A message as its writer wrote it: without those lines of the server's. Only where the server writes one: a line of its own in the
 *  text that hands on answers, whose words are all quoted there, and else once, as the last paragraph before the names of files,
 *  with its reasons under it (question-answers.ts plainOtherwise). */
export const withoutOtherwise = (text: string): string => DEVICE_KINDS.reduce((left, kind) => {
  const { otherwise } = kindSpec(kind);
  if (!otherwise) return left;
  if (left.startsWith(ANSWERED)) return left.split("\n").filter(part => part !== otherwise).join("\n");
  const at = left.lastIndexOf(`\n\n${otherwise}`);
  let after = left.slice(at + 2 + otherwise.length);
  for (let why: string | undefined; (why = [...SERVER_LINES].find(line => after.startsWith(`\n${line}`)));) after = after.slice(1 + why.length);
  return at >= 0 && (after === "" || FILES_AFTER.test(after)) ? left.slice(0, at) + after : left;
}, text);

/** Copies for a later fit to cut, each still knowing what it lost. */
export const copyQuestions = (questions: readonly Question[]) => questions.map(q => {
  const copy = structuredClone(q), why = lost.get(q);
  if (why) lost.set(copy, why);
  return copy;
});

/** From here on it asks for nothing from the device, and is answered in words. `reason`: why, for one that asked for
 *  something or had lost it already. */
function inWords(q: Question, reason: Reason) {
  if (wantedOf(q) || lost.has(q)) lose(q, reason, wantedOf(q));
  delete q.wants;
  delete q.wants_told;
  delete q.stays;
  for (const field of ASKS) delete q[field];
}

/** Why the words of a question can't carry `kind`, whatever else is asked beside them. `text` is what the agent wrote,
 *  `question` that with what a question must not show covered. */
function unfit(item: Fields, kind: DeviceKind, text: string, question: string, redact: (s: string) => string): Reason | undefined {
  const { asks, whole } = kindSpec(kind);
  if (whole && question !== text) return "covered";
  if (asks && !asks.read(item, redact) && asks.read(item, words => words)) return "covered";
  if (whole && length(question) > 2000) return "long";
  return undefined;
}

/** Read the original arguments, including on harnesses that keep no result details. `kinds`: what a question may want.
 *  `again`: what comes back is read here once more. */
export function questionsOf(args: Fields, redact: (s: string) => string = s => s, kinds: readonly Offer[] = [], again = false): Question[] {
  const questions: Question[] = [];
  const list = Array.isArray(args.questions) ? args.questions : [];
  for (const item of [{ question: args.question }, ...list]) {
    if (!record(item)) continue;
    const text = apart(item.question, redact, false, again);
    if (!text.trim()) continue;
    const question = redact(text);
    const wanted = (DEVICE_KINDS as readonly unknown[]).includes(item.wants) && kinds.includes(item.wants as DeviceKind) ? item.wants as DeviceKind : undefined;
    if (questions.length === 4) {
      const last = questions[3]!;
      last.question = clip(last.question + "\n" + question, 2000);
      // What the person presses or gives answers one question, and here are two.
      delete last.options;
      if (wanted) lose(last, unfit(item, wanted, text, question, redact) ?? "added", wanted);
      inWords(last, "added");
      continue;
    }
    const multiSelect = item.multiSelect === true;
    const header = optionalText(apart(item.header, redact, false, again), 60, redact);
    const q: Question = { question: clip(question, 2000), multiSelect };
    if (header !== undefined) q.header = header;
    const options = length(text) <= 2000 && question === q.question && (item.multiSelect === undefined || typeof item.multiSelect === "boolean")
      ? choices(item.options, multiSelect, redact, again) : undefined;
    if (options) q.options = options;
    if (wanted) {
      const why = unfit(item, wanted, text, question, redact) ?? (options ? "choices" : undefined);
      if (why) lose(q, why, wanted);
      else {
        const read = asksOf(wanted, item, kinds, redact);
        if (read) Object.assign(q, kinds.includes(TOLD) && stays(wanted) ? { wants_told: wanted, stays: IN_FILES } : { wants: wanted }, read);
      }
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
    if (!record(item) || !(DEVICE_KINDS as readonly unknown[]).includes(item.wants) || !kinds.includes(item.wants as DeviceKind)) continue;
    const [q] = questionsOf({ questions: [item] }, undefined, kinds), { asks } = kindSpec(item.wants as DeviceKind), needs = asks?.needs;
    if (q && !q.options && needs && !asks!.read(item, words => words)) return `Nobody was asked: ${needs} Ask again with that, or in words without wants.`;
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
    const read = questionsOf({ questions: [item] }, undefined, kinds, true);
    return unaskable({ questions: [item] }, kinds) ? read.map(q => ({ ...q, wants: (item as Fields).wants as DeviceKind })) : read;
  });
  for (const q of questions) for (const option of q.options ?? []) {
    // An empty field is the schema-valid spelling of an omitted value. Execute records the omission.
    for (const key of option.left_out ?? []) option[key] = "";
    delete option.left_out;
  }
  return { ...plain, questions: asCalled(questions) };
}

/** As the agent called it: without what the server adds for the person's device, and with the `wants` it wrote. */
export function asCalled(questions: readonly Question[]): Question[] {
  return questions.map(({ stays: _, wants_told, ...question }) => {
    const wants = question.wants ?? wants_told, asks = wants && kindSpec(wants).asks;
    const added = asks ? Object.keys(asks.served).filter(field => !(field in asks.tool)) : [];
    const own = added.length ? Object.fromEntries(Object.entries(question).filter(([field]) => !added.includes(field))) as unknown as Question : question;
    return wants_told ? { ...own, wants: wants_told } : own;
  });
}

/** Apply once across the calls of a round, before taking any call's slice. */
export function fitQuestions(questions: Question[]) {
  let size = 0;
  const optionSize = (o: Choice) => length(o.label) + length(o.description) + length(o.preview);
  for (const [i, q] of questions.entries()) {
    if (i >= 4) {
      delete q.options;
      inWords(q, "after");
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
    const wanted = wantedOf(q);
    if (wanted ? kindSpec(wanted).whole : lost.get(q)?.whole) inWords(q, "long");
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
