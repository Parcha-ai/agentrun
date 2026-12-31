// What a replay run's learned workflow does at each call node (SPEC B4: "re-run the draft offline on recorded inputs/
// outputs where possible, else live at workflow cost"; runner/promotion.ts starts the replay runs). Every tool is a read
// or a write (toolClassOf): an MCP tool by its server's own annotations (readOnlyHint true and not destructiveHint: read),
// a built-in by the fixed list READ_TOOLS, anything else a write (an MCP tool listed with no readOnlyHint too, its skip
// marked unmarked so the hold names it: a server that left the hint out holds every revision otherwise unexplained).
//   - A read runs live through a cache keyed by (tool, canonical args), seeded from the graded run's recorded calls: a
//     hit, recorded or already run in this replay, costs nothing and is never sent again.
//   - A write is NEVER run in a replay: it is answered from the graded run's recording when a call there has the same
//     tool and canonical args (its answer, an error included), else the replay of that input stops there and is skipped
//     (SKIPPED_WRITE): no evidence either way, never scored wrong or failed (runner/promotion.ts decideCheck).
// The recording is the graded run's own journal (a CLI's record shaped as pi's), each tool call by the wire name the
// harness called it by (catalog.ts wireName): a call node names its tool by catalog name, matched through the same map.
// Prior art: MCP's tool annotations (readOnlyHint, destructiveHint, 2025-03-26 spec) for the read/write line; VCR-style
// record/replay of HTTP interactions (Ruby's VCR, Python's vcrpy: a cassette answers a request that matches one recorded,
// a new one is refused in "none" record mode) for answering writes from the recording and refusing the rest.
import { wireName } from "../catalog.js";
import type { McpPin } from "../mcp-gateway.js";
import { READ_TOOLS } from "../read-tools.js";
import { CALL_REFUSED } from "../timeline/timeline.js";

/** The built-in tools a call node may run that only read (read-tools.ts, the one list the workflow engine's effectOf reads too). */
export { READ_TOOLS };

/** Why a replayed input is skipped, word for word: what a PromotionRecord's reason and the replay's row say. */
export const SKIPPED_WRITE = "needs a write the recording doesn't have";

/** `unmarked`: an MCP tool its server lists with no readOnlyHint and not destructive. A replay treats it as a write (nothing
 *  says it only reads), but its skip says why: the server may only have left the hint out (the hold's reason names it). */
export type ToolClass = "read" | "write" | "unmarked";

/** An MCP tool's catalog name, `mcp:<server>/<tool>`. */
const MCP_TOOL = /^mcp:([^/]+)\/(.+)$/;

/** Whether `tool` (a catalog name) reads or writes: an MCP tool by `annotations` (its server's listing as the run's pin
 *  holds it, `{}` for a tool listed with none; undefined for one not listed): read only when readOnlyHint is true and
 *  destructiveHint is not, unmarked when it is listed with no readOnlyHint and not destructive; a built-in by READ_TOOLS;
 *  else write. */
export function toolClassOf(tool: string, annotations?: (tool: string) => Readonly<Record<string, unknown>> | undefined): ToolClass {
  if (MCP_TOOL.test(tool)) {
    const said = annotations?.(tool);
    if (said?.destructiveHint === true) return "write";
    return said?.readOnlyHint === true ? "read" : said && said.readOnlyHint === undefined ? "unmarked" : "write";
  }
  return READ_TOOLS.includes(tool) ? "read" : "write";
}

/** The annotations toolClassOf reads, from an MCP pin (a run's, or its revision's as its save made it): a pinned tool's
 *  listing (`{}` when its server listed none, so it reads unmarked, never as a tool it does not list); undefined for a tool
 *  the pin does not hold. */
export function pinAnnotations(pin: McpPin | null | undefined): (tool: string) => Readonly<Record<string, unknown>> | undefined {
  return (tool) => {
    const named = MCP_TOOL.exec(tool);
    const server = named && pin && Object.hasOwn(pin, named[1]!) ? pin[named[1]!] : undefined;
    const listed = server?.tools.find((one) => one.name === named![2]) as { annotations?: Record<string, unknown> } | undefined;
    return listed ? (listed.annotations ?? {}) : undefined;
  };
}

/** Why replay can't run MCP tools with no readOnlyHint (bare tool names, most-skipped first): "browse, fetch_page and 2
 *  more have no readOnlyHint, so replay can't run them: if they only read, mark them read-only in the MCP server". */
export function unmarkedWords(names: readonly string[]): string {
  const one = names.length === 1;
  const list = names.length <= 3 ? names.join(", ").replace(/, ([^,]*)$/, " and $1") : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
  return `${list} ${one ? "has" : "have"} no readOnlyHint, so replay can't run ${one ? "it" : "them"}: if ${one ? "it only reads, mark it" : "they only read, mark them"} read-only in the MCP server`;
}

/** A catalog name as a person reads it in a reason: an MCP tool's own name, any other whole. */
export const toolWord = (tool: string): string => MCP_TOOL.exec(tool)?.[2] ?? tool;

/** `value` as JSON with every object's keys sorted, at every depth: two argument objects that differ only in key order
 *  read the same. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((one) => canonical(one === undefined ? null : one)).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).filter((key) => (value as Record<string, unknown>)[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** A call's key: the tool's wire name (a catalog name or a wire name alike) and its canonical arguments. */
export const callKey = (tool: string, args: unknown): string => `${wireName(tool)}\n${canonical(args ?? {})}`;

/** One recorded call's answer: its text, the structured details pi kept beside it (a built-in's whole value), and whether
 *  it ended an error. */
type Result = { readonly text: string; readonly details?: unknown; readonly isError: boolean };
export type Recorded = Result & { readonly more?: Result[] };
// Reads are evidence by name only. They never establish a matching action for a skipped write.
export type ReplayActions = { readonly reads?: readonly string[]; readonly matched: readonly string[]; readonly missing: readonly string[]; readonly unreadable?: true };

type EntryLike = { readonly kind: string; readonly model?: readonly unknown[] };

/** A tool result's text: a string, or its text blocks joined. */
const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.flatMap((part) => (typeof (part as { text?: unknown })?.text === "string" ? [(part as { text: string }).text] : [])).join("\n\n") : "";

/** The calls a run's journal recorded (`entries`, pi-shaped: store-reads/journal.ts piShaped for a CLI's record), by
 *  callKey: the first answer for reads, and every result in order for actions. A call refused before it ran (its
 *  gate's deny) recorded no answer and is left out. */
export function recordedCalls(entries: readonly EntryLike[]): Map<string, Recorded> {
  const asked = new Map<string, { name: string; args: unknown }>();
  const out = new Map<string, Recorded>();
  for (const entry of entries) {
    for (const message of entry.model ?? []) {
      const one = (message ?? {}) as { content?: unknown; toolCallId?: unknown; isError?: unknown; details?: unknown };
      if (entry.kind === "pi.assistant" && Array.isArray(one.content)) {
        for (const part of one.content) {
          const call = (part ?? {}) as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
          if (call.type === "toolCall" && typeof call.id === "string" && typeof call.name === "string") asked.set(call.id, { name: call.name, args: call.arguments ?? {} });
        }
      }
      if (entry.kind !== "pi.tool-result" || typeof one.toolCallId !== "string") continue;
      const call = asked.get(one.toolCallId);
      const details = one.details as Record<string, unknown> | undefined;
      if (!call || details?.[CALL_REFUSED] === true) continue;
      const key = callKey(call.name, call.args);
      const result = { text: textOf(one.content), ...(details !== undefined ? { details } : {}), isError: one.isError === true };
      const first = out.get(key);
      if (!first) out.set(key, result);
      else if (first.more) first.more.push(result);
      else out.set(key, { ...first, more: [result] });
    }
  }
  return out;
}

/** A recorded answer as the value a call node of `tool` takes: an MCP tool's text as JSON when it parses, else `{ text }`
 *  (learned-workflow.ts mcpValue, as its live call gives it); a built-in's structured details, as its effect returns
 *  them, else none (its text is what a model read, not its value). */
const recordedValue = (tool: string, recorded: Recorded): { value: unknown } | undefined => {
  if (MCP_TOOL.test(tool)) {
    try {
      return { value: JSON.parse(recorded.text) };
    } catch {
      return { value: { text: recorded.text } };
    }
  }
  return recorded.details && typeof recorded.details === "object" ? { value: recorded.details } : undefined;
};

/** The write that stopped a replay's input: its tool and step, and `unmarked` when it is an MCP tool its server listed with
 *  no readOnlyHint (toolClassOf). */
export type Skipped = { readonly tool: string; readonly step: string; readonly unmarked?: true };

/** A replay's call nodes (learned-workflow.ts runLearned's `run.replay`): `call` runs each by the rules above. `skipped`:
 *  the write that stopped it, once one did; `stop` aborts the workflow's run there. `live`: how many reads ran live.
 *  `signal`: the attempt's own (its deadline, a sibling's failure); a read cut before it answered is not shared. */
export interface ReplayCalls {
  call(node: { readonly label: string; readonly tool: string }, args: unknown, live: () => Promise<unknown>, signal?: AbortSignal): Promise<unknown>;
  readonly actions: ReplayActions;
  readonly skipped: Skipped | undefined;
  readonly stop: AbortSignal;
  readonly live: number;
}

/** What a call node throws when its write has no recording: the replay of this input stops. */
export class ReplaySkipped extends Error {
  override name = "ReplaySkipped";
}

/** The replay's call nodes over `recorded` (recordedCalls of the graded run), each tool classed by `classOf`. */
export function replayCalls(recorded: ReadonlyMap<string, Recorded> | null, classOf: (tool: string) => ToolClass, catalog: ReadonlyMap<string, string> = new Map()): ReplayCalls {
  // Keep the argument key until the last successful occurrence has been replayed. Only names leave the replay.
  const pending = new Map<string, { tool: string; left: number; index: number }>();
  const matched = new Set<string>();
  const requiredReads = new Set<string>();
  const reads = new Set<string>();
  for (const [key, first] of recorded ?? []) {
    const wire = key.slice(0, key.indexOf("\n"));
    const tool = catalog.get(wire) ?? wire;
    const left = [first, ...(first.more ?? [])].filter(result => !result.isError).length;
    if (classOf(tool) === "read") {
      if (left && tool !== "llm") requiredReads.add(tool);
      continue;
    }
    pending.set(key, { tool, left, index: 0 });
  }
  const cache = new Map<string, { readonly running: Promise<unknown>; readonly signal: AbortSignal | undefined }>();
  const stop = new AbortController();
  let skipped: ReplayCalls["skipped"];
  let live = 0;
  const calls: ReplayCalls = {
    get actions() {
      const missing = new Set([...pending.values()].filter(one => one.left > 0).map(one => one.tool));
      for (const tool of requiredReads) if (!reads.has(tool)) missing.add(tool);
      return { reads: [...reads], matched: [...matched], missing: [...missing], ...(recorded === null ? { unreadable: true as const } : {}) };
    },
    get skipped() {
      return skipped;
    },
    stop: stop.signal,
    get live() {
      return live;
    },
    async call(node, args, run, signal): Promise<unknown> {
      const key = callKey(node.tool, args);
      const said = recorded?.get(key);
      const kind = classOf(node.tool);
      if (kind !== "read") {
        // Never run: the recording's answer, or the input is skipped here.
        const action = pending.get(key);
        const index = action ? action.index++ : 0;
        const result = index === 0 ? said : said?.more?.[index - 1];
        if (result?.isError) throw new Error(result.text);
        const value = result && recordedValue(node.tool, result);
        if (action && value) {
          action.left--;
          matched.add(node.tool);
          return value.value;
        }
        skipped ??= { tool: node.tool, step: node.label, ...(kind === "unmarked" ? { unmarked: true as const } : {}) };
        stop.abort(new ReplaySkipped(`${node.tool} ${SKIPPED_WRITE}`));
        throw new ReplaySkipped(`call node "${node.label}": ${node.tool} ${SKIPPED_WRITE}`);
      }
      // A read: the recording's answer (an error there is run live instead), else this replay's own, else live once.
      if (node.tool !== "llm") reads.add(node.tool);
      const value = said && !said.isError ? recordedValue(node.tool, said) : undefined;
      if (value) return value.value;
      const known = cache.get(key);
      if (known) {
        // Joined a read another caller started. The moment that caller is cut, this one, not cut, runs it again: it never
        // waits on the cut read, nor takes its abort or its late answer.
        const starter = known.signal;
        if (!starter) return known.running;
        return new Promise<unknown>((resolve, reject) => {
          let over = false;
          const end = () => { over = true; starter.removeEventListener("abort", again); };
          const again = () => {
            if (over || signal?.aborted) return;
            end();
            resolve(calls.call(node, args, run, signal));
          };
          starter.addEventListener("abort", again, { once: true });
          known.running.then((value) => { if (!over) { end(); resolve(value); } }, (error: unknown) => { if (!over) { end(); reject(error); } });
        });
      }
      live += 1;
      const running = run();
      cache.set(key, { running, signal });
      // A read that failed is not kept, nor one cut before it answered (a read cut at its deadline is retried while the
      // cut attempt may still run): the next call of it runs live again, never waiting on the cut attempt.
      const drop = () => void (cache.get(key)?.running === running && cache.delete(key));
      signal?.addEventListener("abort", drop, { once: true });
      if (signal?.aborted) drop();
      running.then(() => signal?.removeEventListener("abort", drop), () => { signal?.removeEventListener("abort", drop); drop(); });
      return running;
    },
  };
  return calls;
}
