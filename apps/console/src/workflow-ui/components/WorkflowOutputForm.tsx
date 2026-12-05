import { EditError, type EditResult, outputNames, setSchema, setWorkflowField, type WorkflowDocument } from "@dsl/edit";
import * as React from "react";
import { schemasOf } from "../lib/nodeChoices";
import { nodeAt } from "../lib/nodeFields";
import { Button } from "../ui/button";
import { Field } from "../ui/field";
import { Picker } from "../ui/picker";
import { DraftText } from "./DraftText";
import { SchemaEditor } from "./SchemaEditor";

// The workflow's own output, under its input: the state path a run's answer is read from when it ends, picked among the
// names the workflow sets there or typed under Other, and the schema that answer is checked against, picked among its
// schemas or made new and edited here. Each change is the DSL's setWorkflowField (with setSchema for a new schema), one
// undo step.

/** The schemas a new one starts as: the answer is an object, or a list (a map's results). Each is edited after. */
const STARTS = [{ label: "an object", schema: { type: "object" } }, { label: "a list", schema: { type: "array" } }];

/** The path picker's value for a path typed: a `$` key is the engine's, never one the list names. */
const OTHER = "$other";

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function WorkflowOutputForm({ doc, onDoc }: { doc: WorkflowDocument; onDoc: (next: WorkflowDocument, result: EditResult) => void }) {
  const [error, setError] = React.useState<string>();
  const [typing, setTyping] = React.useState(false);
  const output = isObject(doc.output) ? doc.output : {};
  const id = typeof output.schemaId === "string" ? output.schemaId : "";
  const path = typeof output.path === "string" ? output.path : "";
  const schemas = schemasOf(doc, "");
  const write = (run: () => EditResult) => {
    let result: EditResult;
    try { result = run(); } catch (refused) {
      if (!(refused instanceof EditError)) throw refused;
      setError(refused.message);
      return false;
    }
    setError(undefined);
    onDoc(result.doc, result);
    return true;
  };
  // The output with `change` (a path of "" is none: the whole state is the answer).
  const set = (from: WorkflowDocument, change: { schemaId?: string; path?: string }) => {
    const { path: _, ...rest } = { ...output, ...change };
    const next = change.path ?? path;
    return setWorkflowField(from, "output", next ? { ...rest, path: next } : rest);
  };
  // A name the run's state holds at its end, once each; the `<key>$...` keys the engine writes beside a node's are left out.
  const named = new Map<string, string>();
  for (const { name, from } of outputNames(doc)) if (!name.includes("$") && !named.has(name)) named.set(name, from === "input" ? "A field of the input." : `Set by ${String(nodeAt(doc, from)?.label ?? from)}.`);
  const paths = [{ value: "", label: "the whole state" }, ...[...named].map(([name, description]) => ({ value: name, label: name, description })),
    { value: OTHER, label: "Other…", description: "A path typed: a key only a code node's returned record sets, or a path into a name (verdicts.0)." }];
  // A path off the list is typed under Other: a path into a name, or a key only a code node's returned record sets,
  // which no list can name. The validator stands down after a code node, so the note says what a run does then.
  const other = typing || (path !== "" && !named.has(path));
  const head = path.split(".")[0]!;
  const note = !path || named.has(path) ? undefined : named.has(head) ? `A path into ${head}.`
    : "Not a name the panel sees set. A code node's returned record may set it. If none does, the run ends with no answer, and fails unless the output schema takes anything.";
  const typed = (text: string) => {
    const next = text.trim();
    if (!next) { setError("Type a path, or pick the whole state."); return false; }
    if (next !== path && !write(() => set(doc, { path: next }))) return false;
    // The saved path again writes nothing, and takes the refusal of an empty one away as a write would.
    setError(undefined);
    setTyping(false);
    return true;
  };
  const made = (schema: Record<string, unknown>) => () => {
    let fresh = "Output";
    for (let n = 2; Object.hasOwn(schemas, fresh); n += 1) fresh = `Output_${n}`;
    return set(setSchema(doc, fresh, schema).doc, { schemaId: fresh });
  };
  return (
    <section aria-label="Workflow output" className="space-y-3">
      <p className="caps text-small font-semibold">workflow output</p>
      <p className="text-small text-muted-foreground">What a run answers when it ends: the value at its path, checked against its schema.</p>
      <Field label="Path"><Picker label="output path" value={other ? OTHER : path} options={paths} onChange={(next) => { setTyping(next === OTHER); if (next !== OTHER && next !== path) write(() => set(doc, { path: next })); }} /></Field>
      {other && <DraftText one code label="output path, typed" value={path} onCommit={typed} onRevert={() => setError(undefined)} />}
      {note && <p data-path-note className="text-small text-muted-foreground">{note}</p>}
      <Field label="Schema">
        <Picker label="output schema" value={id} placeholder="none"
          options={[...Object.keys(schemas).map((name) => ({ value: name, label: name })), ...(id && !Object.hasOwn(schemas, id) ? [{ value: id, label: id, description: "Not a schema the workflow has.", disabled: true }] : [])]}
          onChange={(next) => { if (next !== id) write(() => set(doc, { schemaId: next })); }} />
      </Field>
      <div className="flex flex-wrap gap-2">
        {STARTS.map(({ label, schema }) => <Button key={label} type="button" size="xs" onClick={() => write(made(schema))}>New schema: {label}</Button>)}
      </div>
      {Object.hasOwn(schemas, id) && <SchemaEditor key={id} doc={doc} path="" owner="/output/schemaId" id={id} scope="" asked={false} onDoc={onDoc} />}
      {error && <p role="alert" className="font-mono text-small text-destructive-text">{error}</p>}
    </section>
  );
}
