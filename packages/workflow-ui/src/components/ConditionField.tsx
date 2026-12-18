import { useRef, useState, type ReactNode } from "react";
import type { WorkflowDocument } from "@dsl/edit";
import { FIELD_TYPES, MECHANICAL_PREDICATES, WORKFLOW_PREDICATES, type WorkflowPredicateName } from "@dsl/vocabulary";
import { format, useLabels } from "../labels";
import { schemaScope, schemasOf } from "../lib/nodeChoices";
import { nodeAt, readDraft } from "../lib/nodeFields";
import { completions, pathsInto } from "../lib/stateNames";
import { Button } from "../ui/button";
import { Field, Input, Textarea } from "../ui/field";
import { Picker } from "../ui/picker";

type Rule = Record<string, unknown>;
const object = (value: unknown): Rule => value && typeof value === "object" && !Array.isArray(value) ? value as Rule : {};
const text = (value: unknown) => typeof value === "string" ? value : "";
const list = (value: unknown) => Array.isArray(value) ? value : [];
const yes = { predicate: "field_true", path: "" };

function initial(predicate: WorkflowPredicateName): Rule {
  const base = { predicate, path: "" };
  switch (predicate) {
    case "ask": return { predicate, instructions: "" };
    case "not": return { predicate, of: yes };
    case "no_new_items": return { predicate, key: "" };
    case "field_equals": return { ...base, value: "" };
    case "in": return { ...base, values: [""] };
    case "field_type": return { ...base, type: "string" };
    case "quote_missing": return { ...base, pages: [""] };
    case "count_gte": case "gte": case "lt": return { ...base, n: 1 };
    default: return base;
  }
}

type Write = (value: unknown) => void;
function Numeric({ label, value, write, fallback }: { label: string; value: unknown; write: Write; fallback?: number }) {
  const words = useLabels();
  const [draft, setDraft] = useState<string>();
  const saved = typeof value === "number" ? String(value) : "";
  const result = draft === undefined ? undefined : readDraft(label, { kind: "number", integer: false }, draft, words);
  const error = !result ? undefined : !result.ok ? result.message
    : result.value === undefined && fallback === undefined ? format(words.numberError, { name: label }) : undefined;
  const commit = () => {
    if (!result?.ok || error) return;
    setDraft(undefined);
    if (result.value !== value) write(result.value);
  };
  return <Field label={label} error={error}>
    <Input inputMode="decimal" value={draft ?? saved} data-invalid-number={error ? "" : undefined}
      placeholder={fallback === undefined ? undefined : String(fallback)}
      onChange={event => setDraft(event.target.value)} onBlur={commit}
      onKeyDown={event => {
        if (event.key === "Escape" && draft !== undefined) { event.preventDefault(); event.stopPropagation(); setDraft(undefined); }
        else if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); commit(); }
      }} />
  </Field>;
}

// Closing the form or switching to JSON unmounts the draft. Keep it visible until corrected or reverted.
export function focusInvalidCondition(panel: HTMLElement | null) {
  const input = panel?.querySelector<HTMLInputElement>("input[data-invalid-number]");
  if (!input) return false;
  const details = input.closest("details");
  if (details) details.open = true;
  input.focus();
  return true;
}

function Scalar({ value, write }: { value: unknown; write: Write }) {
  const w = useLabels();
  const types = ["string", "number", "boolean"] as const;
  return <div className="grid grid-cols-2 gap-2">
    <Field label={w.conditionType}><Picker label={w.conditionType} className="w-full" value={typeof value}
      options={types.map(type => ({ value: type, label: w[`condition_${type}`] }))}
      onChange={type => write(type === "number" ? 0 : type === "boolean" ? true : "")} /></Field>
    {typeof value === "boolean" ? <Field label={w.conditionValue}><Picker label={w.conditionValue} className="w-full"
      value={String(value)} onChange={v => write(v === "true")}
      options={[{ value: "true", label: w.conditionTrue }, { value: "false", label: w.conditionFalse }]} /></Field>
      : typeof value === "number" ? <Numeric label={w.conditionValue} value={value} write={write} />
      : <Field label={w.conditionValue}><Input value={text(value)} onChange={e => write(e.target.value)} /></Field>}
  </div>;
}

function PathChoice({ names, value, write, label }: { names: string[]; value: unknown; write: Write; label: string }) {
  const w = useLabels();
  const [custom, setCustom] = useState(false);
  const name = text(value);
  const other = custom || !!name && !names.includes(name);
  return <div className="space-y-1">
    {!!names.length && <Field label={label}><Picker className="w-full" label={label} value={other ? "" : name || "\u0000"} placeholder={w.pickOne}
      options={[...names.map(value => ({ value, label: value })), { value: "", label: w.conditionOther }]}
      onChange={v => { setCustom(!v); if (v) write(v); }} /></Field>}
    {(other || !names.length) && <Field label={names.length ? w.conditionOther : label}>
      <Input value={name} onChange={e => write(e.target.value)} /></Field>}
  </div>;
}

function Predicate({ value, names, write, mechanical = false }: {
  value: unknown; names: string[]; write: Write; mechanical?: boolean;
}) {
  const w = useLabels();
  const rule = object(value);
  const kind = text(rule.predicate);
  const choices = mechanical ? MECHANICAL_PREDICATES : WORKFLOW_PREDICATES;
  const set = (key: string): Write => next => {
    const updated = { ...rule, [key]: next };
    if (next === undefined) delete updated[key];
    write(updated);
  };
  const key = kind === "no_new_items" ? "key" : "path";
  const many = kind === "in" ? "values" : "pages";
  const entries = list(rule[many]);
  // Rows can hold unfinished edits, even when two saved values are equal. Only a removal shifts their indices.
  const [retainedKeys, setRetainedKeys] = useState<number[]>([]);
  const rowKeys = retainedKeys.slice(0, entries.length);
  while (rowKeys.length < entries.length) rowKeys.push((rowKeys.at(-1) ?? -1) + 1);
  const remove = (index: number) => {
    setRetainedKeys(rowKeys.filter((_, i) => i !== index));
    set(many)(entries.filter((_, i) => i !== index));
  };
  return <div className="space-y-3">
    <Picker label={w.condition} value={kind} className="w-full" placeholder={kind || w.pickOne}
      options={choices.map(value => ({ value, label: w[`condition_${value}`] }))}
      onChange={next => { if (next !== kind) write(initial(next as WorkflowPredicateName)); }} />
    {kind === "not" ? <div className="border-l pl-3"><Predicate mechanical value={rule.of} names={names} write={set("of")} /></div>
      : kind === "ask" ? <>
        <Field label={w.conditionQuestion}><Textarea value={text(rule.instructions)} onChange={e => set("instructions")(e.target.value)} /></Field>
        <Numeric label={w.conditionMinimum} value={rule.gte} fallback={0.6} write={set("gte")} />
      </> : kind && <PathChoice names={names} value={rule[key]} label={w.conditionPath} write={set(key)} />}
    {kind === "field_equals" && <Scalar value={rule.value} write={set("value")} />}
    {["count_gte", "gte", "lt"].includes(kind) && <Numeric key={kind} label={w.conditionValue} value={rule.n} write={set("n")} />}
    {kind === "field_type" && <Field label={w.type}><Picker className="w-full" label={w.type} value={text(rule.type)}
      options={FIELD_TYPES.map(value => ({ value, label: w[`condition_${value}`] }))} onChange={set("type")} /></Field>}
    {kind === "quote_missing" && <Field label={w.conditionQuote}>
      <Input value={text(rule.field)} onChange={e => set("field")(e.target.value || undefined)} /></Field>}
    {(kind === "in" || kind === "quote_missing") && <>
      {entries.map((entry, index) => {
        const change = (v: unknown) => set(many)(entries.with(index, v));
        return <div key={rowKeys[index]} className="space-y-1">
          {kind === "in" ? <Scalar value={entry} write={change} /> :
            <PathChoice names={names} label={w.conditionPages} value={entry} write={change} />}
          {entries.length > 1 && <Button type="button" size="xs" onClick={() => remove(index)}>{w.conditionRemove}</Button>}
        </div>;
      })}
      <Button type="button" size="xs" onClick={() => set(many)([...entries, ""])}>{w.conditionAdd}</Button>
    </>}
  </div>;
}

export function ConditionField({ doc, path, field, value, onValue, json }: {
  doc: WorkflowDocument; path: string; field: string; value: unknown; onValue: Write; json: ReactNode;
}) {
  const w = useLabels();
  const panel = useRef<HTMLDivElement>(null);
  const [raw, setRaw] = useState(false);
  const poll = field === "poll";
  const node = nodeAt(doc, path);
  const catalog = schemasOf(doc, schemaScope(doc, path));
  const schema = typeof node?.out === "string" ? catalog[node.out] : undefined;
  // Poll predicates see a single call result, never the surrounding workflow state.
  const names = poll ? pathsInto(schema, schema, catalog, { left: 60 }, w.or).map(p => p.path)
    : completions(doc, path, field, "", true, w).map(p => p.name);
  const current = object(value);
  const change = (key: string): Write => next => {
    const updated = { ...current, [key]: next };
    if (next === undefined) delete updated[key];
    onValue(updated);
  };
  return <div ref={panel} className="space-y-3">
    <Button type="button" size="xs" onClick={() => { if (!focusInvalidCondition(panel.current)) setRaw(!raw); }}>{raw ? w.buildCondition : w.conditionJSON}</Button>
    {raw ? json : !poll ? <Predicate value={value} names={names} write={onValue} /> : value === undefined
      ? <Button type="button" size="xs" onClick={() => onValue({ until: yes, interval_s: 1, deadline_s: node?.deadline_s ?? 30 })}>{w.conditionPoll}</Button>
      : <>
        <Field group label={w.until}><Predicate mechanical names={names} value={current.until} write={change("until")} /></Field>
        <Field group label={w.conditionFail}><Predicate mechanical names={names} value={current.fail_when} write={change("fail_when")} />
          {current.fail_when !== undefined && <Button type="button" size="xs" onClick={() => change("fail_when")(undefined)}>{w.conditionClear}</Button>}
        </Field>
        <Numeric label={w.conditionInterval} value={current.interval_s} write={change("interval_s")} />
        <Numeric label={w.conditionDeadline} value={current.deadline_s} write={change("deadline_s")} />
        <Button type="button" size="xs" onClick={() => onValue(undefined)}>{w.conditionClear}</Button>
      </>}
  </div>;
}
