export type Answer = { question: number; picked?: string[]; text?: string; note?: string };
export type Choice = { label: string; description?: string; preview?: string; left_out?: ("description" | "preview")[] };
export type Question = { question: string; header?: string; multiSelect: boolean; options?: Choice[] };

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

/** Read the original arguments, including on harnesses that keep no result details. */
export function questionsOf(args: Fields, redact: (s: string) => string = s => s): Question[] {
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
    questions.push(q);
  }
  return questions;
}

/** Pi validates before execute. Repair each entry separately so a malformed choice cannot reject
 *  its question. Leave the grouping of excess questions to execute, just as on the other harnesses. */
export function prepareAsk(input: unknown) {
  if (!record(input)) return {};
  const plain = typeof input.question === "string" && input.question ? { question: input.question } : {};
  if (input.questions === undefined) return plain;
  const list = Array.isArray(input.questions) ? input.questions : [];
  const questions = list.flatMap(item => questionsOf({ questions: [item] }));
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
    if (i >= 4) delete q.options;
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

/** Keep the original places for answers. Only a plain question can yield to a later copy. */
export function visibleQuestionPlaces(questions: readonly Question[]): number[] {
  const later = new Set<string>();
  const places: number[] = [];
  for (let i = questions.length - 1; i >= 0; i--) {
    const q = questions[i]!;
    const text = q.question.trim();
    if (q.header || q.options?.length || !later.has(text)) places.push(i);
    later.add(text);
  }
  return places.reverse();
}

export const questionText = (questions: Question[]) => visibleQuestionPlaces(questions).map((place, i, places) => {
  const q = questions[place]!;
  return (places.length > 1 ? `${i + 1}. ` : "") + q.question + (q.options ? ` [${q.options.map(o => o.label).join(", ")}]` : "");
}).join("\n\n");
