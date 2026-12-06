import { Play } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { FilePicker, type UploadLimits, useAttachments } from "@/components/FilePicker";
import { Button, Dialog, Field, Picker, Textarea } from "@/components/ui";
import type { Agent } from "@/lib/agentForm";
import { type Client, ClientError, type FieldIssue } from "@/lib/client";
import { pathFields, placedPaths, placeholderPaths, withPaths } from "@/lib/runInputs";
import { exampleHint, exampleInput, keeper, startBody, submitStart } from "@/lib/runStart";
import { type FetchSample, fetchSample as readSample, sampleStart, type TemplateSamples } from "@/lib/templateSamples";
import { sendUpload, type Upload } from "@/lib/uploads";

type Sent = { status: number; runId?: string; problem?: { message: string; fields?: FieldIssue[] } };

/** Starts a run of the revision of a workflow agent the page shows (`agent.revision`, sent as the run's revision): its input as JSON (the workflow's example input to start from) and
 *  files for its `inputs/`, sent at once and named by the run (`file_ids`). Each sent file's path, as the run will find it
 *  (`inputs/<name>`), goes into the input's list of paths: its one field that is a list of strings, or the one the person
 *  picks when there are several, in place of the example's placeholder paths there (`inputs/...`); with none, the dialog names the paths. A started run opens on its live page; a
 *  refusal is said in the server's words, and Start run sends the same request again (its Idempotency-Key kept), so a
 *  retry never starts a second run. Mounted while open: closing it deletes the files no run named. `samples`: the
 *  template's samples (the agent's template, as served now); picking one sets the input to its input and attaches its
 *  files in place of any attached, each path going back into the input as its file is sent. */
export function WorkflowRunDialog({ agent, v2, go, onClose, upload = sendUpload, limits, samples, fetchSample = readSample }: { agent: Agent; v2: Client; go: (hash: string) => void; onClose: () => void; upload?: Upload; limits?: UploadLimits; samples?: TemplateSamples; fetchSample?: FetchSample }) {
  const example = useMemo(() => exampleInput(agent.definition.workflow), [agent.definition.workflow]);
  const [text, setText] = useState(example?.text ?? "{}");
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<Sent["problem"] | null>(null);
  const keys = useMemo(() => keeper(), []);
  const attachments = useAttachments({ upload, remove: v2.deleteUpload, limits, frozen: sending });
  const fields = useMemo(() => pathFields(agent.definition.workflow), [agent.definition.workflow]);
  const [field, setField] = useState(fields.length === 1 ? fields[0]! : "");
  const sentPaths = attachments.items.flatMap((x) => (x.file && !x.removing ? [x.file.path ?? x.name] : []));
  // A key that keeps every name whole (a name may hold a newline), so the paths change only when the files do.
  const pathsKey = JSON.stringify(sentPaths);
  const paths = useMemo(() => placedPaths(JSON.parse(pathsKey) as string[]), [pathsKey]);
  // The paths the input holds now, and in which field, so the next change takes them out before it puts the new ones in.
  const placed = useRef<{ field: string; paths: string[] }>({ field: "", paths: [] });
  const typed = useRef(text);
  typed.current = text;
  // The input is not a JSON object: the paths wait, and go in once it is one.
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    const was = placed.current;
    const moved = was.field && was.field !== field ? withPaths(typed.current, was.field, was.paths, []) : typed.current;
    // Once a file is sent, the example's placeholder paths in the field (inputs/...) go: the run attaches only the sent files.
    const stale = paths.length ? placeholderPaths(example?.text, field) : [];
    const next = moved === null ? null : withPaths(moved, field, [...(was.field === field ? was.paths : []), ...stale], paths);
    setWaiting(next === null && (paths.length > 0 || was.paths.length > 0));
    if (next === null) return;
    placed.current = { field, paths };
    if (next !== typed.current) setText(next);
  }, [field, paths, waiting ? text : "", example]);
  const [sample, setSample] = useState("");
  const [sampleProblem, setSampleProblem] = useState<string | null>(null);
  // A sample's files on their way here: Start waits for them, and for a sample whose files could not be read.
  const [fetching, setFetching] = useState(false);
  const picks = useRef(0);
  const pickSample = (name: string) => {
    if (sending) return;
    const s = samples?.list.find((x) => x.name === name);
    // Each pick, None included, makes any earlier pick's files arriving late go unattached.
    const pick = ++picks.current;
    setSample(name); setSampleProblem(null); setFetching(false);
    if (!s || !samples) return;
    for (const x of attachments.items) attachments.drop(x.key);
    const begun = sampleStart(s, fields);
    placed.current = { field: begun.field, paths: [] };
    setField(begun.field); setText(begun.text); setFetching(true);
    const mine = () => shown.current && pick === picks.current;
    Promise.all(s.files.map((f) => fetchSample(samples.template, f.path))).then(
      (files) => { if (mine()) { setFetching(false); attachments.add(files); } },
      (e) => { if (mine()) { setFetching(false); setSampleProblem(e instanceof Error ? e.message : String(e)); } },
    );
  };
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
  // A picked sample's files that are not attached and sent (an upload refused, a limit, a file removed): the run would
  // miss them, so Start waits until the sample is picked again, or None.
  const picked = sample && !fetching && !sampleProblem ? samples?.list.find((x) => x.name === sample) : undefined;
  const sentNames = attachments.items.flatMap((x) => (x.file && !x.removing ? [x.name] : []));
  const missing = attachments.busy ? [] : (picked?.files ?? []).map((f) => f.path.slice(f.path.lastIndexOf("/") + 1)).filter((n) => !sentNames.includes(n));
  const sampleSaid = sampleProblem ?? (missing.length ? `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not attached: pick the sample again, or None to run without ${missing.length === 1 ? "it" : "them"}.` : undefined);
  const waitingSample = fetching || !!sampleSaid;
  // More files than a run takes (a replaced sample's file whose delete failed is back): the person removes some first.
  const over = !!limits && attachments.fileIds.length > limits.max_files_per_run;
  const start = async () => {
    if (!built.ok || sending || attachments.busy || waitingSample || over) return;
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
        <Button size="sm" variant="primary" onClick={() => void start()} disabled={!built.ok || sending || attachments.busy || waitingSample || over} aria-busy={sending || undefined}
          title={attachments.busy || fetching ? "Waiting for the files to be sent" : sampleProblem ? "The sample's files could not be read: pick it again, or another" : missing.length ? "The sample's files are not all attached" : over ? `A run takes at most ${limits!.max_files_per_run} files: remove some first` : undefined}><Play aria-hidden />Start run</Button>
      </>}>
      <div className="space-y-4">
        {samples && (
          <Field label="Sample" error={sampleSaid}
            note="Its input and files, as the template serves them now: a newer version of the template than this agent's may differ.">
            <Picker label="Sample" value={sample} onChange={pickSample} placeholder="Pick a sample" small steady
              options={[{ value: "", label: "None" }, ...samples.list.map((s) => ({ value: s.name, label: s.title }))]} />
          </Field>
        )}
        <Field label="Input" id="workflow-run-input" note={example ? exampleHint(example, "start") : "The workflow names no input schema: send an object, or {}."}
          error={!built.ok && text.trim() ? built.message : undefined}>
          <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={8} spellCheck={false}
            aria-label="The workflow's input, as JSON" className="leading-[1.6]"
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void start(); } }} />
        </Field>
        <FilePicker attachments={attachments} limits={limits} />
        {attachments.items.length > 0 && fields.length > 1 && (
          <Field label="Field for the files' paths" note="The input's lists of paths: the one picked holds each attached file's path.">
            <Picker label="Field for the files' paths" value={field} onChange={setField} placeholder="Pick a field"
              options={[{ value: "", label: "None" }, ...fields.map((f) => ({ value: f, label: f }))]} small steady />
          </Field>
        )}
        {paths.length > 0 && (
          <p className="text-small text-muted-foreground" role="status">
            The run finds them at <span className="font-mono text-foreground">{paths.join(", ")}</span>
            {waiting ? ". The input is not a JSON object, so their paths are not in it yet." : field ? `: their paths are in the input's ${field}.` : fields.length ? "." : ". The workflow's input has no list of paths: name them in it where its steps read them."}
          </p>
        )}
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
