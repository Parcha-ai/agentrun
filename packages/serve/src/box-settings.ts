// The hosts a run's computer may reach (AGENTRUN_BOX_ALLOW), as the server reads them at its start: a run's launch keeps
// them (box_allow) and its computer is made with them (workspace/computer-deps.ts). A setting that is not one throws,
// naming it: the start checks it, so no run meets one. A Docker computer's size (AGENTRUN_BOX_CPUS, _MEMORY, _PIDS) is
// workspace/computer-deps.ts dockerLimitsOf.

import { API_ONLY_ENV, switchFrom } from "./env-switch.js";
import { WORKSPACE_TOKENS_ENV } from "./workspace-scope.js";

/** Whether a server started with `env` has a backend in front: API-only (AGENTRUN_API_ONLY on, or set to a value that is
 *  neither on nor off, which its start refuses) or holding workspace tokens (AGENTRUN_WORKSPACE_TOKENS). There a run whose
 *  launch names no network runs under none, and its browser gets no stealth (run-launch.ts network, browserStealth): the
 *  operator's launch alone opens either. A server of its own keeps box_allow, as before. */
export function closedFloorIn(env: NodeJS.ProcessEnv): boolean {
  let apiOnly: boolean;
  try {
    apiOnly = switchFrom(API_ONLY_ENV, env);
  } catch {
    apiOnly = true;
  }
  return apiOnly || (env[WORKSPACE_TOKENS_ENV] ?? "").trim() !== "";
}

/** The setting that names the hosts a box may reach: a comma list of hosts, each a name or `*.` and a name, which
 *  replaces the default list; `none` for no network at all. Unset or empty, the default. */
export const BOX_ALLOW_ENV = "AGENTRUN_BOX_ALLOW";
/** Whether the operator set the setting (a list of their own, or none), not left it to the default: a browser is held to
 *  the operator's list, never to the default, which is a sandbox's package-install list and no browsing policy. */
export const boxAllowSetIn = (env: NodeJS.ProcessEnv): boolean => (env[BOX_ALLOW_ENV] ?? "").trim() !== "";
/** The hosts a box reaches when the setting names none: the package registries pip and npm (and yarn) install from, and
 *  GitHub for a clone or an archive. */
export const DEFAULT_BOX_ALLOW: readonly string[] = Object.freeze(["pypi.org", "files.pythonhosted.org", "registry.npmjs.org", "registry.yarnpkg.com", "github.com", "codeload.github.com"]);
/** The hosts a run's sandbox and desktop reach under its launch's network "registries" (run-launch.ts RunNetwork): the
 *  package registries pip and npm install from, and GitHub for a clone or an archive. Host names alone, since its
 *  vendor's own network holds the machine to them too (computer-deps.ts networkOf). Fixed: an operator names the network,
 *  never the list. */
export const REGISTRY_HOSTS: readonly string[] = Object.freeze(["pypi.org", "files.pythonhosted.org", "registry.npmjs.org", "github.com", "codeload.github.com"]);
/** The most hosts the list may hold: Daytona's own limit on a sandbox's domain list. */
export const MAX_BOX_ALLOW = 100;
/** A host name, or `*.` and one: letters, digits and hyphens in dotted labels, the last one starting with a letter, so no
 *  IP address is one. */
const ALLOW_HOST = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The hosts a box may reach, from `env`'s AGENTRUN_BOX_ALLOW: its list, lower-cased, each host once; the default list when
 *  unset or empty; `none` for no network. `*`, an IP address, a CIDR, a port, a URL, or more than 100 hosts throws, saying
 *  what the setting takes: the start checks it (startServe), so no run meets one. */
export function boxAllowOf(env: NodeJS.ProcessEnv): readonly string[] | "none" {
  const value = (env[BOX_ALLOW_ENV] ?? "").trim();
  if (!value) return DEFAULT_BOX_ALLOW;
  if (value.toLowerCase() === "none") return "none";
  const hosts = [...new Set(value.split(",").map((host) => host.trim().toLowerCase()).filter(Boolean))];
  const takes = "a comma list of host names (such as pypi.org or *.pythonhosted.org), or none for no network";
  const bad = hosts.find((host) => !ALLOW_HOST.test(host));
  if (bad !== undefined) throw new Error(`${BOX_ALLOW_ENV} is ${takes}: ${JSON.stringify(bad)} is not a host name${bad === "*" ? " (a box never reaches every host)" : ""}`);
  if (hosts.length === 0) throw new Error(`${BOX_ALLOW_ENV} is ${takes}; it is ${JSON.stringify(value)}`);
  if (hosts.length > MAX_BOX_ALLOW) throw new Error(`${BOX_ALLOW_ENV} names ${hosts.length} hosts; it takes at most ${MAX_BOX_ALLOW}`);
  return Object.freeze(hosts);
}
