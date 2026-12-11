import { HARNESSES, harnessOfBody } from "../harness.js";
import { type RevisionRow, type RunRow } from "../store/store.js";
import { isObject } from "../validate.js";
import { isShadowRun } from "../learn/audit.js";
import type { RunnerStore } from "./store-port.js";

const harnesses = new Set<string>([...HARNESSES, "claude-code", "antigravity", "agy", "cursor", "goose"]);
// Hosted catalog IDs, independent of workspace model aliases or a user's provider key.
const models = new Set([
  "claude-fable-5", "claude-fable-5-2", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8",
  "claude-opus-4-7", "claude-opus-4-6", "claude-opus-4-5-20251101", "claude-sonnet-5-5",
  "claude-sonnet-5", "claude-sonnet-4-6", "claude-sonnet-4-5-20250929", "claude-haiku-5-5",
  "claude-haiku-4-5-20251001", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-sol",
  "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
  "particle-1", "gemini-4-argon", "gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen", "gemini-3.8-flash",
  "gemini-3.7-flash", "gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite", "glm-5.1",
  "glm-5.2", "glm-5.2-fast", "glm-5.3-flash", "qwen-3.8-27b", "kimi-k3", "kimi-k3-fast", "inkling",
  "deepseek-v4-pro", "deepseek-v4.1-flash", "grok-4.7",
]);

export type OutcomeFields = { readonly analytics: "hosted"; readonly harness: string; readonly model: string };
export type ModelPhase = "model_request_seen" | "no_model_request_seen" | "unknown";

export async function hostedOutcomeFields(
  store: RunnerStore,
  run: RunRow,
  revision: RevisionRow | undefined,
): Promise<OutcomeFields | undefined> {
  if (run.importedFrom || run.purgedAt !== null || isShadowRun(run.id) || !store.runs.workspace || !store.agents?.get) return;
  if (!await store.runs.workspace(run.id)) return;
  const agent = await store.agents.get(run.agentId);
  if (!agent || agent.externalRef !== null || agent.purgedAt !== null) return;

  const body = revision?.body;
  if (!revision || !isObject(body)) return { analytics: "hosted", harness: "unknown", model: "unknown" };
  if (revision.kind === "workflow") return { analytics: "hosted", harness: "workflow", model: "unknown" };
  if (revision.kind !== "agentic") return { analytics: "hosted", harness: "unknown", model: "unknown" };
  const binding = [body.native, body.cli_learning, body.sdk].find(isObject);
  const given = binding ? binding.runtime : body.harness;
  const harness = given === "claude_agent" ? "claude-agent" : typeof given === "string" ? given
    : given === undefined && !binding ? harnessOfBody({}) : "unknown";
  const configured = binding?.model ?? body.model;
  const model = typeof configured === "string" ? configured.split("/").at(-1) : undefined;
  return { analytics: "hosted", harness: harnesses.has(harness) ? harness : "unknown", model: model && models.has(model) ? model : "unknown" };
}

export function outcomeModelPhase(fields: OutcomeFields, observed: boolean | undefined, firstClaim: boolean): ModelPhase {
  if (observed === true) return "model_request_seen";
  if (observed === false && firstClaim && fields.harness === "codex") return "no_model_request_seen";
  return "unknown";
}
