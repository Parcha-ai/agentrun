import * as React from "react";
import type { Completion } from "../lib/stateNames";
import { Field } from "../ui/field";
import { Picker } from "../ui/picker";
import { DraftText } from "./DraftText";

// A tool call's `args` as a field for each argument its tool takes, from the tool's input schema as the server serves it
// (GET /v2/capabilities, `tools[].input_schema`). An argument is picked among the names the node may read, written as
// the placeholder "{name}" the run fills by value, or among an enum's values; or a value is typed, read as the schema's
// type says (a number, yes or no, text). Each change hands the whole args on, for the form to write as one edit.

/** What the form reads of a tool's input schema: its arguments, and the ones it needs. */
export type ArgsSchema = { properties: Record<string, ArgSchema>; required?: readonly string[] };
type ArgSchema = { type?: string | string[]; enum?: unknown[]; description?: string; minimum?: number; maximum?: number; default?: unknown };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The input schema of a tool's args, where it lists arguments; undefined for anything else. */
export function argsSchemaOf(schema: unknown): ArgsSchema | undefined {
  if (!isObject(schema) || !isObject(schema.properties) || !Object.values(schema.properties).every(isObject)) return undefined;
  const required = Array.isArray(schema.required) ? schema.required.filter((name): name is string => typeof name === "string") : [];
  return { properties: schema.properties as Record<string, ArgSchema>, required };
}
/** Whether `value` can be drawn as this form: no args yet, or an object of the arguments the schema lists, each a text,
 *  a number or yes or no. Anything else stays the JSON it is, so the form never loses what the document holds. */
export const argsFit = (schema: ArgsSchema, value: unknown): boolean => value === undefined || (isObject(value)
  && Object.entries(value).every(([name, one]) => Object.hasOwn(schema.properties, name) && ["string", "number", "boolean"].includes(typeof one)));

const types = (arg: ArgSchema): string[] => (typeof arg.type === "string" ? [arg.type] : Array.isArray(arg.type) ? arg.type : []);
/** The picker's values: a name's is its placeholder, with braces; an enum's value follows a quote; a typed value is TYPED. */
const TYPED = "*", LITERAL = '"';

/** What a typed value writes, as the argument's type reads it, or why it is not one. Text with a placeholder in it is
 *  written as it is: the run fills it. */
function readArg(name: string, arg: ArgSchema, text: string): { ok: true; value: unknown } | { ok: false; message: string } {
  const kinds = types(arg);
  if (text.trim() === "") return { ok: true, value: undefined };
  if (text.includes("{") || kinds.length === 0 || kinds.includes("string")) return { ok: true, value: text };
  if (kinds.includes("boolean") && (text === "true" || text === "false")) return { ok: true, value: text === "true" };
  const number = Number(text);
  if ((kinds.includes("integer") || kinds.includes("number")) && text.trim() !== "" && Number.isFinite(number)) {
    if (!kinds.includes("number") && !Number.isInteger(number)) return { ok: false, message: `${name} takes a whole number.` };
    if (arg.minimum !== undefined && number < arg.minimum) return { ok: false, message: `${name} takes a number of at least ${arg.minimum}.` };
    if (arg.maximum !== undefined && number > arg.maximum) return { ok: false, message: `${name} takes a number of at most ${arg.maximum}.` };
    return { ok: true, value: number };
  }
  return { ok: false, message: `${name} takes ${kinds.includes("boolean") ? "true or false" : "a number"}.` };
}

/** What an argument is for, its bounds and its default, under its name. */
function noteOf(arg: ArgSchema): string | undefined {
  const bounds = arg.minimum !== undefined && arg.maximum !== undefined ? `From ${arg.minimum} to ${arg.maximum}.` : arg.minimum !== undefined ? `At least ${arg.minimum}.` : arg.maximum !== undefined ? `At most ${arg.maximum}.` : "";
  const fallback = arg.default !== undefined ? `Default ${JSON.stringify(arg.default)}.` : "";
  return [arg.description, bounds, fallback].filter(Boolean).join(" ") || undefined;
}

export function ArgsField({ schema, value, complete, onValue, onError }: {
  schema: ArgsSchema; value: Record<string, unknown> | undefined; complete: (prefix: string) => Completion[];
  onValue: (next: Record<string, unknown> | undefined) => void; onError: (message?: string) => void;
}) {
  // The arguments a person chose to type a value for, kept until one is picked.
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
        const literals = Array.isArray(arg.enum) ? arg.enum.filter((one): one is string => typeof one === "string") : [];
        const choice = typing.has(name) ? TYPED
          : typeof current === "string" && listed.has(current) ? current
            : typeof current === "string" && literals.includes(current) ? `${LITERAL}${current}`
              : current !== undefined ? TYPED : "";
        const kinds = types(arg);
        return (
          <div key={name} data-arg={name} className="space-y-1.5">
            <Field label={name} required={required} note={noteOf(arg)}>
              <Picker label={`${name} argument`} value={choice} placeholder={required ? "Pick one" : "Not set"} className="w-full"
                options={[...(required ? [] : [{ value: "", label: "Not set" }]), ...names, ...literals.map((one) => ({ value: `${LITERAL}${one}`, label: one })),
                  { value: TYPED, label: "A value…", description: kinds.length ? `Typed: ${kinds.join(" or ")}.` : "Typed." }]}
                onChange={(next) => {
                  setTyping((all) => new Set([...all].filter((at) => at !== name).concat(next === TYPED ? [name] : [])));
                  if (next !== TYPED) set(name, next === "" ? undefined : next.startsWith(LITERAL) ? next.slice(LITERAL.length) : next);
                }} />
            </Field>
            {choice === TYPED && (
              // Text may run to several lines (an llm call's prompt): Shift with Enter breaks the line, and Enter writes it,
              // as leaving it does, without a line break it ends on (a path's stray one would name another file).
              <DraftText one={!kinds.includes("string") && kinds.length > 0} enterSaves code label={`${name} argument, typed`} value={current === undefined ? "" : String(current)}
                placeholder={kinds.includes("string") ? "Text, or {a name}" : kinds.join(" or ")}
                onCommit={(text) => {
                  const read = readArg(name, arg, text);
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
