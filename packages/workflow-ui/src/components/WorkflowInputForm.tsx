import { format, useLabels } from "../labels";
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

export function WorkflowInputForm({ doc, onDoc }: { doc: WorkflowDocument; onDoc: (next: WorkflowDocument, result: EditResult) => void }) {
  const words = useLabels();
  const types = INPUT_TYPES.map(({ value }) => ({ value, label: words[value], ...(value === "list" ? { description: words.listHelp } : {}) }));
  const [error, setError] = React.useState<string>();
  const [adding, setAdding] = React.useState(false);
  const view = inputView(doc, words);
  // Each row is keyed by its field's name, unique in the schema, so a draft stays with its field through any other change.
  // A rename makes another row. Once the document has the new name, the keyboard goes to the same control there if it
  // was in the old row: on the name after Enter, or where Tab took it. A focus that left the row stays where it went.
  const section = React.useRef<HTMLElement>(null);
  const leaving = React.useRef<EventTarget | null>(null);
  const follow = React.useRef<{ name: string; at: number }>();
  const controls = (name: string) => [...[...section.current?.querySelectorAll("[data-input-field]") ?? []].find((row) => row.getAttribute("data-input-field") === name)?.querySelectorAll<HTMLElement>("input, button") ?? []];
  React.useEffect(() => {
    const to = follow.current;
    follow.current = undefined;
    if (to) controls(to.name)[to.at]?.focus();
  }, [doc]);
  const change = (what: InputChange): boolean => {
    let result: EditResult | undefined;
    try { result = editInput(doc, what, words); } catch (refused) {
      if (!(refused instanceof EditError)) throw refused;
      setError(refused.message);
      return false;
    }
    setError(undefined);
    if (result && what.op === "rename") {
      const row = controls(what.name);
      const on = row.indexOf(document.activeElement as HTMLElement);
      const at = on >= 0 ? on : row.indexOf(leaving.current as HTMLElement);
      if (at >= 0) follow.current = { name: what.to, at };
    }
    if (result) onDoc(result.doc, result);
    return true;
  };
  return (
    <section ref={section} aria-label={words.inputTitle} className="space-y-3">
      <p className="caps text-small font-semibold">{words.inputTitle.toLowerCase()}{view.kind !== "none" && <span className="ml-2 font-mono font-normal normal-case text-muted-foreground">{words.schema} {view.id}</span>}</p>
      {view.kind === "none" ? <p className="text-small text-muted-foreground">{words.noInput}</p>
        : view.kind === "fixed" ? <p className="text-small text-muted-foreground">{view.reason}</p>
          : <>
            <p className="text-small text-muted-foreground">{words.inputHelp}</p>
            {view.fields.map((field) => (
              <div key={field.name} data-input-field={field.name} onBlurCapture={(event) => { leaving.current = event.relatedTarget; }} className="grid grid-cols-[minmax(0,1fr)_minmax(0,10rem)_auto] items-center gap-2">
                <DraftText one code label={format(words.inputField, { name: field.name })} value={field.name} onCommit={(to) => change({ op: "rename", name: field.name, to: to.trim() })} />
                <Picker label={`${field.name} ${words.type.toLowerCase()}`} value={field.type}
                  options={field.type === "other" ? [...types, { value: "other", label: words.inputOther, disabled: true }] : types}
                  onChange={(type) => { if (type !== field.type && type !== "other") change({ op: "type", name: field.name, type: type as InputType }); }} />
                <Button type="button" variant="ghost" size="icon" aria-label={format(words.remove, { name: field.name })} onClick={() => change({ op: "remove", name: field.name })}><X aria-hidden /></Button>
                <Checkbox className="col-span-3" label={words.required} aria-label={`${field.name} ${words.required}`} checked={field.required} onChange={(event) => change({ op: "required", name: field.name, required: event.target.checked })} />
              </div>
            ))}
            {adding
              ? <DraftText one code label={words.newInput} placeholder={words.fieldHint} value="" onCommit={(name) => { if (!name.trim()) { setAdding(false); return true; } const added = change({ op: "add", name: name.trim() }); if (added) setAdding(false); return added; }} />
              : <Button type="button" size="xs" onClick={() => setAdding(true)}>{words.addField}</Button>}
          </>}
      {error && <p role="alert" className="font-mono text-small text-destructive-text">{error}</p>}
    </section>
  );
}
