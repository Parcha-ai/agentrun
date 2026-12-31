// Read-only factory pages over the ordinary run store. Scope is selected in SQL before any journal is read; the
// keyset cursor is bound to its filters so rows ending or new runs starting cannot shift an offset page.
import { ApiError } from "./errors.js";
import { failedSinceElsewhere, instantParam, limitOf } from "./http-list-params.js";
import { labelFilter } from "./run-labels.js";
import type { RunRow, Store } from "./store/store.js";
import type { Pending } from "./run-view.js";
import type { RunCut } from "./run-cut.js";
import { interrupted, pageWakes } from "./run-wake-view.js";
import { ID } from "./validate.js";

export type FactoryScope = NonNullable<Parameters<Store["runs"]["list"]>[0]["scope"]>;
/** `label`: the `<key>:<value>` the page is narrowed to, as it was asked. `failed_since`: the instant, in ms. */
type Filters = { scope: FactoryScope; agent?: string; revision?: string; label?: string; failed_since?: number };
type Cursor = Filters & { version: 1; before: { startedAt: number; id: string } };
const NEEDS_PERSON_BATCHES = 5;
const badCursor = () => new ApiError("bad_request", "cursor is not a factory cursor for these filters");

function cursorOf(text: string | null, filter: Filters): Cursor["before"] | undefined {
  if (text === null) return undefined;
  if (text.length > 4096 || !/^factory\.[A-Za-z0-9_-]+$/.test(text)) throw badCursor();
  let value: Cursor;
  try { value = JSON.parse(Buffer.from(text.slice(8), "base64url").toString("utf8")) as Cursor; }
  catch { throw badCursor(); }
  if (!value || value.version !== 1 || value.scope !== filter.scope || value.agent !== filter.agent || value.revision !== filter.revision || value.label !== filter.label || value.failed_since !== filter.failed_since
    || !value.before || !Number.isSafeInteger(value.before.startedAt) || value.before.startedAt < 0
    || typeof value.before.id !== "string" || !ID.test(value.before.id)
    || Object.keys(value).some((key) => !["version", "scope", "agent", "revision", "label", "failed_since", "before"].includes(key))
    || Object.keys(value.before).some((key) => !["startedAt", "id"].includes(key))) throw badCursor();
  return value.before;
}

/** A wait in the served summary. A stopped turn needs action only when it broke off or lost its login.
 *  A wake that can still open the run takes precedence over every reason to show it but a spent model key: that wake opens
 *  the run only once somebody brought a new one. */
function needsPerson(run: Record<string, unknown>): boolean {
  const pending = run.pending as Pending;
  if (run.status === "input_required" && pending?.kind === "model_key_spent") return true;
  if (run.wake || interrupted(run)) return false;
  if (run.status === "completed") return !!(run.review || run.wake_missed);
  if (run.status === "failed" || run.status === "paused") return true;
  if (run.status !== "input_required") return false;
  return run.state === "waiting" || pending?.kind === "stopped";
}

/** `filter.workspace`: a scoped request's (workspace-scope.ts), its runs alone, selected in the query before the page is
 *  cut, as the plain list selects them (Runs.listed). */
export async function factoryRunsPage(
  store: Pick<Store, "runs" | "commands" | "triggers">,
  url: URL,
  filter: { agent?: string; revision?: string; workspace?: string },
  summarize: (rows: readonly RunRow[]) => Promise<Record<string, unknown>[]>,
  now: () => number = Date.now,
  cut: false | ((id: string) => Promise<RunCut>) = async () => "unreadable",
  hooked = false,
) {
  const scope = url.searchParams.get("scope");
  if (scope !== "active" && scope !== "review" && scope !== "needs_person" && scope !== "wake_missed") throw new ApiError("bad_request", "scope is active, review, needs_person or wake_missed");
  if (url.searchParams.has("status") || url.searchParams.has("archived")) throw new ApiError("bad_request", "scope cannot be combined with status or archived: active includes archived executions; review lists terminal reviews separately");
  const { workspace, ...ids } = filter;
  for (const [key, value] of Object.entries(ids)) if (value !== undefined && !ID.test(value)) throw new ApiError("bad_request", `${key} is an id`);
  const limit = limitOf(url.searchParams.get("limit"), 50);
  // Once, as the plain list takes it (runListFilters).
  const labels = labelFilter(url.searchParams.getAll("label"));
  if (scope !== "needs_person" && url.searchParams.has("failed_since")) throw failedSinceElsewhere();
  const failedSince = instantParam(url, "failed_since");
  const bound = { ...ids, scope, ...(labels ? { label: url.searchParams.get("label")! } : {}), ...(failedSince !== undefined ? { failed_since: failedSince } : {}) } satisfies Filters;
  const before = cursorOf(url.searchParams.get("cursor"), bound);
  const observed_at = new Date(now()).toISOString();
  const list = (before: Cursor["before"] | undefined) => store.runs.list({
    scope, agentId: filter.agent, revisionId: filter.revision, ...(workspace !== undefined ? { workspace } : {}), ...(labels ? { labels } : {}), ...(failedSince !== undefined ? { failedSince } : {}), before, limit: limit + 1,
  });
  const cursor = ({ startedAt, id }: RunRow) =>
    `factory.${Buffer.from(JSON.stringify({ version: 1, ...bound, before: { startedAt, id } } satisfies Cursor)).toString("base64url")}`;
  if (scope !== "needs_person" && scope !== "wake_missed") {
    const rows = await list(before);
    const page = rows.slice(0, limit);
    const runs = await summarize(page);
    const next_cursor = rows.length > limit ? cursor(page.at(-1)!) : null;
    return { runs, next_cursor, scope, observed_at };
  }

  // A wake can change without moving its run. Read it once for selection and display. Look ahead to the
  // next match when possible. Leave that match for the next page, even in the final batch.
  const wake = cut && await pageWakes(store, cut, hooked);
  const unreadable: string[] = [];
  const runs: Record<string, unknown>[] = [];
  let next_cursor: string | null = null;
  let last: RunRow | undefined;
  let after = before;
  for (let batch = 1; batch <= NEEDS_PERSON_BATCHES; batch++) {
    const rows = await list(after);
    const summaries = new Map((await summarize(rows)).map((run) => [run.run_id, run]));
    for (const row of rows) {
      const id = row.id;
      const summary = summaries.get(id);
      if (!summary || summary.archived_at) continue;
      let run = summary;
      if (wake) {
        try { run = { ...summary, ...await wake(summary) }; }
        catch { unreadable.push(id); continue; }
      }
      // wake_missed: the completed runs needs_person lists for their wake.
      if (!needsPerson(run) || (scope === "wake_missed" && !(run.status === "completed" && run.wake_missed))) continue;
      if (runs.length === limit) { next_cursor = cursor(last!); break; }
      runs.push(run);
      last = row;
    }
    if (next_cursor || rows.length <= limit) break;
    // The whole batch was checked. Even an empty page must advance past every nonmatch we read.
    const tail = rows.at(-1)!;
    if (batch === NEEDS_PERSON_BATCHES) next_cursor = cursor(tail);
    after = { startedAt: tail.startedAt, id: tail.id };
  }
  return { runs, next_cursor, scope, observed_at, ...(unreadable.length ? { wake_unreadable: unreadable } : {}) };
}
