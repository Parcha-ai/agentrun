// Whether a server serves others: the one rule, for every check that keeps the server's own host to its owner (OpenCode's
// plugins, a local native run, a local source's capture, open setup, the console's secret writes). A process that can't
// prove it serves its owner alone answers that it serves others: every unknown counts against it.
//
// It serves others when any of these holds (each a leg; the answer is their union):
//  - env: the environment of the process deciding says so. AGENTRUN_API_ONLY is on, or neither on nor off (an unreadable
//    value reads as on), or AGENTRUN_PUBLIC_URL or RENDER_EXTERNAL_URL is set to anything but blank.
//  - options: a server's own options say so, read where a server object exists in place of the environment: apiOnly,
//    or a publicUrl that is not blank.
//  - bind: the address the server listens on is not loopback alone. A name is resolved, and it is loopback only when
//    every address it resolves to is (127.0.0.0/8, ::1, or an IPv4-mapped 127 address): one that resolves to no address,
//    fails to resolve, or answers any other address serves others, whatever the name looks like ("localhost" or
//    "127.example" included). An empty host listens on every interface.
//  - runner: a runner in a process of its own that can't prove what its server serves. It proves it only with an answer
//    it reached, verified as its server's, from the server's current start, that says it serves no one; anything less
//    (no facts at all, as a runner started on a store's URL has) serves others. A runner beside its server, in the
//    server's process, takes the server's own facts.
//
// This module imports nothing of the server's, so a branch can carry it byte for byte.
import { promises as dns } from "node:dns";
import { BlockList, isIP } from "node:net";

/** The addresses `name` resolves to, as dns.lookup(name, { all: true }) answers them. */
export type Lookup = (name: string) => Promise<readonly { readonly address: string }[]>;

/** What a runner in a process of its own learned of its server, and how: whether it reached it, whether the answer is
 *  verified as its server's, whether it is from the server's current start, and what it said. */
export type ServerFacts = { readonly reach?: "ok" | "unreachable"; readonly verified?: boolean; readonly fresh?: boolean; readonly servesOthers?: boolean };

/** Where the runner deciding is: beside its server, in its process, or separate, in one of its own. */
export type RunnerFacts = { readonly placement: "beside" } | { readonly placement: "separate"; readonly server?: ServerFacts };

/** What the process deciding knows: any of these, each a leg of the rule (the module's head). */
export type ServesOthersFacts = {
  readonly env?: NodeJS.ProcessEnv;
  readonly apiOnly?: boolean;
  readonly publicUrl?: string;
  readonly host?: string;
  readonly runner?: RunnerFacts;
  /** The resolver for a name `host`: the system's (dns.lookup, all addresses) unless given. */
  readonly lookup?: Lookup;
};

const API_ONLY = "AGENTRUN_API_ONLY";
const PUBLIC_URLS = ["AGENTRUN_PUBLIC_URL", "RENDER_EXTERNAL_URL"] as const;

/** The system's resolver: every address dns.lookup gives `name`. A numeric form (127.1, 2130706433, 0x7f000001) is read
 *  locally, as the listener reads it. */
export const systemLookup: Lookup = (name) => dns.lookup(name, { all: true, verbatim: true });

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4"); // key-gate: loopback-rule the loopback range the bind leg admits
LOOPBACK.addAddress("::1", "ipv6"); // key-gate: loopback-rule the IPv6 loopback address the bind leg admits
LOOPBACK.addSubnet("::ffff:127.0.0.0", 104, "ipv6"); // key-gate: loopback-rule the IPv4-mapped loopback range the bind leg admits

/** Whether `address`, an IP address as written (no name), is a loopback one: 127.0.0.0/8, ::1 in any spelling, or an
 *  IPv4-mapped 127 address. Anything else, a name included, is not. */
export function loopbackAddress(address: string): boolean {
  const family = isIP(address);
  return family !== 0 && LOOPBACK.check(address, family === 4 ? "ipv4" : "ipv6");
}

/** Whether a server listening on `host` listens on loopback alone: every address the host resolves to is loopback
 *  (loopbackAddress). An empty host (every interface), a name that resolves to none or fails to resolve, and one with
 *  any other address are not. */
export async function loopbackBind(host: string, lookup: Lookup = systemLookup): Promise<boolean> {
  if (host === "") return false;
  if (isIP(host)) return loopbackAddress(host);
  let addresses: readonly { readonly address: string }[];
  try {
    addresses = await lookup(host);
  } catch {
    return false;
  }
  return addresses.length > 0 && addresses.every((one) => loopbackAddress(one.address));
}

/** The env leg alone: whether `env` says its server serves others (API-only on or unreadable, or a public URL set). For a
 *  check that has nothing but an environment; one that has more asks servesOthers. */
export function servesOthersByEnv(env: NodeJS.ProcessEnv): boolean {
  const given = env[API_ONLY]?.trim().toLowerCase() ?? "";
  if (given !== "" && given !== "0" && given !== "false") return true;
  return PUBLIC_URLS.some((name) => (env[name]?.trim() ?? "") !== "");
}

/** The runner leg alone: whether a runner with these facts can't prove that its server serves no one. */
export function runnerUnproven(runner: RunnerFacts): boolean {
  if (runner.placement === "beside") return false;
  const server = runner.server;
  return !(server?.reach === "ok" && server.verified === true && server.fresh === true && server.servesOthers === false);
}

/** Whether the server the deciding process belongs to serves others: the union of the legs its facts give (the module's
 *  head). Facts it does not give add nothing; a call with none answers false. */
export async function servesOthers(facts: ServesOthersFacts): Promise<boolean> {
  if (facts.env !== undefined && servesOthersByEnv(facts.env)) return true;
  if (facts.apiOnly === true || (facts.publicUrl?.trim() ?? "") !== "") return true;
  if (facts.runner !== undefined && runnerUnproven(facts.runner)) return true;
  return facts.host !== undefined && !(await loopbackBind(facts.host, facts.lookup));
}
