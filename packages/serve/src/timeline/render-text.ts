import { foldCalls, groupTimeline, type Call, type Fold, type Group } from "./group.js";
import { foldLabel } from "./labels.js";
import type { TimelineEvent } from "./timeline.js";

type Line = { at?: string; depth: number; text: string };

const clock = (row: TimelineEvent) => row.timestamp.slice(11, 19);
const statusOf = (call: Call): string =>
  !call.result ? "running" : call.result.tool_status === "success" ? "ok" : call.result.interrupted === true || (call.result.tool_status === null && call.result.refused !== true) || call.result.tool_result_size_bytes === null ? "interrupted" : "failed";

function rowText(row: TimelineEvent): string {
  const summary = row.summary ?? row.kind;
  return row.kind === "text_block" ? `Agent: ${summary}` : row.kind === "final_answer" ? `${row.interrupted === true ? "Answer (stopped)" : "Answer"}: ${summary}` : summary;
}

/** How the text names a file path a call gave: the host's own name for it (`TimelineOptions.path`). */
type PathName = { path?: (path: string) => string };

function foldEntry(fold: Fold, options: PathName): { text: string; status: string; reasons: Call[] } {
  const [only] = fold.calls;
  if (fold.calls.length === 1 && only) return { text: only.use.summary ?? fold.tool, status: statusOf(only), reasons: statusOf(only) === "failed" ? [only] : [] };
  const counts = new Map<string, number>();
  for (const call of fold.calls) counts.set(statusOf(call), (counts.get(statusOf(call)) ?? 0) + 1);
  const status = [...counts].map(([name, count]) => `${count} ${name}`).join(", ");
  const text = foldLabel(fold.tool, fold.calls.map((call) => ({ input: call.use.tool_input_preview, output: call.result?.tool_result_preview ?? null })), options);
  return { text, status, reasons: fold.calls.filter((call) => statusOf(call) === "failed") };
}

/** What the calls' rows say their browser charges came to (TimelineEvent.usage on a call's row): " · $0.0018", or
 *  " · cost unknown" when one is; "" when none carries one. */
function chargeOf(calls: readonly Call[]): string {
  const usages = calls.flatMap((call) => (call.use.kind === "tool_use" && call.use.usage ? [call.use.usage] : []));
  if (!usages.length) return "";
  if (usages.some((usage) => usage.usd === null)) return " · cost unknown";
  const usd = usages.reduce((sum, usage) => sum + (usage.usd ?? 0), 0);
  return ` · ${usd === 0 ? "$0" : `$${usd.toFixed(4)}`}`;
}

function linesOf(groups: readonly Group[], depth: number, fold: boolean, options: PathName = {}): Line[] {
  const lines: Line[] = [];
  for (const group of groups) {
    if (group.type === "row") {
      lines.push({ at: clock(group.row), depth, text: rowText(group.row) });
      continue;
    }
    const folds = fold ? foldCalls(group.calls) : group.calls.map((call): Fold => ({ tool: call.use.tool_name ?? "", calls: [call] }));
    const at = clock(group.calls[0]!.use);
    const nested = folds.length > 1;
    if (nested) lines.push({ at, depth, text: `Ran ${group.calls.length} tools` });
    for (const entry of folds) {
      const { text, status, reasons } = foldEntry(entry, options);
      const inner = nested ? depth + 1 : depth;
      lines.push({ at: nested ? undefined : at, depth: inner, text: `${(text + chargeOf(entry.calls)).padEnd(58)}  ${status}` });
      for (const call of reasons) lines.push({ depth: inner + 1, text: call.result?.summary ?? statusOf(call) });
      for (const call of entry.calls) lines.push(...linesOf(call.inner, inner + 1, fold, options));
    }
  }
  return lines;
}

const isRows = (input: readonly (TimelineEvent | Group)[]): input is readonly TimelineEvent[] => input.every((item) => "kind" in item);

/** Plain text, one line per row or group: `HH:MM:SS  text`. `fold: false` shows every call on its own line. */
export function renderText(input: readonly (TimelineEvent | Group)[], options: { fold?: boolean } & PathName = {}): string {
  const groups = isRows(input) ? groupTimeline(input) : (input as readonly Group[]);
  return linesOf(groups, 0, options.fold !== false, options)
    .map((line) => `${(line.at ?? "").padEnd(8)}  ${"  ".repeat(line.depth)}${line.text}`.trimEnd())
    .join("\n");
}
