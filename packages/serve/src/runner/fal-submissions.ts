// A submission is evidence of identity, never permission to call a tool.
import { createHash, createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { AwaitingCharge } from "@parcha/agentrun-kernel";
import { TOOL_SESSION, type RunCapOptions } from "@parcha/agentrun-kernel/kernel/cap";
import { seal, unseal } from "../sealing.js";
import type { Claim, Store } from "../store/store.js";
import { turnRate } from "../turn-rates.js";
import { FAL_REQUEST_ID, falPendingStatus } from "../fal-price.js";
import { journalEntries } from "./journal-reader.js";
import { protectedMicros, runnerLedgerKey, type Row } from "./runner-ledger.js";

export interface FalEvidence {
  store: Store;
  claim: Claim;
  turnRates: unknown;
  sealKey: Buffer;
  tickets: NonNullable<RunCapOptions["pendingTickets"]>;
  generation(server: string): number | null | undefined;
  allow(name: string, args: Record<string, unknown>): Promise<boolean>;
}

type Ticket = FalEvidence["tickets"] extends Map<string, infer T> ? T : never;
type Item = Record<string, unknown>;
export type Submission = {
  server: string;
  target: string;
  endpoint: string;
  requestId: string;
  index: number;
  ordinal: number;
  tool: string;
};
type Quoted = Submission & { atHoldUsd: number | null };
type Binding = Quoted & Ticket & {
  runId: string;
  epoch: number;
  turnId: string;
  conversation: number;
  start: number;
  pending: number;
  rate: number;
  micros: number;
  estimate: boolean;
  receipt: AwaitingCharge;
};

export const falReceiptKey = (run: string | undefined, server: string, id: string) =>
  createHash("sha256").update(JSON.stringify(["fal-mcp", run, server, id])).digest("hex");

export function dispatchTarget(owner: FalEvidence, server: string, pin: unknown, credentials: unknown) {
  const generation = owner.generation(server);
  if (generation === undefined || !credentials || !pin) return;
  return createHmac("sha256", owner.sealKey)
    .update(JSON.stringify(["fal-target", server, pin, generation, credentials])).digest("hex");
}

const object = (value: unknown): value is Item => value !== null && typeof value === "object" && !Array.isArray(value);

// The usual provider readers may prefer one view or take the first item. Here
// two representations have to agree before we select any member.
function bodyOf(raw: Item) {
  if (raw.isError) return;
  let body: unknown = raw.structuredContent;
  if (raw.content !== undefined) {
    if (!Array.isArray(raw.content)) return;
    if (raw.content.length) {
      if (raw.content.length !== 1 || raw.content[0]?.type !== "text" || typeof raw.content[0].text !== "string") return;
      let text: unknown;
      try { text = JSON.parse(raw.content[0].text); } catch { return; }
      if (body !== undefined && !isDeepStrictEqual(body, text)) return;
      body = text;
    }
  }
  return object(body) ? body : undefined;
}

function rowsOf(body: Item, batch: boolean) {
  // A single result may include empty media or log lists. Keep the entire
  // entry for the result checks, but never select among competing job lists.
  const lists = Object.entries(body).filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]));
  if (!batch) return lists.every(([name, value]) =>
    (name === "media" || name === "logs") && value.length === 0) ? [body] : undefined;
  if (Object.hasOwn(body, "request_id") || lists.length !== 1 ||
      (body.submission_replayed !== undefined && body.submission_replayed !== false)) return;
  const [name, rows] = lists[0]!;
  if ((name !== "jobs" && name !== "results") || !rows.every(object)) return;
  if (body.endpoint_id !== undefined && rows.some(row => row.endpoint_id !== body.endpoint_id)) return;
  return rows;
}

export function submitted(raw: Item, server: string, target: string, tool: string, args: Item, indices?: number[]) {
  const body = bodyOf(raw);
  const batch = tool === "submit_jobs";
  const requests = batch ? args.requests : [args];
  if (!body || !Array.isArray(requests) || !requests.every(object)) return;
  if (indices && (indices.length !== requests.length || new Set(indices).size !== indices.length ||
      indices.some(i => !Number.isSafeInteger(i) || i < 0))) return;
  const rows = rowsOf(body, batch);
  if (!rows || rows.length !== requests.length) return;
  const result = new Map<string, Submission>();
  const seen = new Set<number>();
  const ids = new Set<string>();
  for (const [ordinal, request] of requests.entries()) {
    const wire = request.index ?? ordinal;
    const index = indices?.[ordinal] ?? wire;
    if (typeof index !== "number" || typeof wire !== "number" || !Number.isSafeInteger(index) || !Number.isSafeInteger(wire) || wire < 0 || seen.has(wire)) return;
    seen.add(wire);
    const row = batch ? rows.find(item => item.index === wire) : body;
    if (!row || (row.submission_replayed !== undefined && row.submission_replayed !== false)) return;
    const requestId = row.request_id;
    if (!requestId && row.status === "rejected") continue;
    const endpoint = request.endpoint_id;
    if (typeof requestId !== "string" || !FAL_REQUEST_ID.test(requestId) || ids.has(requestId) ||
        typeof endpoint !== "string" || !endpoint || endpoint !== row.endpoint_id) return;
    // Terminal siblings still consume their id. A pending member cannot reuse it.
    ids.add(requestId);
    if (!falPendingStatus(row.status) || row.terminal === true || Object.hasOwn(row, "result")) continue;
    result.set(requestId, { server, target, tool: batch && indices ? "fal.submit_jobs" : "fal." + tool + ".single",
      requestId, endpoint, index, ordinal });
  }
  return result;
}

export function exactRead(job: Submission, method: string, args: unknown) {
  if (!object(args) || Object.keys(args).length !== 1) return false;
  if (method === "get_submission") return args.request_id === job.requestId;
  return method === "wait_for_jobs" && Array.isArray(args.request_ids) &&
    args.request_ids.length === 1 && args.request_ids[0] === job.requestId;
}

export function checkedAnswer(job: Submission, method: string, raw: Item) {
  const body = bodyOf(raw);
  if (!body) return;
  const rows = rowsOf(body, method === "wait_for_jobs");
  if (rows?.length !== 1) return;
  const row = rows[0]!;
  if (row.request_id === job.requestId && row.endpoint_id === job.endpoint && (row.submission_replayed === undefined || row.submission_replayed === false)) return row;
}

type RecordData = {
  key?: string; conversation?: number; turn?: number; ledgerId?: string; paid?: boolean; pending?: boolean;
  hold?: boolean; owed?: boolean; model?: string; tool?: string; charged_by?: string; heldUsd?: number;
  pendingEstimate?: boolean; awaitingCharge?: AwaitingCharge;
};

async function match(owner: FalEvidence, ticket: Ticket, submission: Quoted, receipt: AwaitingCharge) {
  const { store, claim } = owner;
  const { runId, epoch } = claim;
  const { ledgerId, turn, heldUsd, key } = ticket;
  if (!ledgerId || !Number.isSafeInteger(turn) || turn <= 0 || !Number.isFinite(heldUsd) || heldUsd <= 0 ||
      key !== receipt.key || key !== falReceiptKey(runId, submission.server, submission.requestId)) return;
  const position = (await store.runs.timelineActivity(runId))?.[0];
  if (position === undefined) return;
  const entries = await journalEntries(store.readJournal(runId, { light: true, keep: 256 }), BACKGROUND_CONTEXT);
  type Entry = typeof entries[number];
  const data = (e: Entry) => (e.data ?? {}) as RecordData;
  const tools = entries.filter(e => e.conversationId === ROOT_CONVERSATION_ID && e.kind === "agentrun.session.key" && data(e).key === TOOL_SESSION);
  if (tools.length !== 1) return;
  const conversation = data(tools[0]!).conversation;
  if (conversation === undefined || !Number.isSafeInteger(conversation)) return;
  const group = entries.filter(e => Number(e.conversationId) === conversation && data(e).turn === turn);
  const starts = group.filter(e => e.kind === "runner.request");
  const links = group.filter(e => e.kind === "runner.pending");
  if (starts.length !== 1 || links.length !== 1 || group.some(e => e.kind === "runner.turn" || e.kind === "runner.charge")) return;
  const request = data(starts[0]!);
  if (entries.some(e => (e.kind === "runner.request" && e !== starts[0] && data(e).ledgerId === ledgerId) ||
      (e !== links[0] && e.kind.startsWith("runner.") && (data(e).awaitingCharge?.key === key || data(e).key === key)))) return;
  if (request.paid !== true || request.pending !== true || request.owed || request.hold ||
      request.ledgerId !== ledgerId || request.tool !== submission.tool || request.charged_by !== submission.server ||
      request.heldUsd !== heldUsd || !isDeepStrictEqual(data(links[0]!).awaitingCharge, receipt)) return;
  if (submission.atHoldUsd === null ? (!request.pendingEstimate || receipt.ceilingUsd !== undefined)
      : (!Number.isFinite(submission.atHoldUsd) || submission.atHoldUsd !== receipt.ceilingUsd)) return;
  const start = Number(starts[0]!.id), pending = Number(links[0]!.id);
  if (!Number.isSafeInteger(start) || start <= 0 || !Number.isSafeInteger(pending) || pending <= start) return;
  const attempts = await store.runAttempts.forRun(runId);
  if (![start, pending].every(id => attempts.findLast(a => a.journalFrom <= id)?.epoch === epoch)) return;
  const boundaries = await store.usageSnapshots.turns(runId);
  if (new Set(boundaries.map(t => t.turnId)).size !== boundaries.length ||
      !boundaries.every((t, i) => t.turnId && Number.isSafeInteger(t.afterEpoch) &&
        (i === 0 ? t.afterEpoch === 0 : t.afterEpoch > boundaries[i - 1]!.afterEpoch))) return;
  const turnId = boundaries.findLast(t => t.afterEpoch < epoch)?.turnId;
  const row = await store.settings.get(runnerLedgerKey(runId)) as Row | undefined;
  const step = row?.open[ledgerId];
  const rate = turnRate(owner.turnRates, runId, true)(submission.server, "tools");
  if (!turnId || !row || row.epoch !== epoch || row.turn?.id !== turnId || !step ||
      step.meter !== "tools" || step.ledgerId !== ledgerId || step.rate !== rate || !(rate > 0) ||
      step.hold || step.receipt || step.unpriced || step.admittedUsd !== undefined || row.charges?.[ledgerId] ||
      (step.by !== undefined && step.by !== submission.server) || step.usd !== protectedMicros(heldUsd, rate) ||
      Object.entries(row.awaiting ?? {}).some(([k, other]) => k === key || other.ledgerId === ledgerId)) return;
  const binding: Binding = { ...submission, ledgerId, turn, heldUsd, key, runId, epoch, turnId, conversation, start, pending,
    rate, micros: step.usd, estimate: !!request.pendingEstimate, receipt };
  return { binding, position };
}

// One sealed manifest per run. A successor needs new ownership proof. These
// reads intentionally accept only a still-open job under its original claim.
export function submissionStore(owner: FalEvidence) {
  const { store, sealKey, claim } = owner;
  const name = "fal-submissions." + claim.runId;
  const aad = JSON.stringify(["fal-submissions", 1, claim.runId]);
  type Manifest = { jobs: Binding[]; conflicts: string[] };
  function unpack(value: unknown): Manifest {
    if (typeof value !== "string") throw Error("Unreadable submission");
    return JSON.parse(unseal(sealKey, Buffer.from(value, "base64"), aad).toString());
  }
  let writes = Promise.resolve();
  async function save(ticket: Ticket, job: Quoted, receipt: AwaitingCharge) {
    const proof = await match(owner, ticket, job, receipt);
    if (!proof) return;
    const before = await store.settings.get(name);
    const state: Manifest = before === undefined ? { jobs: [], conflicts: [] } : unpack(before);
    const old = state.jobs.filter(b => b.key === ticket.key || b.ledgerId === ticket.ledgerId);
    if (old.length) {
      if (old.length === 1 && isDeepStrictEqual(old[0], proof.binding)) return;
      state.conflicts.push(ticket.key, ...old.map(b => b.key));
    } else state.jobs.push(proof.binding);
    const next = seal(sealKey, Buffer.from(JSON.stringify(state)), aad).toString("base64");
    const fence = { ...claim, journalNextSeq: proof.position };
    if (before === undefined) await store.settings.putIfAbsent(name, next, undefined, fence);
    else await store.settings.replaceIf(name, before, next, fence);
  }
  return {
    remember(id: string, job: Quoted, receipt: AwaitingCharge) {
      const ticket = owner.tickets.get(id);
      owner.tickets.delete(id);
      if (!ticket) return;
      // Evidence is optional. A failed write must never retry the submit or
      // prevent its normal settlement, including later members of a batch.
      return writes = writes.then(() => save(ticket, job, receipt)).catch(() => {});
    },
    async current(key: string) {
      const state = unpack(await store.settings.get(name));
      const jobs = state.jobs.filter(b => b.key === key);
      if (jobs.length !== 1 || state.conflicts.includes(key)) return;
      const job = jobs[0]!;
      const now = await match(owner, job, job, job.receipt);
      if (now && isDeepStrictEqual(job, now.binding) &&
          (await store.runs.timelineActivity(claim.runId))?.[0] === now.position &&
          await store.runs.heldAt(claim.runId) === claim.epoch) return job;
    },
  };
}
