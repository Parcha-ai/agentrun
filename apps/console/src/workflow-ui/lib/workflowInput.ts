// The fields of a workflow's input, as the editor's workflow panel edits them: the properties of the schema its
// `input.schemaId` names. Each change is the DSL's setSchema on that schema, which writes it in its place, so the JSON is
// the one typing the change writes. A change keeps the schema's examples and its default fitting it, since the run
// dialog pre-fills a run from the first example, else the default: a renamed field's value follows it, a removed one's
// goes, and a field added, made required or of another type holds its type's empty value. A schema with a rule beyond
// its fields' (an `allOf`, a `dependentRequired`) is left to the JSON: a rename here would not carry it.

import { EditError, type EditResult, schemaUsers, setSchema, type WorkflowDocument } from "@dsl/edit";
import { isPrototypeName } from "@dsl/vocabulary";

/** The types a field is picked among, each with the property it writes and the empty value an example takes. A list
 *  of text is also the list of file paths a run's attached files are read by (they are in its `inputs/`). */
export const INPUT_TYPES = [
  { value: "text", label: "text", schema: { type: "string" }, empty: "" },
  { value: "number", label: "number", schema: { type: "number" }, empty: 0 },
  { value: "integer", label: "whole number", schema: { type: "integer" }, empty: 0 },
  { value: "boolean", label: "yes or no", schema: { type: "boolean" }, empty: false },
  { value: "list", label: "list of text", description: "Or of file paths: a run's attached files are in its inputs/, as inputs/report.pdf.", schema: { type: "array", items: { type: "string" } }, empty: [] },
] as const;
export type InputType = typeof INPUT_TYPES[number]["value"];

/** A field: its name, its type ("other" for a property none of INPUT_TYPES is), and whether the input requires it. */
export type InputField = { name: string; type: InputType | "other"; required: boolean };
/** The document's input: none, one the panel does not edit (and why), or its schema's fields. */
export type InputView = { kind: "none" } | { kind: "fixed"; id: string; reason: string } | { kind: "fields"; id: string; fields: InputField[] };
export type InputChange =
  | { op: "add"; name: string } | { op: "rename"; name: string; to: string } | { op: "type"; name: string; type: InputType }
  | { op: "required"; name: string; required: boolean } | { op: "remove"; name: string };

type Obj = Record<string, unknown>;
const isObject = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
/** The keywords of an input schema the panel keeps right through each change; any other may name a field. */
const KEPT = new Set(["type", "title", "description", "properties", "required", "additionalProperties", "examples", "default", "minProperties", "maxProperties", "definitions", "$defs", "$schema", "$id", "$comment"]);
const typeOf = (property: unknown): InputField["type"] => {
  if (!isObject(property)) return "other";
  const items = isObject(property.items) ? property.items : undefined;
  const found = INPUT_TYPES.find((t) => t.schema.type === property.type && (t.value !== "list" || (items?.type === "string" && Object.keys(items).length === 1)));
  return found?.value ?? "other";
};

/** The input schema of `doc` and its id, when the panel edits it: an object schema with properties that only the
 *  input names (an edit to one something else names would change theirs too). */
function inputOf(doc: WorkflowDocument): { id: string; schema: Obj } | Exclude<InputView, { kind: "fields" }> {
  const input = isObject(doc) ? doc.input : undefined;
  if (!isObject(input) || typeof input.schemaId !== "string") return { kind: "none" };
  const id = input.schemaId;
  const schemas = (doc as Obj).schemas;
  const schema = isObject(schemas) && Object.hasOwn(schemas, id) ? schemas[id] : undefined;
  if (!isObject(schema)) return { kind: "fixed", id, reason: `The input names schema ${id}, which the workflow does not have.` };
  const others = schemaUsers(doc, id).filter((user) => user !== "/input/schemaId");
  if (others.length) return { kind: "fixed", id, reason: `Also named by ${others.join(", ")}: it is not edited here, where an edit would change theirs too.` };
  if (schema.type !== "object" || !isObject(schema.properties ?? {})) return { kind: "fixed", id, reason: `Schema ${id} is not an object of fields: edit it in the JSON.` };
  const rules = Object.keys(schema).filter((key) => !KEPT.has(key));
  if (rules.length) return { kind: "fixed", id, reason: `Schema ${id} has rules beyond its fields (${rules.join(", ")}): edit it in the JSON, where a rename can follow them.` };
  return { id, schema };
}

export function inputView(doc: WorkflowDocument): InputView {
  const of = inputOf(doc);
  if ("kind" in of) return of;
  const required = Array.isArray(of.schema.required) ? of.schema.required : [];
  return { kind: "fields", id: of.id, fields: Object.entries((of.schema.properties ?? {}) as Obj).map(([name, property]) => ({ name, type: typeOf(property), required: required.includes(name) })) };
}

const KEY_NAME = /^[A-Za-z0-9_]+$/;
/** `entries` with the one named `name` given by `put` ([key, value], in its place) or left out (undefined). */
const replaced = (entries: Obj, name: string, put: (value: unknown) => [string, unknown] | undefined): Obj =>
  Object.fromEntries(Object.entries(entries).flatMap(([key, value]) => {
    if (key !== name) return [[key, value]];
    const kept = put(value);
    return kept ? [kept] : [];
  }));

/** The document after `change` to its input's fields, as setSchema writes it; undefined when it changes nothing. A name
 *  taken, one that is not letters, digits and "_", or an input the panel does not edit is refused with an EditError. */
export function editInput(doc: WorkflowDocument, change: InputChange): EditResult | undefined {
  const of = inputOf(doc);
  if ("kind" in of) throw new EditError("FIELD_INVALID", "/input", of.kind === "none" ? "The workflow takes no input." : of.reason);
  const { id, schema } = of;
  const properties = (schema.properties ?? {}) as Obj;
  const required = Array.isArray(schema.required) ? schema.required as unknown[] : undefined;
  const at = `/schemas/${id}/properties`;
  const fresh = (name: string) => {
    if (!KEY_NAME.test(name) || isPrototypeName(name)) throw new EditError("NAME_INVALID", at, `A field's name takes letters, digits and "_": ${JSON.stringify(name)}`);
    if (Object.hasOwn(properties, name)) throw new EditError("NAME_INVALID", at, `The input has a field ${name} already.`);
  };
  if (change.op !== "add" && !Object.hasOwn(properties, change.name)) throw new EditError("FIELD_INVALID", at, `The input has no field ${change.name}.`);
  const next: Obj = { ...schema };
  /** Each example, and the default, that is an object with `name`'s value given by `put`, or left out (undefined); a
   *  value not there yet is added last. */
  const examples = (name: string, put: (value: unknown, had: boolean) => [string, unknown] | undefined) => {
    const fit = (example: unknown) => {
      if (!isObject(example)) return example;
      if (Object.hasOwn(example, name)) return replaced(example, name, (value) => put(value, true));
      const added = put(undefined, false);
      return added ? { ...example, [added[0]]: added[1] } : example;
    };
    if (Array.isArray(schema.examples)) next.examples = schema.examples.map(fit);
    if (isObject(schema.default)) next.default = fit(schema.default);
  };
  const empty = (type: InputType) => structuredClone(INPUT_TYPES.find((t) => t.value === type)!.empty);
  switch (change.op) {
    case "add":
      fresh(change.name);
      next.properties = { ...properties, [change.name]: { type: "string" } };
      next.required = [...(required ?? []), change.name];
      examples(change.name, () => [change.name, ""]);
      break;
    case "rename":
      if (change.to === change.name) return undefined;
      fresh(change.to);
      next.properties = replaced(properties, change.name, (value) => [change.to, value]);
      if (required) next.required = required.map((name) => (name === change.name ? change.to : name));
      examples(change.name, (value, had) => (had ? [change.to, value] : undefined));
      break;
    case "type": {
      const old = properties[change.name];
      const description = isObject(old) && typeof old.description === "string" ? { description: old.description } : {};
      next.properties = replaced(properties, change.name, () => [change.name, { ...structuredClone(INPUT_TYPES.find((t) => t.value === change.type)!.schema), ...description }]);
      const needed = required?.includes(change.name) ?? false;
      examples(change.name, (_, had) => (had || needed ? [change.name, empty(change.type)] : undefined));
      break;
    }
    case "required": {
      const has = required?.includes(change.name) ?? false;
      if (has === change.required) return undefined;
      next.required = change.required ? [...(required ?? []), change.name] : required!.filter((name) => name !== change.name);
      const type = typeOf(properties[change.name]);
      if (change.required && type !== "other") examples(change.name, (value, had) => [change.name, had ? value : empty(type)]);
      break;
    }
    case "remove":
      next.properties = replaced(properties, change.name, () => undefined);
      if (required) next.required = required.filter((name) => name !== change.name);
      examples(change.name, () => undefined);
      break;
  }
  return setSchema(doc, id, next);
}
