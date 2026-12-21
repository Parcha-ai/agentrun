// The message check: a person's message to a run put to the launch hook's host before it is written, on a server with a
// launch hook started with AGENTRUN_MESSAGE_CHECK=1. That variable is an operator's switch for the order a host deploys
// in (this server first, then a host that answers `message_check`), not a setting of the run API: a host behind the
// launch hook that does not know the kind would refuse every message.
//
// What is asked: every turn a Codex client sends on the run's own session (runner/codex-run-front.ts attachMessage), and
// every POST /runs/{run_id}/messages a console key or a console session sends to this server directly. A message a server
// token (AGENTRUN_TOKENS) sends is never asked, with or without AgentRun-Caller: that is the backend in front of the
// server, which checked it before it sent it.
//
// The ask is the launch hook's (learning-judge.ts `message_check`): signed as Standard Webhooks with the hook's secret,
// through the server's relay for a runner apart, bounded by LAUNCH_HOOK_TIMEOUT_MS. The host answers
// `{"verdict": "allow"}` or `{"verdict": "refuse", "message": "...", "category": "..."}`. A refusal is 403
// message_refused in the host's words; any other answer, none in time, or an ask that could not be made is 503
// unavailable (details.reason message_check_unanswered). Either way nothing is written and no turn starts.
//
// A member's attach, on a server with a launch hook (a server with none attaches as it always did): the backend names the
// person (AgentRun-Caller) and their role in the workspace (AgentRun-Caller-Role: member, owner or staff) on a
// server-token request. A person it names whose role is not owner or staff (none named counts as a member) attaches only
// while the check is on and the host allows a probe for that person (`probe: true`, their caller and workspace) within
// MESSAGE_CHECK_PROBE_MS. An allowed probe is kept for that person in that workspace alone for
// MESSAGE_CHECK_PROBE_CACHE_MS, and forgotten in every workspace at any verdict on one of their messages that is not an
// allow; a probe whose answer comes after such a verdict admits no one and is not kept. Otherwise the attach is refused:
// 403 with the check off or the host refusing them, 503 with the host not answering. A member's attach to a pane session
// (AGENTRUN_EXPERIMENTAL_CODEX_TUI), whose turns no check reads, is refused 403 (PANE_UNCHECKED) while the check is on.
// Any other attach (a console key or session, a server token that names no person) keeps its rule.
//
// Every attach, with the check on, waits for the runners: one of a build before MESSAGE_CHECK_FLOOR (runner/presence.ts)
// writes a client's turns with no check, so while one is live an attach is refused 503 and capabilities say false.
//
// A runner apart takes a verdict only when the server's relay sealed it for its ask (learning-judge.ts sealVerdict): a
// verdict written into the store by anything else is unjudged. capabilities.features.message_check says whether the
// check is on.
import { randomUUID } from "node:crypto";
import { ApiError } from "./errors.js";
import { askHost, asked, type AskStore, type HostVerdict, hostWordsOf, type MessageCheckQuestion, openVerdict, readLearningJudge } from "./learning-judge.js";
import { LAUNCH_HOOK_TIMEOUT_MS, type LaunchHook } from "./trigger-launch-hook.js";

export const MESSAGE_CHECK_ENV = "AGENTRUN_MESSAGE_CHECK";
/** The header a backend names the role of the person it names (AgentRun-Caller) in: member, owner or staff. */
export const CALLER_ROLE_NAME = "AgentRun-Caller-Role";
export const CALLER_ROLE_HEADER = "agentrun-caller-role";
/** The roles whose attach keeps the attach route's own rule; any other, or none, is a member's. */
const NOT_MEMBER = new Set(["owner", "staff"]);
/** How long an attach waits for the host's answer to a probe. */
export const MESSAGE_CHECK_PROBE_MS = 3_000;
/** How long a probe the host answered stands for the next attach. */
export const MESSAGE_CHECK_PROBE_CACHE_MS = 60_000;
/** The code a member's attach to a pane session is refused with while the check is on (its body's error.code). */
export const PANE_UNCHECKED = "pane_unchecked";
/** Why a message was not written when the host refused it in no words of its own. */
export const MESSAGE_REFUSED = "This message was not sent: the server's host refused it.";

/** A message as the check asks it, less its kind. */
export type MessageQuestion = Omit<MessageCheckQuestion, "kind">;

/** AGENTRUN_MESSAGE_CHECK as the server and a runner both read it: 1 on; unset, empty or 0 off. Throws, in words, for any
 *  other value: each refuses to start on one, so a misspelling never leaves one of them off. */
export function messageCheckSwitch(value: string | undefined): boolean {
  const given = value?.trim() ?? "";
  if (given === "" || given === "0") return false;
  if (given !== "1") throw new Error(`${MESSAGE_CHECK_ENV} is 1 or unset, not ${JSON.stringify(given.slice(0, 20))}.`);
  return true;
}

/** A runner's reading of the switch (messageCheckSwitch) where its start did not refuse a value it does not take: on. */
const switchedOn = (value: string | undefined): boolean => {
  try {
    return messageCheckSwitch(value);
  } catch {
    return true;
  }
};

/** Whether the server checks each person's message: AGENTRUN_MESSAGE_CHECK=1 with a launch hook. Unset, or 0, it does not.
 *  Throws, in words, for any other value (messageCheckSwitch), and for 1 without a launch hook (there is no host to ask). */
export function messageCheckFrom(value: string | undefined, hook: LaunchHook | undefined): boolean {
  if (!messageCheckSwitch(value)) return false;
  if (!hook) throw new Error(`${MESSAGE_CHECK_ENV}=1 asks the launch hook's host about each message, and this server has no launch hook (AGENTRUN_LAUNCH_HOOK_URL and AGENTRUN_LAUNCH_HOOK_SECRET). Set the hook, or unset ${MESSAGE_CHECK_ENV}.`);
  return true;
}

/** The refusal a verdict on a message is, or undefined when the host allowed it. */
export function messageRefusal(verdict: HostVerdict): ApiError | undefined {
  if ("keep" in verdict) return undefined;
  if ("refused" in verdict) {
    const words = hostWordsOf(verdict.message);
    return new ApiError("message_refused", words ? `This message was not sent: ${words}` : MESSAGE_REFUSED, { details: { reason: "message_check", ...(verdict.category ? { category: verdict.category } : {}) } });
  }
  return new ApiError("unavailable", `This message was not sent: the server's host could not check it (${verdict.unjudged}). Send it again.`, { details: { reason: "message_check_unanswered" } });
}

/** A message put to the host, or undefined where the server checks none (`question` then never read). A failure is
 *  unjudged; only the question's own refusal (an ApiError: a run's seal that does not open, so its text can't be cut) is
 *  thrown, as the message's would be. */
export type MessageCheck = (question: () => Promise<MessageQuestion>) => Promise<HostVerdict | undefined>;

/** `question` read, or the ask unjudged: a message that could not be read for the host is never written unasked. Its own
 *  refusal (an ApiError) is the message's, thrown as it is. */
const readQuestion = async (question: () => Promise<MessageQuestion>): Promise<MessageQuestion | HostVerdict> => {
  try {
    return await question();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    return { unjudged: "the message could not be read for its check" };
  }
};

/** The check a runner's turns on this store are put to, by the server's row read at each ask (LearningJudgeRow
 *  message_check): none where the server checks none; the server's host in this process when the runner is beside it on
 *  `data`, else through the store. A row that can't be read is unjudged: a message that may be the host's to check is
 *  never written unasked. So is every message while the runner's own deployment says the check is on (`expected`:
 *  AGENTRUN_MESSAGE_CHECK in its environment, read as the server reads it, messageCheckSwitch; a value neither takes is
 *  on here, and refuses the runner's start) and the row is missing
 *  or says it is off: a store writer that drops the row never turns the check off. The verdict is taken only when it is
 *  sealed by the server for this ask, as the runner made it, under `sealKey` (the runner's, the server's own:
 *  learning-judge.ts sealVerdict); one that is not (written into the store by anything but the server's relay) is
 *  unjudged. */
export function messageCheckOf(settings: AskStore, sealKey: Buffer | undefined, data?: string, clock: { now?: () => number; sleep?: (ms: number) => Promise<void>; pollMs?: number } = {}, expected: boolean = switchedOn(process.env[MESSAGE_CHECK_ENV])): MessageCheck {
  const now = clock.now ?? Date.now;
  return async (question) => {
    const row = await readLearningJudge(settings);
    if (row === "unreadable") return { unjudged: "whether this server checks messages could not be read" };
    if (row === undefined || row.message_check !== true) return expected ? { unjudged: "this deployment checks messages, and the server's word that it does is missing from the store" } : undefined;
    if (!row.relay) return { unjudged: "this server checks messages with its launch hook's host, and it has no launch hook" };
    const read = await readQuestion(question);
    if ("unjudged" in read) return read;
    const ask = { kind: "message_check", ...(read as MessageQuestion), event_id: `msg_${randomUUID().replaceAll("-", "")}` } as const;
    const verdict = await asked(settings, data, ask, now() + LAUNCH_HOOK_TIMEOUT_MS, clock);
    // An ask no one answered (past its bound, a relay that took none) is unjudged as it is; any answer is the server's only
    // when its seal opens for the ask as made here.
    return "unjudged" in verdict && verdict.seal === undefined ? verdict : openVerdict(verdict, ask, sealKey);
  };
}

/** The mark a cut leaves where it withheld (handed-values.ts cutHanded). */
const CUT_MARK = "[redacted]";

/** Whether `written` is `checked` cut further: each piece `written` shows between its cut marks is in `checked`, in
 *  order, the first at its start and the last at its end, so it shows nothing the host was not sent. A cut that withheld
 *  the host's text whole and spares part of it at the write (a value held meanwhile in the spelling that made it whole)
 *  is not. */
export function furtherCut(written: string, checked: string): boolean {
  if (written === checked) return true;
  const pieces = written.split(CUT_MARK);
  if (pieces.length === 1) return false;
  const first = pieces[0]!;
  const last = pieces[pieces.length - 1]!;
  if (checked.length < first.length + last.length || !checked.startsWith(first) || !checked.endsWith(last)) return false;
  const end = checked.length - last.length;
  let at = first.length;
  for (const piece of pieces.slice(1, -1)) {
    const found = checked.indexOf(piece, at);
    if (found < 0 || found + piece.length > end) return false;
    at = found + piece.length;
  }
  return true;
}

/** The refusal of a message whose text to write is not the host's text cut further (furtherCut): unanswered, as an
 *  unchecked one is, nothing written. */
export const UNCHECKED_TEXT: HostVerdict = { unjudged: "what this message would write changed from what the host checked" };

/** `question` put to `check` and refused as the host said (messageRefusal): nothing to throw where the server checks
 *  none or the host allowed it. */
export async function refuseUnlessAllowed(check: MessageCheck, question: () => Promise<MessageQuestion>): Promise<void> {
  const verdict = await check(question);
  const refusal = verdict === undefined ? undefined : messageRefusal(verdict);
  if (refusal) throw refusal;
}

/** What a member's attach probe answered: allowed, refused by the host (that person), or not answered. */
export type ProbeAnswer = "allowed" | "refused" | "unanswered";

/** The server's own check (its launch hook, asked in its process) and a member's attach probe. `on`: messageCheckFrom's.
 *  A probe the host allowed is kept for its person (`caller`) in its workspace alone for MESSAGE_CHECK_PROBE_CACHE_MS,
 *  and forgotten in every workspace (forget) at any verdict on that person's message that is not an allow, here or
 *  through the relay: a person refused once is probed again at their next attach, so a host that has struck them refuses
 *  it. Each forget moves the person's generation on: a probe asked before it and answered after it is stale, so it
 *  admits no one (unanswered: the attach is tried again) and is never kept. A person is held only while a probe of theirs
 *  is kept or asked: kept probes past MESSAGE_CHECK_PROBE_CACHE_MS are swept at a probe, at most once in that time, and a
 *  person with a probe in flight is never swept (their generation must outlive it). `kept`: how many people are held. */
export function serverMessageCheck(hook: LaunchHook | undefined, on: boolean, now: () => number = Date.now): { readonly on: boolean; check: MessageCheck; probe(caller: string, workspace: string | null): Promise<ProbeAnswer>; forget(caller: string | null): void; kept(): number } {
  type Person = { generation: number; asking: number; readonly allowedAt: Map<string | null, number> };
  const people = new Map<string, Person>();
  const personOf = (caller: string): Person => {
    let person = people.get(caller);
    if (!person) people.set(caller, (person = { generation: 0, asking: 0, allowedAt: new Map() }));
    return person;
  };
  const release = (caller: string, person: Person) => void (person.asking === 0 && person.allowedAt.size === 0 && people.get(caller) === person && people.delete(caller));
  let sweptAt = now();
  const sweep = () => {
    if (now() - sweptAt < MESSAGE_CHECK_PROBE_CACHE_MS) return;
    sweptAt = now();
    for (const [caller, person] of people) {
      for (const [workspace, at] of person.allowedAt) if (sweptAt - at >= MESSAGE_CHECK_PROBE_CACHE_MS) person.allowedAt.delete(workspace);
      release(caller, person);
    }
  };
  const ask = (question: MessageQuestion, until: number) => askHost(hook!, { kind: "message_check", ...question, event_id: `msg_${randomUUID().replaceAll("-", "")}` }, until, undefined, now);
  const forget = (caller: string | null) => {
    const person = caller === null ? undefined : people.get(caller);
    if (!person) return;
    person.generation += 1;
    person.allowedAt.clear();
    release(caller!, person);
  };
  return {
    on,
    forget,
    kept: () => people.size,
    check: async (question) => {
      if (!on || !hook) return undefined;
      const read = await readQuestion(question);
      if ("unjudged" in read) return read;
      const verdict = await ask(read as MessageQuestion, now() + LAUNCH_HOOK_TIMEOUT_MS);
      if (!("keep" in verdict)) forget((read as MessageQuestion).caller);
      return verdict;
    },
    async probe(caller, workspace) {
      if (!on || !hook) return "unanswered";
      sweep();
      const person = personOf(caller);
      const at = person.allowedAt.get(workspace);
      if (at !== undefined && now() - at < MESSAGE_CHECK_PROBE_CACHE_MS) return "allowed";
      person.allowedAt.delete(workspace);
      const generation = person.generation;
      person.asking += 1;
      try {
        const verdict = await ask({ agent_id: "", run_id: "", workspace, caller, labels: {}, source: "attach", text: "", probe: true }, now() + MESSAGE_CHECK_PROBE_MS);
        if ("refused" in verdict) return "refused";
        if (!("keep" in verdict) || person.generation !== generation) return "unanswered";
        person.allowedAt.set(workspace, now());
        return "allowed";
      } finally {
        person.asking -= 1;
        release(caller, person);
      }
    },
  };
}

/** Whether an attach request is a member's (the module's header): a server token's that names a person whose role is not
 *  owner or staff. `serverToken`: whether a server token opened it. */
export function memberAttach(headers: Readonly<Record<string, string | string[] | undefined>>, serverToken: boolean): boolean {
  if (!serverToken || headers["agentrun-caller"] === undefined) return false;
  const role = headers[CALLER_ROLE_HEADER];
  return typeof role !== "string" || !NOT_MEMBER.has(role);
}
