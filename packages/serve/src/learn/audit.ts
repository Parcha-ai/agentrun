// The audit ledger: the agent's audit records (Store.learning records of kind audit), one line each, appended by the
// host alone (runner/audit.ts, and the server for an owner's grade). A `started` line is a shadow audit begun (written before
// its shadow run is created); a row is one finished audit of a run a promoted learned workflow served first: its shadow
// run's answer (the same agent on the same input, learning off) against the served one (source `shadow`, the started
// line's result), or an owner's grade of the served run (source `grade`: the served answer against the grade's known
// answer, which outranks the shadow's). The open audits are the started lines with no result row: settlement reads their
// two runs by id, so none is ever lost to a window of runs. Each line keeps the promotion it counts for (`promoted_at`),
// and the hold rule reads the newest rows of the serving revision's current promotion (holdOf). The engine never reads a
// row's domain: only whether an answer is right against the known one (runner/promotion.ts answerJudged) and what each
// run cost.
import { createHash } from "node:crypto";
import { computerToolDefs } from "@parcha/agentrun-kernel/kernel";
import { type LearningRecord, LearningRecordRefused, type LearningRecordWrite, type Store } from "../store/store.js";
import type { AuditLoop } from "../learning-setting.js";
import type { McpPin } from "../mcp-gateway.js";
import type { RunLaunch } from "../run-launch.js";
import { pinAnnotations, toolClassOf, toolWord } from "./replay-calls.js";
import { type CostStop, type PromotionRecord, promotionStartOf, servingOf, type ServingState, servingStateOf } from "./promote.js";
import { runRevision } from "../default-tools.js";

/** What every shadow run's id starts with: its served run's id follows (shadowRunId). No server-minted id starts so. */
export const SHADOW_PREFIX = "audit.";

/** The newest rows the ledger keeps: twice the widest window a definition may set (AUDIT_MAX); with them, the started
 *  lines of theirs, and every open one (addAuditLines trims it in the write that adds). */
export const AUDITS_KEPT = 2_000;

/** One finished audit. `run`: the served run; `shadow_run`: its shadow (null for a grade's row, or one never started);
 *  `workflow` at `digest` served it, under the promotion begun at `promoted_at` (learn/promote.ts promotionStartOf: the
 *  one serving when its shadow started, or at the grade; null: none); `agreed`: whether the served answer is right
 *  against the known one (the shadow's, or a grade's: its `correct`, else its expected answer's verdict), null when
 *  either answer is missing (a shadow that failed, parked or never ran), the grader's verdict on them could not be read
 *  (learn/promote.ts Compared.unread), or a grade contradicts itself: no evidence either way, never counted by the hold rule; the two runs' costs (null unknown). `turn`: the served run's answer the audit is
 *  of, the id of its answer row (its newest final answer when the audit began, or at the grade): a follow-up's later
 *  answer is never the one compared; absent when it had none. `skipped`: no shadow was started for a drawn run:
 *  `learning_bound`, its learning's runaway bound (its cap and learningOverCapOf past it, learning-work.ts) left less
 *  than a run's smallest cap; `no allowance`, on a row written before a run's cap stopped bounding its learning, its
 *  cap left that little (kept as written, never written again). `parked`: its shadow came to wait on a person (an
 *  approval, a question, a raise of its cap: what the served run's learning bound left) and ended there, so it has no
 *  answer. */
/** Why a drawn run's audit started no shadow (AuditRow.skipped): `learning_bound` as every row says it now, `no
 *  allowance` as a row written before a run's cap stopped bounding its learning says it. */
export const AUDIT_SKIPPED = ["learning_bound", "no allowance"] as const;
export type AuditSkipped = (typeof AUDIT_SKIPPED)[number];

export interface AuditRow {
  readonly run: string;
  readonly shadow_run: string | null;
  readonly workflow: string;
  readonly digest: string;
  readonly promoted_at: string | null;
  readonly source: "shadow" | "grade";
  readonly agreed: boolean | null;
  readonly served_cost: number | null;
  readonly shadow_cost: number | null;
  readonly turn?: string;
  readonly skipped?: AuditSkipped;
  readonly parked?: true;
  readonly at: string;
}

/** A shadow audit begun (runner/audit.ts startAudit), written before its shadow run is created: open until a row of
 *  source `shadow` for the same `run` is written. `turn`: the served run's answer row it audits (AuditRow.turn).
 *  `epoch`: the served run's epoch as the claim whose end drew the audit held it. The run at work at that epoch has not
 *  committed that end yet; at work at a later one, a follow-up reopened it since. None on a line written before. */
export interface AuditStarted {
  readonly source: "started";
  readonly run: string;
  readonly shadow_run: string;
  readonly workflow: string;
  readonly digest: string;
  readonly promoted_at: string | null;
  readonly turn?: string;
  readonly epoch?: number;
  readonly at: string;
}

/** One line of the ledger, in the order written. */
export type LedgerLine = AuditRow | AuditStarted;

/** The rows of `lines` (the finished audits), oldest first. */
export const rowsOf = (lines: readonly LedgerLine[]): AuditRow[] => lines.filter((line): line is AuditRow => line.source !== "started");

/** The started lines of `lines` with no result row yet: the audits settlement still owes, oldest first. */
export function openAudits(lines: readonly LedgerLine[]): AuditStarted[] {
  const done = new Set(lines.filter((line) => line.source === "shadow").map((line) => line.run));
  return lines.filter((line): line is AuditStarted => line.source === "started" && !done.has(line.run));
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Whether served run `runId` is audited at 1 in `k`: the first 8 hex digits of sha256("audit:" + its id), read as a
 *  number, are a multiple of k. A function of the id and k alone, so a claim taken again draws the same. */
export const auditDrawn = (runId: string, k: number): boolean => Number.parseInt(sha256(`audit:${runId}`).slice(0, 8), 16) % Math.max(1, k) === 0;

/** The k a served run is drawn at: `audit_every`, or `audit_every_later` once its revision served `audit_later_after`. */
export const auditEveryOf = (loop: AuditLoop, served: number): number => (served >= loop.audit_later_after ? loop.audit_every_later : loop.audit_every);

/** The shadow run's id for served run `runId`: one per served run, ever (a second create is the store's constraint). */
export const shadowRunId = (runId: string): string => {
  const id = `${SHADOW_PREFIX}${runId}`;
  return id.length <= 128 ? id : `${SHADOW_PREFIX}${sha256(runId).slice(0, 40)}`;
};

/** Whether `runId` is a shadow run's. */
export const isShadowRun = (runId: string): boolean => runId.startsWith(SHADOW_PREFIX);

/** The tools an agent's computer brings beside its grants (a browser's one tool or the kernel's computer tools). */
const broughtBy = (computer: unknown): readonly string[] => {
  const kind = (computer as { kind?: unknown } | null | undefined)?.kind;
  return kind === "browser" ? ["browser"] : kind === "desktop" || kind === "phone" || kind === "embedded" ? computerToolDefs(kind, []).map((def) => def.name) : [];
};

/** The built-ins a shadow may call with nothing changed outside its own run: the audit's own list, by what each tool does
 *  (tool-list.ts TOOL_LIST), never the replay's READ_TOOLS (which tools a check's call node may run live, another
 *  question: a replay's live file read would read the replay run's folder, not the graded run's).
 *    read             reads a file in the run's own work/ (in a sandbox, an image in the run's own box too).
 *    web_fetch        reads a public page.
 *    web_search       reads a search's results.
 *    pdf_pages        draws a document's pages into the run's own work/.
 *    llm              one model completion, no tools.
 *    email_search     searches mailboxes opened read-only (EXAMINE): no flag changes (email/mail.ts).
 *    email_read       reads a message with BODY.PEEK: it stays as unread as it was (email/tools.ts).
 *    calendar_events  reads the calendar's iCal address.
 *  Every other built-in can change something outside the run, or reach a person: write, edit, web_save and fal write
 *  files or spend; bash and its background tools run commands; email_draft, email_send and email_file change the
 *  mailbox; browser and a computer's tools act on a live page or screen; ask_person asks a person; subagent,
 *  learned_workflow, tools_call and codemode call other tools. A name not listed is a write. */
export const AUDIT_READ_TOOLS: readonly string[] = ["read", "web_fetch", "web_search", "pdf_pages", "llm", "email_search", "email_read", "calendar_events"];

/** The first tool agent revision `revision` can call (its grants, and what its computer brings) that is not read-only:
 *  an MCP tool by its pinned annotations, readOnlyHint (learn/replay-calls.ts toolClassOf), a built-in by
 *  AUDIT_READ_TOOLS; undefined when every one only reads. An agent that can call one is never audited: its shadow, a
 *  second run of the agent on the same input, could do that write again. Given a run's `launch`, the run's own tools:
 *  its revision's and those its start gave it by default (default-tools.ts runRevision: the browser, a writer). */
export function auditWriterOf(revision: { readonly body: unknown; readonly mcpPin: unknown } | undefined, launch?: { readonly defaultTools?: readonly string[] }): string | undefined {
  const body = (revision && launch ? runRevision(revision, launch) : revision)?.body as { tools?: unknown; computer?: unknown } | undefined;
  const granted = Array.isArray(body?.tools) ? body.tools.filter((tool): tool is string => typeof tool === "string") : [];
  const annotations = pinAnnotations(revision?.mcpPin as McpPin | null | undefined);
  const reads = (tool: string) => (tool.startsWith("mcp:") ? toolClassOf(tool, annotations) === "read" : AUDIT_READ_TOOLS.includes(tool));
  return [...granted, ...broughtBy(body?.computer)].find((tool) => !reads(tool));
}

/** What the promotions read says of an agent never audited (auditWriterOf names `tool`). */
export const auditsOffWords = (tool: string): string => `audits off: ${toolWord(tool)} can write`;

/** The trigger kinds whose run's whole context is its input (triggers.ts firedInput: the trigger's message, the payload,
 *  when it fired; a schedule's previous result, trigger-targets.ts): nothing run-side reads more of them. */
export const INPUT_TRIGGERS: readonly string[] = ["schedule", "webhook"];

/** Whether a served run's launch can be audited: its whole context is its recorded input, which its shadow is given, and it
 *  was handed no files, its own or an earlier run's. One started over the API (no trigger, no origin of its first message), or one a schedule or a
 *  webhook started (INPUT_TRIGGERS, by the origin its launch reads back naming that trigger: run-launch.ts
 *  keepInputOrigin, the label every trigger context keys off), never a webhook conversation's (its later events reach the
 *  run as messages: attrs.conversation). Its shadow carries no trigger and no origin (runner/audit.ts startAudit): it is
 *  no run of the trigger and never answers through it. Any other trigger's context is never rebuilt for a shadow (a GitHub
 *  event's checkout, the email thread its tools read alone): its served run is not auditable (metrics.not_auditable). */
export function auditableLaunch(launch: Pick<RunLaunch, "trigger" | "inputOrigin" | "files" | "filesFromRun">): boolean {
  if (launch.files?.length || launch.filesFromRun) return false;
  if (!launch.trigger) return !launch.inputOrigin;
  const origin = launch.inputOrigin;
  return origin?.kind === "trigger" && origin.trigger_id === launch.trigger.id && INPUT_TRIGGERS.includes(origin.source) && launch.trigger.attrs?.conversation === undefined;
}

const isLine = (value: unknown): value is LedgerLine => {
  if (value === null || typeof value !== "object") return false;
  const line = value as Record<string, unknown>;
  const cost = (one: unknown) => one === null || (typeof one === "number" && Number.isFinite(one));
  const common = typeof line.run === "string" && typeof line.workflow === "string" && typeof line.digest === "string" && (line.promoted_at === null || typeof line.promoted_at === "string")
    && (line.turn === undefined || typeof line.turn === "string") && typeof line.at === "string";
  if (line.source === "started") return common && typeof line.shadow_run === "string" && (line.epoch === undefined || Number.isSafeInteger(line.epoch));
  return common && (line.shadow_run === null || typeof line.shadow_run === "string") && (line.source === "shadow" || line.source === "grade")
    && (line.agreed === null || typeof line.agreed === "boolean") && cost(line.served_cost) && cost(line.shadow_cost);
};

/** Why a row has no verdict, as written (AuditRow.skipped, AuditRow.parked): never one of a row with one. */
const noVerdictOf = (line: AuditRow): Pick<AuditRow, "skipped" | "parked"> =>
  line.agreed !== null ? {} : AUDIT_SKIPPED.includes(line.skipped as AuditSkipped) ? { skipped: line.skipped } : line.parked === true ? { parked: true } : {};

/** A line's turn (AuditRow.turn), as written: none when it has none. */
const turnOf = (line: { readonly turn?: string }): Pick<AuditRow, "turn"> => (line.turn === undefined ? {} : { turn: line.turn });

/** A ledger line as read back, or undefined for one out of shape. */
function lineOf(value: unknown): LedgerLine | undefined {
  if (!isLine(value)) return undefined;
  const { run, workflow, digest, promoted_at, at } = value;
  return value.source === "started"
    ? { source: "started", run, shadow_run: value.shadow_run, workflow, digest, promoted_at, ...turnOf(value), ...(value.epoch === undefined ? {} : { epoch: value.epoch }), at }
    : { run, shadow_run: value.shadow_run, workflow, digest, promoted_at, source: value.source, agreed: value.agreed, served_cost: value.served_cost, shadow_cost: value.shadow_cost, ...turnOf(value), ...noVerdictOf(value), at };
}

/** The store's learning records, as the ledger is read and written. */
export type AuditRecords = Pick<Store["learning"], "records" | "changeRecords">;

const linesOf = (records: readonly Pick<LearningRecord, "data">[]): LedgerLine[] => records.flatMap((one) => { const line = lineOf(one.data); return line ? [line] : []; });
/** A line's record: its served run, so the run's purge deletes it. */
const lineWrite = (line: LedgerLine): LearningRecordWrite => ({ runId: line.run, workflow: line.workflow, digest: line.digest, data: line });

/** The agent's ledger, in the order written (none before the first line). */
export const ledgerOf = async (rows: Pick<AuditRecords, "records">, agentId: string): Promise<LedgerLine[]> => linesOf(await rows.records(agentId, "audit"));

/** The ledger's rows: its finished audits, oldest first. */
export const readAudits = async (rows: Pick<AuditRecords, "records">, agentId: string): Promise<AuditRow[]> => rowsOf(await ledgerOf(rows, agentId));

/** A line's place in the ledger: one per served run and source (a started line's, its shadow's row, a grade's row). */
export const lineKey = (line: LedgerLine): string => `${line.source}:${line.run}`;

/** Appends `lines` to the ledger, each not there yet (lineKey), in one transaction: `replace`, a line whose key is there
 *  takes the place of the one there (a grade's row of a run graded again). The ledger after (`all`) with the lines it
 *  appended. A line of a digest no version of its workflow holds (a run's purge took it since the line was read), or of a
 *  run that was purged, is never appended (Store.learning changeRecords refuses it): the others are. */
export async function addAuditLines(rows: AuditRecords, agentId: string, lines: readonly LedgerLine[], replace = false): Promise<{ all: LedgerLine[]; added: LedgerLine[] }> {
  let left = lines;
  for (let tries = 0; ; tries++) {
    try {
      return await appendLines(rows, agentId, left, replace);
    } catch (error) {
      // A purged run's line, refused in the write's own transaction: the write again without it.
      if (!(error instanceof LearningRecordRefused) || tries >= 2) throw error;
      const refused = new Set(error.records.map((one) => one.runId));
      const kept = left.filter((line) => !refused.has(line.run));
      if (kept.length === left.length) throw error;
      left = kept;
    }
  }
}

function appendLines(rows: AuditRecords, agentId: string, lines: readonly LedgerLine[], replace: boolean): Promise<{ all: LedgerLine[]; added: LedgerLine[] }> {
  return rows.changeRecords(agentId, "audit", (records, held) => {
    const keys = new Set(lines.map(lineKey));
    const kept = records.filter((one) => { const line = lineOf(one.data); return !replace || !line || !keys.has(lineKey(line)); });
    const before = linesOf(kept);
    const known = new Set(before.map(lineKey));
    const added: LedgerLine[] = [];
    for (const line of lines) {
      if (known.has(lineKey(line))) continue;
      if (held !== undefined && !held(line.workflow, line.digest)) continue;
      known.add(lineKey(line));
      added.push(line);
    }
    if (!added.length && kept.length === records.length) return { result: { all: before, added } };
    const writes = trimmed([...kept.map((one) => ({ seq: one.seq, runId: one.runId, workflow: one.workflow, digest: one.digest, data: one.data })), ...added.map(lineWrite)]);
    return { records: writes, result: { all: linesOf(writes), added } };
  });
}

/** The ledger's records from the AUDITS_KEPT-th newest row on, and every open started line before it (main's folder
 *  ledger kept the same): so it never grows past its cap. */
function trimmed(writes: readonly LearningRecordWrite[]): LearningRecordWrite[] {
  const lines = writes.map((one) => lineOf(one.data));
  const rows = lines.flatMap((line, i) => (line && line.source !== "started" ? [i] : []));
  const from = rows.length > AUDITS_KEPT ? rows[rows.length - AUDITS_KEPT]! : 0;
  const open = new Set<LedgerLine>(openAudits(lines.filter((line): line is LedgerLine => line !== undefined)));
  return writes.filter((_, i) => i >= from || (lines[i] !== undefined && open.has(lines[i]!)));
}

/** The rows the hold rule counts for `workflow` at `digest` under the promotion begun at `promotedAt` (learn/promote.ts
 *  promotionStartOf; none counted for null): those with a verdict, the newest `hold_window` of them. A served run an
 *  owner graded is counted by its grade's row alone: the grade is its known answer, as it is the check's, so its
 *  shadow (the agent's answer again) never says otherwise, and a grade that contradicts itself leaves it unjudged. */
export function windowOf(rows: readonly AuditRow[], workflow: string, digest: string, promotedAt: string | null, loop: Pick<AuditLoop, "hold_window">): AuditRow[] {
  if (promotedAt === null) return [];
  const graded = new Set(rows.filter((row) => row.source === "grade").map((row) => row.run));
  return rows.filter((row) => row.workflow === workflow && row.digest === digest && row.promoted_at === promotedAt && row.agreed !== null && (row.source === "grade" || !graded.has(row.run))).slice(-loop.hold_window);
}

/** The hold rule: the counted rows (windowOf) when at least `hold_disagree` of them disagree, else undefined. */
export function holdOf(rows: readonly AuditRow[], workflow: string, digest: string, promotedAt: string | null, loop: Pick<AuditLoop, "hold_window" | "hold_disagree">): { rows: AuditRow[]; disagreed: AuditRow[] } | undefined {
  const counted = windowOf(rows, workflow, digest, promotedAt, loop);
  const disagreed = counted.filter((row) => row.agreed === false);
  return disagreed.length >= loop.hold_disagree ? { rows: counted, disagreed } : undefined;
}

/** A workflow's audit line, as the promotions read shows it: the bar, and the counted rows and disagreements now. */
export type AuditLine = { readonly window: number; readonly disagree: number; readonly rows: number; readonly disagreed: number };
export function auditLineOf(rows: readonly AuditRow[], workflow: string, digest: string, promotedAt: string | null, loop: Pick<AuditLoop, "hold_window" | "hold_disagree">): AuditLine {
  const counted = windowOf(rows, workflow, digest, promotedAt, loop);
  return { window: loop.hold_window, disagree: loop.hold_disagree, rows: counted.length, disagreed: counted.filter((row) => row.agreed === false).length };
}

/** What the promotions read says of each learned workflow beside what serves (learn/promote.ts servingOf, in its order):
 *  `state` (learn/promote.ts servingStateOf with the money rule's decision, `costStop`: the word the learning view's
 *  `status` says too), its newest decided check's numbers, and its audit line over the rows of the serving (else the
 *  newest) revision's newest promotion (the ones the hold rule counts). */
export type ServingLine = {
  readonly state: ServingState;
  readonly check: { readonly n: number; readonly agreed: number; readonly alone: number; readonly attempt: 1 | 2 } | null;
  readonly audit: AuditLine | null;
};
export function servingLinesOf(records: readonly PromotionRecord[], rows: readonly AuditRow[], loop: Pick<AuditLoop, "hold_window" | "hold_disagree">, costStop: CostStop, expected?: string): ServingLine[] {
  return servingOf(records, expected).map(({ workflow, digest }) => {
    const own = records.filter((one) => one.workflow === workflow);
    const newest = own.at(-1);
    const checked = own.findLast((one) => one.check?.n !== undefined)?.check;
    const at = digest ?? newest?.digest;
    return {
      state: servingStateOf(records, workflow, costStop, expected),
      // `alone`: the inputs answered alone that could be compared (an unread verdict counts on neither side: CheckRecord.unread).
      check: checked ? { n: checked.n!, agreed: checked.agreed ?? 0, alone: (checked.alone ?? 0) - (checked.unread ?? 0), attempt: checked.attempt } : null,
      audit: at === undefined ? null : auditLineOf(rows, workflow, at, promotionStartOf(records, workflow, at)?.at ?? null, loop),
    };
  });
}
