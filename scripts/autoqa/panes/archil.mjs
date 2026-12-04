#!/usr/bin/env node
// The Archil sandboxes of the agents and runs a harness run made, found under either naming:
//   - pane: an earlier pane server's own sandbox, one per agent, labelled agentrun.server=<label> and
//     agentrun.agent=<agent id> (servers from before the computers provider ran panes);
//   - provider: the computers provider's (packages/computer/src/archil.ts), named computer-*, its labels packed
//     (hosted/values.ts packLabels: `agentrun` holds the name, agentrun-0.. a deflated base64url JSON of the map), the map
//     holding agentrun.run=<run id> and agentrun.epoch: a pane's sandbox is matched by the run ids the harness made (an
//     agent's own persistent computer, agentrun.owner=agent:<id>, by the agent).
// Lists them (one JSON line each: scheme, id, status, agent/run), and with --delete stops and deletes each, then lists
// again. ARCHIL_API_KEY is read from this process's env and never printed; the SDK is `disk` (AUTOQA_ARCHIL_SDK to point
// elsewhere). Usage: archil.mjs --scheme pane|provider|both [--server LABEL] --agents a,b --runs r1,r2
//   [--delete] [--ledger FILE] [--region aws-us-east-1]
import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { matchProvider } from "./lib/labels.mjs";

const { values: o } = parseArgs({ options: { scheme: { type: "string", default: "both" }, server: { type: "string" }, agents: { type: "string", default: "" }, runs: { type: "string", default: "" }, delete: { type: "boolean" }, ledger: { type: "string" }, region: { type: "string", default: process.env.ARCHIL_REGION ?? "aws-us-east-1" } } });
const say = (x) => console.log(JSON.stringify(x).replace(/(ar_|sk-|key_)[A-Za-z0-9_-]{6,}/g, "$1***"));
if (!process.env.ARCHIL_API_KEY) { say({ event: "error", error: "no ARCHIL_API_KEY in the env" }); process.exit(2); }
const agents = o.agents.split(",").filter(Boolean), runs = new Set(o.runs.split(",").filter(Boolean));
const { Archil } = await import(process.env.AUTOQA_ARCHIL_SDK ?? "disk");
const client = new Archil({ apiKey: process.env.ARCHIL_API_KEY, region: o.region });

async function find() {
  const found = [];
  if (o.scheme === "pane" || o.scheme === "both") {
    if (!o.server) say({ event: "error", error: "pane scheme: no --server label (refusing to match on agent id alone)" });
    else for (const agent of agents) for (const s of await client.sandboxes.list({ labels: { "agentrun.agent": agent, "agentrun.server": o.server } })) found.push({ scheme: "pane", s, agent });
  }
  if (o.scheme === "provider" || o.scheme === "both") {
    for (const s of await client.sandboxes.list()) { const m = matchProvider(s, { runs, agents }); if (m) found.push({ scheme: "provider", s, ...m }); }
  }
  return found;
}

const live = (s) => !["deleted", "deleting", "terminated"].includes(String(s.status));
const first = (await find()).filter((f) => live(f.s));
for (const f of first) {
  if (o.ledger) appendFileSync(o.ledger, `archil_sandbox ${f.s.id} scheme=${f.scheme} agent=${f.agent ?? "-"} run=${f.run ?? "-"} status=${f.s.status} (recorded before any stop/delete) ${new Date().toISOString()}\n`);
  say({ event: "listed", scheme: f.scheme, id: f.s.id, status: f.s.status, agent: f.agent, run: f.run });
}
if (o.delete) {
  for (const f of first) {
    if (f.s.status === "running" || f.s.status === "paused") await f.s.stop().then(() => say({ event: "stopped", id: f.s.id }), (e) => say({ event: "error", id: f.s.id, error: `stop: ${e.message}` }));
    await f.s.delete().then(() => say({ event: "deleted", id: f.s.id, scheme: f.scheme, agent: f.agent, run: f.run }), (e) => say({ event: "error", id: f.s.id, error: `delete: ${e.message}` }));
  }
  const left = (await find()).filter((f) => live(f.s));
  say({ event: "relisted", remaining: left.map((f) => f.s.id) });
}
