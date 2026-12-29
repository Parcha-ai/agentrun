// What the workflow views ask of a server. The views fetch nothing themselves: each request goes through a function the
// host passes them, so each console reaches its own server its own way (its origin and cookie, a bearer and a workspace,
// another API in front of the same routes).
import type { RunGraph } from "./lib/runGraph";

/** POST /v2/workflows/validate's answer: issues refuse a save, warnings only advise. Paths are JSON Pointers into the
 *  workflow ("" for the document itself). */
export type WorkflowCheck = { ok: boolean; issues: { path: string; code: string; message: string }[]; warnings: (string | { path?: string; message: string })[] };

/** The server's check of a workflow as the editor asks for it as you type (POST /v2/workflows/validate). A host that knows
 *  the agent adds its `tool_settings` and `approvals`, so the check warns only of a tool that agent does not allow. */
export type ValidateWorkflow = (body: { workflow: unknown; tools?: string[]; tool_settings?: Record<string, unknown>; approvals?: string }, signal?: AbortSignal) => Promise<WorkflowCheck>;

/** One read of a run's graph (GET /v2/runs/{id}/graph), which useRunGraph repeats while the run goes. */
export type LoadRunGraph = (signal: AbortSignal) => Promise<RunGraph>;

/** A run file's bytes for an image (a page a decision saw, a page a tool rendered), from the ref the run's graph names:
 *  the host reads it with its own client and gives the Blob, which the views draw from an object URL they revoke when the
 *  image goes. Never a server's URL in an `<img src>`: an image's request carries no bearer or workspace header, and
 *  each console authenticates its own way. `signal` aborts a read the views no longer need. */
export type ReadRunFile = (ref: string, signal: AbortSignal) => Promise<Blob>;

/** What a run's graph asks the server to do to the run: pause it, resume it. `busy`: which of the two is under way. */
export type GraphActions = { onPause?: () => void; onResume?: () => void; busy?: "pause" | "resume" | null };
