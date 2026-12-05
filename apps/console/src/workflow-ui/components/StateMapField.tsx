import { X } from "lucide-react";
import * as React from "react";
import { readDraft } from "../lib/nodeFields";
import type { Completion } from "../lib/stateNames";
import { Button } from "../ui/button";
import { Textarea } from "../ui/field";
import { Picker } from "../ui/picker";
import { DraftText } from "./DraftText";
import { usePlaceholders } from "./usePlaceholders";

// A node's `state`, what its model is given, as a row for each key. A value is picked among the names the node may read
// and the paths into them their schemas list ("{call.text}"), and written as the placeholder "{name}", which the run
// fills with that value. Other types any other text: a path no schema lists ("{item.text}"), an optional read
// ("{plan?}"), or words with placeholders in them. JSON types a value that
// is not text. Each change hands the whole state on, for the form to write as one edit of the field. The last key
// removed leaves `{}`, which gives the node nothing; where no state gives the node the whole workflow state (`whole`),
// that is its own action, which removes the field. A decision node's images are drawn the same way: a token for each
// key and the image's path picked as a value, never JSON.

/** The picker's values for a value typed as text and as JSON: a placeholder always has braces, so no name's is either.
 *  An extra value is the picker's after AS_IS, a quote no image token holds, so a token `*` or `#` is no other choice. */
const TEXT = "*", JSON_VALUE = "#", AS_IS = '"';

/** What a map's rows are called: a key's (`key`), its value's (`value`), the action that adds one (`add`) and what the
 *  new key's field asks for (`hint`). A node's state is the default; a decision node's images are tokens and images. */
export type MapWords = { key: string; value: string; add: string; hint: string };
const STATE_WORDS: MapWords = { key: "state key", value: "value", add: "Add a key", hint: "The key's name" };

/** `json`: whether a value may be JSON (a state's may; an image's is text). `extra`: values offered beside the names, as
 *  they are written (a decision node's image tokens, which its state holds as they are). */
export function StateMapField({ label, value, whole, complete, onValue, onError, words = STATE_WORDS, json: jsonValues = true, extra = [] }: {
  label: string; value: Record<string, unknown> | undefined; whole: boolean; complete: (prefix: string, deep?: boolean) => Completion[];
  onValue: (next: Record<string, unknown> | undefined) => void; onError: (message?: string) => void;
  words?: MapWords; json?: boolean; extra?: readonly { value: string; label: string; description?: string }[];
}) {
  const entries = Object.entries(value ?? {});
  // How a row's value was asked to be typed, kept until a name is picked for it.
  const [typed, setTyped] = React.useState<ReadonlyMap<string, "text" | "json">>(new Map());
  const [adding, setAdding] = React.useState(false);
  const rows = useRowFocus(value);
  // Every name, and every path into one its schema lists, so a field of an earlier output is picked, not typed.
  const named = complete("", true).map(({ name, from }) => ({ value: `{${name}}`, label: name, description: from }));
  const options = [...named, ...extra.map((option) => ({ ...option, value: `${AS_IS}${option.value}` }))];
  const listed = new Set(named.map((option) => option.value));
  const asIs = new Set(extra.map((option) => option.value));
  /** The choice a value is in the picker: a name's placeholder as it is, an extra value after AS_IS. */
  const choiceOf = (v: string): string | undefined => listed.has(v) ? v : asIs.has(v) ? `${AS_IS}${v}` : undefined;
  const write = (next: [string, unknown][]) => { onError(); onValue(Object.fromEntries(next)); };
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
    setTyped((all) => new Map([...all].map(([key, as]) => [key === from ? to : key, as])));
    write(entries.map(([key, old]) => [key === from ? to : key, old]));
    return true;
  };
  const add = (name: string): boolean => {
    const key = name.trim();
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
      {(value === undefined ? whole : entries.length === 0) && <p data-state-note="" className="text-small text-muted-foreground">{value === undefined ? "Reads the whole workflow state." : "Reads nothing."}</p>}
      {entries.map(([key, v]) => {
        const as = typed.get(key) ?? (typeof v !== "string" ? (jsonValues ? "json" : "text") : v !== "" && choiceOf(v) === undefined ? "text" : undefined);
        return (
          <div key={key} {...rows.row(key)} className="space-y-1.5">
            <div className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)_auto] items-center gap-2">
              <DraftText one code label={`${words.key} ${key}`} value={key} onCommit={(to) => rename(key, to.trim())} />
              <Picker label={`${key} ${words.value}`} value={as === "json" ? JSON_VALUE : as === "text" ? TEXT : choiceOf(String(v)) ?? String(v)} placeholder="Pick a name" className="w-full"
                options={[...options, { value: TEXT, label: "Other…", description: "Text: a path into a name, an optional read, or words with placeholders in them." },
                  ...(jsonValues ? [{ value: JSON_VALUE, label: "JSON…", description: "A number, yes or no, null, a list or an object." }] : [])]}
                onChange={(next) => {
                  setTyped((all) => new Map([...all].filter(([at]) => at !== key).concat(next === TEXT ? [[key, "text"]] : next === JSON_VALUE ? [[key, "json"]] : [])));
                  if (next !== TEXT && next !== JSON_VALUE) setValue(key, next.startsWith(AS_IS) ? next.slice(AS_IS.length) : next);
                }} />
              <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${key}`} onClick={() => write(entries.filter(([at]) => at !== key))}><X aria-hidden /></Button>
            </div>
            {as === "text" && <ValueText label={`${key} ${words.value}, typed`} value={typeof v === "string" ? v : JSON.stringify(v)} complete={complete} focus={typed.has(key)} onCommit={(text) => { setValue(key, text); return true; }} />}
            {as === "json" && <ValueText label={`${key} ${words.value}, JSON`} value={JSON.stringify(v)} complete={complete} focus={typed.has(key)} onCommit={(text) => json(key, text)} />}
          </div>
        );
      })}
      <div className="flex gap-2">
        {adding
          ? <div {...rows.row("")} className="flex-1"><DraftText one code label={`new ${words.key}`} placeholder={words.hint} value="" onCommit={add} /></div>
          : <Button type="button" size="xs" onClick={() => setAdding(true)}>{words.add}</Button>}
        {value !== undefined && whole && <Button type="button" size="xs" variant="ghost" onClick={() => { onError(); onValue(undefined); }}>Read the whole workflow state</Button>}
      </div>
    </div>
  );
}

/** A value typed, line breaks kept, written on Enter or when the focus leaves it; Shift with Enter breaks the line, Escape
 *  puts it back, an open `{placeholder` completes from the names the node may read. `focus`: take the keyboard at once. */
function ValueText({ label, value, complete, focus = false, onCommit }: {
  label: string; value: string; complete: (prefix: string) => Completion[]; focus?: boolean; onCommit: (text: string) => boolean;
}) {
  const [draft, setDraft] = React.useState<string>();
  const text = draft ?? value;
  const names = usePlaceholders(text, setDraft, complete);
  const commit = () => { if (draft !== undefined && (draft === value || onCommit(draft))) setDraft(undefined); };
  return (
    <div className="relative">
      <Textarea aria-label={label} value={text} spellCheck={false} autoFocus={focus} rows={Math.min(6, text.split("\n").length)} ref={names.ref} {...names.attributes}
        onChange={(event) => { setDraft(event.target.value); names.look(event.target); }} onSelect={(event) => names.look(event.currentTarget)}
        onBlur={() => { names.close(); commit(); }}
        onKeyDown={(event) => {
          if (names.onKey(event)) return;
          if (event.key === "Escape") { event.preventDefault(); setDraft(undefined); }
          else if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); commit(); }
        }} />
      {names.list}
    </div>
  );
}

/** Rows keyed by their key are drawn anew on a rename. The keyboard goes to the same control of the new row when it was
 *  in the old one (the key after Enter, where Tab took it, or `next` from the new key's row); a focus that left stays.
 *  `attribute` holds each row's key, among the rows in `box`. */
export function useRowFocus<Box extends HTMLElement = HTMLDivElement>(changed: unknown, attribute = "data-state-key") {
  const box = React.useRef<Box>(null);
  const leaving = React.useRef<EventTarget | null>(null);
  const follow = React.useRef<{ key: string; at: number }>();
  const controls = (key: string) => [...[...box.current?.querySelectorAll(`[${attribute}]`) ?? []].find((row) => row.getAttribute(attribute) === key)?.querySelectorAll<HTMLElement>("input, textarea, button") ?? []];
  React.useEffect(() => {
    const to = follow.current;
    follow.current = undefined;
    if (to) controls(to.key)[to.at]?.focus();
  }, [changed]);
  return {
    box,
    row: (key: string) => ({ [attribute]: key, onBlurCapture: (event: React.FocusEvent) => { leaving.current = event.relatedTarget; } }),
    renamed: (from: string, to: string, next?: number) => {
      const row = controls(from);
      const on = row.indexOf(document.activeElement as HTMLElement);
      const at = on >= 0 ? next ?? on : row.indexOf(leaving.current as HTMLElement);
      if (at >= 0) follow.current = { key: to, at };
    },
  };
}
