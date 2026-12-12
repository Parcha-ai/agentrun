import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentEntry } from "../agents-store.js";
import { secretsShown, type Shown } from "../learning.js";
import type { changeWorkflow, correctionsView, correctionsWrite, sendText, textBody } from "../learning-routes.js";
import type { Lister } from "../run-listing.js";
import type { Store } from "../store/store.js";

type DraftTools = NonNullable<Parameters<typeof changeWorkflow>[3]["draftTools"]>;
type FileChange = "retireLearningFile" | "approveLearningFile" | "restoreLearningFile";

interface LearningWriteDeps {
  readonly store: Pick<Store, "learning">;
  readonly lister: Pick<Lister, "learningChanged">;
  readonly MAX_BODY: number;
  readonly correctionsView: typeof correctionsView;
  readonly correctionsWrite: typeof correctionsWrite;
  readonly textBody: typeof textBody;
  readonly changeWorkflow: typeof changeWorkflow;
  readonly sendText: typeof sendText;
  needAgent(id: string): Promise<AgentEntry>;
  learningShown(id: string): Promise<Shown>;
  learningValues(id: string): Promise<string[]>;
  agentWrite<T>(id: string, work: () => Promise<T>): Promise<T>;
  learnedDraftToolsOf(id: string): ReturnType<DraftTools>;
  reset(id: string): Promise<void>;
  send(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void;
}

// Corrections require a single tag. Workflow changes accept a list. Each parses the raw value itself.
const ifMatch = (req: IncomingMessage) => typeof req.headers["if-match"] === "string" ? req.headers["if-match"] : undefined;

export function learningWriteRoutes({
  store, lister, MAX_BODY, needAgent, learningShown, learningValues, agentWrite, learnedDraftToolsOf, reset, send,
  correctionsView, correctionsWrite, textBody, changeWorkflow, sendText,
}: LearningWriteDeps) {
  async function getLearningCorrections(res: ServerResponse, id: string) {
    await needAgent(id);
    // corrections.md whole, as every run of the agent is served it under # Learned, with its ETag in the body and the header.
    const read = await correctionsView(store, id, await learningShown(id));
    return send(res, 200, read, { etag: read.etag });
  }

  async function putLearningCorrections(req: IncomingMessage, res: ServerResponse, id: string) {
    await needAgent(id);
    const text = await textBody(req, MAX_BODY);
    // What it refuses is what the reads cut: the host's secrets and the agent's sign-in pointers.
    const refuse = await learningValues(id);
    // A write to the agent's learning: in its delete turn (agentWrite), the body read before, outside it.
    const written = await agentWrite(id, () => correctionsWrite(store, id, { text, ifMatch: ifMatch(req), refuse }));
    return send(res, 200, written, { etag: written.etag });
  }

  async function deleteAgentLearning(res: ServerResponse, id: string) {
    // The agent's learning reset (learning-reset.ts), a write to its learning: in its delete turn (agentWrite), which
    // reads the agent there (404 unknown) and refuses one being deleted.
    await agentWrite(id, () => reset(id));
    // A run's list row that read a workflow of the agent's says what the folder says now, at the next list.
    await lister.learningChanged(id);
    res.writeHead(204, { "cache-control": "no-store", "x-content-type-options": "nosniff" });
    return void res.end();
  }

  async function changeLearningFile(req: IncomingMessage, res: ServerResponse, id: string, second: string | undefined, operation: FileChange) {
    await needAgent(id);
    const refuse = await learningValues(id);
    const action = operation === "approveLearningFile" ? "approve" : operation === "restoreLearningFile" ? "restore" : "retire";
    // A change to a workflow is a write to the agent's learning: in its delete turn (agentWrite).
    const written = await agentWrite(id, () => changeWorkflow(store, id, second!, { action, ifMatch: ifMatch(req), refuse, draftTools: () => learnedDraftToolsOf(id) }));
    // A run's list row that read a workflow held for the owner's OK says what the folder says now, at the next list.
    await lister.learningChanged(id);
    return sendText(res, written.status, { ...written, text: secretsShown(refuse).text(written.text) });
  }

  return { getLearningCorrections, putLearningCorrections, deleteAgentLearning, changeLearningFile };
}
