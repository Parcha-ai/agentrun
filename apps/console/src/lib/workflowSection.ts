// The Workflows section's addresses and the words it builds a new workflow from. A workflow is an agent whose current
// revision is a workflow (`kind` "workflow"); the section lists, creates, edits and runs those, through the same agent
// routes the agent pages use.
import type { Agent } from "./agentForm";
import { REDACTED } from "./learning";
import { workflowStarter } from "./workflowStarter";

/** The section's address: the list (no id), a new workflow (null), or one workflow's editor. The editor's ends in
 *  /edit, so an agent whose id is `new` has its own, apart from the new workflow's form. */
export const workflowsHash = (id?: string | null): string =>
  id === undefined ? "#/workflows" : id === null ? "#/workflows/new" : `#/workflows/${encodeURIComponent(id)}/edit`;

/** A learned workflow to copy: the agent that learned it and its workflow.json (GET .../learning/files/{file} reads it). */
export type LearnedCopy = { agent: string; file: string };

/** The new workflow's form filled from a learned workflow's copy, as the Learning tab's Open as new workflow links it. */
export const learnedCopyHash = (agent: string, file: string): string => `#/workflows/new?${new URLSearchParams({ learned: agent, file })}`;

/** Each place in `value` that holds the server's redaction mark (REDACTED: a learned file's cut of the host's secrets,
 *  made in place), by JSON Pointer: a string holding it whole or in part, or a key that does. A learned copy saved with
 *  one runs with the mark's text where a secret was. */
export function redactedPaths(value: unknown, at = ""): string[] {
  if (typeof value === "string") return value.includes(REDACTED) ? [at] : [];
  if (Array.isArray(value)) return value.flatMap((v, i) => redactedPaths(v, `${at}/${i}`));
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, v]) => {
    const path = `${at}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`;
    // A key holding it names its path once, with a string value holding it too.
    const inside = redactedPaths(v, path);
    return key.includes(REDACTED) && inside[0] !== path ? [path, ...inside] : inside;
  });
}

/** Whether an agent is a workflow: its current revision is a workflow revision. */
export const isWorkflow = (a: Pick<Agent, "kind">): boolean => a.kind === "workflow";

/** A blank workflow: the general starter (one agent step in a chain, with the input and answer schemas a workflow needs),
 *  named as the agent is. */
export function blankWorkflow(name: string): Record<string, unknown> {
  return { ...workflowStarter(), name: name.trim() || "workflow" };
}

/** Pasted text as a workflow: the parsed object, or why it is not one. The server's check says the rest. */
export function pastedWorkflow(text: string): { ok: true; workflow: Record<string, unknown> } | { ok: false; message: string } {
  if (!text.trim()) return { ok: false, message: "Paste the workflow's JSON." };
  let value: unknown;
  try { value = JSON.parse(text); } catch (e) { return { ok: false, message: `The workflow is not JSON: ${(e as Error).message}` }; }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { ok: false, message: "A workflow is a JSON object, with v, name, schemas, output and root." };
  return { ok: true, workflow: value as Record<string, unknown> };
}
