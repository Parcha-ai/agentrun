// Cleanup, and the check of the server's own: written over an `api` (method, path, body) and an Archil `list` so the
// tests drive both against fakes (test/drivers.test.mjs).
//
// Order (the server's rules): every pane run is cancelled first. An agent's DELETE is refused (409 run_not_final)
// while any of its runs is live, and on the computers provider cancelling the run is what releases its sandbox. Then
// each agent is archived, its Archil disk and the agent deleted, and the MCP servers. The server's own cleanup is
// judged from the cancels, not from the deletes: `waitMs` after the last cancel was answered, no sandbox of the runs
// may be left.
import { now as clock, sleep as nap } from "./core.mjs";

const FINAL = ["cancelled", "completed", "failed"];
const RUN_ID = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/;

/** Cancels a run: POST /runs/{id}/cancel, or /stop on a server without cancel. The status and when it was answered. */
export async function cancelRun(api, id, now = clock) {
  let r = await api("POST", `/runs/${id}/cancel`, {});
  if (r.status === 404 || r.status === 405) r = await api("POST", `/runs/${id}/stop`, {});
  return { run: id, status: r.status, at: now() };
}

/**
 * Removes what a harness run made. `created` is the report's list ({kind, id, note}); `record(kind, id, note)` adds an
 * id to it (and the ledger) before anything is done to it; `note(row)` keeps a cleanup row. Returns the runs with when
 * their cancel was answered, the agents deleted, and the MCP servers. `afterCancel(cancelled)` runs before any delete.
 */
export async function cleanUp({ api, created, record, note = () => {}, afterCancel = async () => {}, sleep = nap, now = clock, settleMs = 3000, tries = 8 }) {
  const agents = created.filter((y) => y.kind === "agent").map((y) => y.id);
  const known = (id) => created.some((y) => y.kind === "run" && y.id === id);
  // Runs of our agents nothing recorded (a CLI's own start), found by agent.
  for (const a of agents) {
    const runs = ((await api("GET", `/runs?agent=${encodeURIComponent(a)}&limit=50`)).json?.runs ?? []).filter((r) => (r.agent_id ?? r.agent) === a);
    for (const r of runs) { const id = r.run_id ?? r.id; if (id && !FINAL.includes(r.status) && !known(id)) record("run", id, `agent=${a} found at cleanup`); }
  }
  const cancelled = [];
  for (const r of created.filter((y) => y.kind === "run")) { const c = await cancelRun(api, r.id, now); cancelled.push(c); note({ cancel: r.id, status: c.status }); }
  if (cancelled.length) await sleep(settleMs);
  // What must be read while the runs still exist (their cost): the agents' deletes take their runs with them.
  await afterCancel(cancelled);
  const deleted = [];
  for (const id of agents) {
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
      if (live && !known(live)) { record("run", live, `agent=${id} named by its delete's 409`); const c = await cancelRun(api, live, now); cancelled.push(c); note({ cancel: live, status: c.status }); }
      await sleep(settleMs);
    }
    note({ agent: id, archive: ar.status, delete: del.status, archil: disk.status, ...(del.ok ? {} : { error: JSON.stringify(del.json?.error ?? del.json ?? "").slice(0, 160) }) });
    if (del.ok) deleted.push(id);
  }
  const mcp = [];
  for (const m of created.filter((y) => y.kind === "mcp_server")) { const s = (await api("DELETE", `/settings/mcp-servers/${m.id}`)).status; mcp.push({ id: m.id, status: s }); note({ mcp_server: m.id, delete: s }); }
  return { cancelled, deleted, mcp };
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
