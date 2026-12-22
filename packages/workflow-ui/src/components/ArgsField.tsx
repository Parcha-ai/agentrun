import { format, type Labels, useLabels } from "../labels";
import * as React from "react";
import type { Completion } from "../lib/stateNames";
import { Field } from "../ui/field";
import { Picker } from "../ui/picker";
import { DraftText } from "./DraftText";

// A tool call's `args` as a field for each argument its tool takes, from the tool's input schema as the server serves it
// (GET /v2/capabilities, `tools[].input_schema`). An argument is picked among the names the node may read, written as
// the placeholder "{name}" the run fills by value, or among an enum's values; or a value is typed, read as the schema's
// type says (a number, yes or no, a list or an object as JSON, text). Each change hands the whole args on, for the form to write as one edit.

/** What the form reads of a tool's input schema: its arguments, and the ones it needs. */
export type ArgsSchema = { properties: Record<string, ArgSchema>; required?: readonly string[] };
type ArgSchema = { type?: string | string[]; anyOf?: unknown; oneOf?: unknown; enum?: unknown[]; title?: unknown; description?: string; minimum?: number; maximum?: number; default?: unknown };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The input schema of a tool's args, where it lists arguments; undefined for anything else. */
export function argsSchemaOf(schema: unknown): ArgsSchema | undefined {
  if (!isObject(schema) || !isObject(schema.properties) || !Object.values(schema.properties).every(isObject)) return undefined;
  const required = Array.isArray(schema.required) ? schema.required.filter((name): name is string => typeof name === "string") : [];
  return { properties: schema.properties as Record<string, ArgSchema>, required };
}
/** Whether `value` can be drawn as this form: no args yet, or an object of the arguments the schema lists, each a text,
 *  a number, yes or no, or a list or an object where its argument takes one. Anything else stays the JSON it is, so the
 *  form never loses what the document holds. */
export const argsFit = (schema: ArgsSchema, value: unknown): boolean => value === undefined || (isObject(value)
  && Object.entries(value).every(([name, one]) => Object.hasOwn(schema.properties, name)
    && (["string", "number", "boolean"].includes(typeof one) || (typeof one === "object" && one !== null && takesJson(types(schema.properties[name]!), one)))));

/** The types an argument takes, those of its alternatives where it names none itself; none said is any. */
const types = (arg: ArgSchema): string[] => {
  if (arg.type !== undefined) return typeof arg.type === "string" ? [arg.type] : arg.type;
  const either = [arg.anyOf, arg.oneOf].flatMap((all) => (Array.isArray(all) ? all.filter(isObject) : []));
  return either.every((one) => one.type !== undefined) ? [...new Set(either.flatMap((one) => types(one as ArgSchema)))].filter((kind) => kind !== "null") : [];
};
/** Whether an argument of these types takes this list or object. */
const takesJson = (kinds: readonly string[], value: object): boolean => kinds.length === 0 || kinds.includes(Array.isArray(value) ? "array" : "object");
/** A list or an object typed as JSON, or undefined for any other text. */
function jsonOf(text: string): object | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? value : undefined;
  } catch { return undefined; }
}
/** The picker's values: a name's is its placeholder, with braces; an enum's value follows a quote; a typed value is TYPED. */
const TYPED = "*", LITERAL = '"';

/** What a typed value writes, as the argument's type reads it, or why it is not one. Text with a placeholder in it is
 *  written as it is: the run fills it. */
function readArg(name: string, arg: ArgSchema, text: string, words: Labels): { ok: true; value: unknown } | { ok: false; message: string } {
  const kinds = types(arg);
  if (text.trim() === "") return { ok: true, value: undefined };
  const json = jsonOf(text);
  if (json && takesJson(kinds, json)) return { ok: true, value: json };
  // One placeholder alone is filled by the value it names, of any type; other text is no list or object.
  if (kinds.length && kinds.every((kind) => kind === "array" || kind === "object") && !/^\s*\{[^{}"\s]+\}\s*$/.test(text)) {
    return { ok: false, message: format(kinds.includes("array") ? words.arrayError : words.objectError, { name }) };
  }
  if (text.includes("{") || kinds.length === 0 || kinds.includes("string")) return { ok: true, value: text };
  if (kinds.includes("boolean") && (text === "true" || text === "false")) return { ok: true, value: text === "true" };
  const number = Number(text);
  if ((kinds.includes("integer") || kinds.includes("number")) && text.trim() !== "" && Number.isFinite(number)) {
    if (!kinds.includes("number") && !Number.isInteger(number)) return { ok: false, message: format(words.integerError, { name }) };
    if (arg.minimum !== undefined && number < arg.minimum) return { ok: false, message: format(words.minError, { name, min: arg.minimum }) };
    if (arg.maximum !== undefined && number > arg.maximum) return { ok: false, message: format(words.maxError, { name, max: arg.maximum }) };
    return { ok: true, value: number };
  }
  return { ok: false, message: format(kinds.includes("boolean") ? words.booleanError : words.numberError, { name }) };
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
  const [typing, setTyping] = React.useState<ReadonlySet<string>>(new Set());
  const names = complete("").map(({ name, from }) => ({ value: `{${name}}`, label: name, description: from }));
  const listed = new Set(names.map((option) => option.value));
  const set = (name: string, next: unknown) => {
    const { [name]: _, ...rest } = value ?? {};
    const args = next === undefined ? rest : { ...(value ?? {}), [name]: next };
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
        const choice = typing.has(name) ? TYPED
          : typeof current === "string" && listed.has(current) ? current
            : typeof current === "string" && literals.includes(current) ? `${LITERAL}${current}`
              : current !== undefined ? TYPED : "";
        const kinds = types(arg);
        return (
          <div key={name} data-arg={name} className="space-y-1.5">
            <Field label={called} required={required} note={noteOf(arg, words)}>
              <Picker label={format(words.argument, { name: called })} value={choice} placeholder={required ? words.pickOne : words.notSet} className="w-full"
                options={[...(required ? [] : [{ value: "", label: words.notSet }]), ...names, ...literals.map((one) => ({ value: `${LITERAL}${one}`, label: one })),
                  { value: TYPED, label: words.aValue, description: kinds.length ? format(words.typedAs, { type: kinds.join(` ${words.or} `) }) : words.manual }]}
                onChange={(next) => {
                  setTyping((all) => new Set([...all].filter((at) => at !== name).concat(next === TYPED ? [name] : [])));
                  if (next !== TYPED) set(name, next === "" ? undefined : next.startsWith(LITERAL) ? next.slice(LITERAL.length) : next);
                }} />
            </Field>
            {choice === TYPED && (
              // Text may run to several lines (an llm call's prompt): Shift with Enter breaks the line, and Enter writes it,
              // as leaving it does, without a line break it ends on (a path's stray one would name another file).
              <DraftText one={!kinds.includes("string") && kinds.length > 0} enterSaves code label={format(words.typed, { name: format(words.argument, { name: called }) })} value={current === undefined ? "" : typeof current === "object" ? JSON.stringify(current) : String(current)}
                placeholder={kinds.includes("string") ? words.argText : kinds.includes("array") ? '["…"]' : kinds.join(` ${words.or} `)}
                onCommit={(text) => {
                  const read = readArg(called, arg, text, words);
                  if (!read.ok) { onError(read.message); return false; }
                  setTyping((all) => new Set([...all].filter((at) => at !== name)));
                  set(name, read.value);
                  return true;
                }} onRevert={() => onError()} />
            )}
          </div>
        );
      })}
    </div>
  );
}
