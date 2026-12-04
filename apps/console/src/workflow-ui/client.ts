// What the workflow views ask of a server. The views fetch nothing themselves: each request goes through a function the
// host passes them, so each console reaches its own server its own way (its origin and cookie, a bearer and a workspace,
// another API in front of the same routes).
import type { RunGraph } from "./lib/runGraph";

/** POST /v2/workflows/validate's answer: issues refuse a save, warnings only advise. Paths are JSON Pointers into the
 *  workflow ("" for the document itself). */
export type WorkflowCheck = { ok: boolean; issues: { path: string; code: string; message: string }[]; warnings: (string | { path?: string; message: string })[] };

/** The server's check of a workflow as the editor asks for it as you type (POST /v2/workflows/validate). */
export type ValidateWorkflow = (body: { workflow: unknown; tools?: string[] }, signal?: AbortSignal) => Promise<WorkflowCheck>;

/** One read of a run's graph (GET /v2/runs/{id}/graph), which useRunGraph repeats while the run goes. */
export type LoadRunGraph = (signal: AbortSignal) => Promise<RunGraph>;

/** A run file's URL for an image (a page the model saw), from the ref the run's graph names. */
export type FileUrl = (ref: string) => string;

/** What a run's graph asks the server to do to the run: pause it, resume it. `busy`: which of the two is under way. */
export type GraphActions = { onPause?: () => void; onResume?: () => void; busy?: "pause" | "resume" | null };
