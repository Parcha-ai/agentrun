import { EditError, type EditResult, outputNames, setSchema, setWorkflowField, type WorkflowDocument } from "@dsl/edit";
import * as React from "react";
import { schemasOf } from "../lib/nodeChoices";
import { nodeAt } from "../lib/nodeFields";
import { Button } from "../ui/button";
import { Field } from "../ui/field";
import { Picker } from "../ui/picker";
import { SchemaEditor } from "./SchemaEditor";

// The workflow's own output, under its input: the state path a run's answer is read from when it ends, picked among the
// names the workflow sets there, and the schema that answer is checked against, picked among its schemas or made new
// and edited here. Each change is the DSL's setWorkflowField (with setSchema for a new schema), one undo step.

/** The schemas a new one starts as: the answer is an object, or a list (a map's results). Each is edited after. */
const STARTS = [{ label: "an object", schema: { type: "object" } }, { label: "a list", schema: { type: "array" } }];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function WorkflowOutputForm({ doc, onDoc }: { doc: WorkflowDocument; onDoc: (next: WorkflowDocument, result: EditResult) => void }) {
  const [error, setError] = React.useState<string>();
  const output = isObject(doc.output) ? doc.output : {};
  const id = typeof output.schemaId === "string" ? output.schemaId : "";
  const path = typeof output.path === "string" ? output.path : "";
  const schemas = schemasOf(doc, "");
  const write = (run: () => EditResult) => {
    let result: EditResult;
    try { result = run(); } catch (refused) {
      if (!(refused instanceof EditError)) throw refused;
      setError(refused.message);
      return;
    }
    setError(undefined);
    onDoc(result.doc, result);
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
  const paths = [{ value: "", label: "the whole state" }, ...[...named].map(([name, description]) => ({ value: name, label: name, description }))];
  // Kept as it is: a dotted path, or a key only a code node's returned record sets, which no list can name.
  if (path && !named.has(path)) paths.push({ value: path, label: path, description: "Not a name the panel sees set. A code node's returned record may set it." });
  const made = (schema: Record<string, unknown>) => () => {
    let fresh = "Output";
    for (let n = 2; Object.hasOwn(schemas, fresh); n += 1) fresh = `Output_${n}`;
    return set(setSchema(doc, fresh, schema).doc, { schemaId: fresh });
  };
  return (
    <section aria-label="Workflow output" className="space-y-3">
      <p className="caps text-small font-semibold">workflow output</p>
      <p className="text-small text-muted-foreground">What a run answers when it ends: the value at its path, checked against its schema.</p>
      <Field label="Path"><Picker label="output path" value={path} options={paths} onChange={(next) => { if (next !== path) write(() => set(doc, { path: next })); }} /></Field>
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
