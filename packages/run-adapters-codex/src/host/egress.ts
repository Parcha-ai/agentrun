// The way out of a Codex whose network is held, written for AgentRun: with it, Codex and everything it starts can open a
// connection to the session's own model proxy and to nothing else. For a run on a person's ChatGPT login, whose token
// stays in this process: the proxy adds it to each request, and Codex holds the proxy's session key alone.
//  - The jail (`agentrun-jail pane --network-only`, packages/serve/runas/jail/pane_network.go) holds the process to one
//    TCP port on this machine's loopback, the proxy's: no other connection, no UDP, so no DNS, nothing listening. The
//    kernel holds it, whatever Codex's config says.
//  - No tool goes this way: a session's tools run in the host's process, asked for over app-server's pipe, and Codex's own
//    web search is OpenAI's, inside the model request.
// A jail that starts nothing ends the turn (`EgressRefused`): Codex is never started without it.
import { constants } from "node:os";
import type { ChildCommand } from "./machine.js";

export interface CodexEgress {
  /** The jail's binary (agentrun-jail). */
  readonly jail: string;
}

/** The first word of an `EgressRefused`. */
export const EGRESS_REFUSED = "model_login_egress";

/** A turn whose Codex could not be held, in words no retry changes. Nothing ran in its place. */
export class EgressRefused extends Error {
  readonly code = EGRESS_REFUSED;
  constructor(why: string) {
    super(`${EGRESS_REFUSED}: Codex on this login reaches only this run's own model proxy, and ${why}`);
    this.name = "EgressRefused";
  }
}

/** The jail's flags for Codex, beside its port and its environment: what a host asks its jail for before it says it can
 *  hold a Codex (serve's login-egress.ts).
 *  - --hold-stops: a platform that stops a machine signals every process in it, and Codex runs on until its host drained
 *    (MachineSpawn.holdStops), so the jail does too, until its caller has gone;
 *  - --memory 2 TiB, --threads 16384: the most the jail gives. Its limits pass on to Codex's code-mode host, whose own jail
 *    asks for 2 TiB of address space (host-jail.ts HOST_JAIL_FLAGS) and can't raise a lower one. */
export const CODEX_PANE_FLAGS: readonly string[] = Object.freeze(["--hold-stops", "--memory", "2199023255552", "--threads", "16384"]);

/** `command` in the jail, connecting to `port` alone (none: to nothing). Its environment is `env`, each value passed in the
 *  jail's own and never on its command line. The jail ends with this process (`--parent`), and `command` with the jail, so
 *  it needs no other watch on its parent. */
export const jailed = (egress: CodexEgress, command: ChildCommand, env: Readonly<Record<string, string>>, port: number | undefined): ChildCommand => ({
  command: egress.jail,
  args: ["pane", "--network-only", ...CODEX_PANE_FLAGS, "--parent", String(process.pid), ...(port === undefined ? [] : ["--connect", String(port)]), ...Object.keys(env).flatMap((name) => ["--keep-env", name]), "--", command.command, ...command.args],
});

/** How the jail's command ended, as it would have without the jail, which says a signal's end as a shell does. */
export const endInJail = (exit: { code: number | null; signal: string | null }): { code: number | null; signal: string | null } =>
  exit.code === 128 + constants.signals.SIGKILL ? { code: null, signal: "SIGKILL" } : exit;

/** Why the jail started nothing, from how it ended (its status and its own last words, or this process's where it could not
 *  be started at all), or undefined where it did. */
export function jailRefused(exit: { code: number | null; signal: string | null }, stderr: string): string | undefined {
  if (exit.code === null && exit.signal === null) return `the jail did not start: ${stderr.trim().split("\n").at(-1) ?? ""}`.slice(0, 300);
  const words = exit.code === 126 ? stderr.split("\n").findLast((line) => line.startsWith("agentrun-jail:") && line.endsWith("nothing ran")) : undefined;
  return words?.slice(0, 300);
}
