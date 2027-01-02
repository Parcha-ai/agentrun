// A run's remote MCP servers: the one place every harness's MCP call goes through. A claimed run's spec builds one per
// claim from its MCP claim step (runner/mcp-run.ts mcpForClaim); every harness calls it through the runner's host tools.
//  - What a run may call is pinned (mcpPinOf) when its agent's revision is saved: each granted tool as its server listed
//    it then, and the server's URL then. A later change or refresh of the server never changes the revision's tools;
//    saving the agent again pins them anew.
//  - Its credentials come from the claim step, only for the servers it grants, with each server's URL now, read at every
//    call and every request: one whose URL is not the pinned one is never sent anything.
//  - One upstream client per server (the official SDK), connected at its first call; no redirect is followed, so a
//    credential goes nowhere but the pinned URL, and an answer past MAX_RESPONSE is cut off.
//  - A call is never sent twice: each harness records its intent before it reaches here (pi-durable's tool intent,
//    Claude's PreToolUse), and one a crash cut off is answered interrupted there. An aborted call aborts upstream.
//  - Every failure is a result the model reads, naming the server and never a header.
//  - The runner's adapter loop gates every call before its intent (tool-gate.ts RunGate.decide), as
//    `mcp:<server>/<tool>`: a call that reaches here was allowed.
//  - A tool its owner priced (the server's `prices`) is held at that price on the run's one ledger and booked as the
//    run's tool cost (paid-calls.ts paidStep): refused unsent when the cap cannot take it, or when no ledger books it. A
//    tool with no price runs, marked "not metered" on the run's root (TOOL_UNMETERED), outside the run's cost.
//  - A server with a meter (McpMeter; fal's, fal-price.ts) prices each billed call itself before it leaves: held and
//    booked the same way, at the meter's quote. A partial quote holds the priced jobs and leaves the rest unknown.
//    A meter's keys (McpMeter.keys; fal's submission keys on fal's own host) are
//    scoped to the run on every call of its server as it leaves, and read back as the agent's own in what the model reads.
//  - A call leaves only once its server's host has room in the per-host budget web_fetch counts on (`admit`,
//    fetch-budget.ts runnerWait: the run's, and its workspace's or fetch group's runs' together). One over a minute's
//    budget waits for room, up to ADMIT_WAIT_MS taken out of its bound; one whose room comes later (a spent hour) is
//    refused unsent, nothing booked. One that waited is checked again as it was before its wait (the claim's
//    beforeCall, then what refuses a call unsent) before its approval is spent: an App disconnected, a server removed or
//    a credential dropped meanwhile refuses it unsent, and its count is given back.
import { allowsGithubRead, githubReadRequest, type GithubReadScope } from "./github-read-scope.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { checkedAnswer, exactRead, dispatchTarget, falReceiptKey, submissionStore, submitted, type FalEvidence, type Submission } from "./runner/fal-submissions.js";
import { randomUUID } from "node:crypto";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { type AwaitingCharge, countedReport, type McpCallResult, type McpTool } from "@parcha/agentrun-kernel";
import { checkedArguments } from "./tool-quotas.js";
import { guardResult, type ResultGuardAsk, type ResultGuardDeps } from "./result-guard.js";
import { TOOL_UNMETERED } from "./timeline/index.js";
import { until } from "./until.js";
import { dispatchMcp, type McpApproval, type McpTools } from "./mcp-admission.js";
import { flushToolOutcomes } from "./tool-admission.js";
import { type FalProjection, sendFalBatch } from "./fal-batch.js";
import { falPriceReader } from "./fal-gateway.js";
import type { FalBatchItem } from "./fal-price.js";
import { falFailed, gatewayEstimateCost, estimatedEntryCost, type EstimatedLimits, pricedEntryCost, reportedJobCost, falAdmission, falReplyBody, falReceiptEndpoints, FAL_FRACTION_ENDPOINT, falFractionSaid, type FalFractionKept, type FalMeterName, type FalUnpriced, logEstimateKept, logFalFractionKept, logUnpricedFal, logUnpricedFalEnd, type MediaReader, type MediaUploader, meterFor, meterNamed, receiptRates } from "./fal-price.js";
import type { FalLengthRules } from "./fal-length-rule.js";
import { filedAnswer } from "./filed-answer.js";
import { type ErrorFacts, type FileSetting, filedSummary, retryAfterHeader, UNREADABLE, unfiledSummary } from "./filed-tool.js";
import { saveOnce } from "./save-once.js";
import { MCP_ARGS_TOO_DEEP, sendableJson } from "./json-sendable.js";
import { LEFT_OPEN, paidLedger, paidStep, trackOverage, UNSTATED, type PaidBooking } from "./paid-calls.js";
import { budgetHost } from "./fetch-budget.js";
import { META_REASON, metaToolOf } from "./mcp-meta.js";
import { readByCode } from "./meta-tool-names.js";
import { prefixedName } from "./mcp-probe.js";
import { SIGN_IN_AGAIN } from "./mcp-oauth.js";
import { MIN_SECRET, secretShapes, valueLeft } from "./redact/secrets.js";
import { REDACTED } from "./secret-cut.js";
import { withholdsPart } from "./key-refusal.js";
import { capped, mcpClient, scrub } from "./mcp-wire.js";
import { resourceResult, resourceToolOperation, resourceToolProblem } from "./mcp-resources.js";
import { formatToolName, MCP_TOOL_NAME, mcpToolName, parseToolName } from "./tool-names.js";
import { toldPath, type Workspace, workspaceAt, workspaceErrorWords } from "./workspace/index.js";

/** The longest start of `text` within `bytes` of UTF-8, never ending between the halves of a surrogate pair. */
function startWithin(text: string, bytes: number): string {
  const start = text.slice(0, new TextEncoder().encodeInto(text, new Uint8Array(Math.max(0, bytes))).read);
  return /[\uD800-\uDBFF]$/.test(start) ? start.slice(0, -1) : start;
}

/** The longest answer the model reads whole; past it, the rest is filed in the run's work/ as lines read pages through
 *  (filed-answer.ts). Within the host's result bound (HOST_RESULT_MAX_CHARS), so every harness passes it whole; one that
 *  hands its model fewer bytes than that states them (McpGatewayOptions.resultMaxBytes), and the text is within them. */
export const MCP_CLIP = 60_000;
/** The longest answer a workflow's call node takes (McpGateway.call's `whole`): its value is the next node's input, so it
 *  is given whole or refused, never cut. */
export const MCP_WHOLE_MAX = 500_000;
/** The longest one upstream call may take, and its first connection. */
export const CALL_MS = 120_000;
export const CONNECT_MS = 30_000;
/** The longest a call waits for room in its host's budget (`admit`) before it leaves: inside its bound, which the wait
 *  is taken out of (at most half of it, under a shorter bound a test gives). */
export const ADMIT_WAIT_MS = 60_000;

/** Each pinned server: its URL then, the granted tools as it listed them, the prices its owner declared for them, and
 *  the meter that prices its other calls (`fal`: fal-price.ts). */
export type McpPin = Record<string, { url: string; tools: McpTool[]; prices?: Record<string, number>; meter?: FalMeterName }>;
/** Each granted server's URL now, and its credential's headers when that URL is the pinned one (the claim step's). */
export type McpCredentials = Record<string, { scope?: GithubReadScope; url: string; /** The address a gateway server (auth `gateway`, its url a path on the model gateway) is called at now: its path on the runner's gateway (mcp-probe.ts gatewayAddress). Set only for one, with `gateway`. */ at?: string; /** A gateway server's entry: its requests go to the model gateway the runner names, as its model requests do (the claim's reach). */ gateway?: true; /** The prefix a gateway server's gateway adds to each tool name it lists: each call sends it before the recorded name (mcp-probe.ts prefixedName). Set only with `gateway`. */ tool_prefix?: string; headers?: Record<string, string>; /** What every request to it adds to its address's query for this run alone: a per-run Composio server's Composio user and connected account (the run's mcp_auth binding), never stored, held for the scrub as headers are. */ query?: Record<string, string>; /** Why its saved credential did not open: its calls are refused unsent. */ unopened?: string; /** When its credential ends (ms): a token minted for the run's launch (a github_app server's), whose calls past it are refused unsent, in words. */ expires_at?: number }>;

/** The servers a save pins from: each one's URL, its tools as it lists them now, its owner's prices, and either its
 *  owner's toolkit for it or, for a pin carried over, the meter it was pinned with. */
export interface McpServerSource {
  server(name: string): { url: string; tools: readonly McpTool[]; prices?: Readonly<Record<string, number>>; toolkit?: string | null; meter?: string } | undefined;
}

/** A meter's price for one call: what to hold before it leaves and why (`basis`), why it can't be priced
 *  (`unpriceable`, in words; the hold then covers only what could be), and what it charged, by the server's reply
 *  (none: no reply came back). Null: unknown. */
export type McpQuote = {
  batch?: readonly FalBatchItem[];
  /** A single job priced by the model gateway after the MCP server gave no price. */
  gatewayPrice?: true;
  holdUsd: number;
  basis: string;
  unpriceable?: string;
  unpricedJobs?: number;
  /** Each job with no exact quote: its model and why, for the log. */
  unquoted?: readonly FalUnpriced[];
  /** A single unpriced job's own entry, including a one-item submit_jobs. */
  unpricedEntry?(reply: Record<string, unknown>): unknown;
  requestOf?(reply: Record<string, unknown> | undefined): string | undefined;
  /** Per-unit price for a single job when its result states billable units. */
  unitUsd?: number;
  /** The units a single job's own input pins it at, in the unit its price states (an exact quote alone). */
  units?: number;
  /** fal's listed rate for that single job and the unit it is listed in, as its price was read beside `units` (an exact
   *  quote alone): the evidence a receipt keeps of the quote it was charged at. */
  listedUsd?: number;
  listedUnit?: string;
  /** Holds that require a report, including gateway estimates. */
  estimates?: number;
  /** Jobs held at a length no one read (an unread audio, a video's length, or one the model picks): each is charged its
   *  hold, its estimate, lowered to a cost reported, a length stated (one the model picked), or units fal billed priced
   *  within `limits` (estimatedUnitsUsd); never raised past it. */
  estimatedLengths?: number;
  /** One job held at an estimated length: what its billed units are priced within, carried on its receipt. */
  limits?: EstimatedLimits;
  /** The call's arguments as they leave, when the meter changed what the agent sent (fal's meter names its copy of a
   *  job's media on fal's storage, fal-price.ts falMeter): sent in place of the agent's, the server's keys scoped after
   *  (McpKeys.out). None: they leave as the agent made them. */
  args?: Record<string, unknown>;
  chargeOf(reply: Record<string, unknown> | undefined): JobCharge;
  /** The jobs its reply says the server accepted and left running (fal's submit_job and submit_jobs): none (undefined)
   *  when none is, and the call is settled at chargeOf its reply. Else each of the call's jobs, in order: one that ended
   *  in the reply with its `charge`, one left running by its `requestId`, `chargeOf` the entry that later says how it
   *  ended (McpMeter.ended) and `atHoldUsd`, what it is booked at if none does (null: unknown). A call that leaves one
   *  running is admitted pending and its step left open until each of its jobs has a charge. */
  openOf?(reply: Record<string, unknown> | undefined): McpOpenJob[] | undefined;
};
/** What a job charged: null, unknown, counted at its hold; UNSTATED, unknown, finished with no price stated: at $0. */
export type JobCharge = number | null | typeof UNSTATED;
/** One job of a call whose step is left open (McpQuote.openOf). */
export type McpOpenJob = { charge: JobCharge } | { unpriced?: FalUnpriced; requestId: string; atHoldUsd: number | null; chargeOf(entry: Record<string, unknown>): JobCharge };
/** A job a server's answer says has ended, by its request id, with the entry that says how (McpMeter.ended). */
export type McpEnded = { requestId: string; entry: Record<string, unknown> };
/** A server's keys scoped to the run (fal's submission keys, fal-price.ts falKeys): `refused`, why a call's keys can't
 *  be scoped (it is then refused unsent); `out`, a call's arguments as they leave; `back`, the text of its answer or error
 *  as the model reads it, each scoped key read as the agent's own. */
export type McpKeys = { refused?(tool: string, args: Record<string, unknown>): string | undefined; out(tool: string, args: Record<string, unknown>): Record<string, unknown>; back(text: string): string };
/** A server's results kept as files: under `dir` (relative to the run's files), what `of` reads from a tool's answer. */
export type McpResults = { dir: string; of(tool: string, reply: Record<string, unknown>): { name: string; value: unknown }[] };
/** A server that prices its own calls. `ask` calls one of the server's tools with the run's credential, unbooked and
 *  unrecorded, and answers its raw result (none: it failed). `keys`: the keys it scopes to the run, on every call of
 *  the server, billed or not. */
export interface McpMeter {
  keys?: McpKeys;
  /** The results a server's answers carry that the run keeps as data (fal's completed jobs, fal-price.ts falResults):
   *  each one's `name` (one the meter vouches for as a plain file name: fal's request_id, a UUID) and `value`, filed by
   *  the gateway at `<dir>/<name>.json` in the run's files, saved once (save-once.ts). */
  results?: McpResults;
  /** The jobs an answer of `tool` says have ended (fal's wait_for_jobs and get_submission, fal-price.ts falEnded): each
   *  settles the job a submit of this claim left open (McpQuote.openOf) at its entry's charge, once. */
  ended?(tool: string, reply: Record<string, unknown>): McpEnded[];
  bills(tool: string): boolean;
  /** Explicit exclusions for a metered call, independent of the price read. */
  refused?(tool: string, args: Record<string, unknown>): string | undefined;
  /** The arguments to price and forward for a billed call, including one with a fixed price. */
  prepare?(tool: string, args: Record<string, unknown>, run?: string): Record<string, unknown>;
  quote(tool: string, args: Record<string, unknown>, ask: (tool: string, args: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>, signal: AbortSignal): Promise<McpQuote>;
}

/** The most schema nodes, and the deepest nesting, a tool's declarations are checked through: past either the tool is
 *  refused, never walked further. */
export const HEADER_SCAN_NODES = 10_000;
export const HEADER_SCAN_DEPTH = 64;
/** The keywords whose values are subschemas that `properties` alone does not reach, as the SDK client's check lists them
 *  (@modelcontextprotocol/client 2.4.0, NON_REACHABLE_SUBSCHEMA_KEYWORDS): a declaration under one is refused. Each
 *  holds a subschema or a list of them, but the OBJECT_VALUED ones, which map names to subschemas. */
const SUBSCHEMA_KEYWORDS: ReadonlySet<string> = new Set(["items", "prefixItems", "contains", "additionalProperties", "unevaluatedProperties", "unevaluatedItems", "propertyNames", "patternProperties", "dependentSchemas", "oneOf", "anyOf", "allOf", "not", "if", "then", "else", "$defs", "definitions"]);
const OBJECT_VALUED: ReadonlySet<string> = new Set(["patternProperties", "dependentSchemas", "$defs", "definitions"]);

/** Why a tool's `x-mcp-header` declarations (SEP-2243, the 2026-07-28 revision) cannot be mirrored into `Mcp-Param-*`
 *  headers, by the rules the SDK client applies when it lists tools: only on a property reached through `properties`
 *  alone, a non-empty RFC 9110 token, on a string, integer or boolean, unique without regard to case. Undefined when they
 *  can, or there are none. The SDK does the mirroring itself (callTool's `toolDefinition`), but it exports no form of this
 *  check, which it runs only inside its own `listTools()`. Like the SDK's, the walk goes through schema keywords alone
 *  (`properties` and SUBSCHEMA_KEYWORDS): a value under `default`, `examples`, `const` or `enum`, or an annotation, is
 *  data, never a declaration. Each object is visited once, from an explicit stack, within HEADER_SCAN_NODES and
 *  HEADER_SCAN_DEPTH. */
export function mcpHeaderProblem(inputSchema: unknown): string | undefined {
  const seen = new Map<string, string>();
  const visited = new WeakSet<object>();
  const stack: { node: unknown; path: readonly string[]; reachable: boolean }[] = [{ node: inputSchema, path: [], reachable: true }];
  for (let nodes = 0; stack.length; ) {
    const { node, path, reachable } = stack.pop()!;
    if (!node || typeof node !== "object" || visited.has(node)) continue;
    visited.add(node);
    if (++nodes > HEADER_SCAN_NODES) return `its input schema is larger than ${HEADER_SCAN_NODES} parts, more than its headers are checked through`;
    if (path.length > HEADER_SCAN_DEPTH) return `its input schema nests deeper than ${HEADER_SCAN_DEPTH} levels, more than its headers are checked through`;
    if (Array.isArray(node)) {
      for (const item of node) stack.push({ node: item, path, reachable: false });
      continue;
    }
    const schema = node as Record<string, unknown>;
    const where = path.length ? path.join(".") : "the schema's root";
    if (Object.hasOwn(schema, "x-mcp-header")) {
      const name = schema["x-mcp-header"];
      if (!reachable || !path.length) return `${where}: x-mcp-header is only allowed on a property reached through properties alone`;
      if (typeof name !== "string" || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) return `${where}: x-mcp-header must be a header name (an RFC 9110 token)`;
      if (!["string", "integer", "boolean"].includes(schema.type as string)) return `${where}: x-mcp-header is only allowed on a string, integer or boolean`;
      const prior = seen.get(name.toLowerCase());
      if (prior !== undefined) return `x-mcp-header ${name} is declared twice (also as ${prior})`;
      seen.set(name.toLowerCase(), name);
    }
    for (const [key, child] of Object.entries(schema)) {
      if (!child || typeof child !== "object") continue;
      if (key === "properties") {
        if (!Array.isArray(child)) for (const [name, property] of Object.entries(child)) stack.push({ node: property, path: [...path, name], reachable });
      } else if (OBJECT_VALUED.has(key) && !Array.isArray(child)) {
        for (const sub of Object.values(child)) stack.push({ node: sub, path: [...path, `<${key}>`], reachable: false });
      } else if (SUBSCHEMA_KEYWORDS.has(key)) stack.push({ node: child, path: [...path, `<${key}>`], reachable: false });
    }
  }
  return undefined;
}

/** Why no grant can carry `tool` of a server at `url`, in words after "can't be granted: " (a name outside
 *  mcp:<server>/<tool>'s grammar, a malformed resource operation, a meta tool, a header declaration it cannot send);
 *  undefined when one can. A tool its reader already marked (`grantable: false`, a meta tool at the URL it was pinned on
 *  or the server's now) is one too, for its reason. */
export function mcpUngrantable(url: string, tool: McpTool & { readonly grantable?: boolean; readonly reason?: string }): string | undefined {
  if (tool.grantable === false) return tool.reason ?? META_REASON;
  // A name outside mcp:<server>/<tool>'s grammar can't be granted, called or gated by its catalog name.
  if (!MCP_TOOL_NAME.test(tool.name)) return "its name is not one a grant can name (letters, digits, _ and -, at most 64)";
  const resourceProblem = resourceToolProblem(tool);
  if (resourceProblem) return resourceProblem;
  const meta = metaToolOf(url, tool.name);
  if (meta) return meta.reason;
  const declared = mcpHeaderProblem(tool.inputSchema);
  return declared ? `it declares a header it cannot send: ${declared}` : undefined;
}

/** A server carried from an earlier pin (`kept`), its tools as that pin holds them, a meta tool marked (`grantable: false`)
 *  at the URL it was pinned on or at the server's URL now (`now`): a server moved to a meta host since keeps no meta tool,
 *  though it could not be listed. What a save checks a carried server's grants on and pins a wildcard of it from. */
export function carriedTools(kept: McpPin[string], now: string | undefined): (McpTool & { readonly grantable?: false; readonly reason?: string })[] {
  return kept.tools.map((tool) => {
    const meta = metaToolOf(kept.url, tool.name) ?? (now ? metaToolOf(now, tool.name) : undefined);
    return meta ? { ...tool, grantable: false as const, reason: meta.reason } : tool;
  });
}

/** The pin of a revision granted `names`: each MCP tool among them, as its server lists it (the save's listing), and for
 *  a server's wildcard (`mcp:<server>/*`) every tool it lists that a grant can carry (mcpUngrantable: a name outside the
 *  grammar, a meta tool, a header it cannot send, a malformed resource operation are left out), each tool once. Keyed by
 *  server name with no prototype,
 *  as every map of names here is: a server named `constructor` is a server like any other. A tool granted by name that
 *  cannot be pinned (its server not saved, a tool it does not list, one no grant carries), or a wildcard of a server not
 *  saved or listing nothing a grant carries, throws, naming it and why: the save is refused, never kept without it.
 *  `leaveOut`: what a wildcard leaves out besides, a tool whose input the revision's harness would drop or retype
 *  (runnable.ts harnessDrops); a tool granted by name is never left out (the save refuses that grant). */
export function mcpPinOf(names: readonly string[], source: McpServerSource, leaveOut?: (server: string, tool: McpTool) => boolean): McpPin {
  const pin: McpPin = Object.create(null);
  const add = (server: string, saved: NonNullable<ReturnType<McpServerSource["server"]>>, tool: McpTool) => {
    const meter = meterNamed(saved.url, saved.meter ?? saved.toolkit);
    if (!Object.hasOwn(pin, server)) pin[server] = { url: saved.url, tools: [], ...(meter ? { meter } : {}) };
    const pinned = pin[server]!;
    if (pinned.tools.some((one) => one.name === tool.name)) return;
    pinned.tools.push(tool);
    const price = saved.prices && Object.hasOwn(saved.prices, tool.name) ? saved.prices[tool.name] : undefined;
    // Keyed by a tool's name, which may be an object's own property (`__proto__`): no prototype to fall into.
    if (price !== undefined) (pinned.prices ??= Object.create(null) as Record<string, number>)[tool.name] = price;
  };
  for (const name of names) {
    const parsed = parseToolName(name);
    if (parsed?.kind !== "mcp" && parsed?.kind !== "mcp-server") continue;
    const saved = source.server(parsed.server);
    if (parsed.kind === "mcp-server") {
      if (!saved) throw new Error(`The MCP tools ${name} cannot be pinned: no MCP server ${parsed.server} is saved.`);
      const carried = saved.tools.filter((tool) => mcpUngrantable(saved.url, tool) === undefined && !leaveOut?.(parsed.server, tool));
      if (!carried.length) throw new Error(`The MCP tools ${name} cannot be pinned: the MCP server ${parsed.server} lists no tool a grant can carry.`);
      for (const tool of carried) add(parsed.server, saved, tool);
      continue;
    }
    const tool = saved?.tools.find((t) => t.name === parsed.tool);
    // Gone since the save's check (deleted, or the server stopped listing the tool): the save is refused.
    if (!saved) throw new Error(`The MCP tool ${name} cannot be pinned: no MCP server ${parsed.server} is saved.`);
    if (!tool) throw new Error(`The MCP tool ${name} cannot be pinned: the MCP server ${parsed.server} does not list ${parsed.tool}.`);
    const resourceProblem = resourceToolProblem(tool);
    if (resourceProblem) throw new Error(`The MCP tool ${name} cannot be pinned: ${resourceProblem}.`);
    // A meta tool granted before the rule (mcp-meta.ts): refused here, never run.
    const meta = metaToolOf(saved.url, tool.name);
    if (meta) throw new Error(`${name} can't be granted: ${meta.reason}`);
    const declared = mcpHeaderProblem(tool.inputSchema);
    if (declared) throw new Error(`The MCP tool ${name} declares a header it cannot send: ${declared}.`);
    add(parsed.server, saved, tool);
  }
  return pin;
}

/** `grants` with each server's wildcard (`mcp:<server>/*`) as the tools `pin` holds of that server, by name, in the pin's
 *  order: what the wildcard grants a run, the tools its save pinned (mcpPinOf). Every name once, in the order first
 *  given; any other name as given, and a wildcard of a server the pin does not hold too, for its reader's refusal. */
export function expandMcpGrants(grants: readonly string[], pin: McpPin | undefined): string[] {
  const out = new Set<string>();
  for (const name of grants) {
    const parsed = parseToolName(name);
    const server = parsed?.kind === "mcp-server" ? parsed.server : undefined;
    const at = server !== undefined && pin && Object.hasOwn(pin, server) ? pin[server] : undefined;
    if (!at) out.add(name);
    else for (const tool of at.tools) out.add(formatToolName({ kind: "mcp", server: server!, tool: tool.name }));
  }
  return [...out];
}

/** An HTTP answer's facts a call's error reads: its status, and the wait its Retry-After names (filed-tool.ts errorLine). */
/** What a call's own requests met: the last one's status and wait, whether any of them left (`left`: past its address
 *  check, sent, whatever came back), and whether the server took one (`taken`: a POST it answered with a 2xx, whose answer
 *  may yet be cut short). */
type Answered = {
  submitting?: boolean;
  target?: string;
  checkRead?: (body: RequestInit["body"]) => Promise<boolean>;
  last?: number; retryAfter?: number; left?: true; taken?: true };

/** A request's address refused by the guarded fetch below, before anything left: thrown only there, and told apart by
 *  its class, never by its words. A server's error answer can carry the same words after it ran the call (the SDK puts
 *  the body of a failed POST in its error's message), and reading them as this refusal would say a call that may have
 *  run was never sent. */
class AddressRefused extends Error {
  constructor(readonly reason: string) {
    super(`its address is refused here: ${reason}`);
  }
}
/** The reason of the address refusal an error is, or a cause the SDK wrapped it in: the one request's own, so a
 *  refusal of one call is never read as another's. */
function addressRefusal(error: unknown): string | undefined {
  for (let e: unknown = error, depth = 0; e && depth < 8; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof AddressRefused) return e.reason;
  }
  return undefined;
}

/** Why a connection failed, in a few words: the network's own code, read down the error's causes (the SDK wraps fetch's
 *  error, which wraps the socket's), else the deepest message, cut short. */
function unreachable(error: unknown): string {
  const WORDS: Record<string, string> = {
    ECONNREFUSED: "connection refused", ECONNRESET: "the connection was reset", ENOTFOUND: "its name did not resolve", EAI_AGAIN: "its name did not resolve",
    ETIMEDOUT: "the connection timed out", UND_ERR_CONNECT_TIMEOUT: "the connection timed out", EHOSTUNREACH: "no route to it", ENETUNREACH: "no route to it",
  };
  let deepest = "connection failed";
  for (let at: unknown = error, depth = 0; at && depth < 6; at = (at as { cause?: unknown }).cause, depth++) {
    const code = (at as { code?: unknown }).code;
    if (typeof code === "string" && WORDS[code]) return WORDS[code]!;
    if (typeof code === "string" && /CERT|TLS|SSL/.test(code)) return "its TLS certificate was not accepted";
    const message = (at as { message?: unknown }).message;
    if (typeof message === "string" && message) deepest = message.slice(0, 80);
  }
  return deepest;
}

const said = (text: string, isError = false): McpCallResult => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });
/** The results result moderation withheld, so nothing is added that says to make their calls again (mcp-run.ts). */
export const withheldResults = new WeakSet<McpCallResult>();
/** The results of calls that left for their server and were never answered (a lost connection, a server error, a call out
 *  of time): whether each took effect is not known. An answer that says the call failed is no such result. */
export const unansweredResults = new WeakSet<McpCallResult>();
const unanswered = (result: McpCallResult): McpCallResult => {
  unansweredResults.add(result);
  return result;
};

/** A protocol refusal and a lost reply both lack a raw tool result. Only the latter may have started a job.
 *  fal can also report a timeout as a tool error after it sent the job upstream. */
function shouldLogFalEnd(raw: Record<string, unknown> | undefined, result: McpCallResult): boolean {
  if (!raw) return unansweredResults.has(result);
  if (raw.isError !== true) return true;
  const body = falReplyBody(raw);
  if (!body || typeof body !== "object" || !("error" in body)) return false;
  const error = body.error;
  return error !== null && typeof error === "object" && "type" in error && error.type === "upstream_timeout";
}

/** A text of an answer for a workflow's step: cut by the run's redactor (`text`), as the server sent it (`sent`), and
 *  whether the redactor withheld a part of what the server sent. */
type WholeText = { text: string; sent: string; withheld: () => boolean };
/** A tool's answer as a workflow node's value (McpGateway.call's `whole`): its `text`, else, where that is no JSON, its
 *  structured content; a failed call's is its own words. Its `other` blocks (an image, a file) are no part of a value, so
 *  an answer that has some and no JSON is refused, as is one past MCP_WHOLE_MAX, in words that say the call ran. Each is
 *  read as the server sent it (`sent`) as well as cut by the run's redactor: its length is the longer of the two, and one
 *  the redactor withheld a part of (`withheld`: more than a value or a secret cut where it stands), or whose JSON it cut
 *  into no JSON (a held value of digits, in a number), is refused too, never handed on as what is left. */
function wholeAnswer(server: string, tool: string, { text, sent, withheld, other }: WholeText & { other: number }, structured: (() => WholeText) | undefined, isError: boolean): McpCallResult {
  const given = structured !== undefined && !isError && !isJson(text) ? structured() : { text, sent, withheld };
  const value = given.text;
  const name = mcpToolName(server, tool);
  const tooLong = (chars: number) => said(`${name} ran, and its answer is ${chars} characters, more than the ${MCP_WHOLE_MAX} a workflow's step takes: ask it for less, a smaller page or fewer fields.`, true);
  if (!isError) {
    const chars = Math.max(given.sent.length, value.length);
    if (chars > MCP_WHOLE_MAX) return tooLong(chars);
    if (value.includes(REDACTED) && (given.withheld() || (isJson(given.sent) && !isJson(value)))) return said(`${name} ran, and the run withheld its answer from the step: it holds a value the run keeps secret, or encoded data too long to check for one. Ask it for fewer fields, without the encoded data.`, true);
  }
  if (other > 0 && !isError && !isJson(value)) return said(`${name} ran, and its answer is not JSON and holds ${other} block${other === 1 ? " that is" : "s that are"} not text, which a workflow's step can't read: call a tool that answers in text or JSON.`, true);
  if (value.length <= MCP_WHOLE_MAX) return said(value, isError);
  return tooLong(value.length);
}
const isJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};
/** The refusal of a call of a tool whose stored file setting does not read (filed-tool.ts UNREADABLE). */
const unreadableFile = (server: string, tool: string): string => `${mcpToolName(server, tool)} can't be called: its file setting in the agent's tool settings does not read, so no call is let through until the owner sets it again or removes it (Settings → Tools). Nothing was sent.`;

export interface McpGatewayOptions {
  /** The runner's own model gateway and the run's current key for it. */
  modelGateway?: { readonly base: string; key(): string | undefined };
  falEvidence?: FalEvidence;
  /** Absent on legacy runs. A pinned run lacking the adapter stays closed. */
  readonly mcpTools?: McpTools | null | (() => Promise<McpTools | null>);
  /** Did the in-process gate use a person's approval for this call? */
  readonly approved?: (callId: string) => Promise<boolean>;
  /** The trusted claim and checks for results this gateway returns to the run. */
  resultGuard?: ResultGuardDeps & Pick<ResultGuardAsk, "agentId" | "runId" | "labels">;
  pin: McpPin;
  credentials: McpCredentials;
  /** The most bytes of UTF-8 of one tool result the run's harness hands its model (AdapterFacts.resultMaxBytes): each
   *  answer's text, the note that says where the rest is included, is within them. None: MCP_CLIP characters alone. A call
   *  whose answer code reads (readByCode: a script's, a learned workflow's) is not held to them. */
  resultMaxBytes?: number;
  /** The run's Workspace, where an answer too long for the model is filed (the run's process still hands its folder's
   *  path in Mode 1). Read only when a call's answer files something, and awaited: a host may open the Workspace then,
   *  once, rather than for every claim (run-child-host.ts). A Workspace that cannot be opened files nothing, as a write
   *  that fails does. */
  work: () => Workspace | string | Promise<Workspace>;
  /** For tests: the fetch the upstream client sends with. */
  fetch?: typeof fetch;
  /** For tests: the bound on one call (CALL_MS) and on a server's first connection (CONNECT_MS). */
  bounds?: { callMs?: number; connectMs?: number };
  /** The run's commit to its store: an unpriced call's "not metered" is written on its root. */
  commit?: () => McpCommit | undefined;
  /** Where each request to a server may go, asked before anything is sent to it: the runner's MCP claim passes the
   *  address rule (mcp-oauth.ts mcpServerAt) with the owner's private-network hosts read now, and a fetch dialled at the
   *  address it checked (`send`; none, `fetch` as it is), for the server named (`server`). A refusal is said to the model,
   *  nothing sent. None: every
   *  request goes as `fetch` sends it. */
  reach?: (url: string, signal: AbortSignal, server: string) => Promise<{ refused: string } | { send?: typeof fetch }>;
  /** The claim's per-call check of a server's credential (its custody stamp): awaited before each call is checked for
   *  sending, it may drop the credential (`credentials[server].unopened`), which the call then refuses unsent; one that
   *  throws (a store read failed, the call was stopped) refuses the call unsent too, in words, and the run goes on. Only
   *  the runner's MCP claim step passes it: a github_app token whose App was disconnected or replaced. */
  beforeCall?: (server: string, signal: AbortSignal) => Promise<void>;
  /** Each call's admission to its server's host (its pinned URL's, fetch-budget.ts budgetHost), right before it leaves
   *  (in `sending`, before the person's approval is spent): the runner's MCP claim passes the per-host budget web_fetch
   *  counts on (fetch-budget.ts runnerWait). It may wait for room, up to `mostMs` (ADMIT_WAIT_MS, inside the call's bound),
   *  and answers how long it waited, or words that refuse the call unsent, nothing booked. A stop throws; any other
   *  throw refuses the call unsent, in words. None: every call leaves at once. A meter's own read of its prices is not
   *  admitted here, nor a server's listing. A call that waited is checked again (beforeCall, then what refuses a call
   *  unsent) before it leaves: one refused then gives its count back (`release`). */
  admit?: (host: string, options: { mostMs: number; signal: AbortSignal }) => Promise<{ readonly waitedMs: number; readonly refused?: string; readonly release?: () => void }>;
  /** Whether the run has a spend cap, for unpriced admission holds. */
  capped?: boolean;
  /** Reads a metered job's input media, for one priced by its length. None: such a job cannot be priced. */
  media?: MediaReader;
  /** PUTs a copy of a job's input media to the URL fal signs for it, for a file too large to send as data (fal-price.ts
   *  copyToFal). None: such a file is not copied, and its job cannot be priced. */
  upload?: MediaUploader;
  /** For tests: the clock a meter's prices are kept by. */
  now?: () => number;
  /** For tests: where a fal meter reads the length rules fal's OpenAPI gives (fal-length-rule.ts). None: fal's own
   *  OpenAPI, the readings every meter shares. */
  falLengths?: FalLengthRules;
  /** For tests: the fal endpoints whose billed units an estimated job is priced by (fal-price.ts FAL_VERIFIED_UNITS, the
   *  default). */
  falVerifiedUnits?: ReadonlySet<string>;
  /** The run's id: what a meter scopes a server's keys to (McpMeter.keys). None: no key is scoped. */
  run?: string;
  /** The file setting of a server's tool, read from the agent's own tool settings (filed-tool.ts filedBy): each answer
   *  of it, an error answer too, is filed in its folder of the run's files (whole, or for one longer than result
   *  moderation reads, the part it read), and the tool's result is only a summary. UNREADABLE for a tool: a stored setting
   *  that does not read, and every call of the tool is refused unsent.
   *  None, or undefined for a tool: its answers are the model's, as always. */
  filed?: (server: string, tool: string) => FileSetting | typeof UNREADABLE | undefined;
  /** The run's redactor (the runner's one, holding every key the run opened: its own model and tool keys, the other
   *  servers' credentials), after each call's own scrub on every text the gateway answers or files: the model's answer,
   *  a filed answer, a long answer's filed rest, a server's results and an error's words; its values (heldValues) read
   *  in a binary payload filed whole (filedJson). Every claim's MCP gives it (mcp-run.ts); a gateway given none does not
   *  start. */
  redact: ((text: string) => string) & { readonly heldValues?: () => readonly string[] };
}

/** A run's journal commit. */
export type McpCommit = <T>(change: (tx: unknown) => Promise<T>) => Promise<T>;

/** A binary payload of an answer filed whole (an image's or an audio's data, a resource's blob), as it is filed: scrubbed
 *  of the call's own credentials (`own`) and kept whole, unless it holds one of `values` (what the run's redactor holds),
 *  as written, in any form the matcher finds, or in the text of the bytes it decodes to, or that text holds a secret's shape (a JWT,
 *  a private key: SECRET_SHAPES, which the run's redactor cuts in text). Then it is "[redacted]" whole: a cut inside it
 *  would leave no payload a reader could open either. Its base64 text is not read for a shape: the MCP client takes no
 *  payload that is not base64, and in base64 a shape stands only by chance (a Google API key's run, about once in 50 MiB)
 *  or as a server's deliberate encoding, which no redactor stops. `values` undefined (a redactor that names none): the
 *  payload is cut as the rest is, by `clean`. */
export function binaryKept(payload: string, clean: (text: string) => string, own: (text: string) => string, values: readonly string[] | undefined): string {
  if (!values) return clean(payload);
  const scrubbed = own(payload);
  const text = textRuns(Buffer.from(scrubbed, "base64").toString("latin1"));
  if (secretShapes(text).length > 0) return "[redacted]";
  if (!values.length) return scrubbed;
  return valueLeft(scrubbed, values, []) || valueLeft(text, values, []) ? "[redacted]" : scrubbed;
}

/** The text in a payload's bytes, one run to a line. A run is the bytes between two that are neither text nor what the
 *  matcher reads past in a Latin-1 decode: printable ASCII and whitespace (a no-break space among it), and the bytes it
 *  reads as nothing (a NUL, a control character, a soft hyphen, a spacing accent: IGNORED_BYTES, which go). A held value
 *  cut into short pieces by one of them, or written as UTF-16 or UTF-32 in either byte order, still reads whole. A run is
 *  kept when MIN_SECRET or more printable characters are left. Both steps are linear in the bytes. Only these runs are
 *  read: a value or a shape the bytes carry is text, and every view read over binary bytes cost about 25 s a MiB. */
export function textRuns(bytes: string): string {
  const runs: string[] = [];
  for (const [found] of bytes.matchAll(RUN)) {
    const text = found.replace(IGNORED_BYTES, "");
    let printable = 0;
    for (let at = 0; at < text.length && printable < MIN_SECRET; at++) if (text.charCodeAt(at) > 0x20 && text.charCodeAt(at) < 0x7f) printable++;
    if (printable >= MIN_SECRET) runs.push(text);
  }
  return runs.join("\n");
}
const RUN = /[\x00-\xa0\xa8\xad\xaf\xb4\xb8]+/g;
const IGNORED_BYTES = /[\x00-\x08\x0e-\x1f\x7f-\x9f\xa8\xad\xaf\xb4\xb8]+/g;

/** The gateway: a session's servers, and their calls. `credentials` is read at every call and every request, never
 *  copied: a change the claim step makes after (a token refreshed behind the claim, a server removed) reaches it, even
 *  through a client already connected. */
export type McpGateway = {
  /** Private to the runner. The checked entry is neither filed nor returned to the session. */
  readFal?(key: string, method: string, signal: AbortSignal): Promise<Record<string, unknown> | undefined>;
  servers: readonly { name: string; tools: readonly McpTool[] }[];
  /** `sending`: runs right before the call leaves, after it is priced and held (forward's `sending`); a text it answers
   *  keeps the call from leaving, refused in those words. A call refused before that point never runs it. */
  /** `whole`: the answer is a workflow node's value, not a model's reading: its JSON whole (MCP_WHOLE_MAX at most), the
   *  structured content where its text is no JSON. */
  call(server: string, tool: string, args: Record<string, unknown>, context: { signal: AbortSignal; callId?: string; whole?: boolean; sending?: (quote?: McpApproval) => Promise<string | undefined>; releaseApproval?: () => Promise<void> }): Promise<McpCallResult>;
  /** The credential values the calls in flight hold for their scrub, every call's together (none when idle). */
  heldValues(): string[];
  /** Settles each step still open (a job its submit left running that no answer since said had ended) at its jobs'
   *  holds, once: what the claim calls before it lets the run go, while its ledger still books. */
  settleOpen(): Promise<void>;
};

export function mcpGateway(options: McpGatewayOptions): McpGateway {
  if (typeof options.redact !== "function") throw new TypeError("An MCP gateway was given no redactor (the run's), so it does not start: an answer would reach the model and the run's files cut of its own server's credentials alone");
  const runCut = options.redact;
  type Upstream = { callTool(params: unknown, options: unknown): Promise<unknown>; request(params: unknown, options: unknown): Promise<unknown> };
  /** Each server's client, with the account query it was connected with (`query`, JSON): a message that binds the run to
   *  another account connects again, so no session made as one account carries another's calls. */
  const clients = new Map<string, { query: string; upstream: Promise<Upstream> }>();
  const pins = new Map(Object.entries(options.pin));
  const receiptEndpoints = falReceiptEndpoints();
  const credentials: Pick<Map<string, McpCredentials[string]>, "get"> = { get: (server) => (Object.hasOwn(options.credentials, server) ? options.credentials[server] : undefined) };
  const meters = new Map([...pins].map(([server, pinned]) => [server, meterFor(pinned, {
    media: options.media, upload: options.upload, now: options.now, run: options.run,
    lengths: options.falLengths, verifiedUnits: options.falVerifiedUnits,
    gatewayPrice: async (endpoint, signal) => {
      const gateway = options.modelGateway;
      if (!gateway?.base || !credentials.get(server)?.gateway || signal.aborted) return;
      const key = gateway.key();
      if (!key) return;
      const read = falPriceReader({ base: gateway.base, fetch: options.fetch, now: options.now, signal }, key, signal);
      return read("get_pricing", { endpoint_id: endpoint });
    },
  })] as const));
  /** Each server's last HTTP status, which tells a refused credential from another failure: what a call reads that failed
   *  before it sent its own request (its connect). (An address refusal is never kept here: it is read from each call's
   *  own error, since calls to one server run at once.) */
  const statuses = new Map<string, Answered>();
  /** A call's own request's status and wait, kept with the call that sent it (forward), never on the server's connection:
   *  calls to one server run at once, so another call's answer never stands for this one's. */
  const answeredBy = new AsyncLocalStorage<Answered>();
  const send = options.fetch ?? fetch;
  const evidence = !options.mcpTools && options.falEvidence?.claim.runId === options.run ? options.falEvidence : undefined;
  const submissions = evidence && submissionStore(evidence);
  const targetOf = (server: string) => evidence && dispatchTarget(evidence, server, pins.get(server), credentials.get(server));
  /** The credential values each call in flight took or its server's requests sent while it was out, one set per call, by
   *  server: a refresh can swap a token between a call taking its headers and a request leaving, so
   *  what its answer or error is scrubbed of is every one of them, never only the headers it took. A call's set goes when
   *  the call ends, so nothing held outlives the calls that sent it. */
  const inFlight = new Map<string, Set<Set<string>>>();
  const hold = (server: string, headers: Record<string, string>): Record<string, string> => {
    for (const values of inFlight.get(server) ?? []) for (const value of Object.values(headers)) values.add(value);
    return headers;
  };
  /** The run's account query of `server` now (none for a server that takes none). */
  const queryOf = (server: string): Record<string, string> => credentials.get(server)?.query ?? {};
  /** A call's own set, held while it is out (released by the call's end). */
  const callSet = (server: string): { values: Set<string>; release(): void } => {
    const values = new Set<string>();
    let calls = inFlight.get(server);
    if (!calls) inFlight.set(server, (calls = new Set()));
    calls.add(values);
    return {
      values,
      release: () => {
        calls.delete(values);
        if (calls.size === 0 && inFlight.get(server) === calls) inFlight.delete(server);
      },
    };
  };
  /** A call's scrub: the headers it took, every value its server's requests took or sent while it was out, and its
   *  credential now. */
  const scrubberOf = (server: string, headers: Record<string, string>, values: Set<string>) => (text: string) =>
    scrub(text, [...Object.values(headers), ...values, ...Object.values(credentials.get(server)?.headers ?? {}), ...Object.values(queryOf(server))]);

  /** The fetch one server's client sends with: its credential added, no redirect followed, at most MAX_RESPONSE read. */
  const guarded = (server: string, headers: Record<string, string> | (() => Record<string, string>), status: Answered, query: Record<string, string> = {}) => async (input: string | URL | Request, init: RequestInit = {}) => {
    // The account its client was connected as, set over whatever the request's address says, and held for the scrub.
    if (Object.keys(query).length) {
      hold(server, query);
      const at = new URL(input instanceof Request ? input.url : String(input));
      for (const [name, value] of Object.entries(query)) at.searchParams.set(name, value);
      input = input instanceof Request ? new Request(at, input) : at.href;
    }
    // Its address checked first, every request: a name that resolves somewhere private now is refused before anything
    // (its credential among it) leaves, and the request is dialled at the address checked.
    let through = send;
    if (options.reach) {
      const at = await options.reach(input instanceof Request ? input.url : String(input), init.signal ?? AbortSignal.timeout(options.bounds?.connectMs ?? CONNECT_MS), server);
      if ("refused" in at) {
        throw new AddressRefused(at.refused);
      }
      if (at.send) through = at.send;
    }
    // A request of a call's own leaves now (answeredBy): the call is not unsent after this, whatever a later request of it meets.
    const leaving = answeredBy.getStore();
    if (leaving?.checkRead && (leaving.left || !await leaving.checkRead(init.body))) throw Error("Unconfirmed receipt read");
    if (leaving?.submitting || leaving?.checkRead) {
      try {
        const actual = new URL(input instanceof Request ? input.url : String(input));
        const expected = new URL(dialOf(server, pins.get(server)!.url));
        for (const [name, value] of Object.entries(queryOf(server))) expected.searchParams.set(name, value);
        if (leaving.checkRead && actual.href !== expected.href) throw Error("Changed receipt target");
        if (leaving.submitting && !leaving.left && actual.href === expected.href) {
          const target = targetOf(server);
          if (target) leaving.target = target;
        } else delete leaving.target;
      } catch (error) {
        if (leaving.checkRead) throw error;
        // An ordinary submit never depends on optional evidence.
        delete leaving.target;
      }
    }
    const live = credentials.get(server);
    if (live?.scope) {
      const actual = input instanceof Request ? input.url : String(input);
      if (actual !== live.url || !((live.expires_at ?? 0) > Date.now()) || !githubReadRequest(live.scope, actual, init)) {
        throw new AddressRefused("The GitHub MCP read scope refused the request");
      }
    }
    if (leaving) leaving.left = true;
    const sent = new Headers(init.headers);
    // Live credentials: the server's headers as they are at this request, held for the scrub before they leave.
    for (const [name, value] of Object.entries(hold(server, typeof headers === "function" ? headers() : headers))) sent.set(name, value);
    const response = await through(input, { ...init, headers: sent, redirect: "manual" });
    status.last = response.status;
    // Its wait, when it names one: a filed tool's error line says it (filed-tool.ts errorLine), never the body.
    status.retryAfter = retryAfterHeader(response.headers.get("retry-after"));
    // And the call's own, when a call sent it (answeredBy).
    const own = answeredBy.getStore();
    if (own) Object.assign(own, { last: status.last, retryAfter: status.retryAfter, ...(response.ok && init.method === "POST" ? { taken: true as const } : {}) });
    if (response.status >= 300 && response.status < 400) throw new Error(`it answered a redirect (HTTP ${response.status}), which is never followed`);
    return capped(response);
  };

  /** Where a request to `server`, pinned at `url`, goes: a gateway server's path on the runner's gateway (its entry's `at`),
   *  any other server's url as pinned. */
  const dialOf = (server: string, url: string): string => credentials.get(server)?.at ?? url;

  const connect = (server: string, url: string, headers: Record<string, string>): Promise<Upstream> => {
    const query = queryOf(server);
    const key = JSON.stringify(query);
    const held = clients.get(server);
    if (held && held.query === key) return held.upstream;
    const status: Answered = {};
    statuses.set(server, status);
    const upstream = (async () => {
      const { client, transport } = mcpClient(await import("@modelcontextprotocol/client"), { name: "agentrun", version: "1.0.0", url: new URL(dialOf(server, url)), fetch: guarded(server, () => credentials.get(server)?.headers ?? {}, status, query) as never });
      await client.connect(transport, { timeout: options.bounds?.connectMs ?? CONNECT_MS });
      return client as unknown as Upstream;
    })();
    const made = { query: key, upstream };
    clients.set(server, made);
    // A server that did not connect is tried again at the next call.
    upstream.catch(() => clients.get(server) === made && clients.delete(server));
    return upstream;
  };

  /** The answer's text, as textOf reads it before any clip, scrubbed: `sent`, the same as the server sent it; `other`, how
   *  many blocks of it are not text. */
  const answerOf = (result: Record<string, unknown>, clean: (text: string) => string): { text: string; sent: string; other: number } => {
    const blocks = Array.isArray(result.content) ? (result.content as { type?: unknown; text?: unknown; resource?: { uri?: unknown; mimeType?: unknown; text?: unknown } }[]) : [];
    const texts = blocks.flatMap((block) => {
      if (block?.type === "text" && typeof block.text === "string") return [block.text];
      const resource = block?.type === "resource" ? block.resource : undefined;
      if (typeof resource?.text !== "string") return [];
      const about = [typeof resource.uri === "string" ? resource.uri : "", typeof resource.mimeType === "string" ? `(${resource.mimeType})` : ""].filter(Boolean).join(" ");
      return [`[resource${about ? ` ${about}` : ""}]\n${resource.text}`];
    });
    let sent = texts.join("\n\n");
    let text = clean(sent);
    if (!text && result.structuredContent !== undefined) text = clean((sent = JSON.stringify(result.structuredContent)));
    return { text, sent, other: blocks.length - texts.length };
  };

  /** `result` as the JSON filed for an answer with blocks that are not text, every text in it cut by `clean`. An image's
   *  or an audio's data and a resource's blob are base64, one run with no whitespace, which the run's redactor would show
   *  as "[redacted]" past a piece (key-refusal.ts redactedAnswer), and a screenshot is far longer than one: each is
   *  filed as binaryKept keeps it, at its own block. */
  const filedJson = (result: Record<string, unknown>, clean: (text: string) => string, own: (text: string) => string, values: readonly string[] | undefined, textOnly = false): string => {
    const blocks = Array.isArray(result.content) ? (result.content as unknown[]) : [];
    const payloads: { at: number; key: "data" | "blob"; text: string }[] = [];
    const bare = blocks.map((block, at) => {
      if (!block || typeof block !== "object") return block;
      const one = block as Record<string, unknown>;
      if ((one.type === "image" || one.type === "audio") && typeof one.data === "string") {
        payloads.push({ at, key: "data", text: one.data });
        return { ...one, data: "" };
      }
      const resource = one.type === "resource" && one.resource && typeof one.resource === "object" ? (one.resource as Record<string, unknown>) : undefined;
      if (resource && typeof resource.blob === "string") {
        payloads.push({ at, key: "blob", text: resource.blob });
        return { ...one, resource: { ...resource, blob: "" } };
      }
      return block;
    });
    const filed = clean(JSON.stringify(payloads.length ? { ...result, content: bare } : result));
    if (textOnly || !payloads.length) return filed;
    let doc: { content?: unknown };
    try {
      doc = JSON.parse(filed) as { content?: unknown };
    } catch {
      return filed;
    }
    const content = Array.isArray(doc.content) ? (doc.content as unknown[]) : [];
    for (const { at, key, text } of payloads) {
      const block = content[at] as Record<string, unknown> | undefined;
      const into = key === "data" ? block : (block?.resource as Record<string, unknown> | undefined);
      if (into && typeof into === "object" && into[key] === "") into[key] = binaryKept(text, clean, own, values);
    }
    return JSON.stringify(doc);
  };

  /** The model's text of `result`: its text blocks and its embedded text resources (GitHub's get_file_contents answers a
   *  file as one) joined, its structured content when it has neither. Past MCP_CLIP, its start and the rest filed in the
   *  run's evidence/mcp/<server>/ as readable lines, through its Workspace (never through a link), the text saying where
   *  and the read offset that goes on (filed-answer.ts), so read pages through it with no shell. Past `most`
   *  bytes too, where the call has such a bound, and then the whole text is within it. With blocks that are
   *  neither (an image, a blob), the whole result is filed there as JSON, and the text says where. `clean` scrubs every
   *  credential the call's server took or sent. */
  const textOf = async (server: string, tool: string, result: Record<string, unknown>, filedAs: (result: Record<string, unknown>) => string, answer: ReturnType<typeof answerOf>, most: number | undefined): Promise<string> => {
    const { text, other } = answer;
    if (text.length <= MCP_CLIP && other === 0 && (most === undefined || Buffer.byteLength(text) <= most)) return text;
    const name = `${tool}-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    if (other === 0) return filedAnswer(async () => workspaceAt(await options.work()), `evidence/mcp/${server}`, name, text, MCP_CLIP, most);
    let where: string;
    try {
      const [work, path] = [workspaceAt(await options.work()), `evidence/mcp/${server}/${name}.json`];
      await work.write(path, filedAs(result));
      where = `the whole answer is in the run's files at ${toldPath(work, path)}]`;
    } catch (error) {
      // The Workspace's code and the port's line for it, never the error's message, which names paths.
      where = `the whole answer could not be saved (${workspaceErrorWords(error) ?? (error as { code?: string })?.code ?? "write failed"})]`;
    }
    const whole = `${text}\n[${other} block${other > 1 ? "s" : ""} that ${other > 1 ? "are" : "is"} not text; ${where}`;
    if (text.length <= MCP_CLIP && (most === undefined || Buffer.byteLength(whole) <= most)) return whole;
    const cutAt = (kept: number) => `\n[cut at ${kept} of ${text.length} characters; ${where}`;
    let start = text.slice(0, MCP_CLIP);
    if (most !== undefined) start = startWithin(start, most - Buffer.byteLength(cutAt(text.length)));
    return `${start}${cutAt(start.length)}`;
  };

  /** An answer of a tool the agent's setting files (options.filed): written whole, scrubbed, at
   *  <folder>/<tool>-<time>-<id>.json in the run's files before the model is answered, and the tool's result the summary
   *  alone (filed-tool.ts), never through the clip. An error answer is filed the same way and its summary answers an
   *  error, so the model can still react through a shown field. An answer with blocks that are not text is filed as the
   *  whole result's JSON. A write that fails (or a Workspace that cannot open) answers an error in the Workspace's words,
   *  none of the answer shown. `of`: `text` is only the first part of an answer of that many characters, the part result
   *  moderation read, and the file and the summary say it is a part. `suffix` follows the summary. */
  const filedOf = async (setting: FileSetting, tool: string, text: string, error?: ErrorFacts, of?: number, suffix = ""): Promise<McpCallResult> => {
    let path = `${setting.folder}/${tool.replace(/[^A-Za-z0-9_.-]/g, "_")}-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}${of === undefined ? ".json" : "-first-part.txt"}`;
    try {
      const work = workspaceAt(await options.work());
      await work.write(path, text);
      path = toldPath(work, path);
    } catch (error) {
      // The Workspace's code and the port's line for it, never the error's message, which names paths.
      return said(unfiledSummary(tool, text, setting.folder, workspaceErrorWords(error) ?? (typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "write failed"), of) + suffix, true);
    }
    return said(filedSummary(tool, text, path, setting.show, error, of) + suffix, error !== undefined);
  };

  /** The results `result` carries that `server`'s meter keeps (McpMeter.results), each filed at its `<dir>/<name>.json`
   *  in the run's files, once (save-once.ts): a file, folder or link already there is kept, and a link on the way is never
   *  followed. Scrubbed as the model's text is. Nothing is said of it in the answer, and a result that could not be filed
   *  is left out: a filing never fails the call. */
  const fileResults = async (server: string, tool: string, result: Record<string, unknown>, clean: (text: string) => string): Promise<void> => {
    const results = meters.get(server)?.results;
    if (!results) return;
    let found: { name: string; value: unknown }[];
    try {
      found = results.of(tool, result);
    } catch {
      return;
    }
    if (!found.length) return;
    let work: Workspace;
    try {
      work = workspaceAt(await options.work());
    } catch {
      return;
    }
    for (const { name, value } of found) {
      try {
        await saveOnce(work, `${results.dir}/${name}.json`, clean(JSON.stringify(value) ?? "null"));
      } catch {
        // Not filed: a link on the way, a write that failed. The answer stands as the server gave it.
      }
    }
  };

  /** The call itself, to a server whose address is the pinned one. A gate's decision or a paid call's hold goes around
   *  it, in `call` below: the one place every harness's call passes before anything is sent. */
  /** `sending`, when given, runs once the server is connected and right before the call leaves: its refusal (a text)
   *  keeps the call from leaving. A call that never got that far (a failed connect, a stop) never ran it. `outcome`
   *  takes the server's raw result, when one came back; `sending` sets its `waitedMs`, the time the call waited for its
   *  host's room, which the call's own bound is cut by (a resource operation's bound started before it). */
  const forward = async (server: string, url: string, headers: Record<string, string>, tool: McpTool, args: Record<string, unknown>, signal: AbortSignal, sending?: () => Promise<string | undefined>, outcome: { unsent?: true; raw?: Record<string, unknown>; jobs?: Map<string, Submission>; whole?: true; quiet?: true; waitedMs?: number; callId?: string } = {}, back?: McpKeys["back"], original?: Record<string, unknown>, project?: FalProjection, admission?: { bridge: McpTools; call: string; left(): void; approve: (quote: McpApproval) => Promise<string | undefined> }): Promise<McpCallResult> => {
    let connected = false;
    const operation = resourceToolOperation(tool);
    // The name the server listed it by: a gateway server's after its gateway's prefix, every other's as recorded.
    const entry = credentials.get(server);
    const sentName = entry?.gateway ? prefixedName(tool.name, entry.tool_prefix) : tool.name;
    const boundedSignal = operation ? AbortSignal.any([signal, AbortSignal.timeout(options.bounds?.callMs ?? CALL_MS)]) : signal;
    // The bytes its answer is held to: the harness's bound is on what its model reads, so code reads its answer without it.
    const most = readByCode(outcome.callId) ? undefined : options.resultMaxBytes;
    // Read at each use: a token refreshed while the call is out, and sent, is scrubbed with the one it took.
    const held = callSet(server);
    const scrubbed = scrubberOf(server, hold(server, headers), held.values);
    // Every text the model reads of the call or the run's files keep of it (its answer, a filed one, an error), its keys
    // read as the agent's own, then cut by the run's redactor: a value the run holds that the server echoed reaches
    // neither. The one place each of those texts passes.
    const own = back ? (text: string) => back(scrubbed(text)) : scrubbed;
    const clean = (text: string) => runCut(own(text));
    // Whether that cut withholds a part of `text`. A redactor that names no list of its values can't say what it cut, so
    // any change it makes counts.
    const withheldOf = (text: string) => () => {
      const values = runCut.heldValues?.();
      const scrubbedText = own(text);
      if (scrubbedText === REDACTED && text !== REDACTED) return true;
      return values === undefined ? runCut(scrubbedText) !== scrubbedText : values.length > 0 && withholdsPart(scrubbedText, values);
    };
    const filedAs = (whole: Record<string, unknown>) => filedJson(whole, clean, own, runCut.heldValues?.());
    // Only a result the run receives needs a check. Settlement reads are private to the meter.
    const moderation = outcome.quiet ? undefined : options.resultGuard;
    // `facts`: what a filed tool's error line says, where the answer is an error and is cut. `json`: `extra` is the whole
    // result's JSON (blocks that are not text), the form a filed tool's file holds such an answer in.
    const replacement = async (text: string, isError: boolean, extra?: string, suffix = "", facts: ErrorFacts = {}, json = false): Promise<McpCallResult | undefined> => {
      if (!moderation || moderation.mode === "off") return;
      if (suffix && !text && !extra) return;
      const candidate = extra && text ? text + "\n" + extra : extra || text;
      const checked = await guardResult({
        surface: "mcp", server, tool: mcpToolName(server, tool.name), arguments: checkedArguments(original, tool.inputSchema), text: candidate,
        runId: moderation.runId, agentId: moderation.agentId, labels: moderation.labels, callId: outcome.callId,
      }, { ...moderation, ...(moderation.mode === "gate" ? { signal } : {}) });
      if (checked.action === "withhold") {
        const result = said(checked.text + suffix, true);
        withheldResults.add(result);
        return result;
      }
      // A cut result has no whole file. Keep file-only metadata out of the answer.
      if (moderation.mode === "gate" && checked.sentChars > 0 && checked.sentChars < candidate.length) {
        // A workflow step's value is whole or refused.
        if (outcome.whole && !isError) return said(`${mcpToolName(server, tool.name)} ran, and its answer is ${candidate.length} characters, more than the ${checked.sentChars} checked here before a run reads an answer: ask it for less, a smaller page or fewer fields.`, true);
        const part = text.slice(0, checked.sentChars);
        // A tool set to be filed is filed when its answer is long, too: the part that was read, never past it. Of a
        // result with its JSON behind its text, that is the longer of the two parts read.
        const filing = outcome.whole ? undefined : options.filed?.(server, tool.name);
        if (filing === UNREADABLE) return said(unreadableFile(server, tool.name), true);
        if (filing) {
          const whole = json && extra ? extra : text;
          const read = json && extra ? extra.slice(0, Math.max(0, checked.sentChars - (candidate.length - extra.length))) : part;
          const kept = read.length > part.length ? read : part;
          return filedOf(filing, tool.name, kept, isError ? facts : undefined, kept.length < whole.length ? whole.length : undefined, suffix);
        }
        const after = checked.text.slice(checked.sentChars) + suffix;
        let start = part;
        // Past the harness's bytes, less of the checked start is shown, never the note or what follows it.
        if (most !== undefined) start = startWithin(start, most - Buffer.byteLength(after));
        return said(start + after, isError);
      }
    };
    hold(server, queryOf(server));
    // What this call's own request was answered with (answeredBy): read by its error, never another call's.
    const answered: Answered = {};
    if (evidence && !admission && !outcome.quiet && (tool.name === "submit_job" || tool.name === "submit_jobs")) answered.submitting = true;
    try {
      const upstream = await until(connect(server, url, headers), boundedSignal);
      connected = true;
      if (sending && !signal.aborted) {
        const refused = await sending();
        if (refused) return said(refused, true);
      }
      // The pinned definition, so the SDK mirrors its x-mcp-header parameters into Mcp-Param-* headers on a 2026-07-28
      // server, as its own listing would have it do.
      const invoke = (meta?: Record<string, unknown>) => answeredBy.run(answered, async () => operation
        ? await resourceResult(upstream, operation, args, boundedSignal, options.bounds?.callMs ?? CALL_MS, scrubbed)
        : (await upstream.callTool({ name: sentName, arguments: args, ...(meta ? { _meta: meta } : {}) }, { signal, timeout: (options.bounds?.callMs ?? CALL_MS) - (outcome.waitedMs ?? 0), toolDefinition: { name: sentName, inputSchema: tool.inputSchema } })) as Record<string, unknown>);
      const received = admission
        ? await dispatchMcp(admission.bridge, server, tool.name, sentName, args, admission.call, signal, admission.approve,
          meta => { admission.left(); return invoke(meta); })
        : await invoke();
      if (answered.target) {
        try {
          const jobs = submitted(received, server, answered.target, tool.name, args, project?.indices);
          if (jobs) outcome.jobs = jobs;
        } catch {
          // Keep the normal meter and projection authoritative on malformed replies.
        }
      }
      let result = project ? project.reply(received) : received;
      outcome.raw = result;
      // A meter's own read (`quiet`): its raw result is all that is wanted, nothing filed for a model to read.
      if (outcome.quiet) return said("", result.isError === true);
      const answer = answerOf(result, clean);
      // Read of what the server sent, before a projection below puts its own bodies in place.
      const answerWithheld = withheldOf(answer.sent);
      const structuredWithheld = result.structuredContent === undefined ? undefined : withheldOf(JSON.stringify(result.structuredContent));
      // An error answer's status is the transport's (200), so it names none; its wait is its own response's Retry-After
      // (answeredBy), when that names one, else one of its own fields (errorLine).
      const errorFacts: ErrorFacts = answered.retryAfter !== undefined ? { retryAfterS: answered.retryAfter } : {};
      if (moderation && moderation.mode !== "off") {
        // Mixed blocks file the scrubbed JSON too. A meter can file a structured body beside a text answer, and a workflow's
        // step may be given it in the text's place (wholeAnswer).
        const meter = meters.get(server);
        const extra = answer.other ? filedJson(result, clean, own, undefined, true)
          : (meter?.results || (outcome.whole && !isJson(answer.text))) && result.structuredContent !== undefined ? clean(JSON.stringify(result.structuredContent)) : undefined;
        const distinct = extra === answer.text ? undefined : extra;
        const parts = !answer.other && result.isError !== true && meter ? receiptEndpoints(server, tool.name, args, {
          text: answer.text, extra: distinct, gate: moderation.mode === "gate", localRejections: project?.localRejections,
        }, project?.indices, back) : undefined;
        const pending = [...new Set([parts?.primary.pending, parts?.secondary?.pending].filter(Boolean))].join("\n");
        const checked = await replacement(parts?.primary.text ?? answer.text, result.isError === true,
          parts ? parts.secondary?.text : distinct, pending ? "\n" + pending : "", errorFacts, answer.other > 0);
        if (checked) return checked;
        // Only delivery and filing use the projected bodies. Settlement keeps the upstream answer.
        const primary = parts?.primary.projected;
        const structured = extra === answer.text ? primary : parts?.secondary?.projected;
        if (primary) {
          answer.text = answer.sent = JSON.stringify(primary);
          result = { ...result, content: [{ type: "text", text: answer.text }] };
        }
        if (structured) result = { ...result, structuredContent: structured };
      }
      // Filed before the answer is given, so a model that reads it next finds it.
      await fileResults(server, tool.name, result, clean);
      const filing = options.filed?.(server, tool.name);
      // UNREADABLE never gets here (unsendable refuses it unsent); never answered unfiled either way.
      if (filing === UNREADABLE) return said(unreadableFile(server, tool.name), true);
      // A workflow node's value is its step's to read, so a file setting never puts a summary in its place.
      if (outcome.whole) {
        const structured = result.structuredContent === undefined ? undefined : JSON.stringify(result.structuredContent);
        return wholeAnswer(server, tool.name, { ...answer, withheld: answerWithheld },
          structured === undefined ? undefined : () => ({ text: clean(structured), sent: structured, withheld: structuredWithheld ?? withheldOf(structured) }), result.isError === true);
      }
      if (filing) {
        return await filedOf(filing, tool.name, answer.other === 0 ? answer.text : filedAs(result), result.isError === true ? errorFacts : undefined);
      }
      return said(await textOf(server, tool.name, result, filedAs, answer, most), result.isError === true);
    } catch (error) {
      if (signal.aborted) return answered.left ? unanswered(said(`The call to the MCP server ${server} was stopped.`, true)) : said(`The call to the MCP server ${server} was stopped.`, true);
      if (boundedSignal.aborted) return said(`The resource operation on the MCP server ${server} exceeded its deadline.`, true);
      // The next call connects again (a server that dropped its session, say); this one is never sent again.
      clients.delete(server);
      // Its address refused before the request left (reach): nothing reached it. Read from this call's own error, never
      // from the server's shared state: another call's refusal says nothing of whether this one was sent.
      const refused = addressRefusal(error);
      if (refused !== undefined) {
        // An operation of several requests (a resource listing's pages) that sent some: it went, and is booked and counted.
        if (answered.left) return said(`The MCP server ${server}'s address is refused here: ${refused}. Its earlier requests were sent; this one was not.`, true);
        // `sending` may have run already (the connection was open): the request's own address check refused it, so the call
        // never left and `outcome` says so, for the caller that books a price only for a call that went.
        outcome.unsent = true;
        return said(`The MCP server ${server}'s address is refused here: ${refused}. Nothing was sent.`, true);
      }
      // Its own request's status and wait once it was connected; before that, its connect's (the server's connection).
      const seen = connected ? answered : (statuses.get(server) ?? {});
      // The server took the call: a later status answers the client's try to read the dropped answer again, never the call.
      const taken = connected && !operation && answered.taken === true;
      const status = taken ? undefined : seen.last;
      // A refusal of the server's own (a JSON-RPC error, a 4xx) is its answer: anything else once the call left (no status,
      // a 5xx, an answer cut short) says nothing of what the call did.
      const { ProtocolError } = await import("@modelcontextprotocol/client");
      const lost = answered.left === true && !ProtocolError.isInstance(error) && !(status !== undefined && status >= 400 && status < 500);
      // An OAuth token that expired mid-run is not refreshed here (no channel to serve for it): the next launch does.
      if (status === 401 || status === 403) return said(`The MCP server ${server} refused its credential (its sign-in expired or was revoked, or its key changed): ${SIGN_IN_AGAIN}, or update its credential there.`, true);
      // It never answered at all: its connection failed before any HTTP status, so nothing reached it.
      if (!connected && status === undefined) return said(`The MCP server ${server} could not be reached at ${URL.parse(url)?.origin ?? "its address"} (${clean(unreachable(error))}); nothing was sent.`, true);
      // A filed tool's protocol error (a JSON-RPC error, an HTTP error answer) is the server's words as an answer is: filed
      // whole and answered with its summary and what its structure says, none of its words shown. A call nothing answered
      // has none to file, and what its error quotes of a cut answer is not shown either.
      const filing = outcome.quiet || outcome.whole ? undefined : options.filed?.(server, tool.name);
      if (filing && filing !== UNREADABLE && lost && status === undefined) return unanswered(said(`The MCP server ${server} failed before its answer came whole, so nothing of it was filed.`, true));
      if (filing && filing !== UNREADABLE) {
        const thrown = error as { code?: unknown; message?: unknown; data?: unknown };
        const code = ProtocolError.isInstance(error) && Number.isInteger(thrown.code) ? (thrown.code as number) : undefined;
        const body = { error: { ...(code !== undefined ? { code } : {}), message: String(thrown?.message ?? error), ...(thrown?.data !== undefined ? { data: thrown.data } : {}) } };
        const retryAfterS = seen.retryAfter;
        const text = filedAs(body);
        const facts: ErrorFacts = { ...(status !== undefined ? { status } : {}), ...(code !== undefined ? { code } : {}), ...(retryAfterS !== undefined ? { retryAfterS } : {}) };
        const failure = (await replacement(text, true, undefined, "", facts)) ?? (await filedOf(filing, tool.name, text, facts));
        return lost ? unanswered(failure) : failure;
      }
      const why = clean(String((error as Error)?.message ?? error)).slice(0, 300);
      const checked = await replacement(why, true);
      const failure = checked ?? said(`The MCP server ${server} failed${status && status >= 400 ? ` (HTTP ${status})` : ""}: ${why}`, true);
      return lost ? unanswered(failure) : failure;
    } finally {
      held.release();
    }
  };

  /** A record on the run's root, through its commit. */
  const record = (commit: McpCommit, kind: string, data: Record<string, string | number | null>) => commit(async (tx) => void (await (tx as { appendEntry(conversation: number, entry: unknown): Promise<unknown> }).appendEntry(ROOT_CONVERSATION_ID, { kind, data })));

  /** Why `tool` of `server` cannot be sent now, or undefined. */
  const unsendable = (server: string, tool: string): string | undefined => {
    const pinned = pins.get(server);
    if (!pinned?.tools.some((t) => t.name === tool)) return `${tool} is not a tool of the MCP server ${server} in this run.`;
    // A file setting that does not read fails closed, as a broken pin does: never a call whose answer goes to the model
    // unfiled.
    if (options.filed?.(server, tool) === UNREADABLE) return unreadableFile(server, tool);
    const resourceProblem = resourceToolProblem(pinned.tools.find(t => t.name === tool));
    if (resourceProblem) return `The MCP operation ${tool} is invalid: ${resourceProblem}. Nothing was sent.`;
    const meta = metaToolOf(pinned.url, tool);
    if (meta) return `mcp:${server}/${tool} can't be granted: ${meta.reason} Nothing was sent.`;
    const now = credentials.get(server);
    if (!now) return `The MCP server ${server} is no longer saved on this server; nothing was sent.`;
    if (now.url !== pinned.url) return `The MCP server ${server}'s address changed since this run started; nothing was sent. Start a new run to use it at its new address.`;
    // A credential that does not open is never a call without it.
    // The reason carries its own remedy from `UNUSABLE` in packages/serve/src/mcp-probe.ts: nothing is added to it here.
    if (now.unopened !== undefined) return `The MCP server ${server}'s credential can't be used right now: ${now.unopened}.`;
    // A token minted for this run's launch is not renewed while it runs: past its end, said, never sent to be refused.
    if (now.expires_at !== undefined && Date.now() >= now.expires_at) return `The GitHub token for this run expired: it is minted again when the run resumes. Nothing was sent to the MCP server ${server}.`;
    return undefined;
  };

  /** The steps left open (McpQuote.openOf), each by its server and the request id of each of its jobs still running:
   *  settled once every job has a charge (an answer that says it ended, or its hold at settleOpen). */
  const receiptKey = (server: string, id: string) => falReceiptKey(options.run, server, id);
  /** The receipt of the job `request` names, by its own quote. */
  const receiptOf = (server: string, request: string, quote: Pick<McpQuote, "gatewayPrice" | "limits" | "unitUsd" | "units" | "listedUsd" | "listedUnit"> & { holdUsd: number | null }): AwaitingCharge => ({
    key: receiptKey(server, request), ...receiptRates(quote.limits, quote.unitUsd),
    // Only a gateway price carries a count limit on an MCP receipt. A later claim can still
    // recognize it even if the server now lists a price or the run no longer has a key.
    ...(quote.gatewayPrice && quote.holdUsd !== null && { countUpToUsd: quote.holdUsd }),
    ...(!quote.limits && quote.units !== undefined && quote.listedUsd !== undefined && quote.listedUnit !== undefined
      ? { listedUsd: quote.listedUsd, listedUnit: quote.listedUnit, quotedUnits: quote.units } : {}),
  });
  type OpenStep = { receipt?: AwaitingCharge; server: string; id: string; paid: PaidBooking; jobs: McpOpenJob[]; charges: (JobCharge | undefined)[]; settled: boolean; priced?: true; unsaid?: true; settling?: Promise<boolean> };
  const open = new Map<string, { step: OpenStep; at: number }>();
  /** The jobs whose steps this claim opened and settled: a later answer for one is a replay here, not another claim's job. */
  const closedHere = new Set<string>();
  /** Each job's step, by its server and request id. Two steps that name one job can't be told apart by its answer:
   *  neither keeps a receipt that lowers a known price, and the earlier one closes at its hold. */
  const stepOf = new Map<string, OpenStep>();
  const shared = new Set<OpenStep>();
  /** Another claim's jobs whose kept fractional units this claim has counted: a repeated answer counts each once. */
  const countedKept = new Set<string>();
  const openKey = (server: string, requestId: string) => `${server}\0${requestId}`;
  /** Settles `step` once each of its jobs has a charge, at their sum (unknown when one's is), and only once: true once
   *  it is settled. It is marked settled, and its jobs dropped from the open steps, only when the ledger's settle lands.
   *  One the ledger refused stays open, its charges kept, for a later answer or the claim's release (settleOpen) to
   *  settle again; one being settled is not asked twice. */
  const settleStep = (step: OpenStep): Promise<boolean> => {
    if (step.settled) return Promise.resolve(true);
    if (step.settling) return step.settling;
    if (step.charges.some((charge) => charge === undefined)) return Promise.resolve(false);
    const unstated = step.charges.length === 1 && step.charges[0] === UNSTATED;
    const total = step.charges.some((charge) => charge === null || charge === UNSTATED) ? null : Math.round((step.charges as number[]).reduce((sum, charge) => sum + charge, 0) * 1e6) / 1e6;
    // A job held at an estimate (its receipt names its limits) settled at that hold, however its claim ended: its receipt
    // goes with that hold as its ceiling, so a later answer lowers it once, never raises it. One an answer already
    // lowered keeps none.
    const only = step.jobs.length === 1 ? step.jobs[0] : undefined;
    const atEstimate = total !== null && total > 0 && step.receipt?.limitUsd !== undefined && only !== undefined && "requestId" in only && only.atHoldUsd === total;
    // A job held at its price that no answer said ended by the claim's end (`unsaid`) keeps its receipt the same way. One
    // fal's own answer settled keeps none, whatever the figure.
    const atPrice = total !== null && total > 0 && step.unsaid && step.receipt?.limitUsd === undefined && !shared.has(step);
    const receipt = total === null && step.receipt ? step.receipt : step.receipt && (atEstimate || atPrice) ? { ...step.receipt, ceilingUsd: total! } : undefined;
    step.settling = step.paid.settle(step.id, total, receipt || unstated ? { ...(receipt && { awaitingCharge: receipt }), ...(unstated && { unstated: true as const }) } : undefined).then(() => true, () => false).then((landed) => {
      step.settling = undefined;
      if (landed) {
        step.settled = true;
        for (const job of step.jobs) if ("requestId" in job && open.get(openKey(step.server, job.requestId))?.step === step) { open.delete(openKey(step.server, job.requestId)); closedHere.add(openKey(step.server, job.requestId)); }
      }
      return landed;
    });
    return step.settling;
  };
  /** Each job `tool`'s answer `raw` says has ended that a step of `name` left open: charged at its entry (the first
   *  answer that says so), the step settled once all its jobs are. Later answers can resolve
   *  an unknown booking only by its original receipt, including on a fresh claim. */
  const settleFrom = async (name: string, tool: string, raw: Record<string, unknown> | undefined) => {
    const ended = raw ? meters.get(name)?.ended?.(tool, raw) : undefined;
    if (!ended?.length) return;
    const touched = new Set<OpenStep>();
    for (const { requestId, entry } of ended) {
      const held = open.get(openKey(name, requestId));
      if (!held || held.step.settled) {
        // Any failure can lower a gateway quote. Other quotes keep their own refusal rules.
        if ((entry.status === "completed" || falFailed(entry)) && entry.submission_replayed !== true) {
          // Fractional units are judged by the evidence the job's receipt kept. One with no such receipt stays at its
          // charge, and the gap is counted, once a job.
          const stated = entry.billable_units ?? (typeof entry.result === "object" && entry.result !== null ? (entry.result as Record<string, unknown>).billable_units : undefined);
          const key = openKey(name, requestId);
          const countKept = (why: FalFractionKept) => {
            if (countedKept.has(key)) return;
            countedKept.add(key);
            logFalFractionKept(options.run, "mcp", why);
          };
          let judged = false;
          // A receipt naming an estimate's limits is an estimated job's (ReceiptLimits): its billed units priced within
          // them, or none. One with a ceiling is else a job charged at its price, lowered to what its own claim would have
          // booked. A report but an estimate's counts at most what its receipt lets it count (countUpToUsd).
          await paidLedger()?.amend?.(receiptKey(name, requestId), (unit, _receipt, ceiling, evidence, limits) => {
            if (limits?.countUpToUsd !== undefined) {
              if (falFailed(entry)) return 0;
              if (limits.limitUsd !== undefined) return gatewayEstimateCost(entry, { ...limits, unitUsd: unit });
              // An exact bound can carry a verified rate without estimate limits.
              if (unit !== undefined) {
                const usd = reportedJobCost(entry, unit);
                return usd === undefined ? undefined : countedReport(usd, limits);
              }
            }
            if (limits?.limitUsd !== undefined || limits?.unitLimit !== undefined) return estimatedEntryCost(entry, unit, limits, (why) => logEstimateKept(options.run, "mcp", why));
            judged = ceiling !== undefined;
            const usd = ceiling !== undefined ? pricedEntryCost(entry, ceiling, evidence, countKept) : entry.status === "completed" ? reportedJobCost(entry, unit) : undefined;
            return usd === undefined ? undefined : countedReport(usd, limits);
          });
          if (judged) countedKept.add(key);
          else if (!held && !closedHere.has(key) && entry.endpoint_id === FAL_FRACTION_ENDPOINT && typeof stated === "number" && falFractionSaid(stated) !== undefined) countKept("no_evidence");
        }
        continue;
      }
      const job = held.step.jobs[held.at]!;
      if ("requestId" in job && held.step.charges[held.at] === undefined) {
        held.step.charges[held.at] = job.chargeOf(entry);
        if (job.unpriced) logUnpricedFalEnd(options.run, job.unpriced, entry);
      }
      touched.add(held.step);
    }
    for (const step of touched) await settleStep(step);
  };
  /** A step `stepped` left open (paidStep's `open`), its jobs by `openOf` the reply: kept until its jobs end. */
  const keepOpen = async (name: string, id: string, paid: PaidBooking, jobs: McpOpenJob[], receipt?: AwaitingCharge, confirmed?: Map<string, Submission>) => {
    const step: OpenStep = { ...(receipt ? { receipt } : {}), server: name, id, paid, jobs, charges: jobs.map((job) => ("charge" in job ? job.charge : undefined)), settled: false };
    for (const [at, job] of jobs.entries()) {
      if (!("requestId" in job)) continue;
      const key = openKey(name, job.requestId);
      const other = stepOf.get(key);
      if (other) {
        shared.add(other).add(step);
        // `open` holds the later alone, and the earlier's receipt is saved: it closes now, with none.
        if (other.priced && !other.settled) {
          other.charges = other.jobs.map((was) => ("requestId" in was ? was.atHoldUsd : was.charge));
          if (!(await settleStep(other))) await settleStep(other);
        }
      }
      stepOf.set(key, step);
      open.set(key, { step, at });
    }
    // A later claim can see a poll without seeing this submit again. Keep the
    // receipt before returning the reply, but leave this claim's step open.
    // A job held at an estimate (its receipt names its limits) is cut at that hold on a claim change; its receipt, kept
    // with that hold as its ceiling, lets a later claim's answer lower it once, never raise it.
    const only = jobs.length === 1 ? jobs[0] : undefined;
    const estimated = only && "requestId" in only && only.atHoldUsd !== null && receipt?.limitUsd !== undefined ? only.atHoldUsd : undefined;
    // So is one held at its price.
    const priced = only && "requestId" in only && only.atHoldUsd !== null && only.atHoldUsd > 0 && receipt?.limitUsd === undefined && !shared.has(step) ? only.atHoldUsd : undefined;
    if (priced !== undefined) step.priced = true;
    const ceiling = estimated ?? priced;
    const kept = receipt && jobs.some((job) => "requestId" in job && job.atHoldUsd === null) ? receipt : receipt && ceiling !== undefined ? { ...receipt, ceilingUsd: ceiling } : undefined;
    if (kept) {
      const remember = async () => paid.rememberCharge?.(id, kept);
      // An accepted job must still return its id and let the batch save the other
      // receipts. A live claim can still settle this one from its open step.
      await remember().catch(remember).catch(() => console.warn("[fal] Could not save a pending receipt for recovery."));
      const member = priced === undefined && only && "requestId" in only && confirmed?.get(only.requestId);
      if (member && only && "requestId" in only) await submissions?.remember(id, { ...member, atHoldUsd: only.atHoldUsd }, kept);
    }
    if (!(await settleStep(step)) && jobs.every((job) => "charge" in job)) await settleStep(step);
  };

  /** Whether a call to `url` may leave now (`admit`): after waiting for its host's room, or refused in words. Its wait is
   *  at most ADMIT_WAIT_MS, and at most half the call's bound. */
  const admittedTo = async (url: string, signal: AbortSignal): Promise<{ readonly waitedMs: number; readonly refused?: string; readonly release?: () => void }> => {
    if (!options.admit) return { waitedMs: 0 };
    const host = budgetHost(url);
    const mostMs = Math.min(ADMIT_WAIT_MS, Math.floor((options.bounds?.callMs ?? CALL_MS) / 2));
    try {
      if (host === undefined) throw new Error("no host");
      return await options.admit(host, { mostMs, signal });
    } catch (error) {
      // A stop is the call's stop (forward says so); anything else refuses it unsent, never sent unchecked.
      if (signal.aborted) throw error;
      return { waitedMs: 0, refused: `The call was not sent: the limit on requests to ${host ?? "its server's host"} that MCP tool calls share with web_fetch could not be checked just now. Nothing was sent; try again.` };
    }
  };

  /** Why `tool` of `server` cannot be sent now (unsendable), its credential's custody checked first: one the claim drops
   *  now (beforeCall) is refused, unsent. A check that could not be made (a store read failed, the call was stopped)
   *  refuses it too, in words: never sent unchecked. */
  const unsendableNow = async (server: string, tool: string, signal: AbortSignal): Promise<string | undefined> => {
    if (options.beforeCall) {
      try {
        await options.beforeCall(server, signal);
      } catch {
        return `The MCP server ${server}'s credential can't be used right now: it could not be checked just now. Nothing was sent.`;
      }
    }
    return unsendable(server, tool);
  };

  /** A call the gate let go: a priced one under the run's cap and booked, an unpriced one marked not metered. */
  const sent = async (server: string, tool: string, args: Record<string, unknown>, callId: string, signal: AbortSignal, sending?: (quote?: McpApproval) => Promise<string | undefined>, bridge?: McpTools, releaseApproval?: () => Promise<void>, whole?: boolean): Promise<McpCallResult> => {
    const why = await unsendableNow(server, tool, signal);
    if (why) return said(why, true);
    const scope = credentials.get(server)?.scope;
    if (scope && !allowsGithubRead(scope, tool, args)) return said("The GitHub MCP read scope permits only get_file_contents with the pinned owner, repo, sha and a relative path. The call was not sent.", true);
    // A key the server could not take once scoped to the run, refused before anything is priced or held.
    const serverMeter = meters.get(server);
    const keys = serverMeter?.keys;
    const keyless = keys?.refused?.(tool, args);
    if (keyless) return said(`${mcpToolName(server, tool)} was not sent: ${keyless}. Nothing was sent.`, true);
    const { url, prices, tools: pinnedTools } = pins.get(server)!;
    const listed = pinnedTools.find((t) => t.name === tool)!;
    // Whether the call left for the server: only then is it booked, at its price or as not metered.
    let went = false;
    let logFalEnd = false;
    let raw: Record<string, unknown> | undefined;
    let confirmed: Map<string, Submission> | undefined;
    // Fixed prices skip the quote. Both paths prepare the same input, then scope keys as the call leaves.
    const meter = serverMeter?.bills(tool) ? serverMeter : undefined;
    let leaving = meter?.prepare?.(tool, args, options.run) ?? args;
    const protectedCall = bridge !== undefined;
    // Only this attempt's successful spend can be returned. Once the sender
    // takes over, even a lost reply leaves its approval consumed.
    let unusedApproval: (() => Promise<void>) | undefined;
    const call = async (unquoted: readonly FalUnpriced[] = [], project?: FalProjection) => {
      const outcome: { unsent?: true; raw?: Record<string, unknown>; jobs?: Map<string, Submission>; waitedMs?: number; whole?: true; callId?: string } = { callId, ...(whole ? { whole: true } : {}) };
      // Gives back the count its host's room took, for a call admitted that never left.
      let release: (() => void) | undefined;
      const input = keys ? keys.out(tool, leaving) : leaving;
      const result = await forward(server, url, credentials.get(server)?.headers ?? {}, listed, protectedCall ? structuredClone(input) : input, signal, async () => {
        // Its host's room first, so a call the budget refuses spends no approval; it is never booked.
        const admitted = await admittedTo(dialOf(server, url), signal);
        if (admitted.refused !== undefined) return admitted.refused;
        release = admitted.release;
        // One that waited is checked again, as before its wait, since its wait let the owner disconnect or replace a
        // github_app server's App, remove the server, or a credential end: refused then, unsent, its approval unspent,
        // and the count it took given back.
        if (admitted.waitedMs > 0) {
          const again = await unsendableNow(server, tool, signal);
          if (again) {
            release?.();
            release = undefined;
            return again;
          }
        }
        outcome.waitedMs = admitted.waitedMs;
        if (protectedCall) return;
        // Refused here (its approval not given, or not saved): unsent, and the count it took given back.
        const refused = await sending?.();
        went = refused === undefined;
        if (!went) release?.();
        else logUnpricedFal(options.run, "mcp", unquoted);
        return refused;
      }, outcome, keys?.back, args, project, bridge
        ? { bridge, call: callId, left: () => { unusedApproval = undefined; went = true; }, approve: async quote => {
            // The card shows one pinned price for the whole RPC. An approval
            // without a numeric price cannot authorize a known positive cost.
            if (sending || await options.approved?.(callId)) {
              const shown = prices && Object.hasOwn(prices, tool) ? prices[tool] : undefined;
              const approvedMicros = Math.round((shown ?? 0) * 1_000_000);
              if (quote.rated_total_micros === null || !Number.isSafeInteger(approvedMicros) ||
                  quote.rated_total_micros > approvedMicros) return "Price outside approval.";
            }
            if (sending) {
              const refusal = await sending(quote);
              if (refusal !== undefined) return refusal;
              unusedApproval = releaseApproval;
            }
            // Assessment and approval can both wait. Reopen custody before
            // the locked claim, while an unused approval can still be returned.
            return unsendableNow(server, tool, signal);
          } } : undefined);
      // The request's own address check refused it after the mark: it never left, so nothing is booked and its count is
      // given back.
      if (outcome.unsent || (protectedCall && !went)) {
        went = false;
        release?.();
      }
      raw = outcome.raw;
      if (went && unquoted.length) logFalEnd = shouldLogFalEnd(raw, result);
      confirmed = outcome.jobs;
      return result;
    };
    // An answer that says how a job a submit left running ended settles that job (fal's wait_for_jobs, get_submission),
    // whatever prices the call itself (no price, a saved one, the meter): read once, for a call that left.
    const readEndings = () => (went ? settleFrom(server, tool, raw) : Promise.resolve());
    const name = mcpToolName(server, tool);
    const label = { tool: name, charged_by: server, call: callId };
    const commit = options.commit?.();
    const excluded = meter?.refused?.(tool, leaving);
    if (excluded) return said(`${name} was not sent: ${excluded}. Nothing was sent.`, true);
    if (protectedCall) {
      if (resourceToolOperation(listed) || sendableJson(leaving) === undefined) return said("Unsupported protected MCP operation.", true);
      try { return await call(); }
      finally { await unusedApproval?.(); }
    }
    const price = prices && Object.hasOwn(prices, tool) ? prices[tool] : undefined;
    if (price === undefined && !meter) {
      const result = await call();
      if (commit && went) await record(commit, TOOL_UNMETERED, label).catch(() => undefined);
      await readEndings();
      return result;
    }
    // On the runner's one ledger (paid-calls.ts Ledger.paid): held there at its price before it leaves and settled at its
    // price once it left (nothing when it never left), in place of this process's spend and the root's marks.
    const onLedger = paidLedger();
    if (!onLedger) return said(`${name} was not sent: this call has no run to book its price under.`, true);
    // Before its hold: arguments nested too deeply to write as JSON would throw in the SDK's send, after the call is
    // marked as sending, and be booked with nothing sent. Refused here instead, unsent and unbooked, as the caller's.
    const tooDeep = () => (sendableJson(leaving) === undefined ? said(`${name} was not sent: ${MCP_ARGS_TOO_DEEP}`, true) : undefined);
    const deep = tooDeep();
    if (deep) return deep;
    if (price !== undefined) {
      const stepped = await paidStep(onLedger, callId ?? name, { name, holdUsd: price, basis: `the price its owner set for ${name}`, by: label.charged_by }, () => call(), () => (went ? price : 0));
      await readEndings();
      return "refused" in stepped ? said(stepped.refused, true) : stepped.result;
    }
    // The meter asks the server first, with the run's credential and no booking.
    const ask = async (asked: string, input: Record<string, unknown>) => {
      const outcome: { raw?: Record<string, unknown>; quiet: true } = { quiet: true };
      await forward(server, url, credentials.get(server)?.headers ?? {}, { name: asked, inputSchema: { type: "object" } }, input, signal, undefined, outcome);
      return outcome.raw;
    };
    const quote = await meter!.quote(tool, leaving, ask, signal);
    if (quote.args) {
      leaving = quote.args;
      const deepQuoted = tooDeep();
      if (deepQuoted) return deepQuoted;
    }
    // Settled by the server's reply; one that left and brought none back, at the meter's word for it (fal: its hold). A
    // reply that leaves a job running (fal's submit) is no charge yet: the step is left open, admitted pending, and
    // settled by the answers that say how its jobs ended (settleFrom), or at their holds when the claim ends (settleOpen).
    let jobs: McpOpenJob[] | undefined;
    const fee = falAdmission(quote.holdUsd, quote.basis, options.capped === false ? 0 : quote.unpricedJobs);
    const unknown = (quote.unpricedJobs ?? 0) + (quote.estimates ?? 0);
    let receipt: AwaitingCharge | undefined;
    const metered = trackOverage(onLedger, "metered_mcp");
    if (quote.batch) {
      const result = await sendFalBatch({
        items: quote.batch, args: leaving, paid: metered, name, by: server, call: callId ?? name, capped: options.capped !== false, fee,
        sent: () => went,
        send(args, unquoted, project) {
          leaving = args;
          return call(unquoted, project);
        },
        async book(id, item, reply) {
          const request = reply?.request_id;
          const awaiting = typeof request === "string" && request && reply?.submission_replayed !== true
            ? receiptOf(server, request, item)
            : undefined;
          const job = item.result(reply);
          if (item.unpriced && "charge" in job && logFalEnd) logUnpricedFalEnd(options.run, item.unpriced, reply);
          await keepOpen(server, id, metered, [job], awaiting, confirmed);
        },
      });
      return "refused" in result ? said(result.refused, true) : result;
    }
    // A single submit has its own receipt. The batch marker groups members
    // sharing a call id, which would merge independent single submissions.
    const single = quote.openOf && (tool === "submit_job" ||
      (tool === "submit_jobs" && Array.isArray(leaving.requests) && leaving.requests.length === 1));
    const stepped = await paidStep(metered, callId ?? name, { name, ...fee, by: label.charged_by,
      ...(single && { tool: `fal.${tool}.single` }), awaitingCharge: () => receipt, ...(quote.openOf ? { pending: true as const, ...(unknown ? { pendingEstimate: true as const } : {}) } : {}) }, () => call(quote.unquoted), () => {
      if (!went) return 0;
      const request = quote.requestOf?.(raw);
      if (request) receipt = receiptOf(server, request, quote);
      jobs = quote.openOf?.(raw);
      if (!jobs && quote.unquoted?.[0] && logFalEnd) {
        logUnpricedFalEnd(options.run, quote.unquoted[0], raw && quote.unpricedEntry?.(raw));
      }
      return jobs ? LEFT_OPEN : quote.chargeOf(raw);
    });
    if ("refused" in stepped) return said(stepped.refused, true);
    // Read before this call's own step is kept open, so a submit's reply never settles the step it leaves open.
    await readEndings();
    if (stepped.open !== undefined && jobs) await keepOpen(server, stepped.open, metered, jobs, receipt, confirmed);
    return stepped.result;
  };

  // A claim can span turns. Release must not depend on another tool call
  // or on the factory still being able to resolve the previous turn.
  const turns = new Map<string, Pick<McpTools, "key" | "journal" | "host" | "log">>();
  // There is no caller from sent(), from the tool catalog, or from a child.
  // Unlike a requested tool, this read cannot spend a saved fee or an approval.
  const readFal = async (key: string, method: string, caller: AbortSignal) => {
    if (!evidence || !submissions || (method !== "get_submission" && method !== "wait_for_jobs")) return;
    const budget = options.bounds?.callMs ?? CALL_MS;
    const signal = AbortSignal.any([caller, AbortSignal.timeout(budget)]);
    try {
      const job = await submissions.current(key);
      if (!job || signal.aborted) return;
      const { server, requestId, target } = job;
      const pinned = pins.get(server);
      const listed = pinned?.tools.find(t => t.name === method);
      if (!pinned || !listed || resourceToolOperation(listed)) return;
      const meter = meters.get(server);
      const args = method === "wait_for_jobs" ? { request_ids: [requestId] } : { request_id: requestId };
      const checkRead = async () => {
        if (signal.aborted || options.mcpTools !== undefined || !meter || meter.bills(method) ||
            (pinned.prices && Object.hasOwn(pinned.prices, method)) || meter.refused?.(method, args) ||
            meter.keys?.refused?.(method, args) || await unsendableNow(server, method, signal)) return false;
        if (targetOf(server) !== target || !await submissions.current(key)) return false;
        if (!await evidence.allow(mcpToolName(server, method), args) || !exactRead(job, method, args)) return false;
        return await evidence.store.runs.heldAt(evidence.claim.runId) === evidence.claim.epoch &&
          !signal.aborted && targetOf(server) === target;
      };
      if (!await checkRead()) return;
      const client = await until(connect(server, pinned.url, credentials.get(server)?.headers ?? {}), signal);
      const admitted = await admittedTo(dialOf(server, pinned.url), signal);
      if (admitted.refused !== undefined) return;
      const status: Answered = {};
      try {
        if (!await checkRead()) return;
        const entry = credentials.get(server);
        const name = entry?.gateway ? prefixedName(method, entry.tool_prefix) : method;
        status.checkRead = async body => {
          if (typeof body !== "string") return false;
          const rpc = JSON.parse(body);
          return rpc.method === "tools/call" && rpc.params?.name === name &&
            exactRead(job, method, rpc.params.arguments) && await checkRead();
        };
        const raw = await answeredBy.run(status, () => client.callTool({ name, arguments: args },
          { signal, timeout: budget - admitted.waitedMs, toolDefinition: { name, inputSchema: listed.inputSchema } }));
        if (status.left && await checkRead()) return checkedAnswer(job, method, raw as Record<string, unknown>);
      } finally {
        if (!status.left) admitted.release?.();
      }
    } catch {
      // No usable proof or authorized answer. The original hold is untouched.
    }
  };
  const gateway: McpGateway = {
    ...(submissions && { readFal }),
    servers: [...pins].map(([name, pinned]) => ({ name, tools: pinned.tools })),
    heldValues: () => [...new Set([...inFlight.values()].flatMap((calls) => [...calls].flatMap((values) => [...values])))],
    async settleOpen() {
      for (const { journal, key, host, log } of turns.values()) {
        await flushToolOutcomes(journal, host, key, AbortSignal.timeout(4000), log, "mcp");
      }
      const steps = new Set([...open.values()].map((held) => held.step));
      for (const step of steps) {
        // A job no answer said ended at its hold; one an answer charged (its settle refused then) at that charge.
        for (const [at, job] of step.jobs.entries()) {
          if (step.charges[at] !== undefined || !("requestId" in job)) continue;
          step.charges[at] = job.atHoldUsd;
          if (job.unpriced) logUnpricedFalEnd(options.run, job.unpriced, undefined);
          step.unsaid = true;
        }
        // A settle the ledger refuses is asked once more. One refused again stays open and unbooked here; a later claim
        // of the run that opens its ledger books it at its hold (the kernel's cut, PENDING_AT_HOLD).
        if (!(await settleStep(step))) await settleStep(step);
      }
    },
    async call(server, tool, args, { signal, callId, whole, sending, releaseApproval }) {
      // Only what no sign-in can change is refused here: the rest (a credential that did not open, a server since removed)
      // is read by sent() after beforeCall, which opens the row again, so a call after the owner signs in again goes.
      if (!pins.get(server)?.tools.some((t) => t.name === tool)) return said(`${tool} is not a tool of the MCP server ${server} in this run.`, true);
      const bridge = typeof options.mcpTools === "function"
        ? await options.mcpTools().catch(() => null) ?? null : options.mcpTools;
      if (bridge !== undefined && (!callId || bridge?.version !== 1 || bridge.key.run_id !== options.run)) {
        return said("This runner cannot admit the MCP call.", true);
      }
      if (bridge) {
        const { key, host, journal, log } = bridge;
        turns.set(key.turn_id, { key, host, journal, log });
      }
      return sent(server, tool, args, callId ?? `mcp_${randomUUID()}`, signal, sending, bridge, releaseApproval, whole);
    },
  };
  return gateway;
}
