import { Fragment, type MouseEvent, type ReactNode } from "react";
import { REDACTION_SOURCE, Redactions } from "@/lib/redaction";
import { httpHref } from "@/lib/safeUrl";

// A report's citations: `[S1]` in its text leads to the source S1 the same report lists. A citation is a button, never a
// link: it carries the id alone (`data-cites`) and brings the source (`data-source`) into view, so no address the text
// wrote is followed and the console's own route stays.

const ID = /^S\d{1,4}$/;
/** One citation, or several in one bracket: `[S1]`, `[S2, S5]`. */
const CITATION = /\[(S\d{1,4}(?:\s*[,;]\s*S\d{1,4})*)\]/g;
const objectOf = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);

/** A field that is a web address and nothing else, as a link's address; undefined for any other text (another scheme, words
 *  around it, a part the scrubber cut). */
export const webAddress = (text: string): string | undefined =>
  /^https?:\/\/\S+$/i.test(text) && !new RegExp(REDACTION_SOURCE).test(text) ? httpHref(text) : undefined;

/** A record's `sources` list, the id each entry is cited by: its own `id`, or its place (S1 is the first) when no entry has
 *  one and each has an address. Null when it is no list of sources. */
export function sourceIds(sources: unknown): (string | undefined)[] | null {
  if (!Array.isArray(sources) || !sources.length) return null;
  const own = sources.map((s) => { const id = objectOf(s)?.id; return typeof id === "string" && ID.test(id) ? id : undefined; });
  if (own.some(Boolean)) return own;
  const placed = sources.every((s) => typeof objectOf(s)?.url === "string" || (typeof s === "string" && webAddress(s)));
  return placed ? sources.map((_, i) => `S${i + 1}`) : null;
}

/** The ids the records of a report list as sources. */
export const citable = (...records: unknown[]): ReadonlySet<string> =>
  new Set(records.flatMap((r) => sourceIds(objectOf(r)?.sources) ?? []).filter((id): id is string => id !== undefined));

/** `text` cut at the citations of `known` sources: words as they are, and each cited id with the text its button shows (one
 *  alone keeps its brackets). */
function pieces(text: string, known: ReadonlySet<string>): (string | { id: string; label: string })[] {
  const out: (string | { id: string; label: string })[] = [];
  let at = 0;
  for (const m of text.matchAll(CITATION)) {
    const ids = m[1]!.split(/(\s*[,;]\s*)/);
    if (!ids.some((id) => known.has(id))) continue;
    out.push(text.slice(at, m.index));
    if (ids.length === 1) out.push({ id: ids[0]!, label: m[0] });
    else out.push("[", ...ids.map((part) => (known.has(part) ? { id: part, label: part } : part)), "]");
    at = m.index + m[0].length;
  }
  out.push(text.slice(at));
  return out.filter((p) => p !== "");
}
const title = (id: string) => `Go to source ${id}`;

/** A plain field's text: a web address as a link, its citations of `known` sources as buttons, a cut value as its chip. */
export function CitedText({ text, known }: { text: string; known?: ReadonlySet<string> }): ReactNode {
  const href = webAddress(text);
  if (href) return <a href={href} target="_blank" rel="noopener noreferrer" className="text-primary-text underline underline-offset-2">{text}</a>;
  if (!known?.size) return <Redactions text={text} />;
  return pieces(text, known).map((p, i) => typeof p === "string"
    ? <Fragment key={i}><Redactions text={p} /></Fragment>
    : <button key={i} type="button" data-cites={p.id} title={title(p.id)} aria-label={title(p.id)}>{p.label}</button>);
}

/** The line a Markdown report's own source list gives a source: one that starts with its id (`[S1]`, `S1:`) and holds a web
 *  link. Its id and the nodes of the line (a table's row whole), or null. */
function sourceLine(text: Text): { id: string; row?: Element; nodes: Node[] } | null {
  let first: Node = text;
  while (first.parentElement && /^(STRONG|EM|B|I|SPAN)$/.test(first.parentElement.tagName) && !first.previousSibling) first = first.parentElement;
  const parent = first.parentElement;
  if (!parent || !/^(P|LI|TD)$/.test(parent.tagName) || (first.previousSibling && first.previousSibling.nodeName !== "BR")) return null;
  const cell = parent.tagName === "TD";
  const m = (cell ? /^\s*\[?(S\d{1,4})\]?\s*$/ : /^\s*(?:\[(S\d{1,4})\]|(S\d{1,4})(?=\s*(?:[:.)–—-]|$)))/).exec(text.data);
  const id = m?.[1] ?? m?.[2];
  if (!id) return null;
  const row = cell ? parent.closest("tr") : null;
  const nodes: Node[] = [];
  for (let n: Node | null = first; n && !/^(BR|UL|OL|P)$/.test(n.nodeName); n = n.nextSibling) nodes.push(n);
  const linked = (n: Node) => n instanceof Element && (n.matches("a[href^='http']") || !!n.querySelector("a[href^='http']"));
  if (!(row ? linked(row) : nodes.some(linked))) return null;
  return { id, ...(row ? { row } : {}), nodes };
}

/** The same in a report's sanitized HTML (`markdown`'s DOM): each citation of a `known` source, or of one the report lists
 *  itself (the last line that gives it), becomes a button. Text in code or in a link stays as it is. Marks of ours that the
 *  report's own HTML wrote are dropped first, so nothing in it stands in for a source. */
export function markCitations(root: HTMLElement, known: ReadonlySet<string>): void {
  for (const el of root.querySelectorAll("[data-source], [data-cites]")) { el.removeAttribute("data-source"); el.removeAttribute("data-cites"); }
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  const texts: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (/S\d/.test((n as Text).data) && !n.parentElement?.closest("a, button, code, pre")) texts.push(n as Text);
  const lines = new Map<string, { row?: Element; nodes: Node[] }>();
  const entries = new Set<Text>();
  for (const text of texts) {
    const line = sourceLine(text);
    if (!line) continue;
    entries.add(text);
    if (!known.has(line.id)) lines.set(line.id, line);
  }
  const all = new Set([...known, ...lines.keys()]);
  for (const [id, { row, nodes }] of lines) {
    const target = row ?? doc.createElement("span");
    if (!row) { nodes[0]!.parentNode!.insertBefore(target, nodes[0]!); target.append(...nodes); }
    target.setAttribute("data-source", id);
    target.setAttribute("tabindex", "-1");
  }
  for (const text of texts) {
    // A list entry's own id is its name, not a citation; the words after it may cite others.
    const own = entries.has(text) ? /^\s*\[?S\d{1,4}\]?/.exec(text.data)![0].length : 0;
    const parts = pieces(text.data.slice(own), all);
    if (!parts.some((p) => typeof p !== "string")) continue;
    text.replaceWith(text.data.slice(0, own), ...parts.map((p) => {
      if (typeof p === "string") return p;
      const button = doc.createElement("button");
      button.type = "button";
      button.dataset.cites = p.id;
      button.title = title(p.id);
      button.setAttribute("aria-label", title(p.id));
      button.textContent = p.label;
      return button;
    }));
  }
}

/** A record as pretty-printed JSON, each entry of its `sources` marked as the source it is cited by (`sourceIds`), so a
 *  citation above it still has somewhere to lead. */
export function RecordJson({ record }: { record: Record<string, unknown> }): ReactNode {
  const text = JSON.stringify(record, null, 2);
  const ids = sourceIds(record.sources);
  // The record's own key: two spaces in, on a line of its own (a line break inside a string is written \n).
  const list = '\n  "sources": [';
  const start = text.indexOf(list);
  if (!ids || start < 0) return <Redactions text={text} />;
  let at = start + list.length;
  const out: ReactNode[] = [<Redactions key="head" text={text.slice(0, at)} />];
  (record.sources as unknown[]).forEach((source, i) => {
    const entry = JSON.stringify(source, null, 2).replaceAll("\n", "\n    ");
    const from = at + "\n    ".length;
    out.push(text.slice(at, from), <span key={i} {...(ids[i] ? { "data-source": ids[i], tabIndex: -1 } : {})}><Redactions text={entry} /></span>);
    at = from + entry.length;
    if (text[at] === ",") { out.push(","); at++; }
  });
  out.push(<Redactions key="tail" text={text.slice(at)} />);
  return out;
}

/** A click handler for a whole report: a click on a citation brings its source into view and focuses it. */
export function goToSource(e: MouseEvent<HTMLElement>): void {
  const id = (e.target as Element).closest?.("[data-cites]")?.getAttribute("data-cites");
  if (!id) return;
  const source = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-source]")].find((el) => el.dataset.source === id);
  source?.scrollIntoView({ block: "center" });
  source?.focus({ preventScroll: true });
}
