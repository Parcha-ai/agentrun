import type { Client } from "./client";
import type { MessageCaps } from "./liveRun";
import type { Run, RunFile, TimelinePage, TimelineRow, Trigger } from "./v2";

// A made-up team for the stories and the tests: a lead, its workers in every state, and a client that answers for them.
export const NOW = Date.parse("2026-11-18T10:40:00Z");
const iso = (minutesAgo: number, now: number) => new Date(now - minutesAgo * 60_000).toISOString();

export function madeRun(id: string, over: Partial<Run> = {}, now = NOW): Run {
  return {
    sha: null, updated_at: iso(1, now), poll_after_ms: 0, place: { mode: "runner" }, learning_work: { state: "none", runs: [], ended_at: null, deadline_at: null },
    run_id: id, agent_id: "coder", agent_version: 2, revision: "rv2", kind: "agentic", status: "working", state: "working", title: id,
    created_at: iso(40, now), ended_at: null, result: null, error: null, cost: { usd: 0.5, basis: "estimate", charge_state: null, cap_usd: null }, archived_at: null, ...over,
  };
}
const usd = (n: number): Run["cost"] => ({ usd: n, basis: "reported", charge_state: null, cap_usd: null });
const worker = (name: string, over: Partial<Run>, now = NOW): Run => madeRun(`run-${name}`, { labels: { started_by: "lead", worker: name }, team: { lead: "lead", name }, ...over } as Partial<Run>, now);

export const QUESTION = "Should the partial refund email name the items, or only the amount?";
export function madeTeam(now = NOW) {
  const lead = madeRun("lead", { agent_id: "tech-lead", title: "Ship the five checkout tickets", status: "completed", state: "idle", ended_at: iso(2, now), cost: usd(0.94), wake: { trigger_id: "t1", why: "Your workers' news.", at: null } } as Partial<Run>, now);
  const asked_at = iso(3, now);
  return {
    lead,
    asks: worker("refund-copy", { status: "input_required", state: "waiting", title: "Change the refund email so a partial refund reads right. Keep the tone of the other emails.", created_at: iso(14, now), cost: usd(0.62),
      pending: { kind: "question", question: `${QUESTION}\n- Name the items\n- Only the amount`, asked_at, questions: [{ question: QUESTION, multiSelect: false, options: [{ label: "Name the items" }, { label: "Only the amount" }] }] } }, now),
    failed: worker("tax-rounding", { status: "failed", state: "idle", title: "Round tax per line, not on the total. Add a test with three lines.", created_at: iso(30, now), ended_at: iso(24, now), cost: usd(0.21), error: { code: "run_failed", message: "The package registry did not answer.", retryable: false } }, now),
    working: worker("cart-totals", { title: "The cart total is wrong when a coupon and a gift card meet. Find out why, fix it, prove it with a test.", created_at: iso(57, now), cost: usd(1.84) }, now),
    asleep: worker("currency-switch", { status: "completed", state: "idle", title: "Switching the currency must keep the cart. Open a pull request and follow it until it is merged.", created_at: iso(48, now), ended_at: iso(10, now), cost: usd(1.37),
      wake: { trigger_id: "t2", why: "waiting for review", at: null, pull_requests: [{ repository: "acme/shop", number: 212 }] } } as Partial<Run>, now),
    done: worker("address-form", { status: "completed", state: "idle", title: "Make the address form work without a postcode where the country has none.", created_at: iso(52, now), ended_at: iso(5, now), cost: usd(2.1) }, now),
  };
}

/** A lead's start of a worker as the server lists it: refused for `why`, or still to come. */
export const madeStart = (name: string, why: string | null, over: object = {}): Trigger => ({
  id: `start-${name}`, name: `start ${name}`, source: { kind: "schedule" }, target: { kind: "start_run", agent_id: "coder", team: { lead: "lead", name } }, next_at: null, last_run_id: null,
  last_firing: why === null ? null : { status: "failed", error: { message: why } }, ...over,
}) as unknown as Trigger;

let seq = 0;
export const madeRow = (kind: TimelineRow["kind"], summary: string, over: Partial<TimelineRow> = {}): TimelineRow => ({
  id: `row${(seq += 1)}`, seq, kind, summary, text: null, timestamp: iso(5, NOW), created_at: iso(5, NOW), agent_label: null, tool_name: null, tool_use_id: null, tool_status: null,
  tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, ...over,
});
const did = (summary: string) => madeRow("tool_use", summary, { tool_name: "bash" });
const wrote = (text: string) => madeRow("final_answer", text.split("\n")[0]!, { text });

export const madeRows = (): Record<string, TimelineRow[]> => ({
  lead: [madeRow("user_message", "You: Ship the five checkout tickets", { text: "Ship the five checkout tickets" }), madeRow("tool_use", "Started a worker", { tool_name: "team" }), wrote("address-form is merged. tax-rounding failed on a download, I start it again when the registry answers. refund-copy has one question, and it is yours.")],
  "run-cart-totals": [did("Read src/cart/total.ts"), did("Read src/cart/coupon.ts"), madeRow("text_block", "The coupon is applied twice", { text: "The coupon is applied twice" }), did("Edited src/cart/total.ts"), did("Wrote test/coupon-and-gift-card.test.ts"), did("Ran the cart tests"), did("Edited src/cart/total.ts"), did("Running the cart tests")],
  "run-currency-switch": [wrote("Pull request 212 is open and all its checks passed. The cart keeps its lines and prices them again in the new currency.")],
  "run-address-form": [wrote("Pull request 209 is merged.\n\n3 files changed, 41 tests pass. Countries without postcodes no longer ask for one, and an old saved address keeps what it had.")],
});

export const CAPS: MessageCaps = { features: { messages: { steer: true, answer: true, follow_up: true, steer_workflow_runs: false } }, harnesses: [{ id: "pi", available: true, steer: true }] };
const file = (path: string) => ({ path, size_bytes: 900, media_type: "text/plain" }) as unknown as RunFile;

/** A client that answers for `lead` and `workers`: only what the run's page and its team ask. */
export function madeClient(lead: Run, workers: readonly Run[], rows: Record<string, TimelineRow[]> = madeRows(), over: Partial<Record<keyof Client, unknown>> = {}): Client {
  const every = [lead, ...workers];
  const run = (id: string) => every.find((r) => r.run_id === id) ?? Promise.reject(new Error("No such run"));
  const base = {
    getRun: async (id: string) => run(id),
    listRuns: async (_limit: number, _cursor: string | null, filter: { label?: string; archived?: boolean } = {}) => ({ runs: filter.archived ? [] : workers.filter((w) => `started_by:${w.labels?.started_by}` === filter.label), next_cursor: null }),
    getTimeline: async (id: string, { after, waitMs, signal }: { after?: number; waitMs?: number; signal?: AbortSignal } = {}): Promise<TimelinePage> => {
      const r = await run(id);
      if (after !== undefined && waitMs) await new Promise((done) => { signal?.addEventListener("abort", done, { once: true }); });
      return { run_id: id, status: r.status, state: r.state, cost: r.cost, rows: after === undefined ? rows[id] ?? [] : [], drop: [], reset: after === undefined, unchanged: after !== undefined, final: r.status !== "working", has_more: false, next_after: 1 } as TimelinePage;
    },
    listFiles: async (id: string) => ({ run_id: id, files: id === "run-address-form" ? [file("out/change.patch"), file("out/notes.md")] : [], complete: true, truncated: false }),
    listRevisions: async (agent: string) => ({ revisions: every.filter((r) => r.agent_id === agent).slice(0, 1).map((r) => ({ revision: r.revision, definition: {} })), next_cursor: null }),
    listTriggers: async () => ({ triggers: [] }),
    fileUrl: () => undefined,
  };
  return new Proxy({ ...base, ...over }, { get: (held, key) => (key in held ? held[key as keyof typeof held] : async () => null) }) as unknown as Client;
}
