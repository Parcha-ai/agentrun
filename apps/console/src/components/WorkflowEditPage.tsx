import { ArrowLeft, Play, Save, Settings, Workflow } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { agentHash } from "@/components/AgentPage";
import type { UploadLimits } from "@/components/FilePicker";
import { WorkflowRunDialog } from "@/components/WorkflowRunDialog";
import { Banner, Button, buttonVariants, ConfirmDialog, Input } from "@/components/ui";
import { pageBodyClass, pageClass, pageToolbarClass } from "@/components/ui/toolbar";
import { type Agent, editBody, same, type SaveProblem, saveError, workflowIssues } from "@/lib/agentForm";
import { type Client, ClientError } from "@/lib/client";
import type { Upload } from "@/lib/uploads";
import { useUnsavedChangesGuard } from "@/lib/useUnsavedChangesGuard";
import { cn } from "@/lib/utils";
import { isWorkflow, workflowsHash } from "@/lib/workflowSection";
import { WorkflowEditor } from "@/workflow-ui/components/WorkflowEditor";

/** What the node panel beside the editor is given: the workflow's text as it stands (unsaved edits too), a way to write
 *  it back, and the workflow it parses to (undefined while the text is not JSON).
 *  NodeForm mounts here. Canvas selection plugs in here too: once WorkflowEditor reports the node selected on its
 *  canvas, this page keeps that path and adds it to this context (`selected`), so the panel shows that node's form. */
export type NodePanelContext = { text: string; onText: (text: string) => void; workflow: unknown };

const pretty = (workflow: unknown) => JSON.stringify(workflow ?? {}, null, 2);
const parsed = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };
const problemOf = (e: unknown): SaveProblem => (e instanceof ClientError ? saveError(e) : { kind: "other", message: e instanceof Error ? e.message : String(e) });

/** One workflow agent's editor: its workflow's JSON and graph side by side (WorkflowEditor, as it is), checked by the
 *  server as it is typed, saved as the agent's next revision with a note, on the revision the page loaded (its ETag, so a
 *  save another tab made first is refused, not overwritten). Run starts the saved revision; with unsaved edits it waits
 *  for Save. What this page does not edit (name, description, tools) is the agent's own settings, linked. `nodePanel`:
 *  the side slot where the node property form mounts. */
export function WorkflowEditPage({ v2, agentId, go, upload, limits, nodePanel }: { v2: Client; agentId: string; go: (hash: string) => void; upload?: Upload; limits?: UploadLimits; nodePanel?: (ctx: NodePanelContext) => ReactNode }) {
  const [agent, setAgent] = useState<Agent | null>(null);
  const [etag, setEtag] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<SaveProblem | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [tries, setTries] = useState(0);
  const shown = useRef(true);
  useEffect(() => { shown.current = true; return () => { shown.current = false; }; }, []);
  useEffect(() => {
    let live = true;
    setLoadError(null);
    v2.getAgent(agentId).then(({ agent: a, etag: t }) => {
      if (!live) return;
      setAgent(a); setEtag(t); setProblem(null); setSaved(null);
      setText(pretty(a.definition.workflow));
    }, (e) => { if (live) setLoadError(problemOf(e).message); });
    return () => { live = false; };
  }, [v2, agentId, tries]);
  const workflow = useMemo(() => parsed(text), [text]);
  // Unsaved: the text is not the saved workflow, as JSON (a save compares the same way, editBody). Reformatted or with
  // its keys in another order it is the same workflow; text that does not parse is an edit in progress.
  const dirty = !!agent && !(workflow !== undefined && same(workflow, agent.definition.workflow));
  // A save on its way holds as unsaved edits do, until it lands: one that fails (another tab saved first, the network) has
  // only this page to say so. It holds even when the text reads as the saved workflow again (an edit undone after Save):
  // the save still carries the edit, so what is on screen is what it would drop.
  const guard = useUnsavedChangesGuard(dirty || saving);
  const onText = (t: string) => { setText(t); setSaved(null); };

  const save = async () => {
    if (!agent || saving) return;
    // Text that is not JSON is not sent: the editor lists where it breaks, and Save waits.
    const next = parsed(text);
    if (next === undefined) return;
    const body = editBody(agent, { workflow: next }, note);
    if (body.unchanged) { setProblem({ kind: "other", message: "Nothing to save: this is the saved workflow, and a note alone makes no new revision." }); return; }
    const { unchanged: _unchanged, ...send } = body;
    // A read that failed before (a Reload) is not this save's: its answer takes the banner.
    setSaving(true); setProblem(null); setSaved(null); setLoadError(null);
    try {
      const r = await v2.updateDefinition(agent.agent_id, send, etag);
      if (!shown.current) return;
      // The saved workflow is the base the graph marks the next edits against; the text stays as typed.
      setAgent(r.agent); setEtag(r.etag); setNote("");
      setSaved(`Saved revision ${r.agent.revisions}.`);
    } catch (e) {
      if (shown.current) setProblem(problemOf(e));
    } finally {
      if (shown.current) setSaving(false);
    }
  };

  if (loadError && !agent) return (
    <section className="p-5 md:p-8">
      <Banner tone="error" actions={<Button size="xs" onClick={() => setTries((n) => n + 1)}>Try again</Button>}>The workflow could not be read: <span className="font-mono">{loadError}</span></Banner>
    </section>
  );
  if (!agent) return <p className="p-8 text-center font-mono text-body text-muted-foreground" role="status">Loading the workflow…</p>;
  if (!isWorkflow(agent)) return (
    <section className="space-y-4 p-5 md:p-8">
      <Banner tone="warning">{agent.definition.name} is not a workflow: its current revision is an agent's instructions. Edit it on its own page.</Banner>
      <a href={agentHash(agent.agent_id)} className={buttonVariants({ size: "sm" })}>Open {agent.definition.name}</a>
    </section>
  );
  const name = agent.definition.name;
  const issues = workflowIssues(problem, true);
  return (
    <section className={pageClass}>
      <header className={cn(pageToolbarClass, "flex-wrap gap-2 px-5")}>
        <Button size="icon" variant="ghost" aria-label="Back to workflows" title="Back to workflows" onClick={() => go(workflowsHash())}><ArrowLeft aria-hidden /></Button>
        <h1 className="flex min-w-0 items-center gap-2 font-mono text-body font-semibold"><Workflow className="size-4 shrink-0" aria-hidden /><span className="truncate" title={name}>{name}</span></h1>
        <span className="font-mono text-label text-muted-foreground">revision {agent.revisions}{dirty ? " · unsaved changes" : ""}</span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <a href={agentHash(agent.agent_id, "settings")} className={buttonVariants({ size: "sm" })} title="Name, description, tools and history: the agent's own settings"><Settings aria-hidden />Agent settings</a>
          <Button size="sm" onClick={() => setRunning(true)} disabled={dirty} title={dirty ? "Save first: a run starts on the saved revision." : "Start a run of the saved revision"}><Play aria-hidden />Run</Button>
          <Input fieldSize="sm" value={note} onChange={(e) => setNote(e.target.value)} aria-label="Revision note" placeholder="What changed (optional)" className="w-56 max-sm:w-full" />
          <Button size="sm" variant="primary" onClick={() => void save()} disabled={saving || !dirty || workflow === undefined} aria-busy={saving || undefined}><Save aria-hidden />{saving ? "Saving…" : "Save revision"}</Button>
        </div>
      </header>
      <div data-page-body className={cn(pageBodyClass, "space-y-4 p-5 md:p-6")}>
        {saved && <p className="font-mono text-small text-success-text" role="status">{saved}</p>}
        {/* A reload that could not read the current revision says so in place of the problem it was meant to clear. */}
        {loadError ? <Banner tone="error" role="alert" actions={<Button size="xs" onClick={() => setTries((n) => n + 1)}>Try again</Button>}>The current revision could not be read: <span className="font-mono">{loadError}</span> Your edits stay here, not saved.</Banner>
          : problem && !issues && (problem.kind === "conflict"
          ? <Banner tone="error" role="alert" actions={<Button size="xs" onClick={() => setTries((n) => n + 1)}>Reload</Button>}>Not saved: {problem.message} Another save landed first. Reload to edit the current revision; your edits here are dropped.</Banner>
          : <Banner tone="error" role="alert">Not saved: {problem.message}</Banner>)}
        <div className="flex min-h-0 flex-col gap-4 2xl:flex-row">
          <div className="min-w-0 flex-1">
            <WorkflowEditor text={text} onText={onText} base={agent.definition.workflow} baseLabel={`revision ${agent.revisions}, the saved one`}
              serverIssues={issues} validate={v2.validateWorkflow} tools={agent.definition.tools} />
          </div>
          {/* The node property form's slot: NodeForm mounts here, beside the canvas and the JSON. */}
          {nodePanel && <aside data-slot="node-form" aria-label="Node properties" className="min-w-0 border bg-card p-4 2xl:w-96 2xl:shrink-0">{nodePanel({ text, onText, workflow })}</aside>}
        </div>
      </div>
      {running && <WorkflowRunDialog agent={agent} v2={v2} go={go} onClose={() => setRunning(false)} upload={upload} limits={limits} />}
      <ConfirmDialog open={guard.asking} title="Leave without saving?" confirm="Leave" cancel="Stay" onConfirm={guard.leave} onCancel={guard.stay}>
        {saving ? "A save is on its way. Leaving now drops any edit it does not carry, and every edit if it fails." : dirty ? "The workflow's edits are not saved. Leaving drops them." : "The edits are saved now: leaving drops nothing."}
      </ConfirmDialog>
    </section>
  );
}
