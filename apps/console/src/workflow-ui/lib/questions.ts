// A judge's or sift's question schema as its questions, and each change to one as the schema it makes. The schema's
// properties are the questions (the DSL's compileQuestions): a boolean a yes-or-no question, a string enum a choice,
// an integer a score with a criterion per level; a property's description is its instructions. What a property holds
// that a question does not say is kept.

/** A question's kind, as the DSL's decisions name them. */
export type QuestionKind = "noul" | "choice" | "score";
/** One question: its id (the property's name), kind and instructions, and its rows: a choice's options with each one's
 *  criteria, a score's levels by value from 0 (each one's criteria), or a yes-or-no question's criteria for true and
 *  for false. */
export type Question = { id: string; kind: QuestionKind; instructions: string; rows: { name: string; criteria: string }[] };

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const said = (criteria: unknown, name: string): string => (isObject(criteria) && isText(criteria[name]) ? criteria[name] : "");
const QUESTION_KEYS = new Set(["type", "enum", "criteria", "description"]);

/** The questions of a schema, in its order (none for an object that has no properties yet); undefined for one that is
 *  not a flat object of questions (a reference, another type, or a property that is no question), which the form edits
 *  as JSON. */
export function questionsOf(schema: unknown): Question[] | undefined {
  if (!isObject(schema) || schema.$ref !== undefined || (schema.type !== undefined && schema.type !== "object")) return undefined;
  const properties = schema.properties ?? {};
  if (!isObject(properties)) return undefined;
  const out: Question[] = [];
  for (const [id, spec] of Object.entries(properties)) {
    if (!isObject(spec) || spec.$ref !== undefined) return undefined;
    const instructions = isText(spec.description) ? spec.description : "";
    if (Array.isArray(spec.enum) && spec.enum.every(isText)) out.push({ id, kind: "choice", instructions, rows: spec.enum.map((name) => ({ name, criteria: said(spec.criteria, name) })) });
    else if (spec.type === "boolean") out.push({ id, kind: "noul", instructions, rows: ["true", "false"].map((name) => ({ name, criteria: said(spec.criteria, name) })) });
    else if (spec.type === "integer" && (spec.criteria === undefined || (Array.isArray(spec.criteria) && spec.criteria.every(isText)))) {
      out.push({ id, kind: "score", instructions, rows: ((spec.criteria as string[] | undefined) ?? []).map((criteria, i) => ({ name: String(i), criteria })) });
    } else return undefined;
  }
  return out;
}

/** A question as its property, over the property it was. A score's minimum and maximum, where it had them, stay its
 *  first and last level. */
function propertyOf(old: unknown, question: Question): Json {
  const rest = isObject(old) ? Object.fromEntries(Object.entries(old).filter(([key]) => !QUESTION_KEYS.has(key))) : {};
  const described = question.instructions ? { description: question.instructions } : {};
  const named = question.rows.filter((row) => row.criteria);
  const criteria = named.length ? { criteria: Object.fromEntries(named.map((row) => [row.name, row.criteria])) } : {};
  switch (question.kind) {
    case "noul": return { ...withoutBounds(rest), type: "boolean", ...described, ...criteria };
    case "choice": return { ...withoutBounds(rest), type: "string", enum: question.rows.map((row) => row.name), ...described, ...criteria };
    case "score": return {
      ...rest, type: "integer", ...described, criteria: question.rows.map((row) => row.criteria),
      ...(rest.minimum !== undefined ? { minimum: 0 } : {}), ...(rest.maximum !== undefined ? { maximum: Math.max(0, question.rows.length - 1) } : {}),
    };
  }
}
const withoutBounds = ({ minimum: _min, maximum: _max, ...rest }: Json): Json => rest;

const propertiesOf = (schema: Json): Json => (isObject(schema.properties) ? schema.properties : {});

/** The schema with question `id` written as `question`, in its place; a new id renames it there and in `required`. */
export function putQuestion(schema: Json, id: string, question: Question): Json {
  const properties = Object.fromEntries(Object.entries(propertiesOf(schema)).map(([key, spec]) => (key === id ? [question.id, propertyOf(spec, question)] : [key, spec])));
  return { ...schema, properties, ...(Array.isArray(schema.required) ? { required: schema.required.map((name) => (name === id ? question.id : name)) } : {}) };
}

/** The schema with a new yes-or-no question last, named `question` (or `question_<n>`), required where the schema
 *  lists what it requires. */
export function addQuestion(schema: Json): Json {
  const properties = propertiesOf(schema);
  let id = "question";
  for (let n = 2; Object.hasOwn(properties, id); n += 1) id = `question_${n}`;
  return { ...schema, properties: { ...properties, [id]: { type: "boolean" } }, ...(Array.isArray(schema.required) ? { required: [...schema.required, id] } : {}) };
}

/** The schema without question `id`. */
export function removeQuestion(schema: Json, id: string): Json {
  const { [id]: _gone, ...properties } = propertiesOf(schema);
  return { ...schema, properties, ...(Array.isArray(schema.required) ? { required: schema.required.filter((name) => name !== id) } : {}) };
}

/** A question turned to `kind`: its rows start again (a yes-or-no question's true and false, none for the others). */
export const asKind = (question: Question, kind: QuestionKind): Question =>
  ({ ...question, kind, rows: kind === "noul" ? [{ name: "true", criteria: "" }, { name: "false", criteria: "" }] : [] });
