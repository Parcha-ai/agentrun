// An agent definition's `learning`: true, false, or an object, which is on (as true) with the loop's numbers set
// on it. Every number of the loop lives here, on the agent, each with a default: none is an engine constant.
//   serve_after (N; compile_after its old name, still read): the draft's promotion check starts once the agent has this
//     many completed agent runs, and replays the last N of them; only a promoted revision serves first;
//   draft_after (D, opt-in; left out, it is serve_after): the agent's job compiles into its first draft once it has this
//     many completed agent runs. Set under serve_after (draftsEarly), the agent may call that unchecked draft through its
//     learned_workflow tool from its next run until its check, and nothing serves it first; a run its call answered
//     alone counts as one of the agent's own (learn/compile.ts agentRun). Left out, the draft compiles at serve_after
//     and its check starts on the next claim, as before draft_after: no agent sees an unchecked draft;
//   agree_min (A): the check promotes a draft only when, of the inputs it answered alone, at least this share say what
//     the agent's own recorded answer said;
//   alone_min (S): ...and when it answered at least this share of them alone (no escalate, no failed step).
// learn/compile.ts compileDue reads draft_after (draftAfterOf); runner/promotion.ts's check reads the other three, a
// check's bar keeping serve_after as its `compile_after` (the window it replayed), the name its records have always had.
// Once a workflow serves, its shadow audit (runner/audit.ts) reads the other six:
//   audit_every (k): a run it serves is audited at 1 in k, drawn from the run's id (learn/audit.ts auditDrawn);
//   audit_every_later, audit_later_after: 1 in this many once the digest served audit_later_after runs;
//   hold_window, hold_disagree: it stops serving (a hold) when its last hold_window audit rows hold at least
//     hold_disagree disagreements;
//   stop_window: a second hold within this many served runs of the first stops it for good.
// Both judge an answer (runner/promotion.ts checkInputOf, one field each) on agree_on, the definition's dotted paths into the answer's
// JSON object that say the decision (`verdict.decision`); absent, the whole answer. Nothing is read off the output
// schema: its enum can be an echo of the owner's setting, not the decision, and a wrong field that promotes is worse than
// none.
// A compile reads two more (runner/learning-end.ts checkDraftOf, learn/repick.ts), off by default:
//   repick: the answer's quote re-pick (learn/check.ts quoteRule) reads the run's fetched pages on its second pass,
//     where the compiled one reads its compact facts and its draft alone;
//   repick_max_chars: the most characters of state that second pass sends, its longest strings cut first.
// Each is read when a draft is committed, so a change reaches the workflows compiled after it, never one already kept.
// A claim reads one more (runner/promotion.ts, learn/step-down.ts), off by default:
//   answer_step_down: once a revision is promoted and serving, its answering step is tried on the fast tier: that
//     revision is checked as a promotion is, on the agent's own answers alone, audited on each of its first served runs,
//     and serves only runs that can be audited; held, the revision on the agent's model serves again.

/** The loop's settings as a definition may set them (each optional: its default stands in). */
export interface LearningLoop {
  readonly draft_after?: number;
  readonly serve_after?: number;
  /** serve_after's old name: read as serve_after when that is left out. */
  readonly compile_after?: number;
  readonly agree_min?: number;
  readonly alone_min?: number;
  readonly agree_on?: readonly string[];
  readonly audit_every?: number;
  readonly audit_every_later?: number;
  readonly audit_later_after?: number;
  readonly hold_window?: number;
  readonly hold_disagree?: number;
  readonly stop_window?: number;
  readonly repick?: boolean;
  readonly repick_max_chars?: number;
  readonly answer_step_down?: boolean;
}
/** The re-pick's settings (learn/repick.ts), each at its default where the definition leaves it out. */
export type RepickLoop = Required<Pick<LearningLoop, "repick" | "repick_max_chars">>;
/** The check's numbers (runner/promotion.ts): what a check record keeps of the loop, with the paths it compares on (the
 *  definition's agree_on; absent, the whole answer). `compile_after` is the definition's serve_after (else its
 *  compile_after): the agent's completed runs the check waits for and replays. */
export type CheckLoop = Required<Pick<LearningLoop, "compile_after" | "agree_min" | "alone_min">> & Pick<LearningLoop, "agree_on">;
/** The audit's numbers (runner/audit.ts). */
export type AuditLoop = Required<Pick<LearningLoop, "audit_every" | "audit_every_later" | "audit_later_after" | "hold_window" | "hold_disagree" | "stop_window">>;
/** A definition's `learning`, as kept on an agentic revision. */
export type LearningSetting = boolean | LearningLoop;

/** serve_after's default: the completed runs a draft's check waits for and replays. */
export const SERVE_AFTER_DEFAULT = 20;
/** The same number by its old name. */
export const COMPILE_AFTER_DEFAULT = SERVE_AFTER_DEFAULT;
export const AGREE_MIN_DEFAULT = 0.8;
export const ALONE_MIN_DEFAULT = 0.7;
/** The most completed runs a draft or a check may wait for (draft_after, serve_after, compile_after): the newest this
 *  many of an agent's runs are what they count and the check replays. */
export const COMPILE_AFTER_MAX = 200;
export const AUDIT_DEFAULTS: AuditLoop = { audit_every: 10, audit_every_later: 20, audit_later_after: 50, hold_window: 10, hold_disagree: 3, stop_window: 100 };
/** The most any audit number may be: 1 in 1,000 runs, a window of 1,000 (the ledger keeps more rows than that). */
export const AUDIT_MAX = 1_000;

/** The most characters of state a re-pick's second pass sends by default: three pages at web_fetch's cut (50,000 each). */
export const REPICK_MAX_CHARS_DEFAULT = 150_000;
/** The most repick_max_chars may be: about 100,000 tokens, half a 200,000-token model's context. */
export const REPICK_MAX_CHARS_MAX = 400_000;

const AUDIT_KEYS = ["audit_every", "audit_every_later", "audit_later_after", "hold_window", "hold_disagree", "stop_window"] as const;
const LOOP_KEYS = ["draft_after", "serve_after", "compile_after", "agree_min", "alone_min", "agree_on", ...AUDIT_KEYS, "repick", "repick_max_chars", "answer_step_down"] as const;
/** The most paths agree_on names, the most characters of each, and the most segments of each. */
export const AGREE_ON_MAX = 16;
export const AGREE_ON_PATH_MAX = 128;
export const AGREE_ON_SEGMENTS_MAX = 8;
/** An agree_on path's segments: each a key of an object, from the answer's top level down (a dot always splits). */
export const pathSegments = (path: string): string[] => path.split(".");
/** The one name an object literal's prototype setter answers to: never an agree_on segment, nor a key of a grade's
 *  expected answer (server.ts), so no field a check or an audit reads is named by it. Refused on a write and on a read. */
export const RESERVED_SEGMENT = "__proto__";
/** Whether `value` holds an own key RESERVED_SEGMENT at any depth (in an object, or one inside an array): a grade's
 *  expected answer that does is refused. */
export const holdsReservedKey = (value: unknown): boolean =>
  Array.isArray(value) ? value.some(holdsReservedKey)
  : value !== null && typeof value === "object" ? Object.hasOwn(value, RESERVED_SEGMENT) || Object.values(value).some(holdsReservedKey)
  : false;
/** What is wrong with one agree_on path, in words, or undefined. */
function pathIssue(path: string): string | undefined {
  if (path.length > AGREE_ON_PATH_MAX) return `over ${AGREE_ON_PATH_MAX} characters`;
  const segments = pathSegments(path);
  if (segments.some((segment) => !segment)) return "an empty segment";
  if (segments.includes(RESERVED_SEGMENT)) return `a reserved segment (${RESERVED_SEGMENT})`;
  if (segments.length > AGREE_ON_SEGMENTS_MAX) return `more than ${AGREE_ON_SEGMENTS_MAX} segments`;
  return undefined;
}
/** Each audit number's words, for its 422. */
const AUDIT_WORDS: Record<(typeof AUDIT_KEYS)[number], string> = {
  audit_every: "audits 1 in this many served runs",
  audit_every_later: "audits 1 in this many served runs once audit_later_after served",
  audit_later_after: "is the served runs after which audit_every_later applies",
  hold_window: "is the audit rows the hold rule reads",
  hold_disagree: "is the disagreements in hold_window rows that hold the workflow",
  stop_window: "is the served runs within which a second hold stops the workflow",
};

const isLoop = (value: unknown): value is LearningLoop => value !== null && typeof value === "object" && !Array.isArray(value);

/** Whether `learning` has the agent's runs learn (true, or an object): never false or absent. */
export const learnsOf = (learning: unknown): boolean => learning === true || isLoop(learning);

/** The paths a revision's two answers are compared on: its `learning.agree_on`; undefined, the whole answer. */
export const agreeOnOf = (learning: unknown): readonly string[] | undefined => (isLoop(learning) && learning.agree_on?.length ? [...learning.agree_on] : undefined);

/** The loop's numbers for a revision's `learning`: its object's, each one it leaves out at its default, with its
 *  agree_on when set. */
export function loopOf(learning: unknown): CheckLoop {
  const set = isLoop(learning) ? learning : {};
  const on = agreeOnOf(learning);
  return {
    compile_after: serveAfterOf(learning),
    agree_min: set.agree_min ?? AGREE_MIN_DEFAULT,
    alone_min: set.alone_min ?? ALONE_MIN_DEFAULT,
    ...(on ? { agree_on: on } : {}),
  };
}

/** The completed runs a revision's `learning` has a draft's check wait for and replay: its serve_after, else its
 *  compile_after (the old name), else SERVE_AFTER_DEFAULT. */
export function serveAfterOf(learning: unknown): number {
  const set = isLoop(learning) ? learning : {};
  return set.serve_after ?? set.compile_after ?? SERVE_AFTER_DEFAULT;
}

/** The completed runs after which a revision's `learning` compiles its first draft: its draft_after, else its
 *  serve_after (serveAfterOf): left out, the first draft compiles when its check is due, as before draft_after. */
export function draftAfterOf(learning: unknown): number {
  const set = isLoop(learning) ? learning : {};
  return set.draft_after ?? serveAfterOf(learning);
}

/** Whether a revision's `learning` drafts before its check (its draft_after under its serve_after): only then does the
 *  agent's learned_workflow tool offer an unchecked draft (runner/promotion.ts toolFlowsFor), its check wait for
 *  serve_after runs of the agent's own (startCheck), and its receipt count two steps (thresholdOf). */
export const draftsEarly = (learning: unknown): boolean => draftAfterOf(learning) < serveAfterOf(learning);

/** The count of completed runs the loop waits for next, the one place a run's receipt reads it (learning-receipt.ts,
 *  "N more runs until ..."). `compile`: with no workflow yet, the agent's job is written as its workflow once it has
 *  `after` completed runs of its own (serve_after: draft_after left out, or set to it). With draft_after under serve_after
 *  (draftsEarly), two steps: `draft`, with no draft yet, its first draft at draft_after; `check`, with a draft whose check
 *  has not started (`drafted`), the check that lets it run first, at serve_after. Without, a drafted run counts toward
 *  nothing (undefined), as before draft_after. */
export type Threshold = { readonly what: "compile" | "draft" | "check"; readonly after: number };
export const thresholdOf = (learning: unknown, drafted = false): Threshold | undefined =>
  !draftsEarly(learning) ? (drafted ? undefined : { what: "compile", after: serveAfterOf(learning) })
  : drafted ? { what: "check", after: serveAfterOf(learning) } : { what: "draft", after: draftAfterOf(learning) };

/** The audit's numbers for a revision's `learning`: its object's, each one it leaves out at its default (AUDIT_DEFAULTS). */
export function auditLoopOf(learning: unknown): AuditLoop {
  const set = isLoop(learning) ? learning : {};
  return Object.fromEntries(AUDIT_KEYS.map((key) => [key, set[key] ?? AUDIT_DEFAULTS[key]])) as unknown as AuditLoop;
}

/** The re-pick's settings for a revision's `learning`: off and REPICK_MAX_CHARS_DEFAULT where its object leaves them out
 *  (`true` is every default, so off). */
export function repickOf(learning: unknown): RepickLoop {
  const set = isLoop(learning) ? learning : {};
  return { repick: set.repick === true, repick_max_chars: set.repick_max_chars ?? REPICK_MAX_CHARS_DEFAULT };
}

/** Whether a revision's `learning` tries its promoted revisions' answering step on the fast tier (answer_step_down):
 *  only an object that sets it true (`true` is every default, so off). */
export const answerStepDownOf = (learning: unknown): boolean => isLoop(learning) && learning.answer_step_down === true;

/** Whether `n` is a repick_max_chars a definition may set. */
export const isRepickMaxChars = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= REPICK_MAX_CHARS_MAX;

/** What is wrong with a definition's `learning`, in words naming the field (`at` its path), or undefined when it is one
 *  of true, false or an object of the loop's numbers. */
export function learningSettingIssue(value: unknown, at = "learning"): string | undefined {
  if (typeof value === "boolean") return undefined;
  if (!isLoop(value)) return `${at} is true, false or an object of the loop's numbers ({${LOOP_KEYS.map((key) => `${key}?`).join(", ")}}, on with those set)`;
  const other = Object.keys(value).find((key) => !(LOOP_KEYS as readonly string[]).includes(key));
  if (other !== undefined) return `${at}.${other} is not one of the loop's numbers: ${LOOP_KEYS.join(", ")}`;
  const on = (value as Record<string, unknown>).agree_on;
  if (on !== undefined) {
    if (!(Array.isArray(on) && on.length >= 1 && on.length <= AGREE_ON_MAX && on.every((one) => typeof one === "string") && new Set(on).size === on.length)) return `${at}.agree_on is a list of 1 to ${AGREE_ON_MAX} distinct dotted paths into the answer's JSON object (e.g. verdict.decision)`;
    for (const [i, path] of (on as string[]).entries()) {
      const why = pathIssue(path);
      if (why) return `${at}.agree_on[${i}] is not a dotted path into the answer's JSON object (e.g. verdict.decision): ${why}`;
    }
  }
  const { agree_min: agree, alone_min: alone } = value as Record<string, unknown>;
  for (const key of ["draft_after", "serve_after", "compile_after"] as const) {
    const n = (value as Record<string, unknown>)[key];
    if (n !== undefined && !(Number.isInteger(n) && (n as number) >= 1 && (n as number) <= COMPILE_AFTER_MAX)) return `${at}.${key} is a whole number of completed runs from 1 to ${COMPILE_AFTER_MAX}`;
  }
  if (value.serve_after !== undefined && value.compile_after !== undefined) return `${at}.compile_after is serve_after's old name: set serve_after alone`;
  if (value.draft_after !== undefined && value.draft_after > serveAfterOf(value)) return `${at}.draft_after is at most serve_after (${serveAfterOf(value)}): the first draft comes before the check that serves it`;
  for (const [key, share] of [["agree_min", agree], ["alone_min", alone]] as const) {
    if (share !== undefined && !(typeof share === "number" && Number.isFinite(share) && share >= 0 && share <= 1)) return `${at}.${key} is a share from 0 to 1`;
  }
  for (const key of AUDIT_KEYS) {
    const n = (value as Record<string, unknown>)[key];
    if (n !== undefined && !(Number.isInteger(n) && (n as number) >= 1 && (n as number) <= AUDIT_MAX)) return `${at}.${key} ${AUDIT_WORDS[key]}: a whole number from 1 to ${AUDIT_MAX}`;
  }
  const { repick, repick_max_chars: maxChars } = value as Record<string, unknown>;
  if (repick !== undefined && typeof repick !== "boolean") return `${at}.repick is true or false: true, a quote re-pick's second pass reads the run's fetched pages`;
  if (maxChars !== undefined && !isRepickMaxChars(maxChars)) return `${at}.repick_max_chars is the most characters a re-pick's second pass sends: a whole number from 1 to ${REPICK_MAX_CHARS_MAX}`;
  const { answer_step_down: stepDown } = value as Record<string, unknown>;
  if (stepDown !== undefined && typeof stepDown !== "boolean") return `${at}.answer_step_down is true or false: true, a promoted workflow's answering step is tried on the fast tier, checked and audited before it serves`;
  const audit = auditLoopOf(value);
  if (audit.hold_disagree > audit.hold_window) return `${at}.hold_disagree is at most hold_window (${audit.hold_window}): the disagreements are counted in that many rows`;
  return undefined;
}

/** What is wrong with a run start's `learning` object (RunCreate.learning `{settings?}`: the run learns for its agent
 *  with these loop numbers, whatever its revision says), each issue at its field; none when it is right. `settings` takes
 *  what a definition's `learning` object takes (learningSettingIssue), never true or false. */
export function runLearningIssues(value: Record<string, unknown>): { field: string; reason: string; message: string }[] {
  const issues = Object.keys(value).filter((key) => key !== "settings").map((key) => ({ field: `learning.${key}`, reason: "not_allowed", message: `learning is {settings?}: it keeps no ${key}` }));
  const { settings } = value;
  if (settings === undefined) return issues;
  if (!isLoop(settings)) return [...issues, { field: "learning.settings", reason: "wrong_type", message: `learning.settings is an object of the loop's numbers ({${LOOP_KEYS.map((key) => `${key}?`).join(", ")}}), as an agent definition's learning takes them` }];
  const why = learningSettingIssue(settings, "learning.settings");
  if (why === undefined) return issues;
  const field = /^(learning\.settings(?:\.[a-z_]+)?)/.exec(why)?.[1] ?? "learning.settings";
  return [...issues, { field, reason: "wrong_type", message: why }];
}

/** learning_needs_cap's words: a run start's `learning` object with no model_key or no max_cost_usd of its own. */
export const RUN_LEARNING_NEEDS_CAP = "A run that asks to learn (learning: {settings}) spends its own model_key inside its own max_cost_usd, its learning work with it: send both, or send learning \"use\" or none.";

/** learning_needs_cap's words for a message to a run that asked to learn: it brings no model_key, and the run holds none
 *  (its last turn's end erased it), so its turn and its learning work would spend the server's key. */
export const RUN_LEARNING_FOLLOW_UP_NEEDS_KEY = "This run asked to learn (learning: {settings}): it spends its own key alone, and its last turn's end erased it. Send model_key with the message (the run's own max_cost_usd still caps it), or start a new run.";

/** learning_off's words: a run start's `learning` object on a server whose learning is off. */
export const RUN_LEARNING_OFF = "Learning is off on this server.";

/** The issue at `learning` for a learning object on a start a trigger makes (a firing's, or a launch hook host's
 *  `trigger_firing`): only the direct run create takes it; a trigger's run learns as its revision says. */
export const triggerLearningIssue = (): { field: string; reason: string; message: string; fix: string } => ({
  field: "learning", reason: "not_an_option", message: "A run a trigger starts learns as its agent's revision says: only a direct start (POST /agents/{agent_id}/runs, no trigger_firing) asks to learn with its own settings.", fix: "Send learning \"use\", or none.",
});

/** The issue at `learning` for a learning object on a start of a workflow revision: a workflow's run learns nothing. */
export const workflowLearningIssue = (): { field: string; reason: string; message: string; fix: string } => ({
  field: "learning", reason: "not_an_option", message: "A workflow's run learns nothing: only a run of an agent (an agentic revision) asks to learn with its own settings.", fix: "Send no learning object.",
});

/** The loop numbers a run start's valid `learning` object asks for, as a revision keeps them (learningSettingOf): `{}`,
 *  every default, when it names none. */
export const runLearningSettingsOf = (value: { readonly settings?: unknown }): LearningLoop => learningSettingOf((value.settings ?? {}) as LearningLoop) as LearningLoop;

/** The `learning` a run's loop reads (compile_after, the check's bar, the audit's numbers, the re-pick): the settings its
 *  start asked to learn with (its launch's `learning.settings`, RunCreate `learning: {settings}`) when it gave them, else
 *  its revision's definition's `learning`. */
export const runLearningOf = (launch: { readonly learning?: { readonly settings?: LearningLoop } } | undefined, revisionBody: unknown): unknown =>
  launch?.learning?.settings ?? (revisionBody as { learning?: unknown } | null | undefined)?.learning;

/** A valid `learning` as a revision keeps it: an object's keys in one order, so two definitions that say the same are
 *  one body (agree_on's list as its owner gave it: its order is theirs). */
export function learningSettingOf(value: LearningSetting): LearningSetting {
  if (!isLoop(value)) return value;
  return Object.fromEntries(LOOP_KEYS.flatMap((key) => (value[key] !== undefined ? [[key, key === "agree_on" ? [...value.agree_on!] : value[key]]] : []))) as LearningLoop;
}
