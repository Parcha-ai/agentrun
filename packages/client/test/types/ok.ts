// A consumer of the client as its README shows it: this file must typecheck.
import { AgentRun, AgentRunRefused, AgentRunTimeout, type Run, type TimelinePage } from "@parcha/agentrun-client";
import { BackendLearningClient, type BackendLearningStart, type ExternalLearningStart } from "@parcha/agentrun-client/learning";

type Message = Parameters<AgentRun["runs"]["message"]>[1];
type Mixed = { content: string; answers: [{ question: 0; text: string }] };
type AssertFalse<T extends false> = T;
type UndatedMixedMessage = AssertFalse<Mixed extends Message ? true : false>;
type DatedMixedMessage = AssertFalse<(Mixed & { question_asked_at: string }) extends Message ? true : false>;

interface JobStart extends BackendLearningStart { jobId: string }
export async function backendSource(): Promise<void> {
  const sdk = new BackendLearningClient({ agentId: "sdk" });
  const job: JobStart = { runtime: "codex-sdk", input: "Report status", instructions: "Be accurate", jobId: "job-1" };
  await sdk.begin(job);
  const external = new BackendLearningClient({ agentId: "platform" });
  const task: ExternalLearningStart = { runtime: "external", platform: "Capy", input: "Report status", instructions: "Be accurate" };
  await external.begin(task);
}

export async function consumer(): Promise<void> {
  const client = new AgentRun({ baseUrl: "https://agentrun.example.com/v2", apiKey: "key" });
  const agent = await client.agents.create({ definition: { id: "notes", version: 1, name: "Notes", instructions: "Write notes.", skills: [], tools: ["write"] } });
  const id: string = agent.agent_id;
  const started = await client.runs.start(id, { input: { content: "Write notes.md." }, max_cost_usd: 0.5 }, { "Idempotency-Key": "start-1" });
  const run: Run = await client.runs.wait(started.run_id, { timeoutMs: 60_000, signal: AbortSignal.timeout(120_000) });
  // A template's delete, written as before it took a sha (options second), and with the sha.
  await client.template.delete("upload:notes", { signal: AbortSignal.timeout(5_000), timeoutMs: 5_000 });
  await client.template.delete("upload:notes", { sha: "a".repeat(64) }, { timeoutMs: 5_000 });
  if (run.status === "input_required" && run.pending?.kind === "question") await client.runs.message(run.run_id, { content: "Europe" });
  if (run.pending?.kind === "question" && run.pending.questions) {
    const item = run.pending.questions[0];
    const option = item?.options?.[0];
    if (item && option && !option.left_out && !item.multiSelect) {
      await client.runs.message(run.run_id, { question_asked_at: run.pending.asked_at, answers: [{ question: 0, picked: [option.label] }] });
    }
  }
  if (run.pending?.kind === "budget") await client.runs.raiseCap(run.run_id, { max_cost_usd: 1 });
  const listed = await client.runs.list({ limit: 10 });
  const first: string | undefined = listed.runs[0]?.run_id;
  for await (const page of client.runs.follow(run.run_id)) {
    const timeline: TimelinePage = page;
    void timeline.rows.length;
  }
  const bytes: Uint8Array = await client.runs.readFile(run.run_id, "notes.md");
  const response: Response = await client.runs.readFile(run.run_id, "notes.md", undefined, { stream: true });
  const corrections: string = (await client.learning.writeCorrections("notes", { text: "- Look in policies/ first.\n" }, { "If-Match": "\"etag-1\"" })).body.text;
  await client.files.upload("f1", new Uint8Array([1, 2]), { contentType: "image/png" });
  // What the server serves, in the types with no cast: a workflow agent's definition with no instructions, version or
  // skills; a create's warnings; the archived agents' list; the usage report's unpriced runs.
  const flow = await client.agents.create({ definition: { id: "review", name: "Review", workflow: { start: "check" } } });
  const warned: string[] = (flow.warnings ?? []).map((warning) => `${warning.field}: ${warning.reason}`);
  const instructions: string | undefined = (await client.agents.get("review")).body.definition.instructions;
  const archived: string[] = (await client.agents.list({ archived: true })).agents.map((listed) => listed.agent_id);
  const unpriced: number | undefined = (await client.usage()).unpriced_runs;
  void [warned, instructions, archived, unpriced];
  // A held computer: start waits by reading, to the computer up; with wait: false, the route's 202.
  const computer = await client.computers.start({ kind: "sandbox" }, { "Idempotency-Key": "box-1" }, { pollMs: 500 });
  const held: string = computer.run_status;
  const pending = await client.computers.start({ kind: "desktop", wait: false });
  const pendingId: string = pending.id;
  void [held, pendingId, await client.computers.release(computer.id)];
  try {
    await client.agents.get("notes");
  } catch (error) {
    if (error instanceof AgentRunRefused) void [error.status, error.code, error.error?.message];
    if (error instanceof AgentRunTimeout) void error.run?.status;
  }
  void [first, bytes, response, corrections];
}

// The backend explicitly supplies its interpreter; host adapter request types are inferred without casts.
import * as workflowEngine from "@parcha/agentrun-dsl";
import { createWorkflowMcpBridge } from "@parcha/agentrun-client/workflows";
export async function workflowHost(): Promise<void> {
  const bridge = await createWorkflowMcpBridge({
    engine: workflowEngine, tools: [], policy: () => "allow",
    runNode: async request => {
      const kind: "agent" | "decide" | "extract" | "report" = request.kind;
      const system: string[] = request.system;
      void [kind, system, request.signal];
      return {};
    },
    runJudge: async request => {
      const kind: "judge" | "pick" | "sift" | "route" | "ask" = request.kind;
      void [kind, request.questions, request.signal];
      return { answers: {} };
    },
  });
  await bridge.close();
}

import type { RunCreate, RunCreateInline } from "@parcha/agentrun-client";
export const hostRates: Pick<RunCreate, "turn_rates"> & Pick<RunCreateInline, "turn_rates"> = {
  turn_rates: { "*": 1, "azure/tokens": 3 },
};
