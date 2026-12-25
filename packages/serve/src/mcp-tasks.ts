// The MCP Tasks extension (io.modelcontextprotocol/tasks, its 2026-07-28 revision) on the MCP endpoint (mcp.ts). A task
// is a view of work the store already keeps, never a record of its own: its id is the work's kind and the work's own id
// (`run:<run id>`), and every read, answer and cancel goes through that work's /v2 routes in process, with the caller's
// token, so the routes' access checks are the task's and the store stays the truth. A run is a kind on every endpoint:
// a client that declares the extension gets a task from runs_start in place of the queued run. Another kind of long
// work is another entry of the kinds tasksExtension is given, with its own prefix: mcp.ts gives it the computer tools'
// (`start:` for a pending start and `exec:` for a background command, mcp-computers.ts).
import { createHash } from "node:crypto";
import type { Extension, Failure } from "./mcp.js";
import type { Context } from "./mcp-tool.js";
import { sentence } from "./errors.js";
import { isObject, type Json } from "./validate.js";

export const TASKS = "io.modelcontextprotocol/tasks";

/** A tasks/* request refused: its JSON-RPC error. */
export class TaskError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}
const INVALID_PARAMS = -32602;
export const INTERNAL = -32603;
const MISSING_CAPABILITY = -32021;
export const notFound = (taskId: string) => new TaskError(INVALID_PARAMS, `Failed to retrieve task: no task ${taskId} here`);
/** A task whose work is over and kept no longer (the extension lets a server forget a task): its computer let go. */
export const gone = (taskId: string, why: string) => new TaskError(INVALID_PARAMS, `Failed to retrieve task: ${taskId} is over: ${why}`);

/** Whether a request's client capabilities declare the extension: only then is a task returned or served. */
export const declaresTasks = (client: Json): boolean => isObject(client.extensions) && isObject(client.extensions[TASKS]);

/** One kind of work as a task, by the work's own id: its state now (a DetailedTask), an answer to the input it asked
 *  for, and a cancel. `client` is the caller's capabilities: the input requests it can show depend on them. */
export type TaskKind = {
  get(id: string, context: Context, client: Json): Promise<Json>;
  update(id: string, responses: Json, context: Context): Promise<void>;
  cancel(id: string, context: Context): Promise<void>;
};

// A run as a task. Its state is the run's (GET /runs/{id}, as runs_get answers it); its ttl is null, as a run is kept
// until it is deleted; it says when to poll again as the run does (poll_after_ms). A completed run's result is
// runs_get's answer; a failed one is a completed task too, its result runs_get's answer marked isError, since a run's
// failure is the work's, not a JSON-RPC error (the extension keeps `failed` for those). A run that waits on a question
// is input_required with a form for the answer when the client can show one; one that waits on a person in the console
// (an approval, its spend cap, a hand-back in its browser or on its computer) asks the client to open the run's page
// when it can show a URL. A wait the client can show neither way stays working, its statusMessage saying what it waits
// on and where. A paused workflow run is working too: its pause is a person's, so it asks for nothing, and its
// statusMessage says how it is resumed. A run whose words can't be shown yet (`text_not_ready`) stays working, asking for
// nothing, while its answer asks its reader back (poll_after_ms); a finished one is then completed, saying so.

const runPath = (id: string) => `/runs/${encodeURIComponent(id)}`;
/** A route's refusal, from its error body: its code, words and details. */
const refusalOf = (bytes: Buffer): { code: string; message: string; details?: Json } => {
  try {
    const error = (JSON.parse(bytes.toString("utf8")) as { error?: Json }).error ?? {};
    return { code: String(error.code ?? "unknown"), message: String(error.message ?? "no message"), ...(isObject(error.details) ? { details: error.details } : {}) };
  } catch {
    return { code: "unknown", message: "no message" };
  }
};
/** A route's refusal as a tasks/* error, `what` saying what was not done: the caller's (-32602) for a 4xx, the server's
 *  (-32603) for a 5xx, the route's status, code and details in its data. */
const refused = (status: number, refusal: ReturnType<typeof refusalOf>, what: string): TaskError =>
  new TaskError(status >= 500 ? INTERNAL : INVALID_PARAMS, `${what}: ${refusal.message}`, { status, code: refusal.code, ...(refusal.details ? { details: refusal.details } : {}) });

/** The run as runs_get answers it: its tool result, and the run in it. Not found is the task's error. */
async function readRun(id: string, context: Context): Promise<{ result: Json; run: Json }> {
  const result = await context.tool("runs_get", { run_id: id });
  const run = isObject(result.structuredContent) ? result.structuredContent : {};
  if (result.isError) {
    const error = isObject(run.error) ? run.error : {};
    if (error.code === "not_found") throw notFound(`run:${id}`);
    throw new TaskError(INTERNAL, `the run could not be read: ${String(error.message ?? "no message")}`);
  }
  return { result, run };
}

/** A run's task fields, in a given status. */
const runTask = (run: Json, status: string): Json => ({
  taskId: `run:${String(run.run_id)}`, status, createdAt: run.created_at, lastUpdatedAt: run.updated_at, ttlMs: null,
  ...(Number.isInteger(run.poll_after_ms) ? { pollIntervalMs: run.poll_after_ms } : {}),
});

/** What the client's elicitation capability shows: a form (an empty `elicitation` is a form), a URL. */
function shows(client: Json): { form: boolean; url: boolean } {
  const elicitation = isObject(client.elicitation) ? client.elicitation : undefined;
  if (!elicitation) return { form: false, url: false };
  return { form: Object.keys(elicitation).length === 0 || isObject(elicitation.form), url: isObject(elicitation.url) };
}

/** The key of a waiting run's question, unique over the run's life: when it was asked. */
const questionKey = (pending: Json): string => `question:${String(pending.asked_at)}`;

/** What a waiting run waits on: the input requests the client can show (by a key unique over the run's life), and in
 *  words, for statusMessage. */
function waitOf(run: Json, client: Json): { requests: Json; said: string } {
  const pending = isObject(run.pending) ? run.pending : undefined;
  const page = String(run.console_url ?? "");
  const can = shows(client);
  if (pending?.kind === "question") {
    const requests = can.form
      ? { [questionKey(pending)]: { method: "elicitation/create", params: { mode: "form", message: String(pending.question), requestedSchema: { type: "object", properties: { answer: { type: "string", title: "Answer" } }, required: ["answer"] } } } }
      : {};
    return { requests, said: `The run asks: ${String(pending.question)} Answer it with tasks/update (or runs_respond), or a person answers it on its page: ${page}` };
  }
  if (pending?.kind === "approval") {
    const message = `The run asks to call ${String(pending.tool)}: a person allows or denies it on its page.`;
    return { requests: can.url ? { [`approval:${String(pending.id)}`]: { method: "elicitation/create", params: { mode: "url", message, url: page } } } : {}, said: `${message} ${page}` };
  }
  if (pending?.kind === "budget") {
    const message = `The run is paused at its spend cap of $${String(pending.cap_usd)}: a person raises it on its page.`;
    return { requests: can.url ? { [`budget:${String(pending.at)}`]: { method: "elicitation/create", params: { mode: "url", message, url: page } } } : {}, said: `${message} ${page}` };
  }
  // The agent asked for the person in its browser or on its desktop or phone: a message does not hand control back. The
  // person does it in the run's live view and hands back there, or a program answers the hand-back route.
  if (pending?.kind === "browser" || pending?.kind === "computer") {
    const where = pending.kind === "browser" ? "its browser" : pending.computer === "phone" ? "its phone" : "its desktop";
    const route = `POST /v2${runPath(String(run.run_id))}/${pending.kind}/hand-back`;
    const message = `The run asks a person to do this in ${where}: ${sentence(String(pending.instruction))} It is done when: ${sentence(String(pending.completion_condition))} On the run's page they take over its live view, do it, then hand back (done, or cancelled if they will not); the ask expires at ${String(pending.expires_at)}.`;
    const requests = can.url ? { [`${pending.kind}:${String(pending.asked_at)}`]: { method: "elicitation/create", params: { mode: "url", message, url: page } } } : {};
    return { requests, said: `${message} A program answers it with ${route}, outcome done or cancelled. ${page}` };
  }
  if (pending?.kind === "model_key_spent") return { requests: {}, said: `The run waits: the model key's budget is spent. It goes on with a message carrying a key that has room, or cancel it. ${page}` };
  if (pending?.kind === "stopped") return { requests: {}, said: `The run's turn was stopped${typeof pending.message === "string" ? ` (${pending.message})` : ""}: it goes on with a message (runs_respond), or cancel it. ${page}` };
  return { requests: {}, said: `The run waits on a person: see its page. ${page}` };
}

const RUNS: TaskKind = {
  async get(id, context, client) {
    const { result, run } = await readRun(id, context);
    const unshown = isObject(run.text_not_ready) ? String(run.text_not_ready.message) : undefined;
    if (unshown && (run.status === "input_required" || ((run.status === "completed" || run.status === "failed") && Number(run.poll_after_ms) > 0))) {
      return { ...runTask(run, "working"), statusMessage: `${unshown} ${String(run.console_url ?? "")}`.trim() };
    }
    switch (run.status) {
      case "completed":
        return unshown
          ? { ...runTask(run, "completed"), statusMessage: unshown, result: { ...result, content: [{ type: "text", text: unshown }, ...(Array.isArray(result.content) ? result.content : [])] } }
          : { ...runTask(run, "completed"), result };
      case "failed": {
        const error = isObject(run.error) ? run.error : {};
        return { ...runTask(run, "completed"), statusMessage: `The run failed: ${String(error.message ?? "no message")}`, result: { ...result, isError: true } };
      }
      case "cancelled":
        return { ...runTask(run, "cancelled"), statusMessage: "The run was cancelled." };
      case "input_required": {
        const { requests, said } = waitOf(run, client);
        return Object.keys(requests).length ? { ...runTask(run, "input_required"), statusMessage: said, inputRequests: requests } : { ...runTask(run, "working"), statusMessage: said };
      }
      // A workflow run a person paused (POST /runs/{id}/pause): nothing new starts until it is resumed.
      case "paused":
        return { ...runTask(run, "working"), statusMessage: `The run is paused: nothing new starts in it until it is resumed, on its page or with POST /v2${runPath(id)}/resume. ${String(run.console_url ?? "")}` };
      default:
        return runTask(run, "working");
    }
  },
  // A retry may arrive after the run has moved on. Resolve the submitted form by
  // its original timestamp, even if the current run no longer shows that question.
  async update(id, responses, context) {
    const { run } = await readRun(id, context);
    const pending = isObject(run.pending) ? run.pending : undefined;
    const keys = Object.keys(responses).filter((name) => name.startsWith("question:"));
    const current = pending?.kind === "question" ? questionKey(pending) : undefined;
    const key = current && responses[current] ? current : keys.length === 1 ? keys[0] : undefined;
    if (!key) return;
    const response = responses[key];
    if (!isObject(response) || response.action !== "accept") return;
    const answer = isObject(response.content) ? response.content.answer : undefined;
    if (typeof answer !== "string" || !answer) throw new TaskError(INVALID_PARAMS, `inputResponses["${key}"] accepts with content.answer, a non-empty string`);
    const asked = key.slice("question:".length);
    const digest = createHash("sha256").update(JSON.stringify([id, asked, answer])).digest("hex");
    const sent = await context.call({
      method: "POST", path: `${runPath(id)}/messages`,
      headers: { "idempotency-key": `mcp-answer-${digest}` },
      body: { content: answer, question_asked_at: asked },
    });
    if (sent.status === 404) throw notFound(`run:${id}`);
    if (sent.status < 400) return;
    const refusal = refusalOf(sent.bytes);
    throw refused(sent.status, refusal, "the answer was not sent");
  },
  // The run's cancel route. A run that already ended is acknowledged as it is (the route's 202 already_terminal: the
  // extension's cancel is cooperative, and the task already reads its end). A refusal is the cancel's error, never an
  // acknowledgement: a run only its own application can stop (an SDK run, a CLI session's: 409 not_continuable) has not
  // been cancelled, and the caller is told so with the route's words and code.
  async cancel(id, context) {
    const sent = await context.call({ method: "POST", path: `${runPath(id)}/cancel` });
    if (sent.status === 404) throw notFound(`run:${id}`);
    if (sent.status >= 400) throw refused(sent.status, refusalOf(sent.bytes), "the run was not cancelled");
  },
};

/** A task id's kind (of `kinds`, by the prefix of its ids) and the work's own id; an id of no kind here is not found. */
function taskOf(kinds: ReadonlyMap<string, TaskKind>, taskId: unknown): [TaskKind, string] {
  if (typeof taskId !== "string" || !taskId) throw new TaskError(INVALID_PARAMS, "params.taskId is a non-empty string");
  const at = taskId.indexOf(":");
  const kind = at > 0 ? kinds.get(taskId.slice(0, at)) : undefined;
  if (!kind || at === taskId.length - 1) throw notFound(taskId);
  return [kind, taskId.slice(at + 1)];
}

/** The CreateTaskResult runs_start answers a client that declares the extension: the run it just started, queued in the
 *  store (so tasks/get finds it at once). */
export const createdRunTask = (run: Json): Json => ({ resultType: "task", ...runTask(run, "working") });

/** The extension over the runs and `more` kinds of task, each by the prefix of its ids. */
export function tasksExtension(more: ReadonlyMap<string, TaskKind> = new Map()): Extension {
  const kinds: ReadonlyMap<string, TaskKind> = new Map([["run", RUNS], ...more]);
  return {
    id: TASKS,
    settings: {},
    // Each method's Mcp-Name header carries its task id (the extension's routing header).
    methods: { "tasks/get": { named: "taskId" }, "tasks/update": { named: "taskId" }, "tasks/cancel": { named: "taskId" } },
    async answer(method, params, context, client): Promise<{ result: Json } | Failure> {
      try {
        if (!declaresTasks(client)) throw new TaskError(MISSING_CAPABILITY, `${method} needs the ${TASKS} extension in the request's clientCapabilities`, { requiredCapabilities: { extensions: { [TASKS]: {} } } });
        const [kind, id] = taskOf(kinds, params.taskId);
        if (method === "tasks/get") return { result: await kind.get(id, context, client) };
        if (method === "tasks/update") {
          if (!isObject(params.inputResponses)) throw new TaskError(INVALID_PARAMS, "params.inputResponses is an object of responses by key");
          await kind.update(id, params.inputResponses, context);
        } else await kind.cancel(id, context);
        return { result: {} };
      } catch (error) {
        if (!(error instanceof TaskError)) throw error;
        return { error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) } };
      }
    },
  };
}
