import { decisionLedger, type PaidBooking } from "../paid-calls.js";
import { chargeOf, estimateOf, type MonidAnswer, type monidClient, uncharged } from "../monid.js";
import { digest, DirectRefusal, dispatchTool, flushDirect, observation, type DirectTools, type Singleton } from "../direct-tools.js";
import type { Json } from "../validate.js";

export function receipts(tools: DirectTools, paid: PaidBooking, client: ReturnType<typeof monidClient>, signal: AbortSignal) {
  const receipt = (id: string) => ({ key: "monid:run:" + id });
  const micros = (usd: number) => Math.round(usd * 1e6);
  const metered = async (c: Singleton, runId: string | undefined, amount: number | undefined) =>
    tools.journal.record({ ...observation(c, amount === undefined ? "not_charged" : "metered", runId),
      actual_provider_micros: micros(amount ?? 0), billable: amount !== undefined });
  const replay = async (c: Singleton, original?: MonidAnswer): Promise<MonidAnswer> => {
    const events = await tools.journal.history(c);
    const last = events.findLast(e => e.decision_id === c.decision_id && e.provider_request_id);
    if (last?.outcome === "accepted") {
      const id = last.provider_request_id!;
      const found = await client.lookup(id, signal);
      if (found) {
        const amount = chargeOf(found);
        if (amount !== null) {
          const charge = amount ?? 0;
          const confirmed = await decisionLedger(tools.runner, paid).amend?.(receipt(id).key, async () => charge);
          if (confirmed !== charge) return original ?? found;
          await metered(c, id, amount);
          await flushDirect({ ...tools, key: c });
          return found;
        }
      }
    }
    return original ?? { error: "This call already has a dispatch. It was not sent again.", ...(last && { runId: last.provider_request_id }) };
  };
  return { replay, metered, receipt, micros };
}

export async function directMonid(tools: DirectTools, paid: PaidBooking, signal: AbortSignal,
  operation: string, call_id: string, body: { provider: string; endpoint: string; input: Json },
  client: ReturnType<typeof monidClient>, pin: number | null,
  inspect: () => Promise<{ usd: number | null } | { answer: MonidAnswer }>,
  going: () => Promise<string | undefined>, unsent?: () => Promise<void>): Promise<MonidAnswer> {
  // Snapshot what will actually go on the wire. A mutable tool argument
  // cannot change the request after inspection or assessment.
  const request = JSON.parse(JSON.stringify(body));
  const action = { call_id, carrier: "monid", provider: "monid", operation, input_digest: digest(request) };
  const journal = tools.journal;
  const { receipt, metered, replay, micros } = receipts(tools, paid, client, signal);
  let estimate: number | undefined;
  let probe: string | undefined;
  let refundable = false;
  const beforeClaim: NonNullable<DirectTools["beforeClaim"]> = async (...args) => {
    await tools.beforeClaim?.(...args);
    const [c] = args;
    if (!("call_id" in c) || c.call_id !== call_id || c.input_digest !== action.input_digest) throw new DirectRefusal("call_conflict");
    if (pin !== null) {
      const fresh = await inspect();
      if ("answer" in fresh || (fresh.usd === null) !== c.estimated ||
          (fresh.usd !== null && (micros(fresh.usd) !== c.provider_micros || micros(fresh.usd) > micros(pin)))) {
        throw new DirectRefusal("Monid price changed before dispatch.");
      }
    }
    const refused = await going();
    if (refused !== undefined) throw new DirectRefusal(refused);
    refundable = true;
  };
  try {
    for (;;) {
      const replace = probe;
      let pending: Singleton | undefined;
      const answer = await dispatchTool({ ...tools, beforeClaim }, paid, signal, action, async () => {
        const price = pin === null ? { usd: null } : await inspect();
        if ("answer" in price) throw new DirectRefusal("inspection unavailable");
        if (price.usd !== null && pin !== null && micros(price.usd) > micros(pin)) throw new DirectRefusal("price exceeds pin");
        return { provider_micros: micros(price.usd ?? estimate ?? 0), estimated: price.usd === null, quote_basis: "live" };
      }, async (c, booking): Promise<MonidAnswer> => {
        const unused = async (reason: string) => {
          await booking.release();
          await journal.record({ ...observation(c, "unsent"), reason, billable: false });
        };
        if (signal.aborted) {
          await unused("not_sent");
          return uncharged({ error: "Monid dispatch interrupted." });
        }
        let acceptedId: string | undefined;
        const accepted = async (id: string) => {
          await journal.record(observation(c, "accepted", id));
          await booking.remember(call_id, receipt(id));
          acceptedId = id;
        };
        refundable = false;
        const result = await client.run({ ...request, maxCost: c.provider_micros! / 1e6 }, signal, accepted);
        const amount = chargeOf(result);
        const id = typeof result.runId === "string" && result.runId ? result.runId : acceptedId;
        if (acceptedId && id !== acceptedId) throw new Error("Monid run changed");
        const price = estimateOf(result);
        if (!probe && c.estimated && c.provider_micros === 0 && !id && amount === undefined && price !== undefined && price > 0) {
          refundable = true;
          await unused("max_cost_exceeded");
          estimate = price;
          probe = c.decision_id;
        } else if (amount === null) {
          if (!id) {
            await journal.record(observation(c, "uncertain"));
            return result;
          }
          if (!acceptedId) await accepted(id);
          await booking.awaiting(call_id, receipt(id));
          pending = c;
          return result;
        } else {
          if (amount === undefined) await booking.release();
          else await booking.settle(call_id, micros(amount));
          await metered(c, id, amount);
        }
        return result;
      }, replay, replace);
      if (pending && !signal.aborted) return replay(pending, answer);
      if (!replace && probe) continue;
      return answer;
    }
  } catch (error) {
    if (!(error instanceof DirectRefusal)) throw error;
    return uncharged({ error: error.message });
  } finally {
    if (refundable) await unsent?.();
  }
}
