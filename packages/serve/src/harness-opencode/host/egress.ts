// The network of an OpenCode that is held, written for AgentRun: with it, OpenCode and everything it starts can open a
// connection to the session's own model proxy and its own tool server, take one from this process, and nothing else.
//  - The jail (`agentrun-jail pane --network-only`, packages/serve/runas/jail/pane_network.go) holds it to those two TCP
//    ports on this machine's loopback: no other host or port, no UDP, so no DNS. The kernel holds it, whatever OpenCode's
//    config says.
//  - OpenCode is a server, so this process must reach it (`--serve`, pane_serve.go): the jail makes its one listener, on
//    loopback, and the kernel drops every connection to it but the ones the jail opens. This process asks the jail for
//    each (`callerDoor`) over a descriptor the two alone hold. Another process of this machine gets no answer from that
//    port, and OpenCode's own password stays required behind it.
// A jail that starts nothing ends the turn (`EgressRefused`): OpenCode is never started without it.
import type { ChildProcess } from "node:child_process";
import { Agent } from "node:http";
import { Socket } from "node:net";
import type { ChildCommand } from "./server.js";

export interface OpenCodeEgress {
  /** The jail's binary (agentrun-jail). */
  readonly jail: string;
}

/** The first word of an `EgressRefused`. */
export const EGRESS_REFUSED = "model_login_egress";

/** A turn whose OpenCode could not be held, in words no retry changes. Nothing ran in its place. */
export class EgressRefused extends Error {
  readonly code = EGRESS_REFUSED;
  constructor(why: string) {
    super(`${EGRESS_REFUSED}: this run's OpenCode reaches only the run's own model proxy and tools, and ${why}`);
    this.name = "EgressRefused";
  }
}

/** The jail's descriptor for this process's requests: the child's fourth stdio, Node's `ipc`. */
const DOOR_FD = 3;

/** The jail's flags for OpenCode, beside its ports and its environment. --hold-stops: a platform that stops a machine
 *  signals every process in it, and the jail is not the one that ends OpenCode's turn then. */
export const OPENCODE_PANE_FLAGS: readonly string[] = Object.freeze(["--hold-stops", "--serve", String(DOOR_FD)]);

/** `command` in the jail, connecting to `ports` alone. Its environment is `env`, each value passed in the jail's own and
 *  never on its command line. The jail ends with this process (`--parent`), and `command` with the jail, so it needs no
 *  other watch on its parent. */
export const jailed = (egress: OpenCodeEgress, command: ChildCommand, env: Readonly<Record<string, string>>, ports: readonly number[]): ChildCommand => ({
  command: egress.jail,
  args: ["pane", "--network-only", ...OPENCODE_PANE_FLAGS, "--parent", String(process.pid), ...ports.flatMap((port) => ["--connect", String(port)]), ...Object.keys(env).flatMap((name) => ["--keep-env", name]), "--", command.command, ...command.args],
});

const JAIL_TOO_OLD = "the jail doesn't know --serve: it takes an agentrun-jail of this server's release";

/** Why the jail started nothing, from how it ended (its status and its own last words, or this process's where it could not
 *  be started at all), or undefined where it did. */
export function jailRefused(exit: { code: number | null; signal: string | null }, stderr: string): string | undefined {
  if (exit.code === null && exit.signal === null) return `the jail did not start: ${stderr.trim().split("\n").at(-1) ?? ""}`.slice(0, 300);
  const said = stderr.split("\n").filter((line) => line.startsWith("agentrun-jail: "));
  // A jail older than --serve answers a flag it doesn't know with its usage.
  if (exit.code === 2 && said.some((line) => line.startsWith("agentrun-jail: usage: "))) return `${JAIL_TOO_OLD}; nothing ran`;
  const words = exit.code === 126 ? said.findLast((line) => line.endsWith("nothing ran") || line.startsWith("agentrun-jail: exec ")) : undefined;
  return words?.slice(0, 300);
}

/** An http agent whose connections are the jail's to `child`'s OpenCode: asked for by number, each handed back as a
 *  connected socket. The jail ending fails the ones still asked for, and every later one. */
export function doorAgent(child: ChildProcess): Agent {
  const asked = new Map<number, (error: Error | null, socket?: Socket) => void>();
  let last = 0;
  child.on("message", (message: { connect?: unknown; error?: unknown }, handle) => {
    const socket = handle instanceof Socket ? handle : undefined;
    const answer = asked.get(Number(message?.connect));
    asked.delete(Number(message?.connect));
    if (!answer) socket?.destroy();
    else if (socket) answer(null, socket);
    else answer(new Error(`opencode: the jail made no connection to OpenCode (${String(message.error ?? "it sent none").slice(0, 200)})`));
  });
  child.once("disconnect", () => {
    for (const answer of asked.values()) answer(new Error("opencode: the jail closed before it made a connection to OpenCode"));
    asked.clear();
  });
  const agent = new Agent({ keepAlive: true });
  agent.createConnection = (_options, answer) => {
    const id = ++last;
    asked.set(id, answer as (error: Error | null, socket?: Socket) => void);
    // With a callback, a send on a closed channel is told to it and never thrown.
    child.send({ connect: id }, (error) => {
      if (error && asked.delete(id)) answer?.(error, undefined as never);
    });
    return undefined;
  };
  return agent;
}
