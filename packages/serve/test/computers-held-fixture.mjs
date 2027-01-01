// What the held computers' tests share (computers-held.test.mjs, over HTTP and over a fake of the routes it calls;
// mcp-computers.test.mjs and mcp-computers-released-queued.test.mjs, over the MCP tools): a walk record's store
// (memoryWalks), --faux's desktops ranked by a table of the test's own (the
// mcpRouteTable seam, dated from now so no pass ages out), and the runner's claim-time computer (computerForClaim): a
// fake computer over a scratch folder, or a capacity refusal for the provider the test names, so nothing is rented.
import assert from "node:assert/strict";
import { scratch, serve } from "./support.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";

/** One JSON-RPC message at a time to `server`'s MCP endpoint, with its token (mcp-computers.test.mjs, mcp-code.test.mjs). */
export function mcpClient(server) {
  let id = 0;
  const request = async (method, params) => {
    const sent = ++id;
    const res = await fetch(`${server.baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${server.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: sent, method, ...(params === undefined ? {} : { params }) }),
    });
    const body = await res.json();
    assert.equal(res.status, 200, `${method}: ${JSON.stringify(body)}`);
    assert.equal(body.id, sent);
    return body;
  };
  /** A tool's result; `ok` false expects an error result (isError). */
  const tool = async (name, args, { ok = true } = {}) => {
    const { result, error } = await request("tools/call", { name, arguments: args });
    assert.equal(error, undefined, `${name}: ${JSON.stringify(error)}`);
    assert.equal(Boolean(result.isError), !ok, `${name}: ${JSON.stringify(result)}`);
    return result;
  };
  return { request, tool };
}

const { capacityEnd } = await import("../dist/computer-capacity.js");

export const DAY_MS = 86_400_000;
export const DESKTOP_HELLO = { protocol: "0.2", version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["files", "exec", "process", "screen"] };
export const SANDBOX_HELLO = { protocol: "0.2", version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["files", "exec", "process"] };

/** The test's table: the faux desktops measured from "us", faux-dial the faster, each passed conformance a day ago. */
export function tableNow() {
  const at = new Date(Date.now() - DAY_MS).toISOString();
  return [
    { provider: "faux-dial", kind: "desktop", measuredFrom: "us", measuredAt: at, bootMs: 400, rttMs: 20, conformancePassedAt: at },
    { provider: "faux-desktop", kind: "desktop", measuredFrom: "us", measuredAt: at, bootMs: 900, rttMs: 30, usdPerHour: 0.1, conformancePassedAt: at },
  ];
}

/** The runner's claim-time computer: a capacity refusal for each provider in `full` (nothing made), else a fake desktop
 *  over a scratch folder, counted, its release seen. `opened` counts the computers made, by provider. `port`, when
 *  given, is the claim's port (ClaimComputer.port: its provider's tunnel), as a provider's computer has it. `hello` is each
 *  computer's. */
export function claimSeam(root, { full = [], port, hold, hello = DESKTOP_HELLO } = {}) {
  const seam = { opened: {}, released: [], boxes: [], holds: [] };
  seam.computerForClaim = async (launch, store) => {
    const revision = await store.agents.revision(launch.revisionId);
    const setting = launch.computer ?? revision?.body?.computer;
    if (full.includes(setting.provider)) throw new Error(capacityEnd(setting.provider === "faux-dial" ? "Faux dial" : "Faux desktop", setting.kind));
    const box = fakeComputer(root, { exec: ({ argv }) => ({ exitCode: 0, stdout: Buffer.from(`ran ${argv.join(" ")}\n`), stderr: new Uint8Array(0), timedOut: false, truncated: false }) });
    seam.boxes.push(box);
    seam.opened[setting.provider] = (seam.opened[setting.provider] ?? 0) + 1;
    // `hold`: makes each desktop or phone a hold the test drives as the person (seam.holds, in claim order).
    const held = hold && (setting.kind === "desktop" || setting.kind === "phone") ? { kind: setting.kind, hold: hold() } : undefined;
    if (held) seam.holds.push(held.hold);
    return { computer: { kind: setting.kind, computer: box, hello }, ...(held ? { held } : {}), ...(port ? { port } : {}), release: async () => void seam.released.push(launch.runId) };
  };
  return seam;
}

/** A --faux server ranking by `table`, its claims through `seam` (a fresh claimSeam by default). `childRuns`: each run
 *  a process of its own (support.mjs serve). */
export async function heldServer(t, { seam, table = tableNow(), childRuns } = {}) {
  const claims = seam ?? claimSeam(await scratch(t));
  const server = await serve(t, { mcpRouteTable: table, computerForClaim: claims.computerForClaim, childRuns });
  return { server, seam: claims };
}

/** The store's settings as a walk's record takes them (deps.walks): get, the compare-and-sets, and the rows under a
 *  prefix with when each was written, over a Map (`rows`: key to value). Every value is cloned on its way in and out, as
 *  the store's rows are, so a value the route read and then changed never compares equal to the row by accident. */
export function memoryWalks() {
  const rows = new Map();
  const at = new Map();
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const set = (key, value) => (rows.set(key, structuredClone(value)), at.set(key, Date.now()));
  return {
    rows,
    get: async (key) => (rows.has(key) ? structuredClone(rows.get(key)) : undefined),
    putIfAbsent: async (key, value) => (rows.has(key) || set(key, value), structuredClone(rows.get(key))),
    replaceIf: async (key, was, value) => (rows.has(key) && same(rows.get(key), was) ? (set(key, value), true) : false),
    removeIf: async (key, was) => (rows.has(key) && same(rows.get(key), was) ? (rows.delete(key), at.delete(key), true) : false),
    all: async ({ prefix }) => [...rows].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value), updatedAt: at.get(key) })),
  };
}

/** Waits until `seam` saw run `runId`'s computer let go (the claim's release). */
export async function letGoSeen(seam, runId) {
  for (let at = Date.now(); !seam.released.includes(runId) && Date.now() - at < 30_000;) await new Promise((resolve) => setTimeout(resolve, 50));
  return seam.released.includes(runId);
}
