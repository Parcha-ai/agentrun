// The MCP tools of a workflow's nodes on the runner: a claim's MCP (mcp-run.ts) opened for the tools its nodes name, a
// call node's call as the effect the workflow's driver runs, and a model node's tool as pi-durable runs one. The tools,
// their pins, their credentials and their addresses are the claim's own, as an agentic run's are; what differs is that no
// one is there to approve a call (the run's policy refuses an ask in words, workflow-spec.ts), and that a call node's
// answer is the next node's input: its JSON whole, or a failure that names the node, never words taken for a value.
import type { Harness, ToolRegistration } from "@earendil-works/pi-durable";
import { defineTool } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { RecoveryError } from "@parcha/agentrun-dsl/recovery";
import { CapRefused } from "@parcha/agentrun-kernel/kernel/cap";
import { bookedIn, type Ledger, type LedgerRefusal } from "../paid-calls.js";
import { mcpValue } from "../mcp-value.js";
import { unconnectedWords } from "../mcp-probe.js";
import { isMcpName, mcpNameOf } from "../tool-names.js";
import { toolClassOf } from "../learn/replay-calls.js";
import type { RunLaunch } from "../run-launch.js";
import type { Store } from "../store/store.js";
import type { Workspace } from "../workspace/workspace.js";
import { type AdapterSpecDeps, mcpOriginsOf, mcpReachOf } from "./adapter-run-spec.js";
import { HOST_TOOL_OUTPUT } from "./adapters/pi.js";
import { claimMcpGateway } from "./claim-secrets.js";
import { githubAppAccess } from "./github-app.js";
import type { HeldRedact } from "./redact.js";
import type { Claim } from "./loop-contract.js";
import { claimMetering, type ClaimMcp, type McpCallContext, type McpToolAnswer, mcpWhereHeld } from "./mcp-run.js";
import type { WorkflowCap } from "./workflow-host.js";

/** What a runner hands a workflow's claim for its MCP, beside the store and its seal key: as an agentic run's spec takes
 *  them (adapter-run-spec.ts AdapterSpecDeps). */
export type WorkflowMcpDeps = Pick<AdapterSpecDeps, "mcpLoopback" | "mcpOwn" | "mcpOwnOf" | "githubMcpOrigin" | "composioMcpOrigin" | "githubApi" | "saveSlots" | "mcpTools">;

/** Those of a runner's deps, for the spec a workflow's claim is built with (harness-loops.ts). */
export const workflowMcpDepsOf = (deps: WorkflowMcpDeps): WorkflowMcpDeps => {
  const { mcpLoopback, mcpOwn, mcpOwnOf, githubMcpOrigin, composioMcpOrigin, githubApi, saveSlots, mcpTools } = deps;
  return Object.fromEntries(Object.entries({ mcpLoopback, mcpOwn, mcpOwnOf, githubMcpOrigin, composioMcpOrigin, githubApi, saveSlots, mcpTools }).filter(([, value]) => value !== undefined));
};

/** The claim's MCP for the tools `grants` names; undefined when it names none. `harness` is the run's once it is open: a
 *  record written before then (a 1Password grant made as the claim opened) waits for the next call's. */
export async function workflowMcpOf(options: {
  readonly deps: WorkflowMcpDeps & { readonly store: Store; readonly sealKey?: Buffer; readonly data?: string; readonly env?: NodeJS.ProcessEnv };
  readonly claim: Claim; readonly grants: readonly string[]; readonly launch: RunLaunch | undefined; readonly toolSettings: unknown;
  readonly redact: HeldRedact; readonly work: () => Workspace; readonly harness: () => Harness | undefined;
}): Promise<ClaimMcp | undefined> {
  const { deps, claim, grants, launch, redact } = options;
  if (!launch || !grants.some(isMcpName)) return undefined;
  const env = deps.env ?? process.env;
  const hold = (values: string[]) => redact.hold(values);
  const commit = (async (change: never, context: never) => {
    const harness = options.harness();
    if (!harness) throw new Error("the run's journal is not open yet");
    return harness.commit(change, context);
  }) as unknown as Harness["commit"];
  return mcpWhereHeld({
    claim, store: deps.store, sealKey: deps.sealKey, grants, toolSettings: options.toolSettings, launchInput: launch.input,
    harness: { commit }, work: async () => options.work(), hold, redact,
    // A workflow's nodes name their tools for good: a server with no credential keeps them, each call refused in words.
    toolsFixedAtStart: true,
    ...(await claimMcpGateway({ store: deps.store, sealKey: deps.sealKey, env, redact }, claim.runId, grants)),
    githubAppAccess: (store, key, input) => githubAppAccess(store, key, input, {
      run: claim.runId, hold, fromGitHub: launch.inputOrigin?.kind === "trigger" && launch.inputOrigin.source === "github",
      ...(deps.githubApi ? { api: deps.githubApi } : {}), ...(launch.repo !== undefined ? { repo: launch.repo } : {}),
    }),
    ...mcpOriginsOf(deps), ...(await mcpReachOf(deps)), ...claimMetering({ ...deps, env }, undefined, launch),
  });
}

/** Whether a call of `tool` changes nothing outside the run, by its annotations as the run's pin holds them: a read cut
 *  short is asked again; anything else, a tool its server marks neither way among them, never is. */
export const mcpEffectClass = (mcp: ClaimMcp | undefined, tool: string): "read" | "write" =>
  toolClassOf(tool, (name) => mcp?.annotationsOf?.(name)) === "read" ? "read" : "write";

const toolOfClaim = (mcp: ClaimMcp | undefined, name: string) => {
  const tool = mcp?.tools.find((one) => mcp.catalogOf(one.name) === name);
  if (!tool) throw new Error(`${name} is not a tool this run was given; it was not run.`);
  const server = mcpNameOf(name)!.server;
  // Its words name how to connect it, where the call's own refusal says only that nothing was sent.
  if (mcp!.unconnected.includes(server)) throw new Error(unconnectedWords(server));
  return tool;
};

/** A write that left for its server and was never answered: whether it took effect is not known. */
class Unanswered extends RecoveryError {
  constructor(tool: string, said: string) {
    super(`${tool} was sent and never answered`, "FROZEN_EFFECT_UNKNOWN", { cause: { tool, said } });
  }
}

/** A call node's call of MCP tool `name`: its answer's JSON (else `{text}`), its failure thrown in the server's words. A
 *  write no answer came back for is thrown as one of unknown outcome (the driver never sends it again); a read's is a
 *  failure like any other. A priced call the run's cap has no room for is thrown as the cap's refusal, nothing sent: only
 *  the call itself knows its price (the server's owner sets one, or its meter quotes it). */
export async function callMcpNode(mcp: ClaimMcp | undefined, name: string, input: Record<string, unknown>, call: { readonly callId: string; readonly signal: AbortSignal; readonly ledger?: Ledger }): Promise<unknown> {
  const tool = toolOfClaim(mcp, name);
  const context: McpCallContext = { callId: call.callId, signal: call.signal, whole: true };
  let noRoom: LedgerRefusal | undefined;
  const answer = (await bookedIn(call.ledger && { ...call.ledger, pause: async (refusal) => void (noRoom = refusal) }, () => tool.call(input, context))) as McpToolAnswer;
  if (answer.isError && noRoom && !noRoom.forGood) throw new CapRefused(noRoom.refuse, { forGood: false, spentUsd: null, ...(noRoom.figures ? { figures: noRoom.figures } : {}) });
  if (answer.unanswered && mcpEffectClass(mcp, name) === "write") throw new Unanswered(name, answer.text);
  if (answer.isError) throw new Error(answer.text);
  return mcpValue(answer.text);
}

/** What a model node's model reads after the words of a write no answer came back for: a call node's ends its run
 *  (unknownOutcomeText), but a model can look before it decides what to do. */
const mayHaveRun = (tool: string): string => `${tool} was sent and no answer came back, so it may have taken effect. Don't send it again unless you can see that it did not.`;

/** A model node's MCP tool `name` as the node's conversation runs it, under its wire name; its gate, booking and redaction
 *  go around it as around any node tool (workflow-spec.ts). Never run again after a crash. */
export function mcpNodeTool(mcp: ClaimMcp | undefined, name: string): ToolRegistration {
  const tool = toolOfClaim(mcp, name);
  return defineTool({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema as never,
    replay: "unsafe",
    outputLimits: HOST_TOOL_OUTPUT,
    execute: async (args: unknown, api, context: Context) => {
      const answer = (await tool.call(args ?? {}, { callId: api.callId, signal: context.abortSignal ?? new AbortController().signal })) as McpToolAnswer;
      const text = answer.unanswered && mcpEffectClass(mcp, name) === "write" ? `${answer.text}\n${mayHaveRun(name)}` : answer.text;
      return { output: [{ type: "text" as const, text }], ...(answer.isError ? { isError: true } : {}) } as never;
    },
  }) as unknown as ToolRegistration;
}

/** What a run ends saying of a call node's MCP write whose outcome is not known, on the claim that sent it or a later one. */
export const unknownOutcomeText = (label: string, tool: string): string => {
  const server = mcpNameOf(tool)?.server ?? tool;
  return `The step "${label}" sent ${tool} and no answer came back, so whether it took effect is not known. It was not sent again. Check ${server} before you run this workflow again.`;
};

/** `cap` telling `told` of each MCP call the driver leaves unknown, by its words (unknownOutcomeText): outside the
 *  driver, so it hears of a call this claim sent and of one an earlier claim left unanswered alike. */
export function toldOfUnknown(cap: WorkflowCap, told: (words: string) => void): WorkflowCap {
  return {
    ...cap,
    effect: (fn, driver) => {
      const inner = cap.effect(fn, driver) as unknown as (params: { node: { label: string; tool?: string } }) => Promise<unknown>;
      return (async (params: { node: { label: string; tool?: string } }) => {
        try {
          return await inner(params);
        } catch (error) {
          if ((error as { code?: unknown } | null)?.code === "FROZEN_EFFECT_UNKNOWN" && params.node.tool && isMcpName(params.node.tool)) told(unknownOutcomeText(params.node.label, params.node.tool));
          throw error;
        }
      }) as unknown as typeof fn;
    },
  };
}
