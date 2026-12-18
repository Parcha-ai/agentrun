import { useMemo } from "react";
import { AnswerFields, AnswerValue } from "@/components/AnswerFields";
import { MainArtifactView } from "@/components/ArtifactView";
import { Banner } from "@/components/ui/banner";
import { answerRecord } from "@/lib/answerJson";
import { markdown, openLinkedFile } from "@/lib/format";
import { Redactions } from "@/lib/redaction";
import type { Run, RunFile, TimelineRow } from "@/lib/v2";

/** The run's answer, as a report. An agentic run whose agent has an output schema: its result.output read with that
 *  schema (`schema`, the agent's definition.output_schema), never the answer's text: each string the schema marks
 *  `contentMediaType: "text/markdown"` a Markdown section, the rest fields; when its answer still missed the schema, why
 *  (result.output_error), then the answer as written. Any other agentic run: its final answer as Markdown (one that ends
 *  in, or is, a JSON object reads that object as fields, AnswerFields). A workflow run: its typed output as JSON (with its
 *  written reports as Markdown). Nothing is invented when there is no answer. A link in it that names one of the run's
 *  `files` opens that file (`onOpen`, the Files tab's viewer); no other relative link leaves the page. A completed run
 *  whose answer the model's output limit cut (result.cut) says so in a line under it. Its main artifact, when that is one
 *  of its files (result.artifact, serve's artifact/1), comes first: played, framed or offered by its kind (ArtifactView),
 *  with the report under it; a file the report embeds (`![title](path)`) draws inline from `fileUrl`. */
/** No files: one array, so what is read of them stays the same from one render to the next. */
const NO_FILES: RunFile[] = [];

export function RunResult(props: RunResultProps) {
  const { run, files = NO_FILES, onOpen, readFile, fileUrl } = props;
  const reads = useMemo(() => ({ files, readFile, fileUrl }), [files, readFile, fileUrl]);
  const artifact = run.status === "completed" ? run.result?.artifact : undefined;
  // One shape with or without the artifact: the run's end read adds it, and the report under it keeps what was opened in
  // it (its raw JSON) rather than being drawn anew.
  return <div className="min-w-0 space-y-8">{artifact && <MainArtifactView artifact={artifact} reads={reads} onOpen={onOpen} />}<RunReport {...props} /></div>;
}

type RunResultProps = { run: Run; rows: TimelineRow[]; files?: RunFile[]; onOpen?: (file: RunFile) => void; schema?: unknown;
  /** The run's cut read of a file (a page's text, for its frame) and a file's route (a medium's, an embed's). */
  readFile?: (file: RunFile) => Promise<string>; fileUrl?: (path: string) => string | undefined;
  /** A share's run (share/ShareView): its bundle carries no image, so its Markdown draws none (LinkedFiles `images`). */
  shared?: boolean };

/** The root's answer: a sub-agent's (a row under the call that started it) is the child's, however late it came. A run
 *  whose root wrote none has none here, whatever its helpers answered (RunDetail says so under the report). */
export function rootAnswer(run: Run, rows: TimelineRow[]): string | null {
  return run.result?.final_answer ?? rows.findLast((r) => r.kind === "final_answer" && !r.parent_tool_use_id)?.text ?? null;
}

/** The run's report: its answer as RunResult says, without its main artifact. */
function RunReport({ run, rows, files = [], onOpen, schema, shared = false, fileUrl }: RunResultProps) {
  // The main artifact's file, when it is drawn above the report (RunResult): never drawn again inside it.
  const main = run.status === "completed" ? run.result?.artifact?.main : undefined;
  const shownPath = main && main.kind !== "report" && fileUrl && !shared ? main.path : undefined;
  const answer = rootAnswer(run, rows);
  const linked = onOpen || shared ? { paths: onOpen ? files.map((f) => f.path) : [], ...(shared ? { images: false as const } : {}), ...(fileUrl && !shared ? { url: fileUrl } : {}), ...(shownPath !== undefined ? { shown: shownPath } : {}) } : undefined;
  const open = openLinkedFile((path) => { const f = files.find((x) => x.path === path); if (f) onOpen?.(f); });
  const output = run.result?.output;
  // The answer as the model wrote it, cut at its output limit: said under it, never written into it.
  const cut = run.result?.cut;
  const cutNote = cut ? <p className="text-small text-muted-foreground" data-testid="answer-cut">{cut.message}</p> : null;
  // An agentic run's output is there only when its agent has an output schema and the answer met it (serve's store-view).
  if (run.kind === "agentic" && output !== undefined && output !== null) {
    return (
      <div className="min-w-0 space-y-6" onClick={open}>
        {typeof output === "object" && !Array.isArray(output)
          ? <AnswerFields record={output as Record<string, unknown>} schema={schema} linked={linked} />
          : <AnswerValue value={output} schema={schema} linked={linked} />}
        {cutNote}
      </div>
    );
  }
  const missed = run.kind === "agentic" ? run.result?.output_error : undefined;
  const missedNote = missed ? <Banner tone="warning" title="The answer did not match the output schema">{missed}</Banner> : null;
  // A workflow run that ends in a report writer has both: the report as its answer and the output its workflow selects.
  // The output is drawn under the report, never dropped (WorkflowOutput leaves out what repeats the report).
  const workflowOutput = run.kind !== "agentic" && output !== undefined && output !== null
    ? <WorkflowOutput output={output} answer={answer} open={open} linked={linked} /> : null;
  if (answer?.trim()) {
    const ends = answerRecord(answer);
    if (!ends) return <div className="min-w-0 space-y-6">{missedNote}<article className="report max-w-none" onClick={open} dangerouslySetInnerHTML={{ __html: markdown(answer, linked) }} />{cutNote}{workflowOutput}</div>;
    return (
      <div className="min-w-0 space-y-6">
        {missedNote}
        {ends.words && <article className="report max-w-none" onClick={open} dangerouslySetInnerHTML={{ __html: markdown(ends.words, linked) }} />}
        <AnswerFields record={ends.record} />
        {cutNote}
        {workflowOutput}
      </div>
    );
  }
  if (missedNote) return <div className="min-w-0 space-y-6">{missedNote}{cutNote}</div>;
  if (run.result?.output !== undefined && run.result.output !== null) return <WorkflowOutput output={run.result.output} open={open} linked={linked} />;
  // A cut with nothing shown before it (the limit was spent before any text): the line alone says why there is no answer.
  return cutNote;
}

/** A workflow's output. It can carry written reports (a text field of several lines): each reads as Markdown under its
 *  field's name, and the rest of the output stays JSON. Under the run's report (`answer`), whatever repeats that report
 *  word for word (the whole output, or one written field) is left out; an output that held only that draws nothing. An
 *  output with no fields at all still reads as `{}`. */
function WorkflowOutput({ output, answer, open, linked }: { output: unknown; answer?: string | null; open: ReturnType<typeof openLinkedFile>; linked: Parameters<typeof markdown>[1] }) {
  const report = answer?.trim();
  if (report && typeof output === "string" && output.trim() === report) return null;
  const fields = output && typeof output === "object" && !Array.isArray(output) ? Object.entries(output as Record<string, unknown>) : null;
  const repeats = ([, v]: [string, unknown]) => !!report && typeof v === "string" && v.trim() === report;
  const kept = fields ? fields.filter((e) => !repeats(e)) : null;
  if (fields?.length && kept?.length === 0) return null;
  const written = kept ? kept.filter((e): e is [string, string] => typeof e[1] === "string" && e[1].includes("\n") && e[1].length > 80) : [];
  const rest = kept ? Object.fromEntries(kept.filter(([k]) => !written.some(([w]) => w === k))) : output;
  return (
    <div className="space-y-8" data-testid="workflow-output">
      {written.map(([k, text]) => (
        <section key={k}>
          <p className="caps mb-2 text-label text-muted-foreground">{k.replace(/_/g, " ")}</p>
          <article className="report max-w-none border bg-card p-5" onClick={open} dangerouslySetInnerHTML={{ __html: markdown(text, linked) }} />
        </section>
      ))}
      {(!written.length || Object.keys(rest as object).length > 0) && (
        <section>
          <p className="caps mb-2 text-label text-muted-foreground">{written.length ? "The rest of the output" : "Output"}</p>
          <pre className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] border bg-card p-4 font-mono text-small leading-[1.8]"><Redactions text={JSON.stringify(rest, null, 2)} /></pre>
        </section>
      )}
    </div>
  );
}
