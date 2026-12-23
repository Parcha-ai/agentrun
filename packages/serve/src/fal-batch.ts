import { batchMembers } from "./runner/paid-receipts.js";
import type { McpCallResult } from "@parcha/agentrun-kernel";
import { FAL_UNPRICED_HOLD_USD, FAL_UNPRICED_LEAST_USD, falReplyBody, type FalBatchItem } from "./fal-price.js";
import { GIVEN_BACK, LEFT_OPEN, paidStep, type PaidBooking } from "./paid-calls.js";

type Row = Record<string, unknown>;
type Share = { usd: number } | { rejected: Row };
type Held = { item: FalBatchItem; id: string; request: Row; usd?: number };
const object = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const micros = (usd: number) => Math.round(usd * 1e6);

/** Allocate in microdollars. A later unknown job's minimum has priority over an earlier job's estimate. */
function sharesOf(items: readonly FalBatchItem[], roomUsd: number, floor: number): Share[] {
  let left = Math.floor(roomUsd * 1e6 + 1e-7);
  const take = (item: FalBatchItem, need: number): Share => {
    const amount = micros(need);
    if (amount > left) {
      const message = `This job needed a $${need} hold with $${left / 1e6} left in the budget.`;
      return { rejected: { index: item.index, status: "rejected", error: { type: "budget_exceeded", message } } };
    }
    left -= amount;
    return { usd: amount / 1e6 };
  };
  const floors = items.map((item) => item.holdUsd === null ? take(item, floor) : undefined);
  const shares = items.map((item, i) => floors[i] ?? take(item, item.holdUsd!));
  for (const share of floors) {
    if (!share || !("usd" in share)) continue;
    const extra = Math.min(left, micros(FAL_UNPRICED_HOLD_USD - floor));
    share.usd = (extra + micros(floor)) / 1e6;
    left -= extra;
  }
  return shares;
}

/** A compacted request has new implicit positions. Map them back before returning the answer or matching a booking. */
function matchedRows(rows: Row[], held: Held[]): Map<number, Row> | undefined {
  const byIndex = new Map<unknown, number>(held.map(({ request, item }, i) => [request.index ?? i, item.index]));
  const ids = new Set<string>();
  const matched = new Map<number, Row>();
  for (const entry of rows) {
    const index = byIndex.get(entry.index);
    if (index === undefined || matched.has(index)) return;
    if (typeof entry.request_id === "string" && entry.submission_replayed !== true) {
      if (ids.has(entry.request_id)) return;
      ids.add(entry.request_id);
    }
    matched.set(index, { ...entry, index });
  }
  return matched;
}

function batchReply(raw: Row, held: Held[], items: readonly FalBatchItem[], shares: Share[], replies: Map<number, Row>): Row {
  const body = falReplyBody(raw);
  const lists = object(body) ? Object.entries(body).filter(([, value]) =>
    Array.isArray(value) && value.length && value.every((row) => object(row) && Number.isInteger(row.index))) : [];
  const list = lists.length === 1 ? lists[0] : undefined;
  const matched = list && matchedRows(list[1] as Row[], held);
  if (matched) for (const [index, row] of matched) replies.set(index, row);
  if (held.length === items.length && (!matched || raw.isError === true)) return raw;
  const results = shares.map((share, i) => {
    if ("rejected" in share) return share.rejected;
    const index = items[i]!.index;
    return replies.get(index) ?? { index, status: "unknown" };
  });
  // An MCP error can be plain text, with no list to merge. Keep the original explanation
  // and local rejections together through the gateway's normal scrub and size checks.
  const errorText = () => (Array.isArray(raw.content) ? raw.content : [])
    .flatMap((block) => object(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n");
  const merged = matched && list && object(body) ? { ...body, [list[0]]: results }
    : raw.isError === true ? { results, server_error: body ?? errorText() }
    : { results };
  return { ...raw, ...(raw.structuredContent ? { structuredContent: merged } : {}), content: [{ type: "text", text: JSON.stringify(merged) }] };
}

/** The batch's booking. A give-back write that fails (the sizing hold's, an unsent job's) is tried once more on the same
 *  step: a failed write leaves the step open to be settled again, and a closed step refuses a second settle, so nothing
 *  is booked twice. Admissions and every other settle go through once. */
export const givingBackTwice = (booking: PaidBooking): PaidBooking => ({
  ...booking,
  admit: (request) => booking.admit(request),
  settle: (id, usd, options) => {
    const write = () => booking.settle(id, usd, options);
    return options?.givenBack ? write().catch(write) : write();
  },
});

export type FalProjection = {
  reply(raw: Row): Row;
  localRejections: ReadonlySet<string>;
  indices: number[];
};

export async function sendFalBatch(options: {
  items: readonly FalBatchItem[];
  args: Row;
  paid: PaidBooking;
  name: string;
  by: string;
  call: string;
  capped: boolean;
  fee: { holdUsd: number; basis: string };
  send(args: Row, unknown: number, project: FalProjection): Promise<McpCallResult>;
  sent(): boolean;
  /** `heldUsd`: what the cap actually holds for the job's step, its share of the call's room (sharesOf); none on a run with
   *  no cap, which holds nothing (paidStep's admittedUsd). */
  book(id: string, item: FalBatchItem, reply: Row | undefined, heldUsd: number | undefined): Promise<void>;
}): Promise<McpCallResult | { refused: string }> {
  const { items, args, name, by, call, fee } = options;
  const paid = givingBackTwice(options.paid);
  const requests = args.requests;
  if (!Array.isArray(requests) || requests.length !== items.length || !requests.every(object)) {
    return { refused: "Each batch job must be an object. Nothing was sent." };
  }
  const floor = options.capped ? FAL_UNPRICED_LEAST_USD : 0;
  const least = items.reduce((min, item) => Math.min(min, item.holdUsd ?? floor), fee.holdUsd);
  // Fit the whole call once, down to its cheapest job. Give back this sizing hold before opening real
  // steps. Each step still has to fit, even if another call has taken room in the meantime.
  const fit = await paidStep(paid, call, { ...fee, name, by, hold: true, least: { usd: least, basis: "the least needed to submit one job" } },
    async (usd) => usd, () => GIVEN_BACK);
  if ("refused" in fit) return fit;
  if (fit.unsettled) return { refused: "The batch reservation could not be released. Nothing was sent." };
  const shares = sharesOf(items, fit.result, floor);
  const held: Held[] = [];
  const replies = new Map<number, Row>();
  try {
    let unknown = 0;
    for (const [at, share] of shares.entries()) {
      if ("rejected" in share) continue;
      const item = items[at]!;
      // What the cap actually holds for the job's step (its share; none on a run with no cap, which holds nothing).
      let admitted: number | undefined;
      const step = await batchMembers.run(new Set(held.map(h => h.id)), () => paidStep(paid, call, { name, by, holdUsd: share.usd, basis: item.basis, pending: true, ...(item.holdUsd === null || item.estimate ? { pendingEstimate: true } : {}), tool: "fal.submit_jobs" },
        async (_usd, admittedUsd) => { admitted = admittedUsd; }, () => LEFT_OPEN));
      if ("refused" in step) return step;
      if (!step.open) return { refused: "A job could not be reserved. Nothing was sent." };
      if (item.holdUsd === null || item.estimate) unknown++;
      held.push({ item, id: step.open, request: requests[at]!, usd: admitted });
    }
    if (!held.length) return { refused: "No batch item fits the budget. Nothing was sent." };
    // Avoid a collision between a compacted implicit position and an explicit index.
    const explicit = new Set(held.map(({ request }) => request.index));
    const collide = held.some(({ request }, i) => request.index === undefined && explicit.has(i));
    if (collide) for (const one of held) one.request = { ...one.request, index: one.item.index };
    return await options.send({ ...args, requests: held.map((one) => one.request) }, unknown, {
      reply: (raw) => batchReply(raw, held, items, shares, replies),
      indices: held.map(({ item }) => item.index),
      // Match only the exact rows sharesOf built for omitted jobs, including their original indices.
      localRejections: new Set(shares.flatMap(share => "rejected" in share ? [JSON.stringify(share.rejected)] : [])),
    });
  } finally {
    if (options.sent()) {
      for (const { id, item, usd } of held) await options.book(id, item, replies.get(item.index), usd);
    } else {
      // Try every release even when an earlier write failed.
      let failed = false;
      for (const { id } of held) await paid.settle(id, 0, { givenBack: true }).catch(() => { failed = true; });
      if (failed) console.warn("[fal] A reservation for an unsent batch could not be released.");
    }
  }
}
