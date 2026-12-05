import { Play } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { FilePicker, type UploadLimits, useAttachments } from "@/components/FilePicker";
import { Button, Dialog, Field, Textarea } from "@/components/ui";
import type { Agent } from "@/lib/agentForm";
import { type Client, ClientError, type FieldIssue } from "@/lib/client";
import { exampleHint, exampleInput, keeper, startBody, submitStart } from "@/lib/runStart";
import { sendUpload, type Upload } from "@/lib/uploads";

type Sent = { status: number; runId?: string; problem?: { message: string; fields?: FieldIssue[] } };

/** Starts a run of the revision of a workflow agent the page shows (`agent.revision`, sent as the run's revision): its input as JSON (the workflow's example input to start from) and
 *  files for its `inputs/`, sent at once and named by the run (`file_ids`). A started run opens on its live page; a
 *  refusal is said in the server's words, and Start run sends the same request again (its Idempotency-Key kept), so a
 *  retry never starts a second run. Mounted while open: closing it deletes the files no run named. */
export function WorkflowRunDialog({ agent, v2, go, onClose, upload = sendUpload, limits }: { agent: Agent; v2: Client; go: (hash: string) => void; onClose: () => void; upload?: Upload; limits?: UploadLimits }) {
  const example = useMemo(() => exampleInput(agent.definition.workflow), [agent.definition.workflow]);
  const [text, setText] = useState(example?.text ?? "{}");
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<Sent["problem"] | null>(null);
  const keys = useMemo(() => keeper(), []);
  const attachments = useAttachments({ upload, remove: v2.deleteUpload, limits, frozen: sending });
  // The revision the page shows, so a save another tab made since never changes what this run starts.
  const built = startBody("workflow", { text, revision: agent.revision, fileIds: attachments.fileIds });
  const shown = useRef(true);
  useEffect(() => { shown.current = true; return () => { shown.current = false; }; }, []);
  const send = async (id: string, body: Parameters<Client["startRun"]>[1], key: string): Promise<Sent> => {
    try {
      const r = await v2.startRun(id, body, key);
      return { status: r.status, runId: r.run.run_id };
    } catch (e) {
      if (e instanceof ClientError) return { status: e.status, problem: { message: e.message, fields: e.fields } };
      return { status: 0, problem: { message: e instanceof Error ? e.message : String(e) } };
    }
  };
  const start = async () => {
    if (!built.ok || sending || attachments.busy) return;
    setSending(true); setProblem(null);
    const r = await submitStart(keys, agent.agent_id, built.body, send);
    // A start that answers after the dialog closed still runs, and moves nobody's page.
    if (!shown.current) return;
    setSending(false);
    // The run has its own copies of the files: they are let go of before the dialog goes, so closing never deletes them.
    if (r.runId) { attachments.clear(); onClose(); go(`#/runs/${encodeURIComponent(r.runId)}`); }
    else setProblem(r.problem ?? { message: `The server answered ${r.status}.` });
  };
  const more = (problem?.fields ?? []).filter((f) => f.message !== problem?.message);
  return (
    <Dialog open onClose={sending ? () => {} : onClose} size="lg" title={`Run ${agent.definition.name}`}
      description="Starts the saved revision of this workflow. The run opens on its own page."
      footer={<>
        <Button size="sm" onClick={onClose} disabled={sending}>Cancel</Button>
        <Button size="sm" variant="primary" onClick={() => void start()} disabled={!built.ok || sending || attachments.busy} aria-busy={sending || undefined}
          title={attachments.busy ? "Waiting for the files to be sent" : undefined}><Play aria-hidden />Start run</Button>
      </>}>
      <div className="space-y-4">
        <Field label="Input" id="workflow-run-input" note={example ? exampleHint(example, "start") : "The workflow names no input schema: send an object, or {}."}
          error={!built.ok && text.trim() ? built.message : undefined}>
          <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={8} spellCheck={false}
            aria-label="The workflow's input, as JSON" className="leading-[1.6]"
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void start(); } }} />
        </Field>
        <FilePicker attachments={attachments} limits={limits} />
        {problem && (
          <div className="border border-destructive/50 bg-destructive/10 px-3 py-2 font-mono text-small text-destructive-text" role="alert">
            <p>The run did not start: {problem.message}</p>
            {more.length > 0 && <ul className="mt-1 list-disc pl-5">{more.map((f, i) => <li key={`${i}:${f.field}`}>{f.field}: {f.message}</li>)}</ul>}
          </div>
        )}
      </div>
    </Dialog>
  );
}
