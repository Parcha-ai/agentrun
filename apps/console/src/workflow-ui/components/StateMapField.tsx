import { X } from "lucide-react";
import * as React from "react";
import { readDraft } from "../lib/nodeFields";
import type { Completion } from "../lib/stateNames";
import { Button } from "../ui/button";
import { Input } from "../ui/field";
import { Picker } from "../ui/picker";
import { DraftText } from "./DraftText";
import { usePlaceholders } from "./usePlaceholders";

// A node's `state`, what its model is given, as a row for each key. A text value is picked among the names the node may
// read and written as the placeholder "{name}", which the run fills with that name's value. Other types any other text:
// a path into a name ("{item.text}"), an optional read ("{plan?}"), or words with placeholders in them. A value that is
// not text stays JSON. Each change hands the whole state on, for the form to write as one edit of the field.

/** The picker's value for a value typed: a placeholder always has braces, so no name's option is "*". */
const OTHER = "*";

export function StateMapField({ label, value, required, complete, onValue, onError }: {
  label: string; value: Record<string, unknown> | undefined; required: boolean; complete: (prefix: string) => Completion[];
  onValue: (next: Record<string, unknown> | undefined) => void; onError: (message?: string) => void;
}) {
  const entries = Object.entries(value ?? {});
  const [typing, setTyping] = React.useState<ReadonlySet<string>>(new Set());
  const [adding, setAdding] = React.useState(false);
  const rows = useRowFocus(value);
  const options = complete("").map(({ name, from }) => ({ value: `{${name}}`, label: name, description: from }));
  const listed = new Set(options.map((option) => option.value));
  const write = (next: [string, unknown][]) => { onError(); onValue(next.length || required ? Object.fromEntries(next) : undefined); };
  const setValue = (key: string, next: unknown) => write(entries.map(([at, old]) => [at, at === key ? next : old]));
  const taken = (key: string): boolean => {
    if (!key) onError(`A key of ${label.toLowerCase()} needs a name.`);
    else if (Object.hasOwn(value ?? {}, key)) onError(`${label} already has “${key}”.`);
    else return false;
    return true;
  };
  const rename = (from: string, to: string): boolean => {
    if (to === from) return true;
    if (taken(to)) return false;
    rows.renamed(from, to);
    setTyping((all) => all.has(from) ? new Set([...all].map((key) => key === from ? to : key)) : all);
    write(entries.map(([key, old]) => [key === from ? to : key, old]));
    return true;
  };
  const add = (typed: string): boolean => {
    const key = typed.trim();
    if (!key) { setAdding(false); return true; }
    if (taken(key)) return false;
    // A key named as a name the node may read reads that name; any other waits for its value to be picked.
    rows.renamed("", key, 1);
    setAdding(false);
    write([...entries, [key, listed.has(`{${key}}`) ? `{${key}}` : ""]]);
    return true;
  };
  const json = (key: string, text: string): boolean => {
    const read = readDraft(label, { kind: "json" }, text);
    if (!read.ok || read.value === undefined) { onError(read.ok ? `Write ${key}'s value as JSON, or remove the key.` : read.message); return false; }
    setValue(key, read.value);
    return true;
  };
  return (
    <div ref={rows.box} className="space-y-2">
      {entries.map(([key, v]) => {
        const other = typeof v === "string" && (typing.has(key) || (v !== "" && !listed.has(v)));
        return (
          <div key={key} {...rows.row(key)} className="space-y-1.5">
            <div className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)_auto] items-center gap-2">
              <DraftText one code label={`state key ${key}`} value={key} onCommit={(to) => rename(key, to.trim())} />
              {typeof v === "string"
                ? <Picker label={`${key} value`} value={other ? OTHER : v} placeholder="Pick a name" className="w-full"
                  options={[...options, { value: OTHER, label: "Other…", description: "A path into a name, an optional read, or words with placeholders in them." }]}
                  onChange={(next) => {
                    setTyping((all) => new Set([...all].filter((at) => at !== key).concat(next === OTHER ? [key] : [])));
                    if (next !== OTHER) setValue(key, next);
                  }} />
                : <ValueText label={`${key} value, JSON`} value={JSON.stringify(v)} complete={complete} onCommit={(text) => json(key, text)} />}
              <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${key}`} onClick={() => write(entries.filter(([at]) => at !== key))}><X aria-hidden /></Button>
            </div>
            {other && <ValueText label={`${key} value, typed`} value={v as string} complete={complete} focus={typing.has(key)} onCommit={(text) => { setValue(key, text); return true; }} />}
          </div>
        );
      })}
      {adding
        ? <div {...rows.row("")}><DraftText one code label="new state key" placeholder="The key's name" value="" onCommit={add} /></div>
        : <Button type="button" size="xs" onClick={() => setAdding(true)}>Add a key</Button>}
    </div>
  );
}

/** A value typed: written once the focus leaves it or Enter is pressed, Escape putting it back, an open `{placeholder`
 *  completed from the names the node may read. `focus`: take the keyboard once drawn. */
function ValueText({ label, value, complete, focus = false, onCommit }: {
  label: string; value: string; complete: (prefix: string) => Completion[]; focus?: boolean; onCommit: (text: string) => boolean;
}) {
  const [draft, setDraft] = React.useState<string>();
  const text = draft ?? value;
  const names = usePlaceholders(text, setDraft, complete);
  const commit = () => { if (draft !== undefined && (draft === value || onCommit(draft))) setDraft(undefined); };
  return (
    <div className="relative">
      <Input aria-label={label} value={text} spellCheck={false} autoFocus={focus} ref={names.ref} {...names.attributes}
        onChange={(event) => { setDraft(event.target.value); names.look(event.target); }} onSelect={(event) => names.look(event.currentTarget)}
        onBlur={() => { names.close(); commit(); }}
        onKeyDown={(event) => {
          if (names.onKey(event)) return;
          if (event.key === "Escape") { event.preventDefault(); setDraft(undefined); }
          else if (event.key === "Enter") { event.preventDefault(); commit(); }
        }} />
      {names.list}
    </div>
  );
}

/** Rows keyed by their key, which a rename changes, so the row is drawn anew under its new key. The keyboard goes to the
 *  same control of the new row when it was in the old one (the key after Enter, the control Tab took it to; `next` when
 *  the key was typed in the new key's row), and a focus that left the row stays where it went. */
function useRowFocus(changed: unknown) {
  const box = React.useRef<HTMLDivElement>(null);
  const leaving = React.useRef<EventTarget | null>(null);
  const follow = React.useRef<{ key: string; at: number }>();
  const controls = (key: string) => [...[...box.current?.querySelectorAll("[data-state-key]") ?? []].find((row) => row.getAttribute("data-state-key") === key)?.querySelectorAll<HTMLElement>("input, button") ?? []];
  React.useEffect(() => {
    const to = follow.current;
    follow.current = undefined;
    if (to) controls(to.key)[to.at]?.focus();
  }, [changed]);
  return {
    box,
    row: (key: string) => ({ "data-state-key": key, onBlurCapture: (event: React.FocusEvent) => { leaving.current = event.relatedTarget; } }),
    renamed: (from: string, to: string, next?: number) => {
      const row = controls(from);
      const on = row.indexOf(document.activeElement as HTMLElement);
      const at = on >= 0 ? next ?? on : row.indexOf(leaving.current as HTMLElement);
      if (at >= 0) follow.current = { key: to, at };
    },
  };
}
