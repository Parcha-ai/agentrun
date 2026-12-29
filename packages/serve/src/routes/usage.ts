// GET /usage keeps meter reads local to the server that owns the store.
import type { Context } from "@earendil-works/chord/context";
import { ApiError } from "../errors.js";
import { type CostBasis, joinedBasis } from "../runner/metrics.js";
import type { Store } from "../store/store.js";
import { metersOverStore } from "../store-reads/cap.js";
import { learningSpendOverStore } from "../store-reads/learning.js";
import type { RunRowView } from "../store-reads/runs.js";
import { runLines } from "../usage-lines.js";

interface UsageDeps {
  readonly store: Store;
  readonly ctx: Context;
  readonly agents: {
    request<T>(read: () => Promise<T>): Promise<T>;
    readonly store: { listRuns(): Promise<RunRowView[]> };
  };
}

// How many runs' marks one read asks for: well under either store's limit on a statement's parameters.
const MARKS_A_READ = 1000;
/** The mark of a run that has none, being purged: no run's list_mark is below zero. */
const PURGED = -1;

export function usageRoute({ store, ctx, agents }: UsageDeps) {
  // Each ended run's meters, over the one store (store-reads/cap metersOverStore, cap.ts meterFiguresFrom over A's journal),
  // kept: one entry a run, the newest, used only while the run's mark is the one it was read under. The mark is its row's
  // list_mark, which every commit to its journal moves in the same transaction, after its end too (a paid call booked or
  // corrected, a round that ends it again at the same end time and cost). A purged run has no mark: PURGED. A run whose
  // journal cannot be read leaves it all tokens.
  const endedMeters = new Map<string, { readonly mark: number; readonly meters: Awaited<ReturnType<typeof metersOverStore>> }>();
  const metersOf = async (row: { id: string; endedAt?: string | null }, mark: number) => {
    // A live run's known subtotal can change while its total stays null: it is read each time, and not kept.
    const kept = row.endedAt ? endedMeters.get(row.id) : undefined;
    if (kept?.mark === mark) return kept.meters;
    // An ended run's meter figures over the one store: cap.ts meterFiguresFrom over A's journal, its paid tools' charges
    // folded back from the paid-tools session (store-reads/journal withPaidCosts).
    const meters = await metersOverStore(store, row.id, ctx);
    if (row.endedAt) endedMeters.set(row.id, { mark, meters });
    return meters;
  };
  // The marks of the runs `ids`, MARKS_A_READ to a read and no journal read. Read before any of their journals, so a
  // write that lands meanwhile leaves what is kept under the older mark.
  const marksOf = async (ids: readonly string[]) => {
    const marks = new Map<string, number>();
    for (let from = 0; from < ids.length; from += MARKS_A_READ) {
      for (const read of await store.runs.listings(ids.slice(from, from + MARKS_A_READ))) marks.set(read.id, read.listMark);
    }
    return marks;
  };

  async function usage(url: URL) {
    const now = new Date();
    const fromText = url.searchParams.get("from");
    const toText = url.searchParams.get("to");
    const from = fromText === null ? Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) : Date.parse(fromText);
    const to = toText === null ? now.getTime() : Date.parse(toText);
    if (!Number.isFinite(from) || !Number.isFinite(to)) throw new ApiError("bad_request", "from and to are RFC 3339 times");
    const group = url.searchParams.get("group_by") ?? "meter";
    if (!["meter", "agent", "key", "day", "region"].includes(group)) throw new ApiError("bad_request", "group_by is meter, agent, key, day or region");
    const lines = new Map<string, { usd: number; unpriced: number }>();
    // Tool calls run with no price (an MCP tool its owner set none for): outside every cost, counted on `tools`.
    let notMetered = 0;
    const total = { usd: 0, unpriced: 0 };
    // How the runs' costs in the window were reached (metrics.ts joinedBasis over each run's costBasis).
    const bases: CostBasis[] = [];
    // The browser_time line's seconds: its ended runs' (their stores keep each charge's), none once a live run is in it.
    let browserSeconds: number | null = 0;
    // A cost that is unknown adds no dollars, so no sum turns unknown; it is counted as unpriced instead, so it never
    // passes as $0.
    const add = (key: string, usd: number | null) => {
      const line = lines.get(key) ?? lines.set(key, { usd: 0, unpriced: 0 }).get(key)!;
      for (const sum of [line, total]) {
        if (usd === null) sum.unpriced++;
        else sum.usd += usd;
      }
    };
    // A line's key for the ledger's entries, as each run's is above: by agent, by day, by meter, or one line.
    const lineKey = (agent: string, at: string, meter: string) => (group === "agent" ? agent : group === "day" ? at.slice(0, 10) : group === "meter" ? meter : "local");
    // The runs the caller may see (agents.request), of the window.
    const rows = (await agents.request(() => agents.store.listRuns())).filter((row) => {
      const at = Date.parse(row.startedAt);
      return at >= from && at < to;
    });
    // Only for the ended runs whose meters are read below.
    const marks = await marksOf(rows.filter((row) => row.endedAt && (group === "meter" || (row.costUsd ?? null) === null)).map((row) => row.id));
    for (const row of rows) {
      // A running run's cost is its booked-so-far spend (store-reads/runs listRuns reads it over the store with
      // spentOverStore); an ended run's is its stored cost. A null cost (a running run with none yet) counts unpriced.
      const usd = row.costUsd ?? null;
      bases.push(row.costBasis);
      const key = group === "agent" ? row.agent : group === "day" ? row.startedAt.slice(0, 10) : group === "meter" ? "tokens" : "local";
      // By meter, what a run's paid tools charged (monid's) is `tools`, its browser session time `browser_time`, its
      // computers' time `compute_time`, the rest `tokens`, all from the same records: a live run's rows (a call still marked is no charge), else its store as it
      // ended (a call a crash cut makes `tools` unknown, never `tokens`). An unknown meter counts the run as unpriced on it.
      // An ended run's are its store's figures (metersOf keeps them, never its timeline), read for its lines by meter and,
      // by any group, for what a run of unknown cost is known to have spent. Read once per run (the store read is async): by
      // meter (its lines and its not-metered calls), and for any group of a run of unknown cost (its known so-far).
      const all = group === "meter" || usd === null ? await metersOf(row, marks.get(row.id) ?? PURGED) : undefined;
      const read = (group === "meter" && usd !== 0) || usd === null ? all : undefined;
      // A run whose cost is unknown still spent what is known of it (so_far: each meter's known dollars): that is in the
      // total and its lines, and the run is counted unpriced, so a total is never below a line of its own and reads as
      // the lower bound unpriced_runs says it is.
      const soFar = usd !== null || !read ? 0 : read.known.tokens + read.known.browser + read.known.compute + read.known.others;
      const meters = group === "meter" && usd !== 0 ? read : undefined;
      if (meters && meters.browser.usd !== 0) browserSeconds = browserSeconds === null || meters.browser.seconds === null ? null : browserSeconds + meters.browser.seconds;
      // Its parts of the lines (usage-lines.ts): an unknown one counts the run unpriced there and adds what is known of it.
      // An unpriced MCP call is in none of them: counted apart as not metered on the tools line, which a $0 run shows only
      // when it made one.
      const unmetered = group !== "meter" ? 0 : (all?.notMetered ?? 0);
      notMetered += unmetered;
      if (unmetered && !lines.has("tools")) lines.set("tools", { usd: 0, unpriced: 0 });
      for (const part of runLines({ usd, soFar, key, meters })) {
        const line = lines.get(part.name) ?? lines.set(part.name, { usd: 0, unpriced: 0 }).get(part.name)!;
        line.usd += part.usd;
        if (part.unpriced) line.unpriced++;
      }
      if (usd === null) total.unpriced++;
      total.usd += usd ?? soFar;
    }
    // What learning spent on this server, outside any run (store-reads/learning.ts learningSpendOverStore): each run's grade, on
    // the day its learning ended.
    for (const entry of await learningSpendOverStore(store, { from, to })) {
      const at = Date.parse(entry.at);
      if (at >= from && at < to) add(lineKey(entry.agent, entry.at, "learning"), entry.cost);
    }
    const round = (v: number) => Math.round(v * 1e6) / 1e6;
    return {
      from: new Date(from).toISOString(), to: new Date(to).toISOString(), currency: "USD", basis: joinedBasis(bases), group_by: group, total_usd: round(total.usd), unpriced_runs: total.unpriced,
      lines: [...lines].map(([key, line]) => ({ group: key, ...(group === "meter" ? { meter: key } : {}), ...(key === "browser_time" && group === "meter" && browserSeconds !== null ? { quantity: round(browserSeconds), unit: "second" } : {}), usd: round(line.usd), unpriced_runs: line.unpriced, ...(group === "meter" && key === "tools" && notMetered ? { not_metered_calls: notMetered } : {}) })),
      account: null,
    };
  }

  return usage;
}
