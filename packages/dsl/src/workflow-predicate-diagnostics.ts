import { isRecord } from "./record.js";
import { DECISION_TIMEOUT_MAX_MS, FIELD_TYPES } from "./vocabulary.js";

/** Whether one dotted state path is the other or lies under it. */
const pathsOverlap = (a: string, b: string): boolean => a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);

export function predicateShapeErrors(pred: { predicate: string; path?: string; values?: unknown; n?: unknown; type?: unknown; of?: unknown; instructions?: unknown; gte?: unknown; state?: unknown; field?: unknown; pages?: unknown }): string[] {
  const out: string[] = [];
  if (pred.predicate === "in") {
    if (!String(pred.path || "").trim()) out.push("in needs a path");
    if (!Array.isArray(pred.values) || !pred.values.length || pred.values.some((v) => !["string", "number", "boolean"].includes(typeof v))) out.push("in needs a non-empty values list of strings, numbers, or booleans");
  }
  if (pred.predicate === "gte" || pred.predicate === "lt") {
    if (!String(pred.path || "").trim()) out.push(`${pred.predicate} needs a path`);
    if (typeof pred.n !== "number" || !Number.isFinite(pred.n)) out.push(`${pred.predicate} needs a finite number n`);
  }
  if (pred.predicate === "field_type") {
    if (!String(pred.path || "").trim()) out.push("field_type needs a path");
    if (!(FIELD_TYPES as readonly unknown[]).includes(pred.type)) out.push(`field_type needs a type of ${FIELD_TYPES.join("|")}, not ${JSON.stringify(pred.type) ?? "none"}`);
  }
  if (pred.predicate === "quote_missing") {
    const path = String(pred.path || "").trim();
    if (!path) out.push("quote_missing needs a path (the quote, or the list of them)");
    if (pred.field !== undefined && !(typeof pred.field === "string" && pred.field.trim())) out.push("quote_missing.field must name the quote in each item: a non-empty path");
    const pages = pred.pages;
    if (!Array.isArray(pages) || !pages.length || pages.some((page) => typeof page !== "string" || !page.trim())) out.push("quote_missing needs pages: a non-empty list of state paths holding the text of the pages this run fetched");
    // A page path that is the quotes, or holds them, or sits inside them, finds every quote in itself.
    else if (path) for (const page of pages as string[]) if (pathsOverlap(page, path)) out.push(`quote_missing reads its quotes as a page: pages names "${page}", which overlaps path "${path}"`);
  }
  if (pred.predicate === "not" && !isRecord(pred.of)) out.push(`not needs "of", one mechanical predicate`);
  if (pred.predicate === "ask") {
    if (typeof pred.instructions !== "string" || !pred.instructions.trim()) out.push("ask needs instructions (the yes/no question)");
    // A yes/no gate sits above the fence: at 0.5 or below it would hold on an answer that is not a
    // yes, and a dry run's synthesized 0.5 could satisfy it.
    if (pred.gte !== undefined && !(typeof pred.gte === "number" && pred.gte > 0.5 && pred.gte <= 1)) out.push("ask.gte must be in (0.5, 1]");
    if (pred.state !== undefined && !isRecord(pred.state)) out.push("ask.state must be an object map");
    for (const problem of decisionFieldProblems(pred as unknown as Record<string, unknown>)) out.push(`ask.${problem}`);
    // Without a state the question sees the whole workflow state, which a token may sit in: only a given state is checked.
    if (pred.state !== undefined) for (const token of unusedImageTokens((pred as { images?: unknown }).images, [pred.state, pred.instructions, (pred as { criteria?: unknown }).criteria])) out.push(`ask.images token ${JSON.stringify(token)} appears in neither its state nor its question`);
  }
  return out;
}

/** The problems with a decision's provider, model and timeoutMs, each naming its field; the schema refuses an evidence
 *  mode it does not list. */
export function decisionFieldProblems(raw: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (raw.provider !== undefined && !(typeof raw.provider === "string" && /^[a-z][a-z0-9_:.-]*$/.test(raw.provider))) out.push("provider must name a decision provider: lowercase letters, digits and _ : . -");
  if (raw.model !== undefined && !(typeof raw.model === "string" && raw.model.trim())) out.push("model must be a non-empty string");
  if (raw.timeoutMs !== undefined && !(Number.isSafeInteger(raw.timeoutMs) && (raw.timeoutMs as number) > 0 && (raw.timeoutMs as number) <= DECISION_TIMEOUT_MAX_MS)) {
    out.push(`timeoutMs must be a whole number of milliseconds from 1 to ${DECISION_TIMEOUT_MAX_MS}`);
  }
  if (raw.images !== undefined) {
    const images = raw.images;
    if (!isRecord(images) || !Object.keys(images).length) out.push("images must be a non-empty object map of token -> image reference");
    else for (const [token, reference] of Object.entries(images as Record<string, unknown>)) {
      if (!token.trim() || /["\\\u0000-\u001f]/.test(token)) out.push(`images token ${JSON.stringify(token)} must be plain, non-empty text (no quotes, backslashes or control characters)`);
      if (typeof reference !== "string" || !reference.trim()) out.push(`images.${token} must be an image reference: a non-empty string, such as "{item.page_image}"`);
    }
  }
  return out;
}

/** The predicate under any number of `not`s: the one that reads a value. */
export function negated(pred: unknown): unknown {
  while (pred && typeof pred === "object" && (pred as { predicate?: unknown }).predicate === "not") pred = (pred as { of?: unknown }).of;
  return pred;
}

/** The image tokens of a decision node that appear in none of `texts` (its state, its questions' text): a provider sends an
 *  image only where the request names it. */
export function unusedImageTokens(images: unknown, texts: unknown[]): string[] {
  if (!isRecord(images)) return [];
  const haystack = JSON.stringify(texts) ?? "";
  return Object.keys(images).filter((token) => token.trim() && !haystack.includes(JSON.stringify(token).slice(1, -1)));
}

const SCALAR_TYPES: ReadonlySet<unknown> = new Set(["string", "number", "integer", "boolean", "null"]);

/** Whether no result of `schema` can hold a value at `dotted`, read as `getPath` reads it: an object by a property its
 *  schema lists, a list by a position. A part the schema leaves open (a `$ref`, an object that lists no properties, a
 *  union) could hold anything, so a path into one is not missing. */
export function resultPathMissing(schema: unknown, dotted: string): boolean {
  let cursor: unknown = schema;
  for (const segment of dotted.split(".")) {
    if (!isRecord(cursor)) return false;
    const { properties, items, type } = cursor;
    const types: unknown[] = Array.isArray(type) ? type : [type];
    if (isRecord(properties)) {
      if (!Object.hasOwn(properties, segment)) return true;
      cursor = properties[segment];
    } else if (isRecord(items) || types.includes("array")) {
      if (!types.includes("object") && !/^(0|[1-9][0-9]*)$/.test(segment)) return true;
      cursor = types.includes("object") ? undefined : items;
    } else return types.every((name) => SCALAR_TYPES.has(name));
  }
  return false;
}
