import { type EditResult, insert, type RenameResult, type WorkflowDocument } from "@dsl/edit";
import { graphDiff, workflowGraph } from "@dsl/graph";
import { parsePointerWarning } from "@dsl/pointer-warning";
import { CircleAlert, Plus, Redo2, TriangleAlert, Undo2 } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { CanvasLayer, type CanvasEdit } from "./CanvasLayer";
import { NodeForm, type NodeFormIssue, type NodeFormOptions } from "./NodeForm";
import { NodePalette } from "./NodePalette";
import { WorkflowInputForm } from "./WorkflowInputForm";
import { WorkflowOutputForm } from "./WorkflowOutputForm";
import { GraphLegend, WorkflowGraph } from "./WorkflowGraph";
import { Button } from "../ui/button";
import { Textarea } from "../ui/field";
import type { ValidateWorkflow, WorkflowCheck } from "../client";
import { docText, issueMarks, nodeAt, selectionAfter, tryEdit } from "../lib/canvas";
import { metaOf } from "../lib/runGraph";
import { cn } from "../lib/cn";
import { useHistory } from "../lib/useHistory";
import { drawnNodeCount, type GraphMarks, nodesWord } from "../lib/wfGraph";
import { type Issue, type Json, lineCol, lintWorkflow, nodeAtOffset, parseWithSpans, spanOf } from "../lib/workflowDoc";

const LINE_PX = 20;
/** Whether JSON that parsed is a workflow object at all: the workflow panel reads its fields. */
const isWorkflowObject = (value: unknown): value is WorkflowDocument => typeof value === "object" && value !== null && !Array.isArray(value);
const CHECK_MS = 400;

type Check = { text: string; check: WorkflowCheck } | { text: string; failed: string } | "unsupported" | null;

/** The server's check of the text, asked CHECK_MS after the last keystroke that left it parseable. A server without the
 *  route (404, 405) is not asked again, and the console's own lint stands in. A check that failed otherwise is named, the
 *  lint stands in for it, and `retry` asks again. Only an answer for the text on screen counts. */
function useServerCheck(text: string, value: Json | undefined, ok: boolean, tools: string[] | undefined, validate?: ValidateWorkflow) {
  const [check, setCheck] = useState<Check>(null);
  const [again, setAgain] = useState(0);
  const toolsKey = (tools ?? []).join(",");
  useEffect(() => {
    if (!validate || !ok || check === "unsupported") return;
    const ctl = new AbortController();
    const t = setTimeout(() => {
      validate({ workflow: value, ...(tools ? { tools } : {}) }, ctl.signal).then(
        (answer) => { if (!ctl.signal.aborted) setCheck({ text, check: answer }); },
        (e: { status?: number; message?: string }) => {
          if (ctl.signal.aborted) return;
          if (e?.status === 404 || e?.status === 405) setCheck("unsupported");
          else setCheck({ text, failed: e?.message || `the server answered ${e?.status ?? "nothing"}` });
        },
      );
    }, CHECK_MS);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [text, ok, toolsKey, validate, again]); // eslint-disable-line react-hooks/exhaustive-deps
  const retry = () => { setCheck(null); setAgain((n) => n + 1); };
  if (check === "unsupported" || !validate) return { mode: "lint" as const, retry };
  if (check && check.text === text) return "failed" in check ? { mode: "failed" as const, failed: check.failed, retry } : { mode: "server" as const, check: check.check, retry };
  return { mode: "pending" as const, retry };
}

/** A workflow's JSON beside its graph. The graph is drawn again as you type (the last text that parsed stays drawn while
 *  the JSON is broken), marked NEW and EDITED against the saved revision, with its removed nodes listed; the problems the
 *  console can see are listed under the text by line, and the server's own refusal of a save beside them. Clicking a node
 *  selects its JSON (on the canvas, the text scrolls to it and the focus stays on the canvas); the node the cursor is in
 *  is outlined in the graph. `readOnly` (a past revision) shows the JSON and
 *  the marked graph only: the text takes no edit, and nothing is checked, by the server or the console.
 *
 *  The graph is also a canvas the workflow is edited on (CanvasLayer): insert a node from the palette, delete, duplicate,
 *  wrap, unwrap, add and remove branches, and move nodes, by dragging or from a node's menu. Each is one of the DSL's
 *  pure edits (`@dsl/edit`) on the document the text holds, and the text becomes its document as JSON; the text stays
 *  the one source, so an edit typed there redraws the canvas. An edit the DSL refuses is named and changes nothing.
 *  The canvas's undo and redo (Ctrl or Cmd+Z, Shift+Ctrl or Cmd+Z, while the focus is on the canvas) step over its
 *  edits and the typing between them, giving back the exact text; the text keeps its own undo. Each issue is marked on
 *  its node. Nothing is edited on the canvas while the text does not parse.
 *
 *  Beside the canvas, the selected node's properties are a form (NodeForm): each change is the DSL's edit (a new label
 *  carries the keys that read it), one step of the canvas's undo, and the errors found on the node are on their fields.
 *  `nodeForm={false}` leaves the form to the host, which hears the selection through `onSelectNode`; a text the host
 *  sets is then a step of the undo of its own, apart from the typing. */
export function WorkflowEditor({ text, onText, base, baseLabel, serverIssues, readOnly = false, validate, tools, onSelectNode, kinds, nodeForm = true, nodeFormOptions }: {
  text: string;
  onText: (text: string) => void;
  /** The current revision's workflow: the diff is against it. None for a new agent. */
  base?: unknown;
  baseLabel?: string;
  /** The server's refusal of the last save, as it said it. */
  serverIssues?: { path: string; message: string }[] | null;
  /** A revision to look at, not edit: no edit, no check of it, and no problems list. */
  readOnly?: boolean;
  /** The server's check as you type; without it (or on a server without the route) the console's lint is shown. */
  validate?: ValidateWorkflow;
  /** The definition's tools, for the server's check of call nodes. */
  tools?: string[];
  /** The selected node's path, each time it changes: picked on the canvas, the one an edit left selected, or the one the
   *  text's cursor is in. Null for none. */
  onSelectNode?: (path: string | null) => void;
  /** The node kinds the palette offers: the ones the host's server runs. All of the vocabulary's when not given. */
  kinds?: readonly string[];
  /** Whether the editor draws the selected node's form beside the canvas. False when the host draws its own. */
  nodeForm?: boolean;
  /** What the form offers beyond the document: the host's GET /v2/capabilities answer, as it is (NodeForm's `options`). */
  nodeFormOptions?: NodeFormOptions;
}) {
  const area = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState(0);
  const parsed = useMemo(() => parseWithSpans(text), [text]);
  const good = useRef<{ value: Json; spans: Map<string, { start: number; end: number }> } | null>(null);
  if (parsed.ok) good.current = { value: parsed.value, spans: parsed.spans };
  const doc = good.current?.value;
  const graph = useMemo(() => workflowGraph(doc), [doc]);
  const baseGraph = useMemo(() => (base === undefined ? null : workflowGraph(base)), [base]);
  const diff = useMemo(() => (baseGraph ? graphDiff(baseGraph, graph) : null), [baseGraph, graph]);
  const server = useServerCheck(text, parsed.ok ? parsed.value : undefined, parsed.ok, tools, readOnly ? undefined : validate);
  const lint = useMemo<Issue[]>(() => (parsed.ok && !readOnly ? lintWorkflow(parsed.value) : []), [parsed, readOnly]);
  // The server's answer for this text is the one that counts; the lint shows while it is asked, or when it cannot be.
  const issues = useMemo<Issue[]>(() => (server.mode !== "server" ? lint : [
    ...server.check.issues.map((i) => ({ path: i.path, message: i.message, severity: "error" as const })),
    ...server.check.warnings.map((w) => {
      if (typeof w !== "string") return { path: w.path ?? "", message: w.message, severity: "warning" as const };
      // `CODE at <pointer>: <message>` is about the node at its pointer; any other text is about the whole workflow.
      const at = parsePointerWarning(w);
      return at?.pointer ? { path: at.pointer, message: at.message, severity: "warning" as const } : { path: "", message: w, severity: "warning" as const };
    }),
  ]), [server.mode, server.mode === "server" ? server.check : null, lint]); // eslint-disable-line react-hooks/exhaustive-deps
  // The canvas edits the document the text holds, and only while it parses: the last one that parsed is not the text.
  const editable = !readOnly && parsed.ok;
  // The last text typed in the text: the history joins a run of it into one step, and takes any other text the host
  // sets as a step of its own.
  const typed = useRef<string | null>(null);
  const history = useHistory(text, onText, text === typed.current);
  const canvas = useRef<HTMLDivElement>(null);
  const [picked, setPicked] = useState<string | null>(null);
  // The workflow's input and output, asked for from the header while a node is selected: picking a node gives its form back.
  const [io, setIo] = useState(false);
  const pick = (path: string | null) => { setIo(false); setPicked(path); };
  const [refusal, setRefusal] = useState<string | null>(null);
  // The code an edit left naming a key it renamed (a copy's, whose keys are new): no edit rewrites code. Shown while the
  // text is the one that edit wrote.
  const [unrewritten, setUnrewritten] = useState<{ text: string; paths: string[] } | null>(null);
  const [rootPalette, setRootPalette] = useState(false);
  // Below 2xl the JSON and the graph take turns in one pane, the graph first, so the graph and the node's properties sit
  // side by side; at 2xl and up all three show at once and this is not offered.
  const [pane, setPane] = useState<"graph" | "json">("graph");
  const [moving, setMoving] = useState<string | null>(null);
  const paths = useMemo(() => graph.nodes.map((n) => n.path), [graph]);
  // A node picked on the canvas (or left selected by an edit) is the selection until the text's cursor is used again.
  const chosen = editable && picked && paths.includes(picked) ? picked : null;
  const selectedPath = chosen ?? (parsed.ok ? nodeAtOffset(parsed.spans, paths, cursor) : null);
  useEffect(() => { onSelectNode?.(selectedPath); }, [selectedPath]); // eslint-disable-line react-hooks/exhaustive-deps
  const apply: CanvasEdit = (run, how = {}) => {
    if (!editable) return;
    const tried = tryEdit(parsed.value as WorkflowDocument, run);
    if ("refused" in tried) { setRefusal(tried.refused.message); return; }
    setRefusal(null);
    const next = docText(tried.result.doc);
    history.commit(next);
    const mentions = "mentions" in tried.result && Array.isArray(tried.result.mentions) ? tried.result.mentions as string[] : [];
    setUnrewritten(mentions.length ? { text: next, paths: mentions } : null);
    setPicked(selectionAfter(tried.result, how.subject ?? selectedPath, how.adds));
    if (!how.keepFocus) canvas.current?.focus({ preventScroll: true });
  };
  const step = (go: () => boolean) => { if (editable && go()) setRefusal(null); };
  // The node the form is drawn for, as JSON. A node at its path that the form did not write is another node to the form
  // (one a delete, move or wrap brought there, or one typed or undone), and the form starts again on it: the last one's
  // drafts and refusals are not this one's.
  const formNode = (doc: WorkflowDocument, path: string | null) => (path ? JSON.stringify(nodeAt(doc, path) ?? null) : "");
  const formSeen = useRef({ path: "", node: "", key: 0 });
  if (editable) {
    const node = formNode(parsed.value as WorkflowDocument, selectedPath);
    if (formSeen.current.path !== (selectedPath ?? "") || formSeen.current.node !== node) formSeen.current = { path: selectedPath ?? "", node, key: formSeen.current.key + 1 };
  }
  // The form's edit is a canvas edit, through the same path: one step of the history each, and the node keeps the
  // selection. The keyboard stays in the form, and the form stays as it is on the node it wrote.
  const formEdit = (next: WorkflowDocument, result: EditResult | RenameResult) => {
    if (!editable) return;
    const path = selectionAfter(result, selectedPath);
    formSeen.current = { ...formSeen.current, path: path ?? "", node: formNode(next, path) };
    apply(() => result, { keepFocus: true });
    // A rename's code that still names the old key is shown by the form, on the field it renamed.
    setUnrewritten(null);
  };
  // The workflow panel's edit, through the same path: one step of the history, the selection kept.
  const workflowEdit = (_next: WorkflowDocument, result: EditResult) => { if (editable) apply(() => result, { keepFocus: true }); };
  const formIssues = useMemo<NodeFormIssue[]>(() => [...issues.filter((i) => i.severity === "error"), ...(serverIssues ?? [])]
    .map((i) => ({ path: i.path, message: i.message })), [issues, serverIssues]);
  const marks = useMemo<GraphMarks>(() => ({
    meta: metaOf(doc, graph),
    diff: diff ? { added: diff.added.map((n) => n.path), edited: [...diff.changed, ...diff.rewritten].map((n) => n.next), moved: diff.moved.map((n) => n.next), removed: diff.removed.map(({ label, kind }) => ({ label, kind })) } : undefined,
    selected: selectedPath ? { path: selectedPath } : null,
  }), [doc, graph, diff, selectedPath]);

  const lines = text.split("\n").length;
  const located = (offset: number) => lineCol(text, offset);
  const rows: { line: number; col: number; message: string; severity: "error" | "warning"; offset: number; path?: string }[] = [];
  if (!parsed.ok) rows.push({ ...located(parsed.error.offset), message: `JSON: ${parsed.error.message}`, severity: "error", offset: parsed.error.offset });
  for (const i of issues) {
    const s = parsed.ok ? spanOf(parsed.spans, i.path) : undefined;
    const offset = s?.start ?? 0;
    rows.push({ ...located(offset), message: i.message, severity: i.severity, offset, path: i.path });
  }
  // The server's refusal of a save: each issue at its path when it names one (a 422's fields), else its message alone.
  for (const e of [...(serverIssues ?? [])].reverse()) {
    const s = e.path && parsed.ok ? spanOf(parsed.spans, e.path) : undefined;
    rows.unshift({ ...(s ? located(s.start) : { line: 0, col: 0 }), message: `Server: ${e.message}`, severity: "error", offset: s?.start ?? -1 });
  }
  const bad = new Map<number, "error" | "warning">();
  for (const r of rows) if (r.line && bad.get(r.line) !== "error") bad.set(r.line, r.severity);

  const jump = (start: number, end = start) => {
    const t = area.current;
    if (!t || start < 0) return;
    setPane("json");
    t.focus();
    t.setSelectionRange(start, end);
    t.scrollTop = Math.max(0, (located(start).line - 4) * LINE_PX);
    setCursor(start);
  };
  // A node picked on the canvas shows its JSON in the text, which keeps no focus from the canvas.
  useEffect(() => {
    const s = chosen && parsed.ok ? parsed.spans.get(`${chosen}/label`) ?? parsed.spans.get(chosen) : undefined;
    const t = area.current;
    if (!s || !t) return;
    t.setSelectionRange(s.start, s.end);
    t.scrollTop = Math.max(0, (located(s.start).line - 4) * LINE_PX);
  }, [chosen, text]); // eslint-disable-line react-hooks/exhaustive-deps
  const marksOnNodes = useMemo(() => issueMarks([...issues, ...(serverIssues ?? []).map((e) => ({ path: e.path, message: e.message, severity: "error" as const }))], paths), [issues, serverIssues, paths]);
  // The nodes are what an editor opens on: the text starts scrolled to the root, past the schemas.
  useEffect(() => {
    const s = parsed.ok ? parsed.spans.get("/root") : undefined;
    if (s && area.current) area.current.scrollTop = Math.max(0, (located(s.start).line - 2) * LINE_PX);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // A reorder is a change: its nodes are moved, and the order shows in the connections between them.
  const rewired = diff ? diff.edges.added.length + diff.edges.removed.length : 0;
  const changes = diff ? diff.added.length + diff.changed.length + diff.rewritten.length + diff.removed.length + diff.moved.length + rewired : 0;
  const errors = rows.filter((r) => r.severity === "error").length;
  const warnings = rows.length - errors;
  // The graph's change against the base, in words. A narrow header cuts it short; its title keeps the whole.
  const against = baseLabel ?? "the current revision";
  const summary = diff && changes ? [diff.added.length && `${diff.added.length} new`, diff.changed.length + diff.rewritten.length && `${diff.changed.length + diff.rewritten.length} edited`, diff.removed.length && `${diff.removed.length} removed`, diff.moved.length && `${diff.moved.length} moved`, !diff.moved.length && rewired && `${rewired} ${rewired === 1 ? "connection" : "connections"} changed`].filter(Boolean).join(" · ") : null;
  const checkWords = server.mode === "pending" ? "checking..." : "checked by the server";
  const movingWords = moving ? `Moving ${graph.nodes.find((n) => n.path === moving)?.label ?? moving}: pick a place, or drop it on one.` : "";
  // The switch between the JSON and the graph below 2xl, in whichever header shows: the JSON's carries its problem and
  // warning counts, so they stay in view from the graph.
  const paneSwitch = (
    <span className="flex shrink-0 gap-1 2xl:hidden" role="group" aria-label="Show">
      <Button type="button" variant={pane === "graph" ? "outline" : "ghost"} size="xs" aria-pressed={pane === "graph"} onClick={() => setPane("graph")}>Graph</Button>
      <Button type="button" variant={pane === "json" ? "outline" : "ghost"} size="xs" aria-pressed={pane === "json"} onClick={() => setPane("json")}>
        JSON{errors > 0 && <span className="text-destructive-text">{` · ${errors}`}</span>}{warnings > 0 && <span className="text-warning-text">{` · ${warnings}`}</span>}
      </Button>
    </span>
  );

  return (
    // Each column may be narrower than its content: the headers' words do not wrap, and a bare fr track (or a column's
    // automatic least width) would grow to them and push the page past the view. They are cut short instead.
    <div className="grid min-h-0 grid-cols-1 border 2xl:grid-cols-[minmax(360px,4fr)_minmax(0,8fr)]">
      <div data-pane="json" className={cn("flex min-h-0 min-w-0 flex-col 2xl:border-r", pane !== "json" && "max-2xl:hidden")}>
        {/* One row, as high as the graph's header beside it: the file's name, its line count and the check's words give way,
            cut short with the whole in their title, and the counts keep their place on a phone's width. */}
        <div className="flex h-11 shrink-0 items-center gap-3 whitespace-nowrap border-b px-4">
          {paneSwitch}
          <span className="caps min-w-0 truncate text-label font-semibold" title="workflow.json">workflow.json</span>
          <span className="min-w-0 truncate font-mono text-label text-muted-foreground" title={`${lines} lines`}>{lines} lines</span>
          <span className="flex-1" />
          {readOnly ? <span className="caps shrink-0 text-label text-muted-foreground">Read-only</span> : <>
          {server.mode === "failed" && parsed.ok
            ? <span className="flex min-w-0 items-center font-mono text-label text-warning-text" title={server.failed}><span className="truncate">server check failed, showing local checks</span> <Button type="button" onClick={server.retry} size="xs" className="ml-1 shrink-0">Retry</Button></span>
            : server.mode !== "lint" && parsed.ok && <span className="min-w-0 truncate font-mono text-label text-muted-foreground" title={checkWords}>{checkWords}</span>}
          {/* Problems and warnings counted apart, as the problems list and the canvas's marks tell them apart. */}
          <span className="inline-flex shrink-0 items-center gap-1.5">
            {errors ? <span className="caps inline-flex shrink-0 items-center gap-1 text-label text-destructive-text"><CircleAlert className="size-3.5" aria-hidden /> {errors} {errors === 1 ? "problem" : "problems"}</span>
              : <span className="caps shrink-0 text-label text-success-text">{server.mode === "server" ? "Valid" : "Valid shape"}</span>}
            {warnings > 0 && <>
              <span aria-hidden className="text-label text-muted-foreground">{" · "}</span>
              <span className="caps inline-flex shrink-0 items-center gap-1 text-label text-warning-text"><TriangleAlert className="size-3.5" aria-hidden />{warnings} {warnings === 1 ? "warning" : "warnings"}</span>
            </>}
          </span>
          </>}
        </div>
        <div className="relative flex h-[560px] min-h-0 xl:h-[calc(100vh-390px)] xl:min-h-[440px]">
          <div ref={gutter} aria-hidden className="w-12 shrink-0 select-none overflow-hidden border-r bg-card py-3 text-right font-mono text-label text-muted-foreground" style={{ lineHeight: `${LINE_PX}px` }}>
            {Array.from({ length: lines }, (_, k) => (
              <div key={k} className={cn("pr-2", bad.get(k + 1) === "error" && "bg-destructive/15 text-destructive-text", bad.get(k + 1) === "warning" && "bg-warning/15 text-warning-text")}>{k + 1}</div>
            ))}
          </div>
          <Textarea bare ref={area} value={text} readOnly={readOnly} spellCheck={false} wrap="off" aria-label="Workflow JSON"
            onChange={(e) => { if (!readOnly) { typed.current = e.target.value; onText(e.target.value); } setCursor(e.target.selectionStart); }}
            onFocus={() => setPicked(null)}
            onSelect={(e) => setCursor((e.target as HTMLTextAreaElement).selectionStart)}
            onScroll={(e) => { if (gutter.current) gutter.current.scrollTop = (e.target as HTMLTextAreaElement).scrollTop; }}
            onKeyDown={(e) => {
              if (e.key !== "Tab" || readOnly) return;
              e.preventDefault();
              const t = e.currentTarget, a = t.selectionStart, b = t.selectionEnd;
              typed.current = `${text.slice(0, a)}  ${text.slice(b)}`;
              onText(typed.current);
              requestAnimationFrame(() => t.setSelectionRange(a + 2, a + 2));
            }}
            className="flex-1 resize-none overflow-auto bg-background px-3 py-3 text-small selection:bg-primary/[0.28] selection:text-foreground focus-visible:outline focus-visible:outline-focus focus-visible:-outline-offset-2 focus-visible:outline-ring"
            style={{ lineHeight: `${LINE_PX}px`, tabSize: 2 }} />
        </div>
        {!readOnly && <ul className="max-h-48 min-h-[44px] overflow-auto border-t font-mono text-small" aria-label="Problems">
          {rows.length === 0 && <li className="px-4 py-3 text-muted-foreground">{server.mode === "server" ? "No problems: the server's validator takes this workflow as it is." : "No problems the console can see. The server checks the workflow again when you save."}</li>}
          {rows.map((r, k) => (
            <li key={k}>
              <button type="button" onClick={() => jump(r.offset)} className="flex w-full items-start gap-2.5 border-b px-4 py-2 text-left hover:bg-accent">
                {r.severity === "error" ? <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-destructive-text" aria-hidden /> : <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning-text" aria-hidden />}
                <span className="w-16 shrink-0 tabular-nums text-muted-foreground">{r.line ? `L${r.line}:${r.col}` : "—"}</span>
                <span className="min-w-0 flex-1 break-words">{r.message}</span>
              </button>
            </li>
          ))}
        </ul>}
      </div>
      <div data-pane="graph" className={cn("flex min-h-0 min-w-0 flex-col", pane !== "graph" && "max-2xl:hidden")}>
        {/* One row, so undo and redo stay on it: the words give way, cut short with the whole in their title. */}
        <div className="flex h-11 shrink-0 items-center gap-3 whitespace-nowrap border-b px-4">
          {paneSwitch}
          <span className="caps shrink-0 text-label font-semibold max-2xl:sr-only">Graph</span>
          <span className="shrink-0 font-mono text-label text-muted-foreground">{nodesWord(drawnNodeCount(graph))}</span>
          {diff && (summary
            ? <span className="min-w-0 truncate font-mono text-label" title={`${summary} against ${against}`}>{summary} <span className="text-muted-foreground">against {against}</span></span>
            : <span className="min-w-0 truncate font-mono text-label text-muted-foreground" title={`Same as ${against}`}>Same as {against}</span>)}
          <span className="flex-1" />
          {!parsed.ok && good.current && <span className="caps min-w-0 truncate text-label text-warning-text" title="Showing the last JSON that parsed">Showing the last JSON that parsed</span>}
          {editable && moving && <span role="status" className="flex min-w-0 items-center gap-2 font-mono text-label">
            <span className="truncate" title={movingWords}>{movingWords}</span>
            <Button type="button" variant="ghost" size="xs" className="shrink-0" onClick={() => setMoving(null)}>Cancel</Button>
          </span>}
          {!readOnly && <span className="flex shrink-0 gap-1">
            {nodeForm && <Button type="button" variant={io ? "outline" : "ghost"} size="xs" aria-pressed={io} disabled={!editable} onClick={() => setIo((on) => !on)}>Input and output</Button>}
            <Button type="button" variant="ghost" size="xs" aria-label="Undo" title="Undo on the canvas (Ctrl or Cmd+Z)" disabled={!editable || !history.canUndo} onClick={() => step(history.undo)}><Undo2 aria-hidden /></Button>
            <Button type="button" variant="ghost" size="xs" aria-label="Redo" title="Redo on the canvas (Shift+Ctrl or Cmd+Z)" disabled={!editable || !history.canRedo} onClick={() => step(history.redo)}><Redo2 aria-hidden /></Button>
          </span>}
        </div>
        {refusal && <p role="alert" className="border-b px-4 py-2 font-mono text-label text-destructive-text">Not changed: {refusal}</p>}
        {editable && unrewritten?.text === text && <p role="status" data-unrewritten="" className="border-b px-4 py-2 font-mono text-label text-warning-text">
          Check this code: it still names a key the edit renamed, and no edit rewrites code.{" "}
          {unrewritten.paths.map((path, i) => {
            const label = graph.nodes.find((n) => n.path === path)?.label;
            return <Fragment key={path}>{i > 0 && ", "}<Button type="button" variant="ghost" size="xs" data-mention={path} title={path} onClick={() => pick(path)}>{label ?? path}</Button></Fragment>;
          })}
        </p>}
        {/* The canvas and the node's properties side by side from xl (the graph has the editor's whole width below 2xl). */}
        <div className="flex min-h-0 flex-1 flex-col xl:h-[calc(100vh-330px)] xl:min-h-[480px] xl:flex-none xl:flex-row">
        <div ref={canvas} data-canvas tabIndex={editable ? -1 : undefined} aria-label={editable ? "The workflow's canvas" : undefined}
          className={cn("min-h-[360px] min-w-0 flex-1 overflow-auto bg-[radial-gradient(hsl(var(--border))_1px,transparent_1px)] [background-size:22px_22px] px-4 py-5 xl:h-auto", !parsed.ok && "opacity-60")}
          onKeyDown={(e) => {
            // The canvas's own undo: only for keys pressed on it, never the text's.
            if (!editable || !(e.metaKey || e.ctrlKey) || e.altKey) return;
            const key = e.key.toLowerCase();
            if (key === "z" || key === "y") { e.preventDefault(); step(key === "z" && !e.shiftKey ? history.undo : history.redo); }
          }}>
          {graph.nodes.length ? (
            <WorkflowGraph graph={graph} marks={marks} label="The workflow's graph" minScale={0.8} roomy={!readOnly} onSelect={(hit) => {
              if (editable) { pick(hit.path); return; }
              // A node's label is what selects it in the text: a container's whole span would select its body too.
              const s = parsed.ok ? parsed.spans.get(`${hit.path}/label`) ?? parsed.spans.get(hit.path) : undefined;
              if (s) jump(s.start, s.end);
            }} overlay={readOnly ? undefined : (layout, scale) => editable && (
              <CanvasLayer layout={layout} scale={scale} doc={parsed.value as WorkflowDocument} nodes={graph.nodes} selected={selectedPath}
                onSelect={pick} onEdit={apply} issues={marksOnNodes} kinds={kinds} moving={moving} onMoving={setMoving} />
            )} />
          ) : <div className="p-6 text-center">
            <p className="font-mono text-body text-muted-foreground">No root node to draw yet.</p>
            {editable && <Button type="button" size="sm" className="mt-3" onClick={() => setRootPalette((o) => !o)}><Plus aria-hidden />Add the first node</Button>}
            {editable && rootPalette && <NodePalette doc={parsed.value as WorkflowDocument} kinds={kinds} className="mx-auto mt-2 text-left"
              place={(node) => (d) => insert(d, "", "root", 0, node)} onPick={(run) => { setRootPalette(false); apply(run, { adds: true }); }} onClose={() => setRootPalette(false)} />}
          </div>}
        </div>
        {!readOnly && nodeForm && <aside aria-label="Node properties" className="max-h-[70vh] min-w-0 overflow-auto border-t p-4 xl:max-h-none xl:w-96 xl:shrink-0 xl:border-l xl:border-t-0">
          {!parsed.ok ? <p role="status" className="font-mono text-small text-muted-foreground">Fix the JSON to edit a node's properties.</p>
            : selectedPath && !io ? <NodeForm key={formSeen.current.key} doc={parsed.value as WorkflowDocument} path={selectedPath} onDoc={formEdit} issues={formIssues} options={nodeFormOptions} />
              : <div className="space-y-5">
                {!selectedPath && <p className="font-mono text-small text-muted-foreground">Pick a node on the canvas to edit its properties.</p>}
                {isWorkflowObject(parsed.value) && <>
                  <WorkflowInputForm doc={parsed.value} onDoc={workflowEdit} />
                  <WorkflowOutputForm doc={parsed.value} onDoc={workflowEdit} />
                </>}
              </div>}
        </aside>}
        </div>
        <div className="border-t px-4 py-2"><GraphLegend /></div>
      </div>
    </div>
  );
}
