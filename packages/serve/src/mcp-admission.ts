// Only the trusted resolver can quote a resolved operation or certify its receipt.
// No price, route, hold or outcome comes from the model's arguments.
import { createHash, randomUUID } from "node:crypto";
import { canonical } from "./store/agent-body.js";
import { itemsOf, type Candidate, type Observation, type ToolItem, type ToolKey } from "./store/tool-admission.js";
import { admitTool, deliverToolOutcomes, type Admission } from "./tool-admission.js";

type Row = Record<string, unknown>;
type Binding = Pick<ToolItem, "call_id" | "input_digest">;
type Resolution = { server: string; tool: string; args: Row; bindings: Binding[]; batch_id?: string };
type Result = Pick<Observation, "call_id" | "record_id" | "actual_provider_micros" | "provider_request_id">
  & { outcome: "accepted" | "uncertain" | "not_charged" | "metered" };

export interface McpTools extends Omit<Admission, "signal" | "beforeClaim"> {
  version: 1;
  log?(line: string): void;
  key: ToolKey & { claim_epoch: number };
  /** Read-only. Validate the pinned destination, resolve aliases and sign each
   * ordered input. Unsupported operations must fail here, before authorization. */
  resolve(input: Resolution, signal: AbortSignal): Promise<readonly ToolItem[]>;
  observe(candidate: Candidate, reply: Row, signal: AbortSignal): Promise<readonly Result[]>;
}

const hash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const invalid = () => new Error("Invalid MCP admission binding.");
const unknown = () => new Error("MCP outcome unknown. Do not repeat the call.");

function bindingsOf(server: string, tool: string, args: Row, call: string) {
  const batch = Array.isArray(args.requests) ? args.requests : undefined;
  if ((!batch && tool === "submit_jobs") || (batch && (!batch.length || batch.some(v =>
    !v || typeof v !== "object" || Array.isArray(v))))) throw invalid();
  const digest = hash([server, tool, args]);
  // Ordinals distinguish even two equal inputs. Keep the same first slot if a
  // replay changes the envelope from a batch to a singleton or vice versa.
  const bindings = (batch ?? [args]).map((input, index) => ({
    call_id: "mcp-" + hash([call, index]), input_digest: batch ? hash([digest, input]) : digest,
  }));
  return { bindings, ...(batch ? { batch_id: "batch-" + hash(call) } : {}) };
}

export async function dispatchMcp(tools: McpTools, server: string, tool: string, args: Row, call: string,
  signal: AbortSignal, approve: (() => Promise<string | undefined>) | undefined, invoke: (meta: Row) => Promise<Row>) {
  const { journal, key, host } = tools;
  const group = bindingsOf(server, tool, args, call);
  const { bindings, batch_id } = group;
  const deliver = () => deliverToolOutcomes(journal, host, key, signal);
  await deliver();
  const saved = await journal.lookup({ ...key, ...(batch_id ? { batch_id } : { call_id: bindings[0]!.call_id }) });
  let replace: string | undefined;
  if (saved) {
    if (itemsOf(saved.candidate).length !== bindings.length ||
        itemsOf(saved.candidate).some((item, i) => item.input_digest !== bindings[i]!.input_digest)) throw invalid();
    // A concurrent replay cannot take the original sender's place. A new
    // claim can retire an unused generation, never one that might have left.
    if (saved.candidate.claim_epoch >= key.claim_epoch) {
      if (saved.decision && saved.decision.decision !== "allow") throw new Error(saved.decision.decision);
      throw unknown();
    }
    if (!saved.decision && !saved.retired) await journal.cancelAssessment(saved.candidate);
    else if (saved.state === "ready") await journal.retire(saved.candidate, key.claim_epoch, "stale_claim");
    else if (saved.state !== "unsent") throw unknown();
    await deliver();
    replace = saved.candidate.decision_id;
    if (saved.decision?.decision === "allow") {
      for (const i of bindings.keys()) await tools.runner.releaseUnusedTool?.(replace + ":" + i);
    }
  }
  signal.throwIfAborted();
  const items = [...await tools.resolve(structuredClone({ server, tool, args, ...group }), signal)];
  if (items.length !== bindings.length || items.some((item, i) =>
    item.call_id !== bindings[i]!.call_id || item.input_digest !== bindings[i]!.input_digest ||
    item.carrier !== "mcp" || item.estimated !== false || "items" in item || "batch_id" in item)) throw invalid();
  const request = batch_id ? { ...key, batch_id, items } : { ...items[0]!, ...key };
  const beforeClaim = async () => {
    const refusal = await approve?.();
    if (refusal !== undefined) throw new Error("MCP call was not approved.");
  };
  let sent = false, received: Row | undefined;
  try {
    const answer = await admitTool({ ...tools, signal, beforeClaim }, request, async (c, booking, d) => {
      const portions = "items" in d ? d.items : [d];
      const terms = itemsOf(c).map(({ call_id, input_digest, quote_id }, i) => ({
        call_id, input_digest, quote_id, provider_ceiling_micros: portions[i]!.provider_ceiling_micros,
        reserved_provider_micros: portions[i]!.reserved_provider_micros,
      }));
      sent = true;
      const reply = received = await invoke({ "agentrun.dev/admission": {
        decision_id: c.decision_id, ...(batch_id ? { batch_id } : {}), items: terms, valid_until: d.valid_until,
      } });
      const results = await tools.observe(structuredClone(c), reply, signal);
      const seen = new Map(results.map(r => [r.call_id, r]));
      if (seen.size !== results.length || results.some(r => !terms.some(t => t.call_id === r.call_id)
        || !["accepted", "uncertain", "not_charged", "metered"].includes(r.outcome)
        || !r.record_id
        || (r.outcome === "metered"
          ? !Number.isSafeInteger(r.actual_provider_micros) || r.actual_provider_micros! < 0
          : r.actual_provider_micros != null && !(r.outcome === "not_charged" && r.actual_provider_micros === 0))
        || (r.outcome === "accepted" && !r.provider_request_id))) throw invalid();
      // Persist all the evidence before attempting any local settlement.
      for (const { call_id, input_digest, quote_id } of itemsOf(c)) {
        const event = seen.get(call_id) ?? { outcome: "uncertain" as const, record_id: randomUUID() };
        await journal.record({ ...event, ...key, decision_id: c.decision_id, call_id, input_digest, quote_id,
          ...(batch_id ? { batch_id } : {}) });
      }
      let unsettled = false;
      for (const { call_id, route } of itemsOf(c)) {
        const event = seen.get(call_id);
        if (!event) continue;
        try {
          if (event.outcome === "not_charged") await booking.settle(call_id, 0, 0);
          if (event.outcome === "metered") await booking.settle(call_id, route === "gateway" ? 0 : event.actual_provider_micros!);
        } catch { unsettled = true; }
      }
      if (unsettled) throw unknown();
      return reply;
    }, replace);
    if ("result" in answer && answer.result) return answer.result;
    const { decision } = answer;
    if (decision.decision === "allow") throw unknown();
    throw new Error(decision.decision);
  } catch (error) {
    if (!sent) throw error;
    if (!received) throw unknown();
    const content = Array.isArray(received.content) ? received.content : [];
    return { ...received, content: [...content, { type: "text", text: "MCP call sent. Outcome uncertain. Do not repeat the call." }] };
  } finally {
    // Delivery is independent of the RPC. Never replace a reply or mask the
    // original refusal. The same receipts are retried on the next call.
    try { await deliver(); } catch {
      try { (tools.log ?? console.warn)("MCP outcome delivery failed. Receipts remain pending."); } catch {}
    }
  }
}
