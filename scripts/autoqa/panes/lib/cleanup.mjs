// Cleanup, and the check of the server's own: written over an `api` (method, path, body) and an Archil `list` so the
// tests drive both against fakes (test/drivers.test.mjs).
//
// Order (the server's rules): every pane run is cancelled first. An agent's DELETE is refused (409 run_not_final)
// while any of its runs is live, and on the computers provider cancelling the run is what releases its sandbox. Then
// each agent is archived, its Archil disk and the agent deleted, and the MCP servers. The server's own cleanup is
// judged from the cancels, not from the deletes: `waitMs` after the last cancel was answered, no sandbox of the runs
// may be left. Anything it could not remove (a delete answered with an error, an Archil disk still refused, a step that
// threw) is a failure it returns, and each is a failed check (cleanupChecks): a run never exits 0 with resources left.
import { now as clock, sleep as nap } from "./core.mjs";

const FINAL = ["cancelled", "completed", "failed"];
const RUN_ID = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/;

/** Cancels a run: POST /runs/{id}/cancel, or /stop on a server without cancel. The status and when it was answered. */
export async function cancelRun(api, id, now = clock) {
  let r = await api("POST", `/runs/${id}/cancel`, {});
  if (r.status === 404 || r.status === 405) r = await api("POST", `/runs/${id}/stop`, {});
  return { run: id, status: r.status, at: now() };
}

/** Gone, or never there: a 2xx, or a 404. */
const gone = (r) => r.ok || r.status === 404;
const words = (r) => `${r.status} ${JSON.stringify(r.json?.error ?? r.json ?? "").slice(0, 160)}`;

/**
 * Removes what a harness run made. `created` is the report's list ({kind, id, note}); `record(kind, id, note)` adds an
 * id to it (and the ledger) before anything is done to it; `note(row)` keeps a cleanup row. Returns the runs with when
 * their cancel was answered, the agents deleted, the MCP servers, and the failures ({what, id, detail}): what is left.
 * `afterCancel(cancelled)` runs before any delete. A step that throws is a failure and the rest still runs.
 */
export async function cleanUp({ api, created, record, note = () => {}, afterCancel = async () => {}, sleep = nap, now = clock, settleMs = 3000, tries = 8 }) {
  const agents = created.filter((y) => y.kind === "agent").map((y) => y.id);
  const known = (id) => created.some((y) => y.kind === "run" && y.id === id);
  const failures = [];
  const fail = (what, id, detail) => { failures.push({ what, id, detail }); note({ failed: what, id, detail }); };
  const step = async (what, id, fn) => { try { return await fn(); } catch (e) { fail(what, id, `threw: ${String(e?.message ?? e).slice(0, 200)}`); return undefined; } };
  // Runs of our agents nothing recorded (a CLI's own start), found by agent.
  for (const a of agents) {
    await step("runs_listed", a, async () => {
      const got = await api("GET", `/runs?agent=${encodeURIComponent(a)}&limit=50`);
      if (!got.ok) return fail("runs_listed", a, `GET runs of agent ${a}: ${words(got)}`);
      for (const r of (got.json?.runs ?? []).filter((y) => (y.agent_id ?? y.agent) === a)) { const id = r.run_id ?? r.id; if (id && !FINAL.includes(r.status) && !known(id)) record("run", id, `agent=${a} found at cleanup`); }
    });
  }
  const cancelled = [];
  // A cancel the server could not answer (no answer, a 5xx) leaves the run live; a 409 is a run already final.
  const cancel = async (id) => { const c = await step("run_cancelled", id, () => cancelRun(api, id, now)); if (!c) return; cancelled.push(c); note({ cancel: id, status: c.status }); if (c.status === 0 || c.status >= 500) fail("run_cancelled", id, `cancel answered ${c.status}`); };
  for (const r of created.filter((y) => y.kind === "run")) await cancel(r.id);
  if (cancelled.length) await sleep(settleMs);
  // What must be read while the runs still exist (their cost): the agents' deletes take their runs with them.
  await step("cost_read", "runs", () => afterCancel(cancelled));
  const deleted = [];
  for (const id of agents) await step("agent_deleted", id, async () => {
    const ar = await api("POST", `/agents/${id}/archive`, {});
    // The agent's Archil disk: after its runs let go of their claims (412 until then).
    let disk;
    for (let i = 0; i < tries; i++) { disk = await api("DELETE", `/agents/${id}/archil`); if (disk.status !== 412) break; await sleep(settleMs); }
    let del;
    for (let i = 0; i < tries; i++) {
      del = await api("DELETE", `/agents/${id}`);
      if (![503, 409].includes(del.status)) break;
      // A live run the server names and nothing recorded: record it, cancel it, try again.
      const live = del.json?.error?.code === "run_not_final" && RUN_ID.exec(del.json.error.message ?? "")?.[1];
      if (live && !known(live)) { record("run", live, `agent=${id} named by its delete's 409`); await cancel(live); }
      await sleep(settleMs);
    }
    note({ agent: id, archive: ar.status, delete: del.status, archil: disk.status, ...(del.ok ? {} : { error: JSON.stringify(del.json?.error ?? del.json ?? "").slice(0, 160) }) });
    if (!gone(disk)) fail("archil_disk_deleted", id, `DELETE /agents/${id}/archil ${words(disk)}`);
    if (gone(del)) deleted.push(id);
    else fail("agent_deleted", id, `DELETE /agents/${id} ${words(del)} (archive ${ar.status})`);
  });
  const mcp = [];
  for (const m of created.filter((y) => y.kind === "mcp_server")) await step("mcp_server_deleted", m.id, async () => {
    const r = await api("DELETE", `/settings/mcp-servers/${m.id}`);
    mcp.push({ id: m.id, status: r.status });
    note({ mcp_server: m.id, delete: r.status });
    if (!gone(r)) fail("mcp_server_deleted", m.id, `DELETE /settings/mcp-servers/${m.id} ${words(r)}`);
  });
  return { cancelled, deleted, mcp, failures };
}

/** Cleanup's outcome as checks on `R` (the report): one failed check per thing left, or one pass. */
export function cleanupChecks(R, done) {
  if (!done.failures.length) return R.check("cleanup", "removed", true, `${done.cancelled.length} runs cancelled, ${done.deleted.length} agents and ${done.mcp.length} MCP servers deleted`);
  for (const f of done.failures) R.check("cleanup", f.what, false, `${f.id}: ${f.detail}`);
}

/**
 * The server's own cleanup: lists the runs' and agents' sandboxes (`list()` gives archil.mjs's events) until none is
 * left or `waitMs` past `since` (the last cancel's answer), then says what is left and how bad that is. `janitor`:
 * "provider" (left is a FAIL), "pane" (a WARN: an earlier pane server never deleted them), "auto" (FAIL when a left
 * sandbox is the provider's).
 */
export async function sandboxCheck({ list, since, waitMs, janitor = "auto", every = 10_000, sleep = nap, now = clock }) {
  let look = await list();
  while (look.events.some((e) => e.event === "listed") && now() < since + waitMs) { await sleep(every); look = await list(); }
  const left = look.events.filter((e) => e.event === "listed");
  const errors = look.events.filter((e) => e.event === "error" || e.event === "unparsed");
  const provider = left.filter((e) => e.scheme === "provider"), pane = left.filter((e) => e.scheme === "pane");
  const detected = provider.length && pane.length ? "both" : provider.length ? "provider" : pane.length ? "pane" : "none left";
  const severity = janitor === "provider" || (janitor === "auto" && provider.length > 0) ? "fail" : "warn";
  return { left, errors, status: look.status, error: look.error, detected, severity, waitedMs: Math.max(0, Math.round(now() - since)) };
}
