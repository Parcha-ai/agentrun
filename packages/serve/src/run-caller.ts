// Who a run was started for: its caller, written once into its launch at its start (RunLaunch.caller) and never changed.
// Learning reads an agent's runs by it: the history, the replay check's inputs and the compile turn of a run's learning
// are made of runs started by the same caller as that run alone (learn/compile.ts lastRunsOf, runner/learning-end.ts,
// runner/promotion.ts), so one person's inputs, tool results and answers never reach a prompt made for another
// person's run of the same agent. A run with no caller (one started before callers were kept, or by the server itself)
// is no caller's: learning reads none of its history, and no run's learning reads it.
//
// A caller is the credential that opened the start's request (server.ts callerOf): a server token by its id
// (`token:<id>`; the console's sessions stand for the server's first token, as its session header does), or a key made
// in the console by its id (`key:<id>`). A backend in front of the server that serves many people on one server token
// names the person in the AgentRun-Caller header, and the caller is then `token:<id>/<name>`: the server keeps nothing
// about who that person is, and trusts the name because a server token opened the request, as it trusts a workspace's
// (workspace-scope.ts). A trigger's run is its trigger's (`trigger:<id>`), whoever made or fired it.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, timingSafeEqual } from "node:crypto";

/** The header a backend names the person a request is for in, as its words name it, and lower case, as Node keeps
 *  request headers. */
export const CALLER_NAME = "AgentRun-Caller";
export const CALLER_HEADER = "agentrun-caller";
/** A caller's name in the header: 1 to 128 letters, digits, `:`, `.`, `_`, `@` or `-`. */
export const CALLER = /^[A-Za-z0-9:._@-]{1,128}$/;

/** A caller as the server names one (server.ts callerOf: `token:<id>[/<name>]`, `key:<id>`): what an attach tells the
 *  run's session (agent-attach.ts proxyAgentAttach), and what the session takes (message-check.ts). */
export const SESSION_CALLER = /^[A-Za-z0-9:._@/-]{1,200}$/;

/** The header an attach's proof of its caller rides in (callerProof), beside AgentRun-Caller. */
export const CALLER_PROOF_HEADER = "agentrun-caller-proof";

/** The person an attach is for, as the run's session hands it on with each of their turns: the name the server's attach
 *  route sent (AgentRun-Caller) and its proof (AgentRun-Caller-Proof). Whoever reads the turn's caller takes it only
 *  when the proof holds (provenCaller): a run's own process, which hands its turns to its runner, names no one itself. */
export interface AttachCaller {
  readonly caller: string;
  readonly proof: string;
}

const callerKey = (sealKey: Buffer): Buffer => createHmac("sha256", sealKey).update("agentrun attach caller/1").digest();

/** The proof, under the server's seal key, that the server's attach route named `caller` for run `runId`: what a runner
 *  checks before a turn is checked as that person's (provenCaller). */
export const callerProof = (sealKey: Buffer, runId: string, caller: string): string => createHmac("sha256", callerKey(sealKey)).update(`${runId}\n${caller}`).digest("hex");

/** The caller `said` names for run `runId` when its proof holds under `sealKey`; undefined for none said. Throws for one
 *  said whose proof does not hold, or that is no caller's shape: a turn that names a person the server did not name for
 *  this run is no one's to write. */
export function provenCaller(sealKey: Buffer, runId: string, said: unknown): string | undefined {
  if (said === undefined || said === null) return undefined;
  const { caller, proof } = said as Partial<AttachCaller>;
  const ok = typeof caller === "string" && SESSION_CALLER.test(caller) && typeof proof === "string" && /^[0-9a-f]{64}$/.test(proof)
    && timingSafeEqual(Buffer.from(proof, "hex"), Buffer.from(callerProof(sealKey, runId, caller), "hex"));
  if (!ok) throw new Error("agentrun: this turn names a person the server did not name at the attach; it is not written");
  return caller;
}

/** The caller of a run a server token started (`id`, the token's id), for the person `name` a backend named, if any. */
export const tokenCaller = (id: string, name?: string): string => (name === undefined ? `token:${id}` : `token:${id}/${name}`);
/** The caller of a run a key made in the console started (`id`, the key's id). */
export const keyCaller = (id: string): string => `key:${id}`;
/** The caller of a run trigger `id` started. */
export const triggerCaller = (id: string): string => `trigger:${id}`;

const scope = new AsyncLocalStorage<() => string | undefined>();

/** The caller of the request being served, read when asked (its credential is checked while it is routed), or undefined
 *  for none: no request, or one no credential opened. */
export const callerNow = (): string | undefined => scope.getStore()?.();

/** `work` run as a request whose caller `caller` reads. */
export const asCaller = <T>(caller: () => string | undefined, work: () => T): T => scope.run(caller, work);
