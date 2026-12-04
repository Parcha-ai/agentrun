import { ArrowLeft, Plus, Workflow } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { UploadLimits } from "@/components/FilePicker";
import { ListSkeleton } from "@/components/Skeleton";
import { type NodePanelContext, WorkflowEditPage } from "@/components/WorkflowEditPage";
import type { NodeFormOptions } from "@/workflow-ui/components/NodeForm";
import { Banner, Button, Chip, ConfirmDialog, Field, Input, Segmented, Textarea } from "@/components/ui";
import { formColumnsClass } from "@/components/ui/field";
import { pageBodyClass, pageClass, pageTitleClass, pageToolbarClass } from "@/components/ui/toolbar";
import { type Agent, createBody, saveError, WORKFLOW } from "@/lib/agentForm";
import { allPages, type Client, ClientError } from "@/lib/client";
import type { Upload } from "@/lib/uploads";
import { useUnsavedChangesGuard } from "@/lib/useUnsavedChangesGuard";
import { cn } from "@/lib/utils";
import { blankWorkflow, isWorkflow, pastedWorkflow, workflowsHash } from "@/lib/workflowSection";
import { workflowShape } from "@/workflow-ui/lib/workflowDoc";

export type { NodePanelContext };

const messageOf = (e: unknown) => (e instanceof ClientError ? saveError(e).message : e instanceof Error ? e.message : String(e));

/** The Workflows section: the server's workflow agents (`workflow` undefined), a new workflow (null), or one workflow's
 *  editor (its agent id). Everything goes through the same agent routes the agent pages use, so a workflow made here is
 *  an agent there too. In demo mode the client answers from the sample world, so the samples show here and an edit stays
 *  in this page. `capabilities`: the server's GET /v2/capabilities answer, which the editor's node form offers choices from;
 *  `nodePanel`: the editor's side slot (WorkflowEditPage). */
export function WorkflowsSection({ v2, go, workflow, upload, limits, capabilities, nodePanel }: { v2: Client; go: (hash: string) => void; workflow?: string | null; upload?: Upload; limits?: UploadLimits; capabilities?: NodeFormOptions["capabilities"]; nodePanel?: (ctx: NodePanelContext) => ReactNode }) {
  if (workflow === undefined) return <WorkflowsList v2={v2} go={go} />;
  if (workflow === null) return <NewWorkflow v2={v2} go={go} />;
  return <WorkflowEditPage key={workflow} v2={v2} agentId={workflow} go={go} upload={upload} limits={limits} capabilities={capabilities} nodePanel={nodePanel} />;
}

/** The server's workflow agents, every page of them: each with its name, what it does, its runs (the list's own counts)
 *  and Open. With none, a line and New workflow. */
function WorkflowsList({ v2, go }: { v2: Client; go: (hash: string) => void }) {
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let live = true;
    setError(null);
    allPages((cursor) => v2.listAgents({ cursor }), (p) => p.agents)
      .then((all) => { if (live) setAgents(all.filter(isWorkflow)); }, (e) => { if (live) setError(messageOf(e)); });
    return () => { live = false; };
  }, [v2, tries]);
  const newWorkflow = (size: "sm" | "lg") => <Button size={size} variant="primary" onClick={() => go(workflowsHash(null))}><Plus aria-hidden />New workflow</Button>;
  return (
    <section className={pageClass}>
      <header className={cn(pageToolbarClass, "flex-wrap justify-between gap-3 px-5")}>
        <h1 className={pageTitleClass}><Workflow className="size-4" aria-hidden />Workflows</h1>
        {/* An empty list offers its own, larger New workflow under its line. */}
        {agents?.length !== 0 && newWorkflow("sm")}
      </header>
      <div data-page-body className={cn(pageBodyClass, "space-y-4 p-5 md:p-6")}>
        {error && <Banner tone="error" role="alert" actions={<Button size="xs" onClick={() => setTries((n) => n + 1)}>Try again</Button>}>The workflows could not be read: <span className="font-mono">{error}</span></Banner>}
        {!agents && !error && <ListSkeleton label="Loading the workflows" rows={4} />}
        {agents && agents.length === 0 && (
          <div className="border px-4 py-16 text-center">
            <p className="font-mono text-body text-muted-foreground">No workflows yet.</p>
            <p className="mx-auto mt-2 max-w-prose text-lead text-muted-foreground">A workflow is an agent made of steps: a graph of agent, call and decision nodes, edited as JSON beside its graph.</p>
            <div className="mt-6 flex justify-center">{newWorkflow("lg")}</div>
          </div>
        )}
        {agents && agents.length > 0 && <>
          <p className="font-mono text-small text-muted-foreground">{agents.length} {agents.length === 1 ? "workflow" : "workflows"}</p>
          <ul className="divide-y border" aria-label="Workflows">
            {agents.map((a) => (
              <li key={a.agent_id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
                <div className="min-w-0 flex-[1_1_20rem]">
                  <a href={workflowsHash(a.agent_id)} onClick={(e) => { e.preventDefault(); go(workflowsHash(a.agent_id)); }}
                    className="font-mono text-body font-semibold hover:underline">{a.definition.name}</a>
                  <p className="mt-1 text-small text-muted-foreground">{a.definition.description || workflowShape(a.definition.workflow)}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Chip>{a.revisions} {a.revisions === 1 ? "revision" : "revisions"}</Chip>
                  <Chip>{a.runs.count} {a.runs.count === 1 ? "run" : "runs"}</Chip>
                  {a.runs.live > 0 && <Chip tone="active">{a.runs.live} live</Chip>}
                  <Button size="sm" aria-label={`Open ${a.definition.name}`} onClick={() => go(workflowsHash(a.agent_id))}>Open</Button>
                </div>
              </li>
            ))}
          </ul>
        </>}
      </div>
    </section>
  );
}

type From = "blank" | "paste";
type Issue = { path: string; message: string };

/** A new workflow agent: its name and description, and the workflow it starts as. Blank is the general starter, one
 *  agent step; Paste takes a workflow's JSON, refused here when it does not parse and when the server's check
 *  (POST /v2/workflows/validate) finds issues in it. Create sends the body the agent editor's Create sends for a workflow
 *  (createBody), and opens the new workflow's editor. A server without workflow templates offers none here. */
function NewWorkflow({ v2, go }: { v2: Client; go: (hash: string) => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [from, setFrom] = useState<From>("blank");
  const [pasted, setPasted] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const shown = useRef(true);
  useEffect(() => { shown.current = true; return () => { shown.current = false; }; }, []);
  // Words typed here are unsaved until the workflow is created: a move away asks first, as the agent builder's does.
  // While a create is on its way nothing holds, so the move to the new workflow's editor goes.
  const guard = useUnsavedChangesGuard(!busy && !!(name.trim() || description.trim() || pasted.trim()));
  const read = pastedWorkflow(pasted);
  // What is wrong with the pasted text, said under it once there is text to read.
  const pasteError = from === "paste" && pasted.trim() && !read.ok ? read.message : undefined;
  const create = async () => {
    if (busy) return;
    setProblem(null); setIssues([]);
    if (!name.trim()) { setProblem("Give the workflow a name to create it."); return; }
    let workflow: Record<string, unknown>;
    if (from === "paste") {
      if (!read.ok) { setProblem(read.message); return; }
      workflow = read.workflow;
    } else workflow = blankWorkflow(name);
    setBusy(true);
    try {
      if (from === "paste") {
        // The server's check first: a workflow it refuses is not made into an agent. A server without the route (404,
        // 405) checks it again at the create.
        const check = await v2.validateWorkflow({ workflow }).catch((e: unknown) => {
          if (e instanceof ClientError && (e.status === 404 || e.status === 405)) return null;
          throw e;
        });
        if (check && (!check.ok || check.issues.length)) {
          if (shown.current) { setIssues(check.issues.map((i) => ({ path: i.path, message: i.message }))); setProblem("The server's check refuses this workflow. Fix it, then create it."); }
          return;
        }
      }
      const made = await v2.createAgent(createBody({ name: name.trim(), description, instructions: "", harness: WORKFLOW, tools: [], workflow }));
      if (shown.current) go(workflowsHash(made.agent_id));
    } catch (e) {
      if (!shown.current) return;
      setProblem(messageOf(e));
      // A 422 names its fields: each one in the workflow at its path.
      if (e instanceof ClientError && e.fields?.length) setIssues(e.fields.filter((f) => f.message !== e.message).map((f) => ({ path: f.field.replace(/^definition\.workflow/, "") || f.field, message: f.message })));
    } finally {
      if (shown.current) setBusy(false);
    }
  };
  return (
    <section className={pageClass}>
      <header className={cn(pageToolbarClass, "flex-wrap gap-2 px-5")}>
        <Button size="icon" variant="ghost" aria-label="Back to workflows" title="Back to workflows" onClick={() => go(workflowsHash())}><ArrowLeft aria-hidden /></Button>
        <h1 className={pageTitleClass}><Workflow className="size-4" aria-hidden />New workflow</h1>
        <Button size="sm" variant="primary" className="ml-auto" onClick={() => void create()} disabled={busy || !name.trim() || (from === "paste" && !read.ok)} aria-busy={busy || undefined}>{busy ? "Creating…" : "Create workflow"}</Button>
      </header>
      <div data-page-body className={cn(pageBodyClass, "space-y-6 p-5 md:p-6")}>
        <div className={formColumnsClass}>
          <Field label="Name" id="workflow-name" required note="The agent's name; a blank workflow takes it too.">
            <Input value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
          </Field>
          <Field label="Description" id="workflow-description" optional>
            <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} />
          </Field>
        </div>
        <Field group="heading" label="Start from" note={from === "blank" ? "One agent step in a chain, with an input and an answer schema. Edit its nodes in the editor once it is created." : "A workflow's JSON (agentrun-dsl v2). The server checks it before the agent is created."}>
          <Segmented label="Start from" name="workflow-from" value={from} onChange={(v) => { setFrom(v); setProblem(null); setIssues([]); }}
            options={[{ value: "blank", label: "Blank" }, { value: "paste", label: "Paste JSON" }]} />
        </Field>
        {from === "paste" && (
          <Field label="Workflow JSON" id="workflow-json" error={pasteError}>
            <Textarea value={pasted} onChange={(e) => { setPasted(e.target.value); setIssues([]); setProblem(null); }} rows={16} spellCheck={false} wrap="off" className="leading-[1.6]" />
          </Field>
        )}
        {problem && (
          <div className="border border-destructive/50 bg-destructive/10 px-3 py-2 font-mono text-small text-destructive-text" role="alert">
            <p>{problem}</p>
            {issues.length > 0 && <ul className="mt-1 list-disc pl-5" aria-label="Issues">{issues.map((i, k) => <li key={`${k}:${i.path}`}>{i.path ? <span className="text-muted-foreground">{i.path} </span> : null}{i.message}</li>)}</ul>}
          </div>
        )}
      </div>
      <ConfirmDialog open={guard.asking} title="Leave without saving?" confirm="Leave" cancel="Stay" onConfirm={guard.leave} onCancel={guard.stay}>
        This workflow is not created yet. Leaving drops what you typed.
      </ConfirmDialog>
    </section>
  );
}
