// Only the trusted resolver can quote a resolved operation or certify its receipt.
// No price, route, hold or outcome comes from the model's arguments.
import { createHash, randomUUID } from "node:crypto";
import { recoverToolBooking } from "./paid-calls.js";
import { readUsageHead } from "./store/usage-snapshots.js";
import { canonical } from "./store/agent-body.js";
import { itemsOf, type Candidate, type Observation, type ToolItem, type ToolKey, type ToolDecision } from "./store/tool-admission.js";
import { admitTool, deliverToolOutcomes, flushToolOutcomes, type Admission } from "./tool-admission.js";

type Row = Record<string, unknown>;
type Binding = Pick<ToolItem, "call_id" | "input_digest">;
type Resolution = { server: string; tool: string; args: Row; bindings: Binding[]; batch_id?: string };
type Result = Pick<Observation, "call_id" | "record_id" | "actual_provider_micros" | "provider_request_id">
  & { outcome: "accepted" | "uncertain" | "not_charged" | "metered" };

export type McpApproval = { item_count: number; rated_total_micros: number | null };

export interface McpTools extends Omit<Admission, "signal" | "beforeClaim"> {
  version: 1;
  /** Classify the operation locally, before resolving prices. Return all
   * ordered members, or undefined for a singleton. */
  group(input: { server: string; name: string; tool: string; args: Row }): readonly Row[] | undefined;
  key: ToolKey & { claim_epoch: number };
  /** Read-only. Validate the pinned destination, resolve aliases and sign each
   * ordered input. Unsupported operations must fail here, before authorization. */
  resolve(input: Resolution, signal: AbortSignal): Promise<readonly ToolItem[]>;
  observe(candidate: Candidate, reply: Row, signal: AbortSignal): Promise<readonly Result[]>;
}

const hash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const invalid = () => new Error("Invalid MCP admission binding.");
const unknown = () => new Error("MCP outcome unknown. Do not repeat the call.");

function bindingsOf(tools: McpTools, server: string, name: string, tool: string, args: Row, call: string) {
  const limit = (size: number) => {
    if (size > 64) throw new Error("MCP batch exceeds 64 items. Nothing was sent.");
  };
  if (name === "submit_jobs") {
    if (!Array.isArray(args.requests)) throw invalid();
    limit(args.requests.length);
  }
  const batch = tools.group(structuredClone({ server, name, tool, args }));
  if (batch !== undefined) {
    if (!Array.isArray(batch) || !batch.length) throw invalid();
    limit(batch.length);
    if (batch.some(v => !v || typeof v !== "object" || Array.isArray(v))) throw invalid();
  }
  if (name === "submit_jobs" && (!batch || canonical(batch) !== canonical(args.requests))) throw invalid();
  const digest = hash([server, name, tool, args]);
  // Ordinals distinguish even two equal inputs. Keep the same first slot if a
  // replay changes the envelope from a batch to a singleton or vice versa.
  const bindings = (batch ?? [args]).map((input, index) => ({
    call_id: "mcp-" + hash([call, index]), input_digest: batch ? hash([digest, input]) : digest,
  }));
  return { bindings, ...(batch ? { batch_id: "batch-" + hash(call) } : {}) };
}

export async function dispatchMcp(tools: McpTools, server: string, name: string, tool: string, args: Row, call: string,
  signal: AbortSignal, approve: ((quote: McpApproval) => Promise<string | undefined>) | undefined, invoke: (meta: Row) => Promise<Row>, refusedBeforeSend: (error: unknown) => boolean) {
  const { journal, key, host } = tools;
  const group = bindingsOf(tools, server, name, tool, args, call);
  const { bindings, batch_id } = group;
  await flushToolOutcomes(journal, host, key, signal, tools.log, "mcp");
  const saved = await journal.lookup({ ...key, ...(batch_id ? { batch_id } : { call_id: bindings[0]!.call_id }) });
  let replace: string | undefined;
  if (saved) {
    if (itemsOf(saved.candidate).length !== bindings.length ||
        itemsOf(saved.candidate).some((item, i) => item.input_digest !== bindings[i]!.input_digest)) throw invalid();
    // A concurrent replay cannot take the original sender's place. A new
    // claim can retire an unused generation, never one that might have left.
    if (saved.candidate.claim_epoch >= key.claim_epoch) {
      if (saved.decision && saved.decision.decision !== "allow") throw new Error(saved.decision.decision);
      if (saved.state === "unsent") throw new Error("MCP call was not sent.");
      throw unknown();
    }
    if (!saved.decision && !saved.retired) await journal.cancelAssessment(saved.candidate);
    else if (saved.state === "ready") await journal.retire(saved.candidate, key.claim_epoch, "stale_claim");
    else if (saved.state !== "unsent") {
      await recoverToolBooking(tools, saved.candidate, key.claim_epoch, false);
      throw unknown();
    }
    await deliverToolOutcomes(journal, host, key, signal, bindings.map(i => i.call_id));
    replace = saved.candidate.decision_id;
    await recoverToolBooking(tools, saved.candidate, key.claim_epoch, true);
  }
  signal.throwIfAborted();
  const items = [...await tools.resolve(structuredClone({ server, tool, args, ...group }), signal)];
  if (items.length !== bindings.length || items.some((item, i) =>
    item.call_id !== bindings[i]!.call_id || item.input_digest !== bindings[i]!.input_digest ||
    item.carrier !== "mcp" || item.estimated !== false || "items" in item || "batch_id" in item)) throw invalid();
  const request = batch_id ? { ...key, batch_id, items } : { ...items[0]!, ...key };
  const beforeClaim = async (candidate: Candidate, decision: ToolDecision) => {
    const portions = "items" in decision ? decision.items : [decision];
    const refusal = await approve?.({
      item_count: itemsOf(candidate).length,
      rated_total_micros: portions.reduce<number | null>((sum, p) =>
        sum === null || p.rated_cost_micros === null ? null : sum + p.rated_cost_micros, 0),
    });
    if (refusal !== undefined) throw new Error("MCP call was not approved.");
  };
  const read: Admission["read"] = async (tx, id) => {
    if ((await readUsageHead(tx, id))?.turnId !== key.turn_id) throw new Error("MCP turn binding changed.");
    return tools.read(tx, id);
  };
  let sent = false, received: Row | undefined;
  try {
    const answer = await admitTool({ ...tools, signal, read, beforeClaim }, request, async (c, booking, d) => {
      const portions = "items" in d ? d.items : [d];
      const terms = itemsOf(c).map(({ call_id, input_digest, quote_id }, i) => ({
        call_id, input_digest, quote_id, provider_ceiling_micros: portions[i]!.provider_ceiling_micros,
        reserved_provider_micros: portions[i]!.reserved_provider_micros,
      }));
      sent = true;
      const reply = received = await invoke({ "agentrun.dev/admission": {
        decision_id: c.decision_id, ...(batch_id ? { batch_id } : {}), items: terms, valid_until: d.valid_until,
      } }).catch(async (error: unknown) => {
        // A local refusal after the journal claim but before the first request left. Close each
        // admitted item at zero. A lost reply still follows the uncertain-outcome path.
        if (!refusedBeforeSend(error)) throw error;
        sent = false;
        for (const { call_id, input_digest, quote_id } of terms) {
          await journal.record({ ...key, decision_id: c.decision_id, call_id, input_digest, quote_id,
            ...(batch_id ? { batch_id } : {}), outcome: "not_charged", actual_provider_micros: 0, record_id: randomUUID() });
        }
        await booking.release();
        throw error;
      });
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
      const measured = new Map<string, number>();
      for (const { call_id, input_digest, quote_id, provider_micros } of itemsOf(c)) {
        let event: Result = seen.get(call_id) ?? { call_id, outcome: "uncertain", record_id: randomUUID() };
        // Keep the admitted rating (including floors and sponsorship) within
        // the hold. An unquoted meter or overage needs a fresh rating.
        if (event.outcome === "metered" && (provider_micros === null || event.actual_provider_micros! > provider_micros)) {
          const actual = event.actual_provider_micros!;
          const rated = actual === 0 ? 0 : booking.measuredMicros(call_id, actual);
          if (rated === undefined) {
            event = { ...event, outcome: "uncertain" };
            seen.set(call_id, event);
          } else measured.set(call_id, rated);
        }
        await journal.record({ ...event, ...key, decision_id: c.decision_id, call_id, input_digest, quote_id,
          ...(batch_id ? { batch_id } : {}) });
      }
      let unsettled = false;
      for (const { call_id, route } of itemsOf(c)) {
        const event = seen.get(call_id);
        if (!event) continue;
        try {
          if (event.outcome === "not_charged") await booking.settle(call_id, 0, 0);
          if (event.outcome === "metered") await booking.settle(call_id, route === "gateway" ? 0 : event.actual_provider_micros!, measured.get(call_id));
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
  }
}
