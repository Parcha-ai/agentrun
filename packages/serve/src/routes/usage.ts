// GET /usage keeps meter reads local to the server that owns the store.
import type { Context } from "@earendil-works/chord/context";
import { ApiError } from "../errors.js";
import { type CostBasis, joinedBasis } from "../runner/metrics.js";
import type { Store } from "../store/store.js";
import { metersOverStore } from "../store-reads/cap.js";
import { learningSpendOverStore } from "../store-reads/learning.js";
import { finalReadState, type RunReadState, type RunRowView } from "../store-reads/runs.js";
import { runLines } from "../usage-lines.js";

interface UsageDeps {
  readonly store: Store;
  readonly ctx: Context;
  readonly agents: {
    request<T>(read: () => Promise<T>): Promise<T>;
    readonly store: { listRuns(): Promise<RunRowView[]> };
  };
}

export function usageRoute({ store, ctx, agents }: UsageDeps) {
  // Each ended run's meters, over the one store (store-reads/cap metersOverStore, cap.ts meterFiguresFrom over A's journal):
  // kept, as a settled run's journal no longer changes, keyed by its end and its cost, so a run opened again and ended
  // again is read again: a grade's round ends it again at the same end time (its look-back keeps the end), its cost moved
  // by the round's spend. A run whose journal cannot be read leaves it all tokens.
  const endedMeters = new Map<string, Awaited<ReturnType<typeof metersOverStore>>>();
  const metersOf = async (row: { id: string; state: RunReadState; endedAt?: string | null; costUsd?: number | null }) => {
    // Its final end's key-metered mark read only once it rests in a final read state (escalated included), as every
    // reader of a closed run reads it.
    const ended = finalReadState(row.state);
    const key = `${row.id} ${row.state} ${row.endedAt} ${row.costUsd}`;
    let meters = endedMeters.get(key);
    if (!meters) {
      // An ended run's meter figures over the one store: cap.ts meterFiguresFrom over A's journal, its paid tools' charges
      // folded back from the paid-tools session (store-reads/journal withPaidCosts).
      meters = await metersOverStore(store, row.id, ctx, { ended });
      // A live run's known subtotal can change while its total stays null.
      if (row.endedAt && !meters.keyMetered) endedMeters.set(key, meters); // a marked call's figure may be priced since
    }
    return meters;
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
    // Calls of ended runs their close marked key-metered (store-reads/cap.ts metersOverStore): at $0 in `usd`, counted on
    // `tools` so its figure never reads as their measured cost.
    let keyMetered = 0;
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
    for (const row of await agents.request(() => agents.store.listRuns())) {
      const at = Date.parse(row.startedAt);
      if (!(at >= from && at < to)) continue;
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
      const all = group === "meter" || usd === null ? await metersOf(row) : undefined;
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
      const marked = group !== "meter" ? 0 : (all?.keyMetered ?? 0);
      keyMetered += marked;
      if (marked && !lines.has("tools")) lines.set("tools", { usd: 0, unpriced: 0 });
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
      lines: [...lines].map(([key, line]) => ({ group: key, ...(group === "meter" ? { meter: key } : {}), ...(key === "browser_time" && group === "meter" && browserSeconds !== null ? { quantity: round(browserSeconds), unit: "second" } : {}), usd: round(line.usd), unpriced_runs: line.unpriced, ...(group === "meter" && key === "tools" && notMetered ? { not_metered_calls: notMetered } : {}), ...(group === "meter" && key === "tools" && keyMetered ? { key_metered_unknown_calls: keyMetered } : {}) })),
      account: null,
    };
  }

  return usage;
}
