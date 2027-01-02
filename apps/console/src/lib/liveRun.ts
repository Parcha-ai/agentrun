import { backendSdkOf } from "./backendSdk";
import { cliLearningOf } from "./cliLearning";
import { harnessSteers, type MessageFeatures, NO_MESSAGES } from "./runState";

/** Where reading a run's agent (for its harness, and the output schema its Report reads result.output with) stands. */
export type HarnessRead = { state: "loading" } | { state: "read"; id: string | undefined; canStartAgent?: boolean; outputSchema?: Record<string, unknown> } | { state: "failed" };

/** What of the server's capabilities a message offer reads: its message features and each harness's `steer`. */
/** `limits.free_model_requests`: the server's free-model request limit a run, which a free run's receipt says. */
export type MessageCaps = { features: { messages: MessageFeatures }; harnesses: { id: string; available?: boolean; steer?: boolean }[]; limits?: { free_model_requests?: number; [limit: string]: unknown } };

/** What the run page may offer as a message, from the run's harness and the server's capabilities. While the harness is
 *  not known, nothing is offered. Once read, a steer only where that harness steers mid-turn. When the agent could not be
 *  read, it fails closed: never a steer (a follow_up, which every harness takes, stays). */
export function messageOffer(
  harness: HarnessRead,
  caps: MessageCaps | null,
): { messages: MessageFeatures; steers: boolean } {
  if (!caps || harness.state === "loading") return { messages: NO_MESSAGES, steers: false };
  if (harness.state === "failed") return { messages: caps.features.messages, steers: false };
  return { messages: caps.features.messages, steers: harnessSteers(harness.id, caps.harnesses) };
}

type RevisionPage = { revisions: { revision: string; current?: boolean; definition: { native?: unknown; harness?: string; output_schema?: Record<string, unknown> } }[]; next_cursor: string | null };

/** Reads the harness of the revision a run started from (`run.revision`), not the agent's current one: an edit after
 *  the run started never changes how that run takes a message. Read (none named is the default, pi) or failed: a
 *  failed read, or no revision that is the run's, is never taken for pi, and messageOffer then offers no steer. That
 *  revision's output schema comes along when it has one. */
export async function readHarness(
  v2: { listRevisions: (agentId: string, cursor?: string | null) => Promise<RevisionPage> },
  run: { agent_id: string; revision: string },
): Promise<HarnessRead> {
  try {
    let cursor: string | null = null;
    let canStartAgent = false;
    do {
      const page: RevisionPage = await v2.listRevisions(run.agent_id, cursor);
      // A new run uses the current revision. A saved native binding cannot establish live connector readiness.
      const current = page.revisions.find((r) => r.current)?.definition;
      if (current) canStartAgent = !current.native && !backendSdkOf(current) && !cliLearningOf(current);
      const own = page.revisions.find((r) => r.revision === run.revision);
      const schema = own?.definition.output_schema;
      if (own) return { state: "read", id: own.definition.harness, ...(canStartAgent ? { canStartAgent } : {}), ...(schema ? { outputSchema: schema } : {}) };
      cursor = page.next_cursor;
    } while (cursor);
  } catch {
    // Falls through to failed.
  }
  return { state: "failed" };
}
