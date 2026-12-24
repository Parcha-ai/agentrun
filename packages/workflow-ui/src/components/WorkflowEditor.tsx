import { format, LabelContext, useLabels, type WorkflowLabels, type Labels } from "../labels";
import { type EditResult, insert, type RenameResult, type WorkflowDocument } from "@dsl/edit";
import { graphDiff, workflowGraph } from "@dsl/graph";
import { parsePointerWarning } from "@dsl/pointer-warning";
import { ArrowLeftRight, CircleAlert, CircleCheck, Code2, Plus, Redo2, RotateCw, TriangleAlert, Undo2 } from "lucide-react";
import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CanvasLayer, type CanvasEdit } from "./CanvasLayer";
import { focusInvalidCondition } from "./ConditionField";
import { NodeForm, type NodeFormIssue, type NodeFormOptions } from "./NodeForm";
import { NodePalette } from "./NodePalette";
import { WorkflowInputForm } from "./WorkflowInputForm";
import { WorkflowOutputForm } from "./WorkflowOutputForm";
import { GraphLegend, WorkflowGraph } from "./WorkflowGraph";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Textarea } from "../ui/field";
import type { ValidateWorkflow, WorkflowCheck } from "../client";
import { docText, issueMarks, nodeAt, selectionAfter, tryEdit } from "../lib/canvas";
import { metaOf } from "../lib/runGraph";
import { cn } from "../lib/cn";
import { useHistory } from "../lib/useHistory";
import { drawnNodeCount, type GraphMarks } from "../lib/wfGraph";
import { type Issue, type Json, lineCol, lintWorkflow, nodeAtOffset, parseWithSpans, spanOf } from "../lib/workflowDoc";

const LINE_PX = 20;
/** Whether JSON that parsed is a workflow object at all: the workflow panel reads its fields. */
const isWorkflowObject = (value: unknown): value is WorkflowDocument => typeof value === "object" && value !== null && !Array.isArray(value);
const CHECK_MS = 400;

type Check = { text: string; check: WorkflowCheck } | { text: string; failed: string | undefined; status?: number } | "unsupported" | null;

/** The server's check of the text, asked CHECK_MS after the last keystroke that left it parseable. A server without the
 *  route (404, 405) is not asked again, and the console's own lint stands in. A check that failed otherwise is named, the
 *  lint stands in for it, and `retry` asks again. Only an answer for the text on screen counts. */
function useServerCheck(words: Labels, text: string, value: Json | undefined, ok: boolean, tools: string[] | undefined, validate?: ValidateWorkflow) {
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
          else setCheck({ text, failed: e?.message, status: e?.status });
        },
      );
    }, CHECK_MS);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [text, ok, toolsKey, validate, again]); // eslint-disable-line react-hooks/exhaustive-deps
  const retry = () => { setCheck(null); setAgain((n) => n + 1); };
  if (check === "unsupported" || !validate) return { mode: "lint" as const, retry };
  if (check && check.text === text) return "failed" in check ? { mode: "failed" as const, failed: check.failed || format(words.serverReply, { status: check.status ?? words.noReply }), retry } : { mode: "server" as const, check: check.check, retry };
  return { mode: "pending" as const, retry };
}

/** A workflow's graph, with its JSON beside it when the graph's header shows the code (`defaultShowCode` opens with
 *  it). The graph is drawn again as you type (the last text that parsed stays drawn while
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
 *  A node's properties are a form (NodeForm) in a dialog, opened by a double-click on the node or "Edit properties" in
 *  its menu: each change is the DSL's edit (a new label carries the keys that read it), one step of the canvas's undo,
 *  and the errors found on the node are on their fields. The workflow's input and output are a dialog of their own,
 *  opened from the graph's header. `nodeForm={false}` leaves the form to the host, which hears the selection through `onSelectNode`; a text the host
 *  sets is then a step of the undo of its own, apart from the typing. */
export function WorkflowEditor({ labels, text, onText, base, baseLabel, serverIssues, readOnly = false, validate, tools, onSelectNode, kinds, nodeForm = true, nodeFormOptions, defaultShowCode = false }: {
  labels?: WorkflowLabels;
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
  /** Whether the editor opens a node's form, and the workflow's input and output, in a dialog. False when the host draws its own. */
  nodeForm?: boolean;
  /** What the form offers beyond the document: the host's GET /v2/capabilities answer, as it is (NodeForm's `options`). */
  nodeFormOptions?: NodeFormOptions;
  /** Whether the workflow's JSON opens beside the graph. The graph's header shows and hides it ("Code"). Text that does
   *  not parse shows it, as the canvas edits nothing then, and it stays shown once the text is fixed, until hidden. */
  defaultShowCode?: boolean;
}) {
  const words = useLabels(labels);
  const area = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);
  // Esc in the JSON: the next Tab leaves it instead of indenting, as in a code editor, so the keyboard is never held there.
  const leaving = useRef(false);
  const [cursor, setCursor] = useState(0);
  const parsed = useMemo(() => parseWithSpans(text, words), [text, words]);
  const [codeShown, setCodeShown] = useState(defaultShowCode);
  const codeId = useId();
  const showCode = codeShown || !parsed.ok;
  // Text that does not parse opens the code, and the code stays open once it parses again: the fix is typed there.
  useEffect(() => { if (!parsed.ok) setCodeShown(true); }, [parsed.ok]);
  const good = useRef<{ value: Json; spans: Map<string, { start: number; end: number }> } | null>(null);
  if (parsed.ok) good.current = { value: parsed.value, spans: parsed.spans };
  const doc = good.current?.value;
  const graph = useMemo(() => workflowGraph(doc), [doc]);
  const baseGraph = useMemo(() => (base === undefined ? null : workflowGraph(base)), [base]);
  const diff = useMemo(() => (baseGraph ? graphDiff(baseGraph, graph) : null), [baseGraph, graph]);
  const server = useServerCheck(words, text, parsed.ok ? parsed.value : undefined, parsed.ok, tools, readOnly ? undefined : validate);
  const lint = useMemo<Issue[]>(() => (parsed.ok && !readOnly ? lintWorkflow(parsed.value, words) : []), [parsed, readOnly, words]);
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
  // The dialogs: the workflow's input and output, asked for from the header, and the selected node's form, opened from
  // the node. The node's dialog follows the selection through edits, and closes when no node is selected.
  const [io, setIo] = useState(false);
  const formPanel = useRef<HTMLDivElement>(null);
  const [formOpen, setFormOpen] = useState(false);
  const pick = (path: string | null) => setPicked(path);
  const openForm = (path: string) => { setPicked(path); setFormOpen(true); };
  const [refusal, setRefusal] = useState<string | null>(null);
  // The code an edit left naming a key it renamed (a copy's, whose keys are new): no edit rewrites code. Shown while the
  // text is the one that edit wrote.
  const [unrewritten, setUnrewritten] = useState<{ text: string; paths: string[] } | null>(null);
  const [rootPalette, setRootPalette] = useState(false);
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
  const offered = nodeFormOptions?.capabilities?.tools;
  const toolTitles = useMemo(() => Object.fromEntries((offered ?? []).flatMap(({ name, title }) => (title ? [[name, title]] : []))), [offered]);
  const marks = useMemo<GraphMarks>(() => ({
    meta: metaOf(doc, graph, words),
    diff: diff ? { added: diff.added.map((n) => n.path), edited: [...diff.changed, ...diff.rewritten].map((n) => n.next), moved: diff.moved.map((n) => n.next), removed: diff.removed.map(({ label, kind }) => ({ label, kind })) } : undefined,
    selected: selectedPath ? { path: selectedPath } : null, toolTitles,
  }), [doc, graph, diff, selectedPath, words, toolTitles]);

  const lines = text.split("\n").length;
  const located = (offset: number) => lineCol(text, offset);
  const rows: { line: number; col: number; message: string; severity: "error" | "warning"; offset: number; path?: string }[] = [];
  if (!parsed.ok) rows.push({ ...located(parsed.error.offset), message: format(words.jsonIssue, { message: parsed.error.message }), severity: "error", offset: parsed.error.offset });
  for (const i of issues) {
    const s = parsed.ok ? spanOf(parsed.spans, i.path) : undefined;
    const offset = s?.start ?? 0;
    rows.push({ ...located(offset), message: i.message, severity: i.severity, offset, path: i.path });
  }
  // The server's refusal of a save: each issue at its path when it names one (a 422's fields), else its message alone.
  for (const e of [...(serverIssues ?? [])].reverse()) {
    const s = e.path && parsed.ok ? spanOf(parsed.spans, e.path) : undefined;
    rows.unshift({ ...(s ? located(s.start) : { line: 0, col: 0 }), message: format(words.serverIssue, { message: e.message }), severity: "error", offset: s?.start ?? -1 });
  }
  const bad = new Map<number, "error" | "warning">();
  for (const r of rows) if (r.line && bad.get(r.line) !== "error") bad.set(r.line, r.severity);

  const jump = (start: number, end = start) => {
    const t = area.current;
    if (!t || start < 0) return;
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
  const marksOnNodes = useMemo(() => issueMarks([...issues, ...(serverIssues ?? []).map((e) => ({ path: e.path, message: e.message, severity: "error" as const }))], paths, doc), [issues, serverIssues, paths, doc]);
  // The nodes are what an editor opens on: the text starts scrolled to the root, past the schemas.
  useEffect(() => {
    const s = parsed.ok ? parsed.spans.get("/root") : undefined;
    if (s && area.current) area.current.scrollTop = Math.max(0, (located(s.start).line - 2) * LINE_PX);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // While the code is hidden its column has no layout and takes no scroll, so the two effects above scroll nothing. When
  // Code shows it, the text goes to the node picked on the canvas, else, the first time, to the root.
  const codeScrolled = useRef(false);
  useLayoutEffect(() => {
    const t = area.current;
    if (!showCode || !t || !parsed.ok) return;
    const s = chosen ? parsed.spans.get(`${chosen}/label`) ?? parsed.spans.get(chosen) : undefined;
    const root = parsed.spans.get("/root");
    if (s) {
      t.setSelectionRange(s.start, s.end);
      t.scrollTop = Math.max(0, (located(s.start).line - 4) * LINE_PX);
    } else if (!codeScrolled.current && root) t.scrollTop = Math.max(0, (located(root.start).line - 2) * LINE_PX);
    codeScrolled.current = true;
  }, [showCode]); // eslint-disable-line react-hooks/exhaustive-deps
  // A reorder is a change: its nodes are moved, and the order shows in the connections between them.
  const rewired = diff ? diff.edges.added.length + diff.edges.removed.length : 0;
  const changes = diff ? diff.added.length + diff.changed.length + diff.rewritten.length + diff.removed.length + diff.moved.length + rewired : 0;
  const errors = rows.filter((r) => r.severity === "error").length;
  const warnings = rows.length - errors;
  // The graph's change against the base, in words. A narrow header cuts it short; its title keeps the whole.
  const revision = baseLabel ?? words.currentRevision;
  const count = drawnNodeCount(graph);
  const nodeCount = format(count === 1 ? words.oneNode : words.manyNodes, { count });
  const edited = diff ? diff.changed.length + diff.rewritten.length : 0;
  const summary = diff && changes ? [
    diff.added.length && format(words.newCount, { count: diff.added.length }),
    edited && format(words.editedCount, { count: edited }),
    diff.removed.length && format(words.removedCount, { count: diff.removed.length }),
    diff.moved.length && format(words.movedCount, { count: diff.moved.length }),
    !diff.moved.length && rewired && format(rewired === 1 ? words.connection : words.connections, { count: rewired }),
  ].filter(Boolean).join(" · ") : null;
  const comparison = format(summary ? words.since : words.sameAs, { revision });
  const checkWords = server.mode === "pending" ? words.checking : words.checked;
  const movingWords = moving ? format(words.moving, { name: graph.nodes.find((n) => n.path === moving)?.label ?? moving }) : "";
  // The header's words give way to their icons as it narrows: Input and output's first (under 720px), then on a phone
  // (under 480px) the check's word and Code's, and the rules between the groups. Its own width decides, not the
  // window's, since the section's nav and the code beside it take part of the window.
  const [headerWidth, setHeaderWidth] = useState(Infinity);
  const roomy = headerWidth >= 720, tight = headerWidth < 480;
  const header = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = header.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([entry]) => setHeaderWidth(entry.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Why the server's check failed, in words a person reads without a pointer to hover: its own words, else its status.
  const failedWhy = server.mode === "failed" ? server.failed.trim().replace(/\.+$/, "") : "";

  return (
    // Each column may be narrower than its content: the headers' words do not wrap, and a bare fr track (or a column's
    // automatic least width) would grow to them and push the page past the view. They are cut short instead.
    // The graph's header, with Code, comes first in the page, then the code, then the graph: under xl, where they stack in
    // one column, Code stays at the top on a phone, never under the file, and the keyboard meets them in the order they
    // show. At xl with the code shown, grid lines put the code in the first column across both rows, and the header and
    // the graph in the second.
    <LabelContext.Provider value={words}>
    <div className={cn("grid min-h-0 grid-cols-1 border", showCode && "xl:grid-cols-[minmax(420px,5fr)_minmax(0,7fr)] xl:grid-rows-[auto_1fr]")}>
      <div data-graph-top="" className={cn("min-w-0", showCode && "xl:col-start-2 xl:row-start-1")}>
        {/* One row, so the actions stay on it: on the left what the graph is and how it changed, in quiet words that give
            way first, cut short with the whole in their title; on the right the check's result, as a status and not a
            button unless it has problems to show, then the actions in groups. The pane is named only beside the code. */}
        <div ref={header} data-graph-header="" className="flex h-12 min-w-0 shrink-0 items-center gap-3 whitespace-nowrap border-b px-4">
          {showCode && <span className="caps shrink-0 text-label font-semibold">{words.graph}</span>}
          <span className="min-w-0 truncate font-mono text-label text-muted-foreground" title={diff ? `${nodeCount}, ${summary ? `${summary} ${comparison}` : comparison}` : undefined}>
            {nodeCount}
            {diff && <>{" · "}{summary ? <><span className="text-foreground">{summary}</span> {comparison}</> : comparison}</>}
          </span>
          <span className="flex-1" />
          {!parsed.ok && good.current && <span className="min-w-0 truncate font-mono text-label text-warning-text" title={words.lastJson}>{words.lastJson}</span>}
          {editable && moving && <span role="status" className="flex min-w-0 items-center gap-2 font-mono text-label">
            <span className="truncate" title={movingWords}>{movingWords}</span>
            <Button type="button" size="xs" className="shrink-0" onClick={() => setMoving(null)}>{words.cancel}</Button>
          </span>}
          {/* With the JSON hidden, the check's result is here; its problems are in the JSON's list, which the button opens.
              A server check that failed is said here too, with its Retry, and never shown as Valid. */}
          {!showCode && !readOnly && (errors
            ? <Button type="button" variant="destructive" size="xs" className="shrink-0" onClick={() => setCodeShown(true)} title={words.showProblems}>
              <CircleAlert aria-hidden />{errors}{!tight && ` ${errors === 1 ? words.problem : words.problems}`}{tight && <span className="sr-only">{errors === 1 ? ` ${words.problem}` : ` ${words.problems}`}</span>}</Button>
            : server.mode === "failed"
            ? <span role="status" data-check-failed="" className="inline-flex shrink-0 items-center gap-1.5 font-mono text-label text-warning-text" title={format(words.checkReason, { reason: server.failed })}>
              <TriangleAlert className="size-3.5 shrink-0" aria-hidden />{tight ? <span className="sr-only">{words.serverCheck}</span> : words.checkFailed}
              <Button type="button" size="xs" className={cn("shrink-0", tight && "w-7 px-0")} onClick={server.retry} aria-label={tight ? words.retryCheck : undefined}>{tight ? <RotateCw aria-hidden /> : words.retry}</Button>
            </span>
            : <span role="status" className="inline-flex shrink-0 items-center gap-1.5 font-mono text-label text-success-text"
              title={server.mode === "server" ? words.serverValid : words.localValid}>
              <CircleCheck className="size-3.5" aria-hidden />{tight ? <span className="sr-only">{words.valid}</span> : words.valid}
              {warnings > 0 && <span className="inline-flex items-center gap-1 text-warning-text"><span aria-hidden className="text-muted-foreground">·</span><TriangleAlert className="size-3.5" aria-hidden />{warnings}{tight ? <span className="sr-only">{warnings === 1 ? ` ${words.warning}` : ` ${words.warnings}`}</span> : ` ${warnings === 1 ? words.warning : words.warnings}`}</span>}
            </span>)}
          {!showCode && !readOnly && !tight && <span aria-hidden className="h-5 w-px shrink-0 bg-border" />}
          <span className="flex shrink-0 items-center gap-2">
            <Button type="button" size="xs" className={cn(showCode && "border-border-strong bg-accent")} aria-pressed={showCode} aria-controls={codeId}
              disabled={!parsed.ok} title={parsed.ok ? (showCode ? words.hideJson : words.showJson) : words.keepOpen} onClick={() => setCodeShown(!showCode)}><Code2 aria-hidden />{tight ? <span className="sr-only">{words.code}</span> : words.code}</Button>
            {!readOnly && nodeForm && <Button type="button" size="xs" aria-haspopup="dialog" aria-label={words.io} title={words.ioTitle}
              disabled={!editable || !isWorkflowObject(parsed.value)} onClick={() => setIo(true)}><ArrowLeftRight aria-hidden />{roomy && words.io}</Button>}
          </span>
          {!readOnly && <>
            {!tight && <span aria-hidden className="h-5 w-px shrink-0 bg-border" />}
            <span role="group" aria-label={words.history} className="flex shrink-0">
              <Button type="button" size="xs" className="w-7 px-0" aria-label={words.undo} title={words.undoKey} disabled={!editable || !history.canUndo} onClick={() => step(history.undo)}><Undo2 aria-hidden /></Button>
              <Button type="button" size="xs" className="-ml-px w-7 px-0" aria-label={words.redo} title={words.redoKey} disabled={!editable || !history.canRedo} onClick={() => step(history.redo)}><Redo2 aria-hidden /></Button>
            </span>
          </>}
        </div>
        {!readOnly && server.mode === "failed" && parsed.ok && <p role="status" data-check-failed-why="" className="min-w-0 break-words border-b px-4 py-2 font-mono text-label text-warning-text">
          {format(words.checkMessage, { reason: failedWhy || words.noReason })} {!errors ? words.localOk : serverIssues?.length ? words.allErrors : words.localErrors} {words.checkAgain}
        </p>}
        {refusal && <p role="alert" className="border-b px-4 py-2 font-mono text-label text-destructive-text">{format(words.notChanged, { reason: refusal })}</p>}
        {editable && unrewritten?.text === text && <p role="status" data-unrewritten="" className="border-b px-4 py-2 font-mono text-label text-warning-text">
          {words.checkCode}{" "}
          {unrewritten.paths.map((path, i) => {
            const label = graph.nodes.find((n) => n.path === path)?.label;
            return <Fragment key={path}>{i > 0 && ", "}<Button type="button" variant="ghost" size="xs" data-mention={path} title={path} onClick={() => pick(path)}>{label ?? path}</Button></Fragment>;
          })}
        </p>}
      </div>
      {/* The JSON: hidden until the graph's header asks for it, and kept mounted, so the text keeps its cursor and the
          selection it shows. */}
      <div id={codeId} data-code="" className={cn("flex min-h-0 min-w-0 flex-col border-b xl:border-b-0 xl:border-r", showCode ? "xl:col-start-1 xl:row-span-2 xl:row-start-1" : "hidden")}>
        {/* One row, as high as the graph's header beside it: the file's name, its line count and the check's words give way,
            cut short with the whole in their title, and the counts keep their place on a phone's width. */}
        <div className="flex h-12 shrink-0 items-center gap-3 whitespace-nowrap border-b px-4">
          <span className="caps min-w-0 truncate text-label font-semibold" title={words.workflowFile}>{words.workflowFile}</span>
          <span className="min-w-0 truncate font-mono text-label text-muted-foreground" title={format(words.lines, { count: lines })}>{format(words.lines, { count: lines })}</span>
          <span className="flex-1" />
          {readOnly ? <span className="caps shrink-0 text-label text-muted-foreground">{words.readOnly}</span> : <>
          {server.mode === "failed" && parsed.ok
            ? <span className="flex min-w-0 items-center font-mono text-label text-warning-text" title={server.failed}><span className="truncate">{words.localChecks}</span> <Button type="button" onClick={server.retry} size="xs" className="ml-1 shrink-0">{words.retry}</Button></span>
            : server.mode !== "lint" && parsed.ok && <span className="min-w-0 truncate font-mono text-label text-muted-foreground" title={checkWords}>{checkWords}</span>}
          {/* Problems and warnings counted apart, as the problems list and the canvas's marks tell them apart. */}
          <span className="inline-flex shrink-0 items-center gap-1.5">
            {errors ? <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-label text-destructive-text"><CircleAlert className="size-3.5" aria-hidden />{errors} {errors === 1 ? words.problem : words.problems}</span>
              : <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-label text-success-text"><CircleCheck className="size-3.5" aria-hidden />{words.valid}</span>}
            {warnings > 0 && <>
              <span aria-hidden className="text-label text-muted-foreground">{" · "}</span>
              <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-label text-warning-text"><TriangleAlert className="size-3.5" aria-hidden />{warnings} {warnings === 1 ? words.warning : words.warnings}</span>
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
          <Textarea bare ref={area} value={text} readOnly={readOnly} spellCheck={false} wrap="off" aria-label={words.workflowJson}
            aria-describedby={readOnly ? undefined : `${codeId}-keys`}
            onChange={(e) => { if (!readOnly) { typed.current = e.target.value; onText(e.target.value); } setCursor(e.target.selectionStart); }}
            onFocus={() => setPicked(null)}
            onBlur={() => { leaving.current = false; }}
            onSelect={(e) => setCursor((e.target as HTMLTextAreaElement).selectionStart)}
            onScroll={(e) => { if (gutter.current) gutter.current.scrollTop = (e.target as HTMLTextAreaElement).scrollTop; }}
            onKeyDown={(e) => {
              if (readOnly) return;
              if (e.key === "Escape") { leaving.current = true; return; }
              if (e.key !== "Tab") { if (!["Shift", "Control", "Alt", "Meta"].includes(e.key)) leaving.current = false; return; }
              // Shift+Tab, a modified Tab and the Tab after Esc move the focus as the browser does.
              if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || leaving.current) { leaving.current = false; return; }
              e.preventDefault();
              const t = e.currentTarget, a = t.selectionStart, b = t.selectionEnd;
              typed.current = `${text.slice(0, a)}  ${text.slice(b)}`;
              onText(typed.current);
              requestAnimationFrame(() => t.setSelectionRange(a + 2, a + 2));
            }}
            className="flex-1 resize-none overflow-auto bg-background px-3 py-3 text-small selection:bg-primary/[0.28] selection:text-foreground focus-visible:outline focus-visible:outline-focus focus-visible:-outline-offset-2 focus-visible:outline-ring"
            style={{ lineHeight: `${LINE_PX}px`, tabSize: 2 }} />
        </div>
        {/* A line of its own under the JSON, so it never covers the text or the caret. */}
        {!readOnly && <p id={`${codeId}-keys`} className="border-t px-4 py-1.5 font-mono text-label text-muted-foreground">
          {words.tabHint}</p>}
        {!readOnly && <ul className="max-h-48 min-h-[44px] overflow-auto border-t font-mono text-small" aria-label={words.problemsTitle}>
          {rows.length === 0 && <li className="px-4 py-3 text-muted-foreground">{server.mode === "server" ? words.serverOk
            : server.mode === "failed" ? words.serverFailed
            : words.serverPending}</li>}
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
      <div data-graph-pane="" className={cn("flex min-h-0 min-w-0 flex-col", showCode && "xl:col-start-2 xl:row-start-2")}>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col 2xl:h-[calc(100vh-330px)] 2xl:min-h-[480px] 2xl:flex-none 2xl:flex-row">
        <div ref={canvas} data-canvas tabIndex={editable ? -1 : undefined} aria-label={editable ? words.canvas : undefined}
          className={cn("min-h-[360px] min-w-0 flex-1 overflow-auto bg-[radial-gradient(hsl(var(--border))_1px,transparent_1px)] [background-size:22px_22px] px-4 py-5 xl:h-[calc(100vh-330px)] xl:min-h-[480px] 2xl:h-auto", !parsed.ok && "opacity-60")}
          onKeyDown={(e) => {
            // The canvas's own undo: only for keys pressed on it, never the text's.
            if (!editable || !(e.metaKey || e.ctrlKey) || e.altKey) return;
            const key = e.key.toLowerCase();
            if (key === "z" || key === "y") { e.preventDefault(); step(key === "z" && !e.shiftKey ? history.undo : history.redo); }
          }}>
          {graph.nodes.length ? (
            <WorkflowGraph graph={graph} marks={marks} label={words.editorGraph} minScale={0.55} roomy={!readOnly} onSelect={(hit) => {
              if (editable) { pick(hit.path); return; }
              // A node's label is what selects it in the text: a container's whole span would select its body too.
              const s = parsed.ok ? parsed.spans.get(`${hit.path}/label`) ?? parsed.spans.get(hit.path) : undefined;
              if (s) jump(s.start, s.end);
            }} overlay={readOnly ? undefined : (layout, scale) => editable && (
              <CanvasLayer layout={layout} scale={scale} doc={parsed.value as WorkflowDocument} nodes={graph.nodes} selected={selectedPath}
                onSelect={pick} onOpen={nodeForm ? openForm : undefined} onEdit={apply} issues={marksOnNodes} kinds={kinds} moving={moving} onMoving={setMoving} />
            )} />
          ) : <div className="p-6 text-center">
            <p className="font-mono text-body text-muted-foreground">{words.noRoot}</p>
            {editable && <Button type="button" size="sm" className="mt-3" onClick={() => setRootPalette((o) => !o)}><Plus aria-hidden />{words.firstNode}</Button>}
            {editable && rootPalette && <NodePalette doc={parsed.value as WorkflowDocument} kinds={kinds} className="mx-auto mt-2 text-left"
              place={(node) => (d) => insert(d, "", "root", 0, node)} onPick={(run) => { setRootPalette(false); apply(run, { adds: true }); }} onClose={() => setRootPalette(false)} />}
          </div>}
        </div>
        {editable && nodeForm && (() => {
          const node = selectedPath ? graph.nodes.find((n) => n.path === selectedPath) : undefined;
          return <Dialog open={formOpen && !!selectedPath && !io} onClose={() => { if (!focusInvalidCondition(formPanel.current)) setFormOpen(false); }} size="lg" title={node?.label ?? words.node}>
            {selectedPath && <div ref={formPanel} aria-label={words.properties}>
              <NodeForm key={formSeen.current.key} doc={parsed.value as WorkflowDocument} path={selectedPath} onDoc={formEdit} issues={formIssues} options={nodeFormOptions} />
            </div>}
          </Dialog>;
        })()}
        {editable && nodeForm && isWorkflowObject(parsed.value) && <Dialog open={io} onClose={() => setIo(false)} size="lg" title={words.io}
          description={words.ioHelp}>
          <div className="space-y-5">
            <WorkflowInputForm doc={parsed.value} onDoc={workflowEdit} />
            <WorkflowOutputForm doc={parsed.value} onDoc={workflowEdit} />
          </div>
        </Dialog>}
        </div>
        <GraphLegend graph={graph} marks={marks} className="min-w-0 border-t px-4 py-2" />
      </div>
    </div>
    </LabelContext.Provider>
  );
}
