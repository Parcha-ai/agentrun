import { format, useLabels } from "../labels";
import { EditError, type EditResult, schemaUsers, setField, setSchema, type WorkflowDocument } from "@dsl/edit";
import { compileQuestions } from "@dsl/system-one";
import { X } from "lucide-react";
import * as React from "react";
import { schemasOf } from "../lib/nodeChoices";
import { nodeAt } from "../lib/nodeFields";
import { addQuestion, asKind, putQuestion, type Question, type QuestionKind, questionsOf, removeQuestion } from "../lib/questions";
import { Button } from "../ui/button";
import { Picker } from "../ui/picker";
import { DraftText } from "./DraftText";

// The schema a node names as its out, under its out field. One the node owns (schemaUsers names this node's out and
// nothing else) is edited here through setSchema: a judge's or sift's as its questions, any other as JSON. One that
// something else names too is not, since an edit would change theirs: it says what names it.

const KINDS: QuestionKind[] = ["noul", "choice", "score"];

/** The question a sift's keep is on (its path: a question's id, or `<id>.confidence`), or undefined for none. */
function keptOn(keep: unknown): { question: string; confidence: boolean } | undefined {
  const path = typeof keep === "object" && keep !== null ? (keep as { path?: unknown }).path : undefined;
  if (typeof path !== "string" || path === "") return undefined;
  return path.endsWith(".confidence") ? { question: path.slice(0, -".confidence".length), confidence: true } : { question: path, confidence: false };
}

/** `id`: the schema the node at `path` names; `scope`: whose schemas they are (schemaScope); `asked`: whether the node
 *  asks its schema's properties as questions (a judge or a sift). `owner`: the pointer that names it here, when that is
 *  not the node's `out` (the workflow's `/output/schemaId`). */
export function SchemaEditor({ doc, path, id, scope, asked, owner = `${path}/out`, onDoc }: {
  doc: WorkflowDocument; path: string; id: string; scope: string; asked: boolean; owner?: string; onDoc: (next: WorkflowDocument, result: EditResult) => void;
}) {
  const words = useLabels();
  const [error, setError] = React.useState<string>();
  const schemas = schemasOf(doc, scope);
  const schema = schemas[id] as Record<string, unknown>;
  const others = schemaUsers(doc, id, scope).filter((user) => user !== owner);
  const keep = nodeAt(doc, path)?.keep;
  const kept = keptOn(keep);
  /** Write the schema as `next`; with `renamed`, a question's old and new id, a keep that keeps on it follows, in the
   *  same result, so the host takes one document and one undo step. */
  const write = (next: Record<string, unknown>, renamed?: { from: string; to: string }): boolean => {
    let result: EditResult;
    try {
      result = setSchema(doc, id, next, scope);
      if (renamed && kept?.question === renamed.from) {
        const moved = setField(result.doc, path, "keep", { ...(keep as object), path: kept.confidence ? `${renamed.to}.confidence` : renamed.to });
        result = { ...moved, changed: [...new Set([...result.changed, ...moved.changed])] };
      }
    } catch (refused) {
      if (!(refused instanceof EditError)) throw refused;
      setError(refused.message);
      return false;
    }
    setError(undefined);
    onDoc(result.doc, result);
    return true;
  };
  const questions = asked ? questionsOf(schema) : undefined;
  const compiled = questions ? compileQuestions(schema, schemas) : undefined;
  return (
    <section data-schema={id} aria-label={format(words.schemaName, { name: id })} className="space-y-3 border-l-2 border-border pl-3">
      <p className="caps text-small font-semibold">{questions ? words.questions : words.schema} · {id}</p>
      {others.length > 0
        ? <p className="text-small text-muted-foreground">{format(words.sharedSchema, { paths: others.join(", ") })}</p>
        : questions
          ? <>
            {questions.map((question) => (
              <QuestionEditor key={question.id} question={question} remove={() => {
                if (kept?.question === question.id) { setError(format(words.keepFirst, { id: question.id })); return; }
                write(removeQuestion(schema, question.id));
              }} put={(next) => {
                if (!next.id) { setError(words.questionNeedsId); return false; }
                if (next.id !== question.id && questions.some((other) => other.id === next.id)) { setError(format(words.questionExists, { id: next.id })); return false; }
                // A choice's options are its enum and its criteria's keys: a name twice would merge two options into one. Only
                // an edit that adds a copy is refused, so a choice written with one twice (in its JSON) can be repaired here.
                const copies = (rows: Question["rows"], name: string) => rows.filter((row) => row.name === name).length;
                const twice = next.kind === "choice" ? next.rows.find((row) => copies(next.rows, row.name) > Math.max(1, copies(question.rows, row.name))) : undefined;
                if (twice) { setError(format(words.optionExists, { id: next.id, name: twice.name })); return false; }
                return write(putQuestion(schema, question.id, next), next.id !== question.id ? { from: question.id, to: next.id } : undefined);
              }} />
            ))}
            <Button type="button" size="xs" onClick={() => write(addQuestion(schema))}>{words.addQuestion}</Button>
            {compiled && !compiled.ok && <ul data-problems="" className="space-y-0.5 font-mono text-small text-warning-text">{compiled.errors.map((problem) => <li key={problem}>{problem}</li>)}</ul>}
          </>
          : <DraftText code label={format(words.schemaName, { name: id })} value={JSON.stringify(schema, null, 2)} onCommit={(text) => {
            let next: unknown;
            try { next = JSON.parse(text); } catch (bad) { setError(format(words.invalidJson, { error: bad instanceof Error ? bad.message : String(bad) })); return false; }
            if (typeof next !== "object" || next === null || Array.isArray(next)) { setError(words.schemaObject); return false; }
            return write(next as Record<string, unknown>);
          }} />}
      {error && <p role="alert" className="font-mono text-small text-destructive-text">{error}</p>}
    </section>
  );
}

/** One question: its id, kind and instructions, and its rows (a choice's options and their criteria, a score's levels,
 *  a yes-or-no question's criteria). Each change writes the question (`put`, false when refused). */
function QuestionEditor({ question, put, remove }: { question: Question; put: (question: Question) => boolean; remove: () => void }) {
  const words = useLabels();
  const [adding, setAdding] = React.useState(false);
  const { id, kind, rows } = question;
  // A choice's copies of one name are one option in the schema, with one criteria: a copy's criteria edited are every
  // copy's, or the schema would keep the last copy's and drop the edit.
  const row = (i: number, change: Partial<Question["rows"][number]>) => put({ ...question, rows: rows.map((one, j) => (j === i ? { ...one, ...change }
    : kind === "choice" && change.criteria !== undefined && one.name === rows[i]!.name ? { ...one, criteria: change.criteria } : one)) });
  // A refused option keeps its box open, with what was typed, to be named again.
  const added = (name: string) => {
    if (!name.trim()) return true;
    const taken = put({ ...question, rows: [...rows, kind === "score" ? { name: String(rows.length), criteria: name } : { name: name.trim(), criteria: "" }] });
    if (taken) setAdding(false);
    return taken;
  };
  const what = kind === "score" ? words.level : words.option;
  const another = kind === "score" ? words.aLevel : words.anOption;
  return (
    <div data-question={id} className="space-y-2 border border-border p-3">
      <div className="grid grid-cols-[minmax(0,1fr)_9rem_auto] gap-2">
        <DraftText one code label={`${words.question} ${id}`} value={id} onCommit={(next) => put({ ...question, id: next.trim() })} />
        <Picker label={`${id} ${words.kind.toLowerCase()}`} value={kind} options={KINDS.map((value) => ({ value, label: value === "noul" ? words.yesNo : words[value] }))} onChange={(next) => { if (next !== kind) put(asKind(question, next as QuestionKind)); }} />
        <Button type="button" variant="ghost" size="icon" aria-label={format(words.remove, { name: id })} onClick={remove}><X aria-hidden /></Button>
      </div>
      <DraftText label={`${id} ${words.instructions.toLowerCase()}`} placeholder={words.questionHint} value={question.instructions} onCommit={(text) => put({ ...question, instructions: text.trim() })} />
      {kind === "noul"
        ? rows.map((one, i) => <DraftText key={one.name} one label={`${id} ${format(words.criteria, { name: one.name === "true" ? words.yes : words.no })}`} placeholder={format(words.whenAnswer, { answer: one.name === "true" ? words.yes : words.no })} value={one.criteria} onCommit={(text) => row(i, { criteria: text.trim() })} />)
        : <>
          {rows.map((one, i) => (
            <div key={`${i}-${one.name}`} className={kind === "choice" ? "grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)_auto] gap-2" : "grid grid-cols-[minmax(0,1fr)_auto] gap-2"}>
              {kind === "choice" && <DraftText one code label={`${id} ${words.option} ${i + 1}`} value={one.name} onCommit={(name) => name.trim() !== "" && row(i, { name: name.trim() })} />}
              <DraftText one label={kind === "choice" ? `${id} ${format(words.criteria, { name: one.name })}` : `${id} ${words.level} ${i}`} placeholder={kind === "choice" ? words.optionHint : format(words.levelHint, { level: i })}
                value={one.criteria} onCommit={(text) => row(i, { criteria: text.trim() })} />
              <Button type="button" variant="ghost" size="icon" aria-label={format(words.removeOption, { what, name: kind === "choice" ? one.name : i, id })}
                onClick={() => put({ ...question, rows: rows.filter((_, j) => j !== i).map((rest, j) => (kind === "score" ? { ...rest, name: String(j) } : rest)) })}><X aria-hidden /></Button>
            </div>
          ))}
          {adding
            ? <DraftText one code={kind === "choice"} label={kind === "choice" ? `${id} ${words.option} ${rows.length + 1}` : `${id} ${words.level} ${rows.length}`} value="" onCommit={added} />
            : <Button type="button" size="xs" aria-label={format(words.addOption, { what: another, id })} onClick={() => setAdding(true)}>{format(words.add, { what: another })}</Button>}
        </>}
    </div>
  );
}
