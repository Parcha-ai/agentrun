// The owner's private-network hosts (the launch decision of 2026-11-09): an MCP server, or its authorization server, on a
// private network is refused by default, and an owner can allow named hosts in Settings → MCP servers. The list is one
// row in the store (store.settings, MCP_PRIVATE_HOSTS_KEY), read by the server's sign-in, preview, save and refresh and
// the runner's token refresh and calls through privateOAuthHosts() alone, and the rule a listed host is held to is
// privateAllowed(), applied by mcp-oauth.ts's address check. A listed host may resolve to a private-network address
// (RFC 1918, 100.64.0.0/10, fc00::/7), still only over https; loopback, link-local (cloud metadata among it, and the
// metadata services inside those ranges), unspecified, multicast, broadcast, reserved and this machine's own addresses
// stay refused whatever the list says.
//
// Above the owner, the operator (AGENTRUN_PRIVATE_HOSTS, read from each process's own environment at each use, so a
// server and each of its runners hold to their own): unset, the owner's list holds as above (a machine one owner uses);
// `none`, no owner's list is read and none can be saved, so nothing of an MCP server or a calendar reaches a private
// network (a runner many customers share, whose private network is the platform's own); or a comma list of ranges
// (`10.20.0.0/16,fd12:3456::/32`) a listed host's every address must also fall in. A value that is neither is read as
// `none` (fail closed), and the capabilities' switches show it.
import net from "node:net";
import os from "node:os";
import { invalid, type InputIssue } from "./errors.js";
import { hostKey } from "./mcp-meta.js";
import type { Settings } from "./store/index.js";
import { unknownFields } from "./validate.js";
import { BODY_FIELDS } from "./body-fields.js";

/** The store.settings key the list lives under: `{ hosts: string[] }`, each a URL's hostname as hostKey (mcp-meta.ts)
 *  keeps it: lowercase, every final dot gone, an IPv6 literal in its URL form (`[fd00::1]`). */
export const MCP_PRIVATE_HOSTS_KEY = "mcp.private_oauth_hosts";
/** How many hosts the list holds at most. */
export const MAX_PRIVATE_HOSTS = 32;
/** Where an owner allows a host, as a refusal names it. */
export const PRIVATE_HOSTS_PAGE = "Settings → MCP servers";

/** The private-network ranges a listed host may resolve to: 10/8, 172.16/12 and 192.168/16 (RFC 1918), 100.64/10
 *  (carrier-grade NAT, RFC 6598) and fc00::/7 (unique local, RFC 4193). An IPv4-mapped IPv6 address is checked as the
 *  IPv4 address it carries (net.BlockList does). Nothing else is ever allowable. */
const ALLOWABLE = new net.BlockList();
for (const [base, bits] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["100.64.0.0", 10]] as const) ALLOWABLE.addSubnet(base, bits, "ipv4");
ALLOWABLE.addSubnet("fc00::", 7, "ipv6");

const familyOf = (address: string) => (net.isIPv6(address) ? "ipv6" : "ipv4");

/** The operator's bound on the owner's private hosts, read from the environment of the process that dials. */
export const PRIVATE_HOSTS_ENV = "AGENTRUN_PRIVATE_HOSTS";

/** What the operator set: the owner's list as it is (`owner`, unset), no owner's list (`none`, also for a value that is
 *  neither: `invalid` names why), or the ranges a listed host must also resolve in. */
export type PrivateHostsBound =
  | { readonly mode: "owner" }
  | { readonly mode: "none"; readonly invalid?: string }
  | { readonly mode: "ranges"; readonly ranges: readonly string[]; readonly list: net.BlockList };

/** The operator's bound as `env` sets it (PRIVATE_HOSTS_ENV). */
export function privateHostsBound(env: NodeJS.ProcessEnv = process.env): PrivateHostsBound {
  const raw = env[PRIVATE_HOSTS_ENV]?.trim();
  if (!raw) return { mode: "owner" };
  if (raw === "none") return { mode: "none" };
  const list = new net.BlockList();
  const ranges: string[] = [];
  for (const entry of raw.split(",").map((one) => one.trim()).filter(Boolean)) {
    const match = /^([^/]+)\/(\d{1,3})$/.exec(entry);
    const family = match ? net.isIP(match[1]!) : 0;
    const bits = match ? Number(match[2]) : NaN;
    if (!match || family === 0 || bits > (family === 4 ? 32 : 128)) return { mode: "none", invalid: `${PRIVATE_HOSTS_ENV}: ${entry} is not an address range such as 10.20.0.0/16 (or none); read as none` };
    list.addSubnet(match[1]!, bits, family === 4 ? "ipv4" : "ipv6");
    ranges.push(entry);
  }
  if (!ranges.length) return { mode: "none", invalid: `${PRIVATE_HOSTS_ENV}=${raw} names no range; read as none` };
  return { mode: "ranges", ranges, list };
}

/** The bound as the capabilities' switches show it: unset (null), `none`, or the ranges; a value read as none says so. */
export const privateHostsSwitchValue = (env: NodeJS.ProcessEnv = process.env): string | null => {
  const bound = privateHostsBound(env);
  return bound.mode === "owner" ? null : bound.mode === "none" ? (bound.invalid ? `none (${bound.invalid})` : "none") : bound.ranges.join(",");
};

/** Why an owner's list cannot be saved under the operator's bound, or undefined when it can. */
export const ownerListRefused = (env: NodeJS.ProcessEnv = process.env): string | undefined =>
  privateHostsBound(env).mode === "none" ? `This server's operator allows no private-network host (${PRIVATE_HOSTS_ENV}=none): an MCP server or a calendar is reached on a public address alone.` : undefined;

/** The cloud metadata services inside ALLOWABLE (AWS's over IPv6 in fc00::/7, Alibaba Cloud's in 100.64/10): never
 *  allowable whatever the list says. The rest (169.254.169.254 among them) are link-local, outside it already. The same
 *  addresses the computer's egress table refuses (packages/computer/src/docker/egress-table.ts). */
const METADATA = new net.BlockList();
METADATA.addAddress("100.100.100.200", "ipv4"); // key-gate: denylist a cloud metadata address
METADATA.addSubnet("fd00:ec2::", 32, "ipv6"); // key-gate: denylist a cloud metadata range
const isMetadata = (address: string): boolean => METADATA.check(address, familyOf(address));

/** Whether `address` is in a range a listed host may resolve to (ALLOWABLE), and not a cloud metadata service's. */
export const inAllowableRange = (address: string): boolean => net.isIP(address) !== 0 && ALLOWABLE.check(address, familyOf(address)) && !isMetadata(address);

/** Every address on this machine's network interfaces: never an authorization server's, listed or not. */
export function localAddresses(): string[] {
  return Object.values(os.networkInterfaces()).flatMap((list) => (list ?? []).map((one) => one.address.replace(/%.*$/, "")));
}

/** Whether a private address `address`, which a listed host resolves to, may be dialled: only in ALLOWABLE, and never one
 *  of `own` (this machine's addresses, and this server's own; an IPv4-mapped form is the same address). */
export function privateAllowed(address: string, own: readonly string[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (!inAllowableRange(address)) return false;
  const bound = privateHostsBound(env);
  if (bound.mode === "none") return false;
  if (bound.mode === "ranges" && !bound.list.check(address, familyOf(address))) return false;
  const mine = new net.BlockList();
  for (const one of own) if (net.isIP(one)) mine.addAddress(one, familyOf(one));
  return !mine.check(address, familyOf(address));
}

/** The list as the store row holds it; a row that is not that shape reads as no host allowed (fail closed). */
function hostsOf(value: unknown): string[] {
  if (typeof value !== "object" || value === null || !Array.isArray((value as { hosts?: unknown }).hosts)) return [];
  return ((value as { hosts: unknown[] }).hosts).filter((host): host is string => typeof host === "string");
}

/** The private-network hosts the owner allows an authorization server, or an MCP server itself (mcp-oauth.ts
 *  mcpServerAt), on: read from the store at each use, so a host removed is refused from the next request on. The one read
 *  of the setting, for the server's sign-in, preview, save and refresh and the runner's token refresh and calls alike. */
export async function privateOAuthHosts(store: { settings: Pick<Settings, "get"> }, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  // The operator's `none`: the owner's list is not read, so no host of it is allowed anywhere this process dials.
  if (privateHostsBound(env).mode === "none") return [];
  return hostsOf(await store.settings.get(MCP_PRIVATE_HOSTS_KEY));
}

/** The store.settings key a server keeps its own addresses under at each start (Serve.own: where it listens, and its
 *  public address when that is on loopback): `{ own: string[] }`. Addresses alone, never its loopback opt-in, which each
 *  process reads from its own environment: a runner in its own process with its own opt-in reads them so its runs never
 *  reach that server's ports on loopback (runner/main.ts runnerLoop), whatever port the server was started on. */
export const MCP_SERVER_OWN_KEY = "mcp.server_own";

/** The server's start: its own addresses, replacing the last start's. */
export async function saveServerOwn(store: { settings: Pick<Settings, "put"> }, own: readonly string[]): Promise<void> {
  await store.settings.put(MCP_SERVER_OWN_KEY, { own: [...own] });
}

/** The addresses the server kept at its last start (saveServerOwn), read at each use; none before a server started. */
export async function serverOwn(store: { settings: Pick<Settings, "get"> }): Promise<string[]> {
  const value = await store.settings.get(MCP_SERVER_OWN_KEY);
  if (typeof value !== "object" || value === null || !Array.isArray((value as { own?: unknown }).own)) return [];
  return ((value as { own: unknown[] }).own).filter((one): one is string => typeof one === "string");
}

/** The list replaced with `hosts` (already checked: checkPrivateHosts). */
export async function savePrivateOAuthHosts(store: { settings: Pick<Settings, "put"> }, hosts: readonly string[]): Promise<void> {
  await store.settings.put(MCP_PRIVATE_HOSTS_KEY, { hosts: [...hosts] });
}
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
/** For an entry's words only: the literals listing could never help (this network, loopback, link-local, multicast,
 *  reserved and broadcast; the IPv6 unspecified, loopback, link-local and multicast). The address check refuses every
 *  address outside ALLOWABLE whatever it is. */
const NEVER_RANGES = new net.BlockList();
for (const [base, bits] of [["0.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) NEVER_RANGES.addSubnet(base, bits, "ipv4");
for (const [base, bits] of [["::", 127], ["fe80::", 10], ["ff00::", 8]] as const) NEVER_RANGES.addSubnet(base, bits, "ipv6");
const NEVER = "an authorization server is never let reach this machine, a link-local address (cloud metadata among them), or an unspecified, multicast or broadcast address";

/** One entry, as the list keeps it (hostKey), or why it can't be one. */
function entryOf(value: unknown, field: string): { host: string } | { issue: InputIssue } {
  const bad = (reason: string, message: string) => ({ issue: { field, reason, message } });
  if (typeof value !== "string") return bad("wrong_type", `${field} is a host name or an IP address, as text.`);
  if (value === "" || value.length > 253) return bad("invalid", `${field} is a host name or an IP address, 1 to 253 characters.`);
  if (value.includes("*")) return bad("invalid", `${value} holds a wildcard: name each host on its own.`);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return bad("invalid", `${value} has a scheme: give the host alone, as in as.example.internal.`);
  if (value.includes("/")) return bad("invalid", `${value} is not a host: no address ranges (CIDR) or paths, name each host on its own.`);
  const inner = value.replace(/^\[(.*)\]$/, "$1");
  let host: string;
  if (net.isIPv6(inner)) {
    const parsed = URL.parse(`https://[${inner}]/`);
    if (!parsed) return bad("invalid", `${value} is not an IPv6 address a URL can name (no zone index).`);
    host = parsed.hostname;
  } else if (value.includes(":")) return bad("invalid", `${value} has a port: give the host alone, which is allowed on any port.`);
  else {
    const parsed = URL.parse(`https://${value}/`);
    const named = parsed ? hostKey(parsed.hostname) : undefined;
    if (!named || named !== hostKey(value)) return bad("invalid", `${value} is not a host name or an IP address${named ? `; write it as ${named}` : ""}.`);
    if (!net.isIPv4(named) && !named.split(".").every((label) => LABEL.test(label))) return bad("invalid", `${value} is not a host name: letters, digits and dashes, in dot-separated labels.`);
    host = named;
  }
  const address = host.replace(/^\[(.*)\]$/, "$1");
  if (net.isIP(address) && !inAllowableRange(address)) {
    return bad("invalid", NEVER_RANGES.check(address, familyOf(address)) || isMetadata(address) ? `${host} can't be allowed: ${NEVER}.` : `${host} is not in a range a listed host may resolve to (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7), so there is nothing to allow.`);
  }
  if (host === "localhost" || host.endsWith(".localhost")) return bad("invalid", `${host} can't be allowed: ${NEVER}.`);
  return { host };
}

/** A PUT body `{ hosts }` checked: the list as kept (each entry hostKey'd, the first of any repeat kept), or 422 with
 *  every entry that is not a host name or an IP address on a private network, in words. */
export function checkPrivateHosts(body: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): string[] {
  const issues: InputIssue[] = unknownFields(body, BODY_FIELDS.putMcpPrivateHosts);
  const { hosts } = body;
  if (!Array.isArray(hosts)) {
    issues.push({ field: "hosts", reason: hosts === undefined ? "missing" : "wrong_type", message: "hosts is a list of host names or IP addresses (an empty list allows none)." });
    throw invalid(issues);
  }
  // Under the operator's `none` only the empty list is saved: an owner's host would never be allowed.
  const refused = hosts.length ? ownerListRefused(env) : undefined;
  if (refused) throw invalid([{ field: "hosts", reason: "not_an_option", message: refused }]);
  if (hosts.length > MAX_PRIVATE_HOSTS) issues.push({ field: "hosts", reason: "too_long", message: `hosts holds at most ${MAX_PRIVATE_HOSTS} hosts; it holds ${hosts.length}.` });
  const kept: string[] = [];
  hosts.forEach((value, i) => {
    const entry = entryOf(value, `hosts[${i}]`);
    if ("issue" in entry) issues.push(entry.issue);
    else if (!kept.includes(entry.host)) kept.push(entry.host);
  });
  if (issues.length) throw invalid(issues);
  return kept;
}

/** What the route reads and writes: the store-backed registry (mcp-servers-store.ts McpServersOverStore). */
export type PrivateHostsRegistry = {
  privateHosts(): Promise<{ hosts: string[] }>;
  setPrivateHosts(body: Record<string, unknown>): Promise<{ hosts: string[] }>;
};

/** GET and PUT /v2/settings/mcp-servers/oauth/private-hosts, whole: the list read, or replaced (422 in words for a bad
 *  body). Who may PUT is the one gate's to decide before this runs: the PUT is a secret write as a whole
 *  (mcp-secret-writes.ts), so only the owner's signed-in session reaches it. */
export async function privateHostsRoute(registry: PrivateHostsRegistry, request: { method: "GET" } | { method: "PUT"; body: () => Promise<Record<string, unknown>> }): Promise<{ hosts: string[] }> {
  if (request.method === "GET") return registry.privateHosts();
  return registry.setPrivateHosts(await request.body());
}
