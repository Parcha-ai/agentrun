// Journals of ended runs whose paid tool calls end with no figure, each written the way its path leaves it (the kernel's
// cut of a lost claim's request, a request with no booking at all, a settle with no figure and its receipt, a receipt
// amended by its provider's charge), beside the controls whose calls all have a figure, and a store that reads one of
// them as GET /runs/{run_id}/usage and the run read do (run-usage.ts runUsageOverStore, store-view.ts paidPartsOverStore).
let id = 0;
const e = (conversationId, kind, data) => ({ id: String(++id), conversationId, kind, data });
export const keys = () => [
  e(1, "agentrun.session.key", { key: "harness", conversation: 7 }),
  e(1, "agentrun.session.key", { key: "decisions", conversation: 8 }),
  e(1, "agentrun.session.key", { key: "paid-tools", conversation: 9 }),
];
const usage = (input, output) => ({ input, output, cacheRead: 0, cacheWrite: 0 });
const model = (turn, usd) => [e(7, "runner.request", { turn, model: "claude-sonnet-5-5" }), e(7, "runner.turn", { turn, usd, bookedUsd: usd, tableUsd: usd, usage: usage(100, 10), rule: "answered" })];
export const ENRICH = "monid:faux/person/enrich";
/** A paid call's request, as the kernel writes it at admission (its hold `heldUsd` on a run with a cap). */
const asked = (turn, extra = {}) => e(9, "runner.request", { turn, model: `paid:${ENRICH}`, paid: true, charged_by: "monid", reported: true, ...extra });
/** A paid call answered at `usd`, monid's own figure. */
const charged = (turn, usd) => [asked(turn, { heldUsd: 0.003 }), e(9, "runner.turn", { turn, usd })];

/** Each journal by its name: `ended` runs read as /usage reads them. */
export const KINDS = {
  // Every call has a figure: the control.
  "all-known": () => [...keys(), ...model(1, 0.02), ...charged(1, 0.003)],
  // A lost claim's call, cut by the next claim's booking (runner.ts bookCut: a paid request is booked cut at no known
  // price, never at its hold), beside one answered.
  "lost-claim-cut": () => [...keys(), ...model(1, 0.02), ...charged(1, 0.003), asked(2, { heldUsd: 0.003 }), e(9, "runner.turn", { turn: 2, usd: null, cut: true })],
  // A call with no booking at all: its claim lost on a run with no cap (its next claim never opens the paid session), or
  // the run ended while it was out. No cap held it.
  "never-booked": () => [...keys(), ...model(1, 0.02), ...charged(1, 0.003), asked(2)],
  // A call settled with no figure (monid's answer named its run and no cost), its run's id kept as its receipt.
  "settled-unknown": () => [...keys(), ...model(1, 0.02), ...charged(1, 0.003), asked(2, { heldUsd: 0.003 }), e(9, "runner.turn", { turn: 2, usd: null, awaitingCharge: { key: "monid:run:run0042" } })],
  // The same call, its provider's charge read since (a receipt's amendment, runner.charge): its figure.
  "receipt-amended": () => [...keys(), ...model(1, 0.02), ...charged(1, 0.003), asked(2, { heldUsd: 0.003 }), e(9, "runner.turn", { turn: 2, usd: null, awaitingCharge: { key: "monid:run:run0042" } }), e(9, "runner.charge", { turn: 2, key: "monid:run:run0042", usd: 0.001 })],
  // A call whose hold was given back (never sent), a computer's and a browser's owed time, and a charge sent on the run's
  // own model key with no figure: none of them a call with no figure of its own.
  "not-calls": () => [...keys(), ...model(1, 0.02), ...charged(1, 0.003),
    asked(2, { heldUsd: 0.003 }), e(9, "runner.turn", { turn: 2, usd: 0, givenBack: true }),
    e(9, "runner.request", { turn: 3, model: "paid:compute", paid: true, charged_by: "e2b", tool: "compute", tag: "vcpu", owed: true, heldUsd: 0.012 }), e(9, "runner.turn", { turn: 3, usd: 0.012, bookedUsd: 0.012, rule: "owed" }),
    e(9, "runner.request", { turn: 4, model: "paid:fal", paid: true, charged_by: "fal", on_model_key: true, heldUsd: 0.04 }), e(9, "runner.turn", { turn: 4, usd: null })],
};

const ENDED = Date.UTC(2026, 11, 15, 10, 0, 0);
/** Run run_1 over `entries`, read in one snapshot as runUsageOverStore reads it; `state` its state ("ended" unless said). */
export function storeOf(entries, state = "ended") {
  const run = { id: "run_1", state, endedAt: state === "running" ? null : ENDED, importedFrom: null };
  const conversations = [...new Set(entries.map((one) => one.conversationId))].map((one) => ({ id: one }));
  const page = (items) => ({ items });
  const inside = {
    settings: { get: async () => undefined }, // No runner acknowledgement mismatch for these receipts.
    runs: { get: async () => run, launch: async () => ({ body: { place: { mode: "runner" }, model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } } }) },
    learning: { proposal: async () => undefined },
    readJournal: () => ({
      scanConversations: async () => page(conversations),
      scanEntries: async ({ conversationId }) => page(entries.filter((one) => one.conversationId === conversationId)),
      scanTasks: async () => page([]),
      scanSubmissions: async () => page([]),
    }),
    computerIntervals: { forRun: async () => [] },
    runAttempts: { forRun: async () => [] },
  };
  inside.snapshot = (read) => read(inside);
  inside.origin = inside;
  return inside;
}
