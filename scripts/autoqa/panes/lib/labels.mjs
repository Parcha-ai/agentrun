// The computers provider's packed Archil labels (packages/computer/src/hosted/values.ts packLabels/unpackLabels): label `agentrun` holds
// the sandbox name, `agentrun-0`, `agentrun-1`.. hold "p" + base64url(deflateRaw(JSON of the label map)) + "p", cut in
// parts. Read here so the sweep can tell whose a sandbox is; `pack` is for the tests.
import { deflateRawSync, inflateRawSync } from "node:zlib";

/** The label map packed in `stored`, or undefined when none is (or it doesn't parse). */
export function unpack(stored = {}) {
  let payload = "";
  for (let part = 0; stored?.[`agentrun-${part}`] !== undefined; part++) payload += stored[`agentrun-${part}`].slice(1, -1);
  if (!payload) return undefined;
  try { return JSON.parse(inflateRawSync(Buffer.from(payload, "base64url"), { maxOutputLength: 1 << 20 }).toString()); } catch { return undefined; }
}

/** `map` packed as the provider does, under `name`, in parts of `size` (a label value's limit less the two marks). */
export function pack(name, map, size = 61) {
  const payload = deflateRawSync(Buffer.from(JSON.stringify(map))).toString("base64url");
  const out = { agentrun: name };
  for (let i = 0, part = 0; i < payload.length; i += size, part++) out[`agentrun-${part}`] = `p${payload.slice(i, i + size)}p`;
  return out;
}

/** Whose a provider sandbox is: the run it was claimed for (a pane's: agentrun.run), and the agent when it is an agent's
 *  own persistent computer (agentrun.owner=agent:<id>; a pane's sandbox has no owner label). */
export function owner(map) {
  if (!map) return {};
  const o = map["agentrun.owner"];
  return { agent: typeof o === "string" && o.startsWith("agent:") ? o.slice(6) : undefined, run: map["agentrun.run"] };
}

/** Whether a listed sandbox is one of the provider's computers for `runs` (a pane's sandbox: agentrun.run) or an agent's
 *  own computer of `agents` (agentrun.owner). Its {agent, run}, or undefined. Only computer-* names are the provider's. */
export function matchProvider(sandbox, { runs = new Set(), agents = [] } = {}) {
  if (!String(sandbox?.name ?? "").startsWith("computer-")) return undefined;
  const { agent, run } = owner(unpack(sandbox.labels));
  if ((run && runs.has(run)) || (agent && agents.includes(agent))) return { agent, run };
  return undefined;
}
