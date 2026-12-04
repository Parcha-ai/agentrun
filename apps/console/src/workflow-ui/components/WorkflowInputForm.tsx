import { EditError, type EditResult, type WorkflowDocument } from "@dsl/edit";
import { X } from "lucide-react";
import * as React from "react";
import { editInput, INPUT_TYPES, type InputChange, type InputType, inputView } from "../lib/workflowInput";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/field";
import { Picker } from "../ui/picker";
import { DraftText } from "./DraftText";

// The workflow's own input, beside the canvas when no node is selected: its fields' names, types and whether each is
// required. Each change is one edit of its schema (lib/workflowInput.ts), handed to the host as the node form's are; one
// refused says why and changes nothing.

const TYPES = INPUT_TYPES.map(({ value, label, ...rest }) => ({ value, label, ...("description" in rest ? { description: rest.description } : {}) }));

export function WorkflowInputForm({ doc, onDoc }: { doc: WorkflowDocument; onDoc: (next: WorkflowDocument, result: EditResult) => void }) {
  const [error, setError] = React.useState<string>();
  const [adding, setAdding] = React.useState(false);
  const view = inputView(doc);
  // Each row's key is its field's, moved to the new name by a rename here: the row (and the keyboard on its name) stays,
  // a draft held in one row stays with its field when another is removed, and no two names share a key.
  const rows = React.useRef({ keys: new Map<string, number>(), next: 0 });
  const rowOf = (name: string) => {
    if (!rows.current.keys.has(name)) rows.current.keys.set(name, rows.current.next++);
    return rows.current.keys.get(name)!;
  };
  const change = (what: InputChange): boolean => {
    let result: EditResult | undefined;
    try { result = editInput(doc, what); } catch (refused) {
      if (!(refused instanceof EditError)) throw refused;
      setError(refused.message);
      return false;
    }
    setError(undefined);
    if (result && what.op === "rename") { const row = rowOf(what.name); rows.current.keys.delete(what.name); rows.current.keys.set(what.to, row); }
    if (result) onDoc(result.doc, result);
    return true;
  };
  return (
    <section aria-label="Workflow input" className="space-y-3">
      <p className="caps text-small font-semibold">workflow input{view.kind !== "none" && <span className="ml-2 font-mono font-normal normal-case text-muted-foreground">schema {view.id}</span>}</p>
      {view.kind === "none" ? <p className="text-small text-muted-foreground">This workflow takes no input.</p>
        : view.kind === "fixed" ? <p className="text-small text-muted-foreground">{view.reason}</p>
          : <>
            <p className="text-small text-muted-foreground">What a run starts with: a node reads a field as {"{name}"}. A run's attached files are in its inputs/, so a list of text holds their paths. Renaming a field leaves the nodes that read it as they are.</p>
            {view.fields.map((field) => (
              <div key={rowOf(field.name)} data-input-field={field.name} className="grid grid-cols-[minmax(0,1fr)_minmax(0,10rem)_auto] items-center gap-2">
                <DraftText one code label={`input field ${field.name}`} value={field.name} onCommit={(to) => change({ op: "rename", name: field.name, to: to.trim() })} />
                <Picker label={`${field.name} type`} value={field.type}
                  options={field.type === "other" ? [...TYPES, { value: "other", label: "other (in the JSON)", disabled: true }] : TYPES}
                  onChange={(type) => { if (type !== field.type && type !== "other") change({ op: "type", name: field.name, type: type as InputType }); }} />
                <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${field.name}`} onClick={() => change({ op: "remove", name: field.name })}><X aria-hidden /></Button>
                <Checkbox className="col-span-3" label="required" aria-label={`${field.name} required`} checked={field.required} onChange={(event) => change({ op: "required", name: field.name, required: event.target.checked })} />
              </div>
            ))}
            {adding
              ? <DraftText one code label="new input field" placeholder="The field's name" value="" onCommit={(name) => { if (!name.trim()) { setAdding(false); return true; } const added = change({ op: "add", name: name.trim() }); if (added) setAdding(false); return added; }} />
              : <Button type="button" size="xs" onClick={() => setAdding(true)}>Add a field</Button>}
          </>}
      {error && <p role="alert" className="font-mono text-small text-destructive-text">{error}</p>}
    </section>
  );
}
