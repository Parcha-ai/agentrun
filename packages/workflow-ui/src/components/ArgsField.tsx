import { format, type Labels, useLabels } from "../labels";
import * as React from "react";
import type { Completion } from "../lib/stateNames";
import { Field } from "../ui/field";
import { Picker } from "../ui/picker";
import { DraftText } from "./DraftText";

// A tool call's `args` as a field for each argument its tool takes, from the tool's input schema as the server serves it
// (GET /v2/capabilities, `tools[].input_schema`). An argument is picked among the names the node may read, written as
// the placeholder "{name}" the run fills by value, or among an enum's values; or a value is typed, read as the schema's
// type says (a number, yes or no, a list or an object as JSON, text). An argument that takes text or something else has a
// choice for each, as a step's state has: text stays the text typed, and JSON types the rest. Each change hands the whole
// args on, for the form to write as one edit.

/** What the form reads of a tool's input schema: its arguments, and the ones it needs. */
export type ArgsSchema = { properties: Record<string, ArgSchema>; required?: readonly string[] };
type ArgSchema = { type?: unknown; anyOf?: unknown; oneOf?: unknown; enum?: unknown[]; title?: unknown; description?: string; minimum?: number; maximum?: number; default?: unknown };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A bound a schema gives, or none where it gives something else for one. */
const bound = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);
/** The input schema of a tool's args, where it lists arguments; undefined for anything else. What an argument's own schema
 *  holds is the tool's server's word, so each part is read for what it is. */
export function argsSchemaOf(schema: unknown): ArgsSchema | undefined {
  if (!isObject(schema) || !isObject(schema.properties) || !Object.values(schema.properties).every(isObject)) return undefined;
  const required = Array.isArray(schema.required) ? schema.required.filter((name): name is string => typeof name === "string") : [];
  const properties = Object.fromEntries(Object.entries(schema.properties as Record<string, ArgSchema>)
    .map(([name, arg]) => [name, { ...arg, minimum: bound(arg.minimum), maximum: bound(arg.maximum) }]));
  return { properties, required };
}
/** Whether `value` can be drawn as this form: no args yet, or an object of the arguments the schema lists, each a text,
 *  a number, yes or no, or a list, an object or null where its argument takes one. Anything else stays the JSON it is, so
 *  the form never loses what the document holds. */
export const argsFit = (schema: ArgsSchema, value: unknown): boolean => value === undefined || (isObject(value)
  && Object.entries(value).every(([name, one]) => Object.hasOwn(schema.properties, name)
    && (["string", "number", "boolean"].includes(typeof one) || (typeof one === "object" && takes(schema.properties[name]!, one)))));

/** The names a schema's `type` gives, or undefined where it gives none. */
const typeNames = (type: unknown): string[] | undefined => {
  const all = (Array.isArray(type) ? type : [type]).filter((one): one is string => typeof one === "string");
  return all.length ? all : undefined;
};
/** The types an argument takes, null among them, those of its alternatives where it names none itself; none said is any. */
const allTypes = (arg: ArgSchema): string[] => {
  const named = typeNames(arg.type);
  if (named) return named;
  const either = [arg.anyOf, arg.oneOf].flatMap((all) => (Array.isArray(all) ? all.filter(isObject) : []));
  return either.every((one) => typeNames(one.type)) ? [...new Set(either.flatMap((one) => typeNames(one.type)!))] : [];
};
/** The types an argument takes a value of, null aside. */
const types = (arg: ArgSchema): string[] => allTypes(arg).filter((kind) => kind !== "null");
/** Whether an argument takes this value of JSON, by its type. */
const takes = (arg: ArgSchema, value: unknown): boolean => {
  const all = allTypes(arg);
  const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  return all.length === 0 || all.includes(kind) || (kind === "number" && all.includes("integer") && Number.isInteger(value));
};
const takesText = (arg: ArgSchema): boolean => allTypes(arg).length === 0 || allTypes(arg).includes("string");
/** Whether an argument takes text and something else too, so what is typed says which it is. */
const takesBoth = (arg: ArgSchema): boolean => takesText(arg) && (allTypes(arg).length === 0 || allTypes(arg).some((kind) => kind !== "string"));
/** What a text of JSON holds, or undefined for any other text, one with a number too large to keep (1e400) among them: a
 *  save would write null for it. */
function jsonOf(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text, (_, one: unknown) => { if (typeof one === "number" && !Number.isFinite(one)) throw new RangeError(); return one; }) };
  } catch { return undefined; }
}
/** The picker's values: a name's is its placeholder, with braces; an enum's value follows a quote; a typed value is
 *  TYPED, and one typed as JSON, for an argument that takes text too, is AS_JSON. */
const TYPED = "*", AS_JSON = "#", LITERAL = '"';

/** Why an argument takes no such number, by its type and its bounds; undefined for one it takes, and for anything else. */
function numberProblem(name: string, arg: ArgSchema, value: unknown, words: Labels): string | undefined {
  if (typeof value !== "number") return undefined;
  if (types(arg).includes("integer") && !types(arg).includes("number") && !Number.isInteger(value)) return format(words.integerError, { name });
  if (arg.minimum !== undefined && value < arg.minimum) return format(words.minError, { name, min: arg.minimum });
  if (arg.maximum !== undefined && value > arg.maximum) return format(words.maxError, { name, max: arg.maximum });
  return undefined;
}

/** What a typed value writes, as the argument's type reads it, or why it is not one. Text with a placeholder in it is
 *  written as it is: the run fills it. `asJson`: typed as JSON, for an argument that takes text too. */
function readArg(name: string, arg: ArgSchema, text: string, asJson: boolean, words: Labels): { ok: true; value: unknown } | { ok: false; message: string } {
  const kinds = types(arg);
  if (text.trim() === "") return { ok: true, value: undefined };
  const json = asJson || !takesText(arg) ? jsonOf(text) : undefined;
  const problem = json && numberProblem(name, arg, json.value, words);
  if (problem) return { ok: false, message: problem };
  if (json && (asJson || typeof json.value === "object") && takes(arg, json.value)) return { ok: true, value: json.value };
  if (asJson) {
    const wants = kinds.includes("array") ? words.arrayError : kinds.includes("object") ? words.objectError
      : kinds.some((kind) => kind === "number" || kind === "integer") ? words.numberError : kinds.includes("boolean") ? words.booleanError : words.writeJson;
    return { ok: false, message: format(wants, { name }) };
  }
  // One placeholder alone is filled by the value it names, of any type; other text is no list or object.
  if (kinds.length && kinds.every((kind) => kind === "array" || kind === "object") && !/^\s*\{[^{}"\s]+\}\s*$/.test(text)) {
    return { ok: false, message: format(kinds.includes("array") ? words.arrayError : words.objectError, { name }) };
  }
  if (text.includes("{") || takesText(arg)) return { ok: true, value: text };
  if (kinds.includes("boolean") && (text === "true" || text === "false")) return { ok: true, value: text === "true" };
  const number = Number(text);
  if ((kinds.includes("integer") || kinds.includes("number")) && text.trim() !== "" && Number.isFinite(number)) {
    const wrong = numberProblem(name, arg, number, words);
    return wrong ? { ok: false, message: wrong } : { ok: true, value: number };
  }
  return { ok: false, message: format(kinds.includes("boolean") ? words.booleanError : kinds.length ? words.numberError : words.writeJson, { name }) };
}

/** What a person reads for an argument: the title its schema gives, or its name. */
const nameOf = (name: string, arg: ArgSchema): string => (typeof arg.title === "string" && arg.title.trim()) || name;

/** What an argument is for, its bounds and its default, under its name. */
function noteOf(arg: ArgSchema, words: Labels): string | undefined {
  const bounds = arg.minimum !== undefined && arg.maximum !== undefined ? format(words.range, { min: arg.minimum, max: arg.maximum }) : arg.minimum !== undefined ? format(words.minimum, { min: arg.minimum }) : arg.maximum !== undefined ? format(words.maximum, { max: arg.maximum }) : "";
  const fallback = arg.default !== undefined ? format(words.defaultValue, { value: JSON.stringify(arg.default) }) : "";
  return [arg.description, bounds, fallback].filter(Boolean).join(" ") || undefined;
}

export function ArgsField({ schema, value, complete, onValue, onError }: {
  schema: ArgsSchema; value: Record<string, unknown> | undefined; complete: (prefix: string) => Completion[];
  onValue: (next: Record<string, unknown> | undefined) => void; onError: (message?: string) => void;
}) {
  // The arguments a person chose to type a value for, kept until one is picked.
  const words = useLabels();
  const [typing, setTyping] = React.useState<ReadonlyMap<string, typeof TYPED | typeof AS_JSON>>(new Map());
  const typed = (name: string, as?: typeof TYPED | typeof AS_JSON) => setTyping((all) => new Map([...all].filter(([at]) => at !== name).concat(as ? [[name, as]] : [])));
  // What was typed and refused, by its argument, until it is written, dropped or read as what is chosen for it next.
  const refused = React.useRef(new Map<string, string>());
  // A field for another tool's arguments takes its own place: what was refused here is not said of that one.
  const clear = React.useRef(onError);
  clear.current = onError;
  React.useEffect(() => () => clear.current(), []);
  const names = complete("").map(({ name, from }) => ({ value: `{${name}}`, label: name, description: from }));
  const listed = new Set(names.map((option) => option.value));
  const set = (name: string, next: unknown) => {
    const { [name]: _, ...rest } = value ?? {};
    const args = next === undefined ? rest : { ...(value ?? {}), [name]: next };
    refused.current.delete(name);
    onError();
    onValue(Object.keys(args).length ? args : undefined);
  };
  return (
    <div className="space-y-3">
      {Object.entries(schema.properties).map(([name, arg]) => {
        const current = value?.[name];
        const required = schema.required?.includes(name) ?? false;
        const called = nameOf(name, arg);
        const literals = Array.isArray(arg.enum) ? arg.enum.filter((one): one is string => typeof one === "string") : [];
        const both = takesBoth(arg);
        const choice = typing.get(name)
          ?? (typeof current === "string" && listed.has(current) ? current
            : typeof current === "string" && literals.includes(current) ? `${LITERAL}${current}`
              : current === undefined ? "" : both && typeof current !== "string" ? AS_JSON : TYPED);
        const kinds = types(arg);
        const asJson = choice === AS_JSON;
        return (
          <div key={name} data-arg={name} className="space-y-1.5">
            <Field label={called} required={required} note={noteOf(arg, words)}>
              <Picker label={format(words.argument, { name: called })} value={choice} placeholder={required ? words.pickOne : words.notSet} className="w-full"
                options={[...(required ? [] : [{ value: "", label: words.notSet }]), ...names, ...literals.map((one) => ({ value: `${LITERAL}${one}`, label: one })),
                  { value: TYPED, label: words.aValue, description: both ? words.manual : format(words.typedAs, { type: allTypes(arg).join(` ${words.or} `) }) },
                  ...(both ? [{ value: AS_JSON, label: words.json, description: kinds.length ? format(words.typedAs, { type: allTypes(arg).filter((kind) => kind !== "string").join(` ${words.or} `) }) : words.jsonHelp }] : [])]}
                onChange={(next) => {
                  const as = next === TYPED || next === AS_JSON ? next : undefined;
                  const left = refused.current.get(name);
                  typed(name, as);
                  // What was typed and refused as JSON is written as the text it now is.
                  const read = left !== undefined && as === TYPED ? readArg(called, arg, left, false, words) : undefined;
                  if (read?.ok) return set(name, read.value);
                  // The choice says what the value there is, where it can be read as that.
                  const json = as === AS_JSON && typeof current === "string" ? jsonOf(current) : undefined;
                  if (json && takes(arg, json.value) && !numberProblem(called, arg, json.value, words)) set(name, json.value);
                  else if (both && as === TYPED && current !== undefined && typeof current !== "string") set(name, JSON.stringify(current));
                  else if (!as) set(name, next === "" ? undefined : next.startsWith(LITERAL) ? next.slice(LITERAL.length) : next);
                }} />
            </Field>
            {(choice === TYPED || asJson) && (
              // Text may run to several lines (an llm call's prompt): Shift with Enter breaks the line, and Enter writes it,
              // as leaving it does, without a line break it ends on (a path's stray one would name another file).
              <DraftText key={choice} one={!takesText(arg)} enterSaves code label={asJson ? `${format(words.argument, { name: called })}, JSON` : format(words.typed, { name: format(words.argument, { name: called }) })}
                value={current === undefined ? "" : typeof current === "string" ? current : JSON.stringify(current)}
                placeholder={!asJson && kinds.includes("string") ? words.argText : kinds.includes("array") ? '["…"]' : (kinds.length ? kinds : allTypes(arg)).join(` ${words.or} `)}
                onCommit={(text) => {
                  const read = readArg(called, arg, text, asJson, words);
                  if (!read.ok) { refused.current.set(name, text); onError(read.message); return false; }
                  typed(name);
                  set(name, read.value);
                  return true;
                }} onRevert={() => { refused.current.delete(name); onError(); }} />
            )}
          </div>
        );
      })}
    </div>
  );
}
