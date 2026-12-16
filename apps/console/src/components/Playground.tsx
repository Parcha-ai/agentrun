import { nativeEffortChoices, type HarnessInfo } from "@/lib/models";
import { agentHash } from "@/components/AgentPage";
import { nativeReadinessOf } from "@/lib/native";
import { backendSdkLabel, backendSdkOf } from "@/lib/backendSdk";
import { ToolBlockers } from "@/components/ToolBlockers";
import { type MovedToRunner, RunnerOffer } from "@/components/RunnerOffer";
import { ArrowRight, Copy, Eye, EyeOff, Play } from "lucide-react";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { FieldInput, FieldIssues } from "@/components/FieldInput";
import { FilePicker, type UploadLimits, useAttachments } from "@/components/FilePicker";
import { Button } from "@/components/ui/button";
import { CodingAgentAction } from "@/components/CodingAgentAction";
import { playgroundPrompt, runAgentPrompt } from "@/lib/codingAgentPrompts";
import { Picker } from "@/components/ui/picker";
import { Input, Textarea } from "@/components/ui/field";
import type { Agent } from "@/lib/agentForm";
import { agentsByName } from "@/lib/agents";
import { ClientError, type FieldIssue } from "@/lib/client";
import { agentInputOf, clearsContentIssue, contentIssueOf, type FieldSpec, fieldIssueWords, fieldLabel, fieldOfIssue, fieldValid, runStartText, fieldValues, inputOf } from "@/lib/inputForm";
import { curlFor, exampleHint, exampleInput, keeper, type StartBody, startBody, submitStart } from "@/lib/runStart";
import { type ParameterText, paramHelp } from "@/lib/templatePackages";
import { SpendCapMinimum } from "@/lib/spendCap";
import { capWords } from "@/components/NeedsYou";
import { sendUpload, type Upload } from "@/lib/uploads";
import { cn } from "@/lib/utils";

/** No agents, one array for every render: the selection's effect follows the list by identity. */
const NO_AGENTS: Agent[] = [];
const NOTES = { "input.content": "Required. The run's first message.", file_ids: "Empty names none.", revision: "Empty runs the current revision.", effort: "How hard the model thinks. Empty uses the agent's own.", max_cost_usd: "This run's spend cap in dollars. Empty uses the agent's default cap, or none if it has none.", repo: "The GitHub repository the run reaches, owner/name. It must be one the agent is bound to; empty takes the agent’s one repository." } as const;

export type StartResult = { status: number; ms: number; body: unknown; runId?: string };

/** A start that did not succeed, as the response pane shows it: the server's typed error whole (its `details`
 *  included) with the fields a 422 names, or a network failure. */
export const startFailure = (e: unknown, ms: number): StartResult =>
  e instanceof ClientError ? { status: e.status, ms, body: { error: { ...e.toApiError(), ...(e.fields ? { fields: e.fields } : {}) } } } : { status: 0, ms, body: { error: { code: "network", message: String(e) } } };
export type PlaygroundProps = {
  /** The agents to start a run on; undefined while the page reads them (or could not): the row with `lead` and `notice`
   *  only. The Playground draws `lead` in the same place throughout, so the page's field there is one element, kept (an
   *  open list on it stays open) when the read lands. */
  agents?: Agent[];
  revisions?: { revision: string; version: number; current: boolean; note: string | null; definition?: Record<string, unknown> }[];
  efforts: string[];
  effortHarnesses?: readonly HarnessInfo[];
  origin: string;
  agentId?: string;
  /** What goes first on the request row (the page's operation picker), so the agent sits beside it on one row. */
  lead?: ReactNode;
  /** A notice under that row (no model to run on yet). */
  notice?: ReactNode;
  onAgent?: (id: string) => void;
  /** The revision picked for the run ("" for the current one) and its definition, undefined when the page does not hold
   *  it: told on every change, and on the first render. */
  onRevision?: (revision: string, definition: Record<string, unknown> | undefined) => void;
  /** Sends the request; resolves with what the server answered. */
  onSend?: (agentId: string, body: StartBody, key: string) => Promise<StartResult>;
  onOpenRun?: (runId: string) => void;
  result?: StartResult | null;
  /** The run the request started, followed live as the run page follows it (its rows, its answer, a follow-up). */
  live?: (runId: string) => React.ReactNode;
  /** The server's upload limits (capabilities' `limits`); `upload` sends a picked file, `removeUpload` deletes one the
   *  person removed. */
  limits?: UploadLimits;
  upload?: Upload;
  removeUpload?: (fileId: string) => Promise<unknown>;
  /** Moves the agent to the runner (RunnerOffer), offered under a run refused in a box while Claude Code's login on this
   *  machine, which runs agents on the runner only, is on; answers what it did. */
  onMoveToRunner?: (agentId: string) => Promise<MovedToRunner>;
};

/** The hosted console's API playground for starting a run: the request on the left (a form, or its JSON), the same
 *  request as code on the right, and the server's answer, with a way into the run it started. */
export function Playground({ lead, notice, agents: given, revisions = [], efforts, effortHarnesses, origin, agentId: initialAgent, onAgent, onRevision, onSend, onOpenRun, result: initialResult = null, live, limits, upload = sendUpload, removeUpload, onMoveToRunner }: PlaygroundProps) {
  const agents = given ?? NO_AGENTS;
  const [agentId, setAgentId] = useState(initialAgent ?? agents[0]?.agent_id ?? "");
  // The selection follows the list and the page's choice: an agent that left the list (archived) is not kept. Another
  // agent runs its current revision: a revision picked for the last one is not its.
  useEffect(() => {
    if (initialAgent && initialAgent !== agentId && agents.some((a) => a.agent_id === initialAgent)) { setAgentId(initialAgent); setRevision(""); }
    else if (!agents.some((a) => a.agent_id === agentId)) { setAgentId(agents[0]?.agent_id ?? ""); setRevision(""); }
  }, [agents, initialAgent]); // eslint-disable-line react-hooks/exhaustive-deps
  const agent = agents.find((a) => a.agent_id === agentId);
  const native = nativeReadinessOf(agent);
  const sdk = backendSdkOf(agent?.definition);
  const kind = agent?.kind ?? "agentic";
  const [text, setText] = useState("");
  const [revision, setRevision] = useState("");
  // An agentic agent's input_schema: its typed fields under the message, or, for one the fields can't show, the whole
  // input as JSON in the box, as a workflow's is. The schema is the picked revision's (the server checks the input
  // against the revision it runs), else the current one's. The fields start again for another agent, or a changed
  // schema.
  const picked = revision ? revisions.find((r) => r.revision === revision)?.definition : undefined;
  // The page says what the run will need (its "No model" bar) by the revision the run will use.
  useEffect(() => { onRevision?.(revision, picked); }, [revision, picked]); // eslint-disable-line react-hooks/exhaustive-deps
  // The default cap an empty max_cost_usd box leaves in force (as the run bar says it): the picked revision's, since the
  // server runs with the cap of the revision it runs, else the current one's. A number is that cap and null is none;
  // undefined is a picked revision whose definition the page does not hold, so the box names no amount.
  const runDefinition = revision ? picked : agent?.definition;
  const defaultCap = !runDefinition ? undefined : typeof runDefinition.max_cost_usd === "number" && runDefinition.max_cost_usd > 0 ? runDefinition.max_cost_usd : null;
  const whoseCap = revision ? "that revision's" : "the agent's";
  const capNote = defaultCap === undefined ? `This run's spend cap in dollars. Empty uses ${whoseCap} default cap, or none if it has none.`
    : defaultCap === null ? "This run's spend cap in dollars. Empty runs it with no cap."
    : `This run's spend cap in dollars. Empty uses ${whoseCap} default cap, ${capWords(defaultCap)}.`;
  const schemaKey = kind === "agentic" ? JSON.stringify((picked ?? agent?.definition)?.input_schema ?? null) : "null";
  const shape = useMemo(() => (kind === "agentic" ? agentInputOf(JSON.parse(schemaKey)) : null), [kind, schemaKey]);
  const form = shape?.kind === "fields" ? shape.form : null;
  const json = kind === "workflow" || shape?.kind === "json";
  const [values, setValues] = useState<ParameterText>({});
  useEffect(() => { setValues(form ? runStartText(form) : {}); }, [agentId, schemaKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const example = kind === "workflow" ? exampleInput(agent?.definition.workflow) : shape?.kind === "json" ? shape.example : null;
  // A workflow agent opens with its example input (its schema's, else its fields empty), replaced on a switch of agent
  // unless it was edited.
  const prefilled = useRef("");
  useEffect(() => {
    if (text.trim() && text !== prefilled.current) return;
    const next = example?.text ?? "";
    prefilled.current = next;
    setText(next);
  }, [agentId, example?.text]); // eslint-disable-line react-hooks/exhaustive-deps
  // A workflow can use several models, so no single harness limits its run's effort.
  const workflow = picked ? !!picked.workflow : kind === "workflow";
  const effortChoices = workflow ? efforts : nativeEffortChoices(effortHarnesses,
    !runDefinition ? null : typeof runDefinition.harness === "string" ? runDefinition.harness : undefined,
    typeof runDefinition?.model === "string" ? runDefinition.model : undefined, efforts);
  const [pickedEffort, setEffort] = useState("");
  const effort = effortChoices.includes(pickedEffort) ? pickedEffort : "";
  const [cap, setCap] = useState("");
  const [repo, setRepo] = useState("");
  const [view, setView] = useState<"form" | "json">("form");
  const [pane, setPane] = useState<"code" | "response">(initialResult ? "response" : "code");
  const [lang, setLang] = useState<"curl" | "fetch">("curl");
  // The code and response panel folds to one bar, so the form gets the room while a person fills it in: its own button
  // hides it and shows it again, and an answer opens it. It starts open where the two panels stand side by side (a wide,
  // tall window, the grid's own condition below), and folded where they would stack, a phone: there the form comes
  // first. A short viewport (a phone in landscape) has room for one panel only: open, the code takes the form's place.
  const [showCode, setShowCode] = useState(() => !(typeof window !== "undefined" && typeof window.matchMedia === "function") || window.matchMedia("(min-width: 1024px) and (min-height: 501px)").matches);
  const codePanel = useId();
  const [result, setResult] = useState<StartResult | null>(initialResult);
  // The agent and revision of the request `result` answered (a result given at the start is the first agent's), and the
  // answer's number, one per answer. Its refusal, and the move it offers, are that agent's: said only while that agent is
  // picked, and the move made on it. Each answer gets an offer of its own, by its number.
  const [asked, setAsked] = useState<{ agentId: string; revision: string; answer: number } | null>(initialResult ? { agentId, revision: "", answer: 0 } : null);
  const answers = useRef(0);
  const pickedNow = useRef(agentId);
  pickedNow.current = agentId;
  // The move to the runner, on the refused agent. A revision picked for it is the boxed one the request was refused on
  // (or one older still): while that agent is picked, the pick becomes the revision the agent runs after the move, so
  // the next request is not refused for the box again. None picked runs the current revision, which the move made.
  const moveToRunner = onMoveToRunner && (async (moved: string) => {
    const done = await onMoveToRunner(moved);
    if (pickedNow.current === moved) setRevision((now) => (now ? done.revision : now));
    return done;
  });
  // A refusal's issue at one of the typed fields (input.<key>, or an item's input.<key>.<i>) is said at that field.
  const fieldKeys = new Set(form?.fields.map(([k]) => k) ?? []);
  const atField = (path: string) => { const k = fieldOfIssue(path); return k !== null && fieldKeys.has(k) ? k : null; };
  // A refused start, said plainly above its answer: the server's reason, and the box it names when it lacks one.
  const refusal = useMemo(() => {
    if (!asked || asked.agentId !== agentId) return undefined;
    const error = (result && result.status >= 400 ? (result.body as { error?: { code?: unknown; message?: unknown; fields?: unknown; details?: { box?: unknown } & Record<string, unknown> } } | null)?.error : undefined);
    if (!error || typeof error.message !== "string") return undefined;
    const issues = Array.isArray(error.fields) ? error.fields.filter((f): f is FieldIssue => !!f && typeof f.field === "string" && typeof f.message === "string") : [];
    // A 422 names its fields: each one whose message says more than the refusal's is listed under it, as the Run bar does;
    // one at a typed field is said there instead.
    const more = issues.filter((f) => f.message !== error.message && atField(f.field) === null && !(form && f.field === "input.content"));
    return { asked, message: error.message, more, issues, box: typeof error.details?.box === "string" ? error.details.box : undefined, details: error.code === "agent_not_runnable" ? error.details : undefined };
  }, [result, asked, agentId, schemaKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // The fields edited to a value the server takes since the last answer: their issues go.
  const [fixed, setFixed] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => { setFixed(new Set()); }, [result]);
  const setField = (key: string, f: FieldSpec, value: string) => {
    setValues((was) => ({ ...was, [key]: value }));
    // The message's issue goes where this value stands in for the message (clearsContentIssue), as the Run bar's does.
    setFixed((was) => { const n = new Set(was); if (fieldValid(f, value)) n.add(key); else n.delete(key); if (form && clearsContentIssue(form, f, value)) n.add("input.content"); return n; });
  };
  const typeText = (value: string) => {
    setText(value);
    if (value.trim()) setFixed((was) => new Set(was).add("input.content"));
  };
  const issuesAt = (key: string) => (fixed.has(key) ? [] : (refusal?.issues ?? []).filter((i) => atField(i.field) === key));
  // With typed fields the message may be optional: the server's issue at it (an input giving neither the message nor a
  // field) is said at the message, until the message or a field is filled.
  const contentIssue = fixed.has("input.content") ? undefined : contentIssueOf(form, refusal?.issues)?.message;
  const [sending, setSending] = useState(false);
  const keys = useMemo(() => keeper(), []);
  // Files picked here are sent at once; the request names each once the server has it, and waits for the rest.
  const attachments = useAttachments({ upload, remove: removeUpload, limits, frozen: sending });
  const built = startBody(kind, { text, revision, effort, maxCostUsd: cap, fileIds: attachments.fileIds, repo,
    ...(form ? { typed: { fields: fieldValues(form, values), contentRequired: form.contentRequired } } : {}), ...(shape?.kind === "json" ? { json: true } : {}) });
  // A request the form can't send yet still shows as typed so far: the code pane and the JSON view carry the typed input.
  const body: StartBody = built.ok ? built.body : { input: json ? text : form ? inputOf(form, text, values) : { content: text }, ...(attachments.fileIds.length ? { file_ids: attachments.fileIds } : {}) };
  const key = agentId ? keys.keyFor(agentId, body) : "";
  const code = lang === "curl" ? curlFor(origin, agentId, body, key)
    : `const res = await fetch(${JSON.stringify(`${origin}/v2/agents/${agentId || "{agent_id}"}/runs`)}, {\n  method: "POST",\n  headers: {\n    Authorization: \`Bearer \${process.env.AGENTRUN_API_KEY}\`,\n    "Content-Type": "application/json",\n    "Idempotency-Key": ${JSON.stringify(key)},\n  },\n  body: JSON.stringify(${JSON.stringify(body, null, 2).replace(/\n/g, "\n  ")}),\n});\nconsole.log(res.status, await res.json());`;
  const nativeBlocked = !!native && (!native.connected || native.state !== "ready" || !native.capabilities.launch || !!cap.trim() || !!effort || !!repo.trim() || attachments.fileIds.length > 0 || attachments.busy);
  const send = async () => {
    if (sdk || nativeBlocked || !built.ok || !onSend || attachments.busy) return;
    setSending(true);
    const request = { agentId, revision };
    const r = await submitStart(keys, agentId, built.body, onSend);
    setSending(false); setResult(r); setAsked({ ...request, answer: ++answers.current }); setPane("response"); setShowCode(true);
    // The run has its own copies: the next request starts with none picked.
    if (r.status >= 200 && r.status < 300) attachments.clear();
  };
  const placeholder = !json ? `The run's ${form ? "message" : "first message"}, e.g. Summarize the standup: we ship Friday.` : kind === "workflow" ? '{ "subject": "...", "body": "..." }' : "The agent's input, as JSON";
  // No agents, or none read yet: the same outer element and row as below, so `lead` keeps its place, and its element,
  // when the list lands (the wrapper lays out as nothing, display: contents, as a fragment did; the agent field's place
  // in the row is held empty).
  if (!agents.length) return (
    <div className="contents">
      {(lead || !given) && <div className="flex shrink-0 flex-wrap items-center gap-3 border-b px-5 py-3 md:px-6">{lead}{null}{!given && <span className="min-w-0 break-all font-mono text-small">{!lead && <><span className="text-primary-text">POST</span> </>}<span className="text-muted-foreground">/v2/agents/{"{agent_id}"}/runs</span></span>}</div>}
      {notice}
      {given && <section aria-label="Request" className="space-y-4 p-5 md:p-8"><h2 className="text-lg font-semibold">Start a run</h2><p className="text-body text-muted-foreground">Connect an existing native agent or create an agent before starting a run.</p><a href="#/agents/connect" className="block text-body underline underline-offset-2">Connect agent</a><a href="#/agents/new" className="block text-body underline underline-offset-2">Create an agent</a><a href="#/templates" className="block text-body underline underline-offset-2">Browse templates</a><dl className="space-y-2">{Object.entries(NOTES).map(([name, note]) => <div key={name}><dt className="font-mono text-body">{name}</dt><dd className="text-small text-muted-foreground">{note}</dd></div>)}</dl><code className="text-small">/v2/agents/{"{agent_id}"}/runs</code></section>}
    </div>
  );
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <div aria-label="Playground agent" className="flex shrink-0 flex-wrap items-center gap-3 border-b px-5 py-3 md:px-6">
        {lead}
        <div className="flex min-w-0 items-center gap-2 text-small">
          <label htmlFor="playground-agent" className="caps text-muted-foreground">Agent</label>
          {/* As wide as its longest agent's name (steady), so a name is shown whole where the row has the room; on a phone
              it is held to part of the window and cuts the name with an ellipsis. */}
          <Picker id="playground-agent" label="Agent" steady value={agentId} onChange={(id) => { setAgentId(id); setRevision(""); onAgent?.(id); }}
            options={agentsByName(agents).map((a) => ({ value: a.agent_id, label: a.definition.name }))} className="max-w-[60vw]" />
        </div>
        {sdk ? <span className="font-mono text-small">{backendSdkLabel(sdk)} · Your backend</span> : <span className="min-w-0 break-all font-mono text-small">{!lead && <><span className="text-primary-text">POST</span> </>}<span className="text-muted-foreground">/v2/agents/{agentId || "{agent_id}"}/runs</span></span>}
      </div>
      {notice}
      {/* Two columns only when the window is wide AND tall enough: a short one folds to one panel (short:), full width.
          With the code panel folded, one column at any size. Where the two stood side by side, the button that shows
          the panel again floats where the one that hid it was, at the top right, over the Request header's free end;
          so does it in a short window, which has no row to spare; where they stacked (a phone held upright), it is a bar
          under the form, where the panel's own header was. */}
      {sdk ? <section className="space-y-4 p-5 md:p-8">
        <h2 className="text-lg font-semibold">Run through your backend</h2>
        <p className="text-body text-muted-foreground">This agent keeps its existing SDK, tools and job entrypoint. Your coding agent can run it there; AgentRun records its progress and learning.</p>
        <CodingAgentAction variant="primary" label="Run agent" prompt={runAgentPrompt(origin, agentId, sdk)} />
      </section> : <div className={cn("relative grid min-h-0 flex-1 grid-cols-1", showCode ? "lg:[@media(min-height:501px)]:grid-cols-2" : "grid-rows-[minmax(0,1fr)_auto]")}>
        <section aria-label="Request" className={cn("flex min-h-0 flex-col border-b", showCode ? "lg:border-b-0 lg:border-r short:hidden" : "lg:[@media(min-height:501px)]:border-b-0 short:border-b-0")}>
          <header className={cn(BAR, "justify-between border-b", !showCode && "lg:[@media(min-height:501px)]:pr-80 short:pr-72")}>
            <span className="text-lead font-semibold">Request</span>
            <span role="group" aria-label="Request as" className="flex gap-4 text-small">{(["form", "json"] as const).map((v) => <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)} className={cn("min-h-6 border-b pb-1 capitalize", view === v ? "border-primary" : "border-transparent text-muted-foreground")}>{v === "json" ? "JSON" : "Form"}</button>)}</span>
          </header>
          <div className="min-h-0 flex-1 space-y-6 overflow-auto px-5 py-6 md:px-6">
            {native && <div className="space-y-2 border p-4 text-small" role="status"><p>Native execution on {native.machine_id}: {native.project}. It reuses your native model, profile and sign-in. Native spend caps are unavailable. Use files already in the source project; uploaded attachments and effort overrides are unsupported.</p>{nativeBlocked && <p className="text-warning-text">{repo.trim() ? "This request selects a repository. Native execution uses its source project." : cap.trim() ? "This request has a spend cap. Native execution cannot enforce it." : effort || attachments.fileIds.length ? "This request has managed effort or attachments. Native execution uses its source configuration and project files." : "Verify a connected native launch before sending a run."}</p>}{!!repo.trim() && <Button size="sm" onClick={() => setRepo("")}>Use native source repository</Button>}{!!effort && <Button size="sm" onClick={() => setEffort("")}>Use native configured effort</Button>}{attachments.fileIds.length > 0 && <Button size="sm" onClick={() => attachments.clear()}>Remove uploaded attachments</Button>}{!!cap.trim() && <Button size="sm" onClick={() => setCap("")}>Remove cap for native execution</Button>}<a href={agentHash(agentId)} className="underline underline-offset-2">Open native connection</a></div>}

            <div><h2 className="text-xl font-semibold">Start a run</h2><p className="mt-1 text-body text-muted-foreground">{agent ? `${agent.definition.name}: ${kind === "agentic" ? "an" : "a"} ${kind} agent.` : "Pick an agent."} The server answers 202 with the run; follow it on its page.</p></div>
            {view === "json" ? (
              <>
                <pre className="overflow-auto border bg-card p-4 font-mono text-small leading-[1.7]">{JSON.stringify(body, null, 2)}</pre>
                {/* The files the request's file_ids come from, and how far they are sent, in this view too. */}
                {!native && <Label name="file_ids" note={NOTES.file_ids}>
                  <FilePicker attachments={attachments} limits={limits} />
                </Label>}
              </>
            ) : (
              <>
                <Label htmlFor="playground-input" name={json ? "input" : "input.content"} required={!form || form.contentRequired} optional={!!form && !form.contentRequired} error={!built.ok && built.field === "input" && text ? built.message : contentIssue}>
                  <Textarea id="playground-input" value={text} onChange={(e) => typeText(e.target.value)} aria-invalid={contentIssue ? true : undefined} rows={json ? 7 : 4} placeholder={placeholder} className={field} />
                  {example && (
                    <p className="mt-1 font-mono text-label text-muted-foreground">
                      {exampleHint(example, "start", kind === "workflow" ? "workflow" : "agent")}
                      {example.fields.length > 0 && <> Fields: {example.fields.map((f, k) => <span key={f.name} title={f.note}>{k ? ", " : ""}<span className="text-foreground">{f.name}</span></span>)}.</>}
                    </p>
                  )}
                </Label>
                {form?.fields.map(([key, f]) => (
                  <div key={key} data-field={`input.${key}`}>
                    <FieldInput field={f} label={fieldLabel(key, f)} help={paramHelp(f)} value={values[key] ?? ""} onChange={(v) => setField(key, f, v)} />
                    <FieldIssues issues={issuesAt(key)} words={(i) => fieldIssueWords(i, key, f)} />
                  </div>
                ))}
                {!native && <Label name="file_ids" note={NOTES.file_ids}>
                  <FilePicker attachments={attachments} limits={limits} />
                </Label>}
                <Label name="revision" note="Empty runs the current revision.">
                  <Picker label="Revision" value={revision} onChange={setRevision} className="w-full"
                    options={[{ value: "", label: "The current revision" }, ...revisions.map((r) => ({ value: r.revision, label: `rev ${r.version}${r.current ? " (current)" : ""}${r.note ? `: ${r.note}` : ""}` }))]} />
                </Label>
                {!native && <Label name="effort" note={NOTES.effort}>
                  <Picker label="Effort" value={effort} onChange={setEffort} className="w-full"
                    options={["", ...effortChoices].map((value) => ({ value, label: value || "Agent default" }))} />
                </Label>}
                {kind === "agentic" && !native && <Label htmlFor="playground-repo" name="repo" note={NOTES.repo} error={!built.ok && built.field === "repo" ? built.message : undefined}>
                  <Input id="playground-repo" value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="owner/name" />
                </Label>}
                {kind === "agentic" && !native && (
                  <Label htmlFor="playground-cap" name="max_cost_usd" note={capNote} error={!built.ok && built.field === "max_cost_usd" ? built.message : undefined}>
                    <Input id="playground-cap" value={cap} onChange={(e) => setCap(e.target.value)} inputMode="decimal" placeholder={typeof defaultCap === "number" ? capWords(defaultCap) : "e.g. 0.50"} className={field} />
                    <p className="mt-1.5 text-small text-muted-foreground"><SpendCapMinimum /></p>
                  </Label>
                )}
              </>
            )}
          </div>
          <footer className={cn(FOOT, "shrink-0 flex-wrap justify-between gap-3")}>
            <span title="Sends a real request to this server." className="line-clamp-2 min-w-0 flex-1 basis-24 text-small text-muted-foreground">Sends a real request to this server.</span>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <CodingAgentAction size="lg" label="Use your agent" prompt={playgroundPrompt(origin, agentId, body)} disabled={nativeBlocked || !built.ok || !agentId || attachments.busy} />
              <Button variant="primary" size="lg" onClick={send} disabled={nativeBlocked || !built.ok || !onSend || sending || !agentId || attachments.busy} title={attachments.busy ? "Waiting for the files to be sent" : undefined}><Play aria-hidden /> {sending ? "Sending" : "Send request"}</Button>
            </div>
          </footer>
        </section>
        <section aria-label="Code and response" className={cn("flex min-h-0 flex-col", !showCode && "lg:[@media(min-height:501px)]:absolute lg:[@media(min-height:501px)]:right-6 lg:[@media(min-height:501px)]:top-3 short:absolute short:right-5 short:top-3")}>
          <header className={cn("flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-5 md:px-6", showCode ? cn(BAR, "border-b") : "py-2 lg:[@media(min-height:501px)]:p-0 short:p-0")}>
            <span role="group" aria-label="Show" className={cn("flex gap-4 text-body", !showCode && "hidden")}>
              <button type="button" aria-pressed={pane === "code"} onClick={() => setPane("code")} className={cn("border-b pb-1", pane === "code" ? "border-primary" : "border-transparent text-muted-foreground")}>Code</button>
              <button type="button" aria-pressed={pane === "response"} onClick={() => setPane("response")} disabled={!result} className={cn("border-b pb-1 disabled:opacity-45", pane === "response" ? "border-primary" : "border-transparent text-muted-foreground")}>Response{result && <span className={cn("ml-2 font-mono max-sm:hidden", result.status < 300 ? "text-success-text" : "text-destructive-text")}>{result.status}</span>}</button>
            </span>
            <span className="ml-auto flex items-center gap-2">
              <Button type="button" size="sm" className="max-sm:px-2" aria-expanded={showCode} aria-controls={codePanel} onClick={() => setShowCode((s) => !s)}>
                {showCode ? <EyeOff aria-hidden /> : <Eye aria-hidden />} {showCode ? "Hide code and response" : "Show code and response"}
              </Button>
            </span>
          </header>
          {/* Folded, the panel stays in the page, hidden: a run followed here keeps its place. */}
          <div id={codePanel} className={cn("flex min-h-0 flex-1 flex-col", !showCode && "hidden")}>
          {pane === "code" ? (
            <>
              <div className="flex items-center justify-between gap-3 border-b px-5 md:px-6">
              <div role="group" aria-label="Code in" className="flex gap-5 text-small">{(["curl", "fetch"] as const).map((l) => <button key={l} type="button" aria-pressed={lang === l} onClick={() => setLang(l)} className={cn("-mb-px border-b-2 py-2.5", lang === l ? "border-primary" : "border-transparent text-muted-foreground")}>{l === "curl" ? "cURL" : "JavaScript"}</button>)}</div>
                <Button size="icon" variant="outline" aria-label="Copy code" onClick={() => void navigator.clipboard?.writeText(code)}><Copy aria-hidden /></Button>
              </div>
              <pre tabIndex={0} aria-label="The request as code" className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words px-5 py-5 font-mono text-small leading-[1.8] md:px-6">{code}</pre>
              <footer className={cn(FOOT, "text-small text-muted-foreground")}>The same request from your code: set AGENTRUN_API_KEY in your environment. Create a key under <a className="underline" href="#/settings/api-keys">Settings → AgentRun API keys</a>.</footer>
            </>
          ) : result && (
            <>
              <p className="border-b px-5 py-2.5 font-mono text-small md:px-6"><span className={result.status < 300 ? "text-success-text" : "text-destructive-text"}>{result.status}</span> <span className="text-muted-foreground">{result.ms} ms</span></p>
              {refusal && (
                <p className="border-b px-5 py-2.5 font-mono text-small text-destructive-text md:px-6" role="alert">
                  The run did not start: {refusal.message}{refusal.box ? <span className="text-muted-foreground"> (box: {refusal.box})</span> : null}
                  <ToolBlockers agentId={agentId} details={refusal.details} />
                  {/* A fresh offer for each answer: one taken before is not shown as taken for the next. */}
                  <RunnerOffer key={`${refusal.asked.agentId}:${refusal.asked.answer}`} details={refusal.details} onMove={moveToRunner && (() => moveToRunner(refusal.asked.agentId))} />
                  {refusal.more.length > 0 && <span className="mt-1 block">{refusal.more.map((f) => <span key={`${f.field}:${f.message}`} className="block">{f.field}: {f.message}</span>)}</span>}
                </p>
              )}
              {result.runId && live ? (
                // The server answered 202: the run itself, followed until it ends, with the raw answer one click away.
                <>
                  <div className="min-h-0 flex-1 overflow-hidden border-b short:overflow-auto">{live(result.runId)}</div>
                  <details className="px-5 py-2.5 md:px-6"><summary className="caps cursor-pointer text-label text-muted-foreground">Response body</summary>
                    <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words py-3 font-mono text-small leading-[1.8]">{JSON.stringify(result.body, null, 2)}</pre></details>
                </>
              ) : <pre tabIndex={0} aria-label="Response body" className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words px-5 py-5 font-mono text-small leading-[1.8] md:px-6">{JSON.stringify(result.body, null, 2)}</pre>}
              {result.runId && <button type="button" onClick={() => onOpenRun?.(result.runId!)} className={cn(FOOT, "caps justify-between text-small text-primary-text hover:bg-accent")}>Open this run <ArrowRight className="size-4" aria-hidden /></button>}
            </>
          )}
          </div>
        </section>
      </div>}
    </div>
  );
}

/* Side by side, the request and the code/response panes rule their header and footer lines at the same heights: each bar
 *  is its tallest control (a small button in the header, a large one in the footer) plus the same padding and border. */
const BAR = "box-content flex min-h-control-sm items-center px-5 py-3 md:px-6";
const FOOT = "box-content flex min-h-control-lg items-center border-t px-5 py-3 md:px-6";

const field = "w-full border bg-card px-3 py-2.5 font-mono text-body outline-none placeholder:text-muted-foreground focus:border-border-strong";

/** One field of the request under its name in the API. `htmlFor`: the id of the one control it names (a label, so a
 *  press on the name goes to the field); without it the name is the name of the group of controls under it. */
function Label({ name, htmlFor, required, optional, note, error, children }: { name: string; htmlFor?: string; required?: boolean; optional?: boolean; note?: string; error?: string; children: React.ReactNode }) {
  const id = useId();
  return (
    <div role={htmlFor ? undefined : "group"} aria-labelledby={htmlFor ? undefined : id}>
      <div className="mb-2 flex items-center justify-between">{htmlFor ? <label htmlFor={htmlFor} className="font-mono text-body">{name}</label> : <span id={id} className="font-mono text-body">{name}</span>}{required ? <span className="text-label text-muted-foreground">required</span> : optional && <span className="text-label text-muted-foreground">optional</span>}</div>
      {children}
      {note && <p className="mt-1.5 text-small text-muted-foreground">{note}</p>}
      {error && <p className="mt-1.5 font-mono text-small text-destructive-text" role="alert">{error}</p>}
    </div>
  );
}
