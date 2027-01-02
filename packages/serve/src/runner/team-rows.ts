// What the team tool does (team.ts), written by the lead's or the worker's runner. The run is the claim's own, never an
// argument. Which half it has is read from its label started_by. It starts and messages by trigger rows alone, so each
// goes the way a trigger's start or message goes, the launch hook included. It touches the runs it started and no other.
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ToolExecutionResult, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { fileUnderCut } from "../file-under-cut.js";
import { cutFileText } from "../run-file-cut.js";
import { type RunCut, runCutValues } from "../run-cut.js";
import { cutsAsText, fileEntry, FILE_LIST_CAP, PACK_VIEW, listFiles, RUN_FILE_CUT_MAX } from "../run-files.js";
import { typeOf } from "../file-types.js";
import { checkedPath, checkPathLength, checkPlainSegments, checkWriteDepth } from "../home-path.js";
import { forModel, forModelBlocks } from "../result.js";
import { hooked } from "../learning-judge.js";
import { AUTO_PAUSED, LEAD_SETTLE_MS, needsOwnKey, offReason, WAKE_RESTS, wakeOf } from "../run-wakes.js";
import { endedByPerson } from "../run-wake-view.js";
import { WAKE_UNDELIVERED } from "../run-wakes-host.js";
import { momentOverStore } from "../store-view.js";
import { KINDS } from "./journal-kinds.js";
import { type EntryLike } from "../timeline/index.js";
import { piShaped, runEntries } from "../store-reads/journal.js";
import { readRun } from "../store-reads/runs.js";
import { AgentArchived, AgentDeleting, type AgentRow, type Store, StoreConstraint, StoreLaunchMissing, type TriggerRow } from "../store/index.js";
import { isFinalRunState } from "../store/run-states.js";
import { MAX_MESSAGE, messageTooLong } from "../message-limit.js";
import { knownWorkerLimits, teamMessageContent, LEAD, PERSON_STOPPED, startRowId, TEAM_DIR, TEAM_STOPPED, TEAM_TOOL, teamMessagesMax } from "../team.js";
import { type TeamBounds, TEAM_USUAL } from "../env-switch.js";
import { runRevision } from "../default-tools.js";
import { hasWildcardTeamAgents, isLeadBody, TEAM_AGENTS_MAX, TEAM_AGENTS_WILDCARD, teamListOf } from "../team-list.js";
import { personStopOf } from "../team-person-stop.js";
import { moreThan } from "../team-rights.js";
import { loadToolSettings } from "../tool-plane.js";
import { permissionOf, type PermissionSettings } from "../tool-gate.js";
import { signInReads } from "../sign-ins-store.js";
import { endWorker, teamRows } from "../team-stop.js";
import { workerOf } from "../team-proof.js";
import { isObject, type Json } from "../validate.js";
import { centsDown, centsUp, type RunMoney } from "../host-cap.js";
import { mostOf } from "@parcha/agentrun-kernel/kernel/cap";
import { RUN_EGRESS_NONE } from "../run-egress.js";
import { readLaunchBody } from "../run-launch.js";
import { ApiError } from "../errors.js";
import { storeTurns } from "../store-turn.js";
import { serverRunWorkspace } from "../workspace/server-run-workspace.js";
import { RECORDINGS } from "../workspace/paths.js";
import { automatic } from "../workspace/automatic.js";
import { foldedName } from "../workspace/folded.js";
import { storeSecrets } from "./store-secrets.js";
import { FILE_PART, filePartAnswer, type ListedWorker, listAnswer, readAnswer } from "../team-answer.js";
import { ensureTeamWake, moneyNow, NO_START, onlyWaiting, standing, teamWake, teamWakeId, type Worker, workersOf, yetToFire } from "../team-workers.js";
import { workerWaitsLine } from "../wake-run.js";

const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const NOT_YOURS = "that is not one of your workers.";
const NOT_STARTABLE = "that is not an agent you may start: list shows those you may.";
const NO_LIST = "your agent lists no agent you may start (its definition's tool_settings.team.agents), so you start none.";
/** A start is a row its server, or its host, may still refuse. */
const NOT_UP = "it is not up yet, and may still be refused. Tell your person it has started only once list says it is working.";
/** Said by `list` to a lead whose host named no cap for it. */
const NO_CAP = "none: this run has no spend cap of its own, what its person's account holds is the bound";
const UNREAD = "not started: your own rights can't be read just now.";
/** Said of a file the run's cut withholds (file-under-cut.ts). It promises nothing: a later end of the worker
 *  counts no file written or changed since an earlier one (run-census.ts censusAfter). */
const FILE_WITHHELD = "This file can't be read here. Reading it again won't change that. Ask the worker for its branch or pull request, or for the change in words.";
/** The most of a worker's extra rights a refusal names. */
const MORE_SHOWN = 10;
const FIELDS: Readonly<Record<string, readonly string[]>> = { start: ["action", "agent_id", "name", "content", "max_cost_usd"], list: ["action"], read: ["action", "name", "path", "from", "save"], message: ["action", "name", "to", "content"], stop: ["action", "name"] };

export type TeamDeps = {
  readonly makeDisk?: import("../workspace/server-run-workspace.js").ServerRunWorkspaceOptions["makeDisk"];
  readonly store: Store;
  readonly env: NodeJS.ProcessEnv;
  readonly data: string;
  readonly sealKey: Buffer | undefined;
  /** This server's result check on what a worker wrote, as on any tool's answer: the text to give, or why none. */
  readonly moderate?: (text: string, args: Record<string, unknown>) => Promise<{ text: string; withheld?: true }>;
};
/** The claim's own run; `money`: its cap as it stands and how its spending counts, in the dollars its person reads. */
export type TeamRun = { readonly runId: string; readonly agentId: string; readonly labels?: Readonly<Record<string, string>>; readonly money: RunMoney };

const refuse = (words: string): ToolExecutionResult => forModel(`${TEAM_TOOL}: ${words}`, { isError: true });
const json = (value: unknown): ToolExecutionResult => forModel(JSON.stringify(value));
const hash = (...parts: readonly string[]): string => createHash("sha256").update(parts.join("\n")).digest("hex");
const iso = (ms: number) => new Date(ms).toISOString();
const usd = (amount: number) => `$${Number(amount.toFixed(4))}`;

type Said = { words: string; question?: string; letters: string[] };

/** What a run wrote, from its journal: its last words, the last question it asked, and its messages to its lead. */
const saidBy = async (store: Store, runId: string): Promise<Said> => saidIn(await runEntries(store, runId, BACKGROUND_CONTEXT));

/** What `record` holds of it, a CLI harness's read as pi's (piShaped). The turn after a run's end is no words of the run. */
export function saidIn(record: readonly EntryLike[]): Said {
  const results = new Map<string, boolean>();
  const letters = new Map<string, string>();
  let words = "";
  let asked: string | undefined;
  type Part = { type?: string; text?: string; id?: string; name?: string; arguments?: Record<string, unknown> };
  const entries = piShaped(record.filter((entry) => entry.kind !== KINDS.endOfRunTurn)) as unknown as { conversationId?: unknown; model?: { role?: string; content?: unknown; toolCallId?: string; isError?: boolean }[] }[];
  for (const entry of entries) {
    if (entry.conversationId !== undefined && entry.conversationId !== ROOT_CONVERSATION_ID) continue;
    for (const message of entry.model ?? []) {
      if ((message.role === "toolResult" || message.role === "tool") && message.toolCallId) results.set(message.toolCallId, message.isError !== true);
      if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
      const parts = message.content as Part[];
      const text = parts.flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n").trim();
      if (text) words = text;
      for (const { type, id, name, arguments: args } of parts) {
        if (type !== "toolCall" || !id || !name || !args) continue;
        const tool = name.split("__").at(-1);
        if (tool === "ask_person" && typeof args.question === "string") asked = args.question;
        if (tool === TEAM_TOOL && args.action === "message" && args.to === "lead" && typeof args.content === "string") letters.set(id, args.content);
      }
    }
  }
  return { words, ...(asked === undefined ? {} : { question: asked }), letters: [...letters].flatMap(([id, text]) => (results.get(id) ? [text] : [])) };
}

/** Run `runId`'s cut: its own secrets and this server's, as every read of that run is cut of. */
async function heldOf(deps: TeamDeps, runId: string): Promise<RunCut> {
  const secrets = await storeSecrets(deps.store, deps.sealKey, deps.data);
  return runCutValues({ serverSecrets: () => secrets, sealKey: deps.sealKey, ...(deps.sealKey ? { signIns: signInReads(deps.store, deps.sealKey) } : {}) }, deps.store, runId);
}

/** What cuts words and names of run `runId`; a file's text is cut by fileUnderCut. */
async function cutOf(deps: TeamDeps, runId: string): Promise<(text: string) => string> {
  const held = await heldOf(deps, runId);
  if (held === "unreadable") return () => "[withheld: this server can't read what has to be cut from it]";
  return (text) => cutFileText(text, held.values);
}

/** Why the messages `rows` that came to nothing did, each once: one that is tried again has not. */
async function notDelivered(store: Store, rows: readonly TriggerRow[]): Promise<string[]> {
  const why = new Set<string>();
  for (const row of rows) for (const { status, error, reason } of await store.triggers.firings(row.id)) if (row.disabled === null && (status === "failed" || status === "skipped" || status === "missed") && reason !== WAKE_UNDELIVERED) why.add(error?.message ?? reason ?? status);
  return [...why];
}

const spent = async (store: Store, runId: string): Promise<number | undefined> => (await readRun(store, runId, BACKGROUND_CONTEXT))?.costUsd;

/** What run `runId` spent, counted as `lead`'s is or by its own rate, whichever is more: its host's figures in whole cents,
 *  never less than was spent. */
async function counted(store: Store, runId: string, lead: RunMoney, own?: RunMoney): Promise<number | undefined> {
  const cost = await spent(store, runId);
  if (cost === undefined || cost === null) return undefined;
  const money = own ?? (await moneyNow(store, runId));
  const usd = cost * Math.max(lead.rate, money.rate);
  return lead.host || money.host ? centsUp(usd) : usd;
}

/** Whether the newest firing of start row `row` says no run came of it. */
async function refusedStart(store: Store, row: TriggerRow): Promise<boolean> {
  if (yetToFire(row)) return false;
  const newest = (await store.triggers.firings(row.id)).sort((a, b) => b.nominalAt - a.nominalAt)[0];
  return newest !== undefined && (newest.status === "failed" || newest.status === "skipped" || newest.status === "missed");
}

/** The starts that count: one a name, and each try of a name that was refused. */
async function startsUsed(store: Store, workers: ReadonlyMap<string, Worker>): Promise<number> {
  let used = 0;
  for (const { row } of workers.values()) used += row ? Math.max(1, (await store.triggers.firings(row.id)).length + (yetToFire(row) ? 1 : 0)) : 1;
  return used;
}

/** What the lead's own cap leaves for a worker to spend, and the books that say why. An open worker counts the most it was
 *  given, a raise of its own included, or what it spent where its last request passed that. */
async function leftOf(store: Store, lead: string, money: RunMoney & { readonly most: number }, workers: ReadonlyMap<string, Worker>, now: number): Promise<{ left: number; books: string }> {
  const { most, host } = money;
  const own = (await counted(store, lead, money, money)) ?? 0;
  let open = 0;
  let ended = 0;
  for (const worker of workers.values()) {
    const limit = (worker.row?.target as { max_cost_usd?: number } | undefined)?.max_cost_usd ?? 0;
    if ((await standing(store, worker, now)).open) open += worker.run ? Math.max(limit, mostOf(await moneyNow(store, worker.run.id)) ?? 0, (await counted(store, worker.run.id, money)) ?? 0) : limit;
    else if (worker.run) ended += (await counted(store, worker.run.id, money)) ?? limit;
  }
  const rest = Math.max(0, most - own - open - ended);
  const left = host ? centsDown(rest) : rest;
  if (host) return { left, books: `your cap is ${usd(most)}, you are counted as at most ${usd(own)} spent, open workers may spend ${usd(open)} and ended ones are counted as at most ${usd(ended)}: ${usd(left)} is left` };
  return { left, books: `your cap is ${usd(most)}, you have spent ${usd(own)}, open workers may spend ${usd(open)} and ended ones spent ${usd(ended)}: ${usd(left)} is left` };
}

/** Why a start that asks `cap` doesn't fit in what the lead's cap leaves, or undefined when it does. */
async function overCap(store: Store, lead: string, most: RunMoney & { readonly most: number }, cap: number | undefined, workers: ReadonlyMap<string, Worker>, now: number): Promise<string | undefined> {
  const { left, books } = await leftOf(store, lead, most, workers, now);
  if (cap === undefined) return `not started: give max_cost_usd, since you have a cap: ${books}.`;
  return cap > left + 1e-9 ? `not started: ${books}, and this start asks ${usd(cap)}.` : undefined;
}

async function openCount(store: Store, workers: ReadonlyMap<string, Worker>, now: number): Promise<number> {
  let open = 0;
  for (const worker of workers.values()) if ((await standing(store, worker, now)).open) open++;
  return open;
}

/** The numbers of the team run `lead` leads, as its launch holds them; a purged run's launch is gone. */
async function boundsOf(store: Store, lead: string): Promise<TeamBounds> {
  const launch = await store.runs.launch(lead).catch((error: unknown) => (error instanceof StoreLaunchMissing ? undefined : Promise.reject(error)));
  return readLaunchBody(launch?.body)?.teamBounds ?? TEAM_USUAL;
}

const workersOpen = (n: number): string => `${n} ${n === 1 ? "worker is" : "workers are"} open, the most at once`;

const capped = (money: RunMoney): money is RunMoney & { readonly most: number } => money.most !== undefined;

/** Why a message may not reach `worker`, or undefined. One that isn't open is opened by it, under its whole old cap: that
 *  is held to the most open at once and to what the lead's cap leaves, as a start is. `lead`: the sender's, where it is a
 *  worker, which is told none of the lead's books. */
async function mayNotOpen(store: Store, sender: TeamRun, lead: string | undefined, worker: Worker, workers: ReadonlyMap<string, Worker>, { open }: TeamBounds, now: number): Promise<string | undefined> {
  if (!worker.run || (await standing(store, worker, now)).open) return undefined;
  const not = `not sent: ${worker.name} has ended, and a message opens it again`;
  if ((await openCount(store, workers, now)) >= open) return `${not}: ${workersOpen(open)}.`;
  const leadId = lead ?? sender.runId;
  const money = lead === undefined ? sender.money : await moneyNow(store, leadId);
  if (!capped(money)) return undefined;
  const { left, books } = await leftOf(store, leadId, money, workers, now);
  const theirs = await moneyNow(store, worker.run.id);
  const most = mostOf(theirs);
  const rest = most === undefined ? undefined : Math.max(0, most - ((await counted(store, worker.run.id, theirs, theirs)) ?? 0));
  if (rest !== undefined && rest <= left + 1e-9) return undefined;
  if (lead !== undefined) return `${not}: the lead's cap does not leave room for it.`;
  return `${not}, to spend ${rest === undefined ? "without a cap" : `up to ${usd(rest)} more`}: ${books}.`;
}

/** Whether a person asked run `runId` to stop: not yet taken by its turn, or asked since `since`. */
const stopping = async (store: Store, runId: string, since: number): Promise<boolean> => (await store.commands(runId, 0)).some((row) => (row.kind === "stop" || row.kind === "cancel") && row.refused === null && (row.takenAt === null || row.createdAt >= since));

/** A row due now, made once by its id. */
async function dueNow(store: Store, id: string, agentId: string, name: string, target: Json, now: number): Promise<void> {
  const at = Math.ceil(now / 1000) * 1000;
  try {
    await store.triggers.create({ id, agentId, name: `${name} ${id.slice(4, 16)}`, enabled: true, source: { kind: "schedule", at: iso(at) }, target: target as never, nextAt: at, catchupWindowS: 3600 });
  } catch (error) {
    if (!(error instanceof StoreConstraint && (await store.triggers.get(id)))) throw error;
  }
}

/** The revision run `runId` is on with its start's own settings, and the agents it lists: the list is never the call's, a
 *  label's or the environment's. Undefined when it can't be read. */
async function leadOf(store: Store, runId: string) {
  const claimed = await store.runs.get(runId);
  const revision = claimed && (await store.agents.revision(claimed.revisionId));
  const stored = (await store.runs.launch(runId))?.body;
  const launch = readLaunchBody(stored);
  if (!revision || !launch) return undefined;
  const mine = runRevision(revision, launch);
  const body = mine.body as { tools?: string[]; toolSettings?: unknown };
  return { mine, launch, stored, startable: body.tools?.includes(TEAM_TOOL) ? teamListOf(body.toolSettings) : [] };
}

/** Agent `agentId`, where it is there for a lead of `workspace` to start. */
async function startableAgent(store: Store, agentId: string, workspace: string | null | undefined): Promise<AgentRow | undefined> {
  const agent = await store.agents.get(agentId);
  return agent && !agent.archivedAt && (await store.agents.workspace(agentId)) === workspace ? agent : undefined;
}

/** The MCP servers of `revision` whose calls carry this server's GitHub App: one the store no longer holds counts too. */
async function githubServersOf(store: Store, { body, mcpPin }: { readonly body: unknown; readonly mcpPin?: unknown }): Promise<string[]> {
  const named = ((body as { tools?: string[] }).tools ?? []).flatMap((tool) => /^mcp:([^/]+)\//.exec(tool)?.[1] ?? []);
  const found: string[] = [];
  for (const server of new Set([...named, ...Object.keys(mcpPin ?? {})])) if (((await store.mcp.server(server))?.auth ?? "github_app") === "github_app") found.push(server);
  return found;
}

async function start(deps: TeamDeps, run: TeamRun, args: Record<string, unknown>, now: number): Promise<ToolExecutionResult> {
  const { store } = deps;
  const { agent_id: agentId, name, content, max_cost_usd: cap } = args;
  if (typeof name !== "string" || !NAME.test(name) || /^(your )?lead$/i.test(name.trim())) return refuse('name is yours for the worker: 1 to 64 letters, digits, spaces and . _ -, and not "lead" or "your lead".');
  if (typeof content !== "string" || !content.trim()) return refuse("content is the task, in words.");
  if (cap != null && !(typeof cap === "number" && Number.isFinite(cap) && cap > 0)) return refuse("max_cost_usd is a number above 0.");
  const workers = await workersOf(store, run.runId);
  const known = workers.get(name);
  // A start refused before it had a run frees its name. A person's removal and a stop don't.
  const freed = known !== undefined && !known.run && known.row?.disabled === null && (await refusedStart(store, known.row));
  if (known && !freed) return json({ run_id: known.run?.id ?? "starting", name, note: `already started: ${name} is a worker of yours, and this call started nothing.` });
  const own = await leadOf(store, run.runId);
  if (!own) return refuse(UNREAD);
  const { mine, launch, startable } = own;
  if (!startable.length) return refuse(NO_LIST);
  // A replay or an audit of a lead compares answers: it starts nothing.
  if (launch.replay || launch.audit) return refuse("a run that replays or audits another starts no workers.");
  // Only a launch hook can supply the worker's browser send limits. The server checks them again at the start.
  if (launch.toolQuotas?.length || !knownWorkerLimits(own.stored) ||
      (launch.browserSends && (!(await hooked(store.settings)) || !(await store.runs.fetchScope(run.runId))))) {
    return refuse("your run holds limits a worker would not, so it starts none.");
  }
  // Nor would a worker's computer be held to no network (run-egress.ts): its start is the server's, with no egress.
  if (launch.egress === RUN_EGRESS_NONE) return refuse("your run's computer has no network and a worker's would, so it starts none.");
  // Only its person's next message opens such a run again (store.runs.reopen), so no worker's news would reach it.
  if (launch.features?.turn_budget_v1) return refuse("your run has a budget for each turn, so nothing can wake it when a worker ends: it starts none.");
  // A run that is denied the wake tool never wakes, by the server's wake neither.
  const { settings } = await loadToolSettings(store);
  if (permissionOf("wake", settings, (mine.body as { toolSettings?: PermissionSettings }).toolSettings) === "deny") return refuse("your run may not wake again, so it would not hear when a worker ends: it starts none.");
  // Nor does one with a model key of its own, where no host can bring that key with the wake.
  if (needsOwnKey((await store.runs.launch(run.runId))?.body, await store.commands(run.runId, 0)) && !(await hooked(store.settings))) return refuse("your run has a model key of its own, and nothing here brings it again when a worker ends: it starts none.");
  // The list's agents (or any non-self, non-lead agent in the same workspace when "*" is listed):
  // in the same words whether the agent is there or not.
  const explicit = typeof agentId === "string" && agentId !== TEAM_AGENTS_WILDCARD && startable.includes(agentId);
  const wildcard = hasWildcardTeamAgents(startable);
  if (typeof agentId !== "string" || agentId === run.agentId || (!explicit && !wildcard)) return refuse(NOT_STARTABLE);
  const agent = await startableAgent(store, agentId, await store.runs.workspace(run.runId));
  const theirs = agent?.currentRevision ? await store.agents.revision(agent.currentRevision) : undefined;
  if (!theirs) return refuse(NOT_STARTABLE);
  if (!explicit && wildcard && isLeadBody(theirs.body)) return refuse("not started: that agent leads teams of its own, and wildcard team access starts non-lead agents alone.");
  const more = moreThan({
    lead: { kind: mine.kind, body: mine.body, mcpPin: mine.mcpPin, monidPin: mine.monidPin, leftOut: launch.toolsLeftOut?.map((one) => one.tool) ?? [], launch },
    worker: { kind: theirs.kind, body: theirs.body, mcpPin: theirs.mcpPin, monidPin: theirs.monidPin, signIns: (await store.signIns.list(agentId)).map((one) => one.provider), githubServers: await githubServersOf(store, theirs) },
    settings,
  });
  if (more.length) return refuse(`not started: that agent has more rights than yours: ${more.slice(0, MORE_SHOWN).join("; ")}.`);
  const bounds = launch.teamBounds ?? TEAM_USUAL;
  if ((await startsUsed(store, workers)) >= bounds.starts) return refuse(`you have started ${bounds.starts} ${bounds.starts === 1 ? "worker" : "workers"}, the most one run may.`);
  if ((await openCount(store, workers, now)) >= bounds.open) return refuse(`${workersOpen(bounds.open)}: stop one, or wait until one ends.`);
  // The number a worker of a capped lead is held to, in the dollars the lead's cap is told in: the call's, else its agent's
  // own. That one is in this server's, but where a host makes the start: it sets its agents' caps in its own.
  const byAgent = (theirs.body as { maxCostUsd?: number }).maxCostUsd;
  const limit = (cap as number | null | undefined) ?? (capped(run.money) && byAgent !== undefined ? byAgent * ((await hooked(store.settings)) ? 1 : run.money.rate) : undefined);
  if (capped(run.money)) {
    const over = await overCap(store, run.runId, run.money, limit, workers, now);
    if (over) return refuse(over);
  }
  // The name is shown on both runs and to the whole team.
  const held = await heldOf(deps, run.runId);
  if (held === "unreadable") return refuse("not started: what has to stay out of a worker's name can't be read just now.");
  if (cutFileText(name, held.values) !== name) return refuse("not started: that name holds a value that is kept secret. Give the worker another name.");
  if (await stopping(store, run.runId, now)) return refuse("you are being stopped: nothing starts.");
  const woken = await ensureTeamWake(store, run);
  const target = { kind: "start_run", agent_id: agentId, input: { content }, ...(limit != null ? { max_cost_usd: limit } : {}), team: { lead: run.runId, name, revision_id: theirs.id, ...(launch.raises === "never" ? { raises: "never" } : {}), ...(launch.subagents?.enabled === false ? { subagents: "off" } : {}) } };
  try {
    if (freed) {
      const at = Math.ceil(now / 1000) * 1000;
      await store.triggers.update(known.row!.id, { agentId, enabled: true, source: { kind: "schedule", at: iso(at) }, target: target as never, nextAt: at });
    } else await dueNow(store, startRowId(run.runId, name), agentId, "worker", target, now);
  } catch (error) {
    if (error instanceof AgentArchived || error instanceof AgentDeleting) return refuse(NOT_STARTABLE);
    throw error;
  }
  // A stop that came while the row was written has not seen it.
  if (await stopping(store, run.runId, now)) {
    await endWorker(store, run.runId, name, now, deps.sealKey);
    return refuse("you are being stopped: nothing starts.");
  }
  return json({ run_id: "starting", name, note: `${NOT_UP}${woken ? "" : " A person turned your wake off: no news of your workers will wake you, so look with list."}` });
}

async function list(deps: TeamDeps, run: TeamRun, lead: string | undefined, args: Record<string, unknown>, now: number): Promise<ToolExecutionResult> {
  const { store } = deps;
  const workers = [...(await workersOf(store, lead ?? run.runId)).values()];
  if (lead !== undefined) {
    // A worker's half: who is there and how each stands, no words and no cost.
    const of = await store.runs.get(lead);
    const others = workers.filter((worker) => worker.run?.id !== run.runId);
    return json({ team: [{ name: "lead", state: of && isFinalRunState(of.state) ? "ended or asleep" : "working" }, ...(await Promise.all(others.map(async (worker) => ({ name: worker.name, state: (await standing(store, worker, now)).state.replace(/: did not start:.*/s, ": did not start") }))))] });
  }
  const rows = await Promise.all(workers.map(async (worker): Promise<ListedWorker> => {
    const { name, row, run: of, incoming } = worker;
    const { state } = await standing(store, worker, now);
    const agent = of?.agentId ?? row?.agentId;
    const lost = await notDelivered(store, incoming ?? []);
    if (!of) return { name, agent, state };
    const cut = await cutOf(deps, of.id);
    return { name, agent, state, run: { id: of.id, costUsd: (await counted(store, of.id, run.money)) ?? null, lost, words: cut((await saidBy(store, of.id)).words) } };
  }));
  // Who it may start: it has their ids from nowhere else.
  const workspace = await store.runs.workspace(run.runId);
  const own = await leadOf(store, run.runId);
  const startable = own?.startable ?? [];
  const agents = await resolvedStartableAgents(store, own, run, workspace, startable);
  return checked(deps, listAnswer(rows, agents.map((one) => ({ ...one, refused: refusedLast(one.id, workers, rows) })), run.money.host && !capped(run.money) ? NO_CAP : undefined), args);
}

/** Resolves the agents a lead's `list` shows under `you_may_start`: explicit lists keep their exact order and membership;
 *  a list containing "*" expands to non-self, non-lead workspace agents passing team-rights comparison (bounded at TEAM_AGENTS_MAX). */
async function resolvedStartableAgents(
  store: Store,
  own: Awaited<ReturnType<typeof leadOf>>,
  run: TeamRun,
  workspace: string | null | undefined,
  startable: readonly string[],
): Promise<AgentRow[]> {
  if (!hasWildcardTeamAgents(startable)) {
    const listed = await Promise.all(startable.map((id) => startableAgent(store, id, workspace)));
    return listed.filter((one): one is AgentRow => one !== undefined);
  }
  const explicitIds = startable.filter((id) => id !== TEAM_AGENTS_WILDCARD && id !== run.agentId);
  const explicit = (await Promise.all(explicitIds.map((id) => startableAgent(store, id, workspace)))).filter((one): one is AgentRow => one !== undefined);
  if (!own) return explicit;
  const seen = new Set(explicit.map((a) => a.id));
  const { settings } = await loadToolSettings(store);
  const all = await store.agents.list({ archived: false, ...(workspace ? { workspace } : {}) });
  const candidates: AgentRow[] = [];
  for (const agent of all) {
    if (agent.id === run.agentId || seen.has(agent.id) || agent.archivedAt !== null || agent.purgedAt !== null || !agent.currentRevision) continue;
    if (!workspace && ((await store.agents.workspace(agent.id)) ?? null) !== null) continue;
    const theirs = await store.agents.revision(agent.currentRevision);
    if (!theirs || isLeadBody(theirs.body)) continue;
    const more = moreThan({
      lead: { kind: own.mine.kind, body: own.mine.body, mcpPin: own.mine.mcpPin, monidPin: own.mine.monidPin, leftOut: own.launch.toolsLeftOut?.map((one) => one.tool) ?? [], launch: own.launch },
      worker: { kind: theirs.kind, body: theirs.body, mcpPin: theirs.mcpPin, monidPin: theirs.monidPin, signIns: (await store.signIns.list(agent.id)).map((one) => one.provider), githubServers: await githubServersOf(store, theirs) },
      settings,
    });
    if (more.length === 0) candidates.push(agent);
  }
  candidates.sort((a, b) => (a.id === "specialist" ? -1 : b.id === "specialist" ? 1 : a.id.localeCompare(b.id)));
  return [...explicit, ...candidates].slice(0, TEAM_AGENTS_MAX);
}

/** Why the newest start of agent `agentId` came to nothing, where it did: the lead then picks another agent, or mends it. */
function refusedLast(agentId: string, workers: readonly Worker[], rows: readonly ListedWorker[]): string | undefined {
  let newest: { readonly at: number; readonly state: string } | undefined;
  for (const [n, { row }] of workers.entries()) if (row?.agentId === agentId && row.updatedAt >= (newest?.at ?? 0)) newest = { at: row.updatedAt, state: rows[n]!.state };
  return newest?.state.startsWith(NO_START) ? newest.state.slice(NO_START.length) : undefined;
}

async function checked(deps: TeamDeps, text: string, args: Record<string, unknown>): Promise<ToolExecutionResult> {
  const said = deps.moderate ? await deps.moderate(text, args) : { text };
  return forModel(said.text, said.withheld ? { isError: true } : {});
}

/** Why a file is not saved at `to`, or undefined when it may be. */
function savePathWrong(to: string): string | undefined {
  if (automatic(to) || to.split("/").some((part) => foldedName(part) === "agent.md")) return "a harness may read that name as instructions";
  try {
    checkPlainSegments(to);
    checkedPath(to, "not a place for a worker's file");
    checkPathLength(to);
    checkWriteDepth(to);
  } catch (error) {
    return (error as Error).message;
  }
  return undefined;
}

async function read(deps: TeamDeps, worker: Worker, args: Record<string, unknown>, now: number): Promise<ToolExecutionResult> {
  const { store, data, sealKey, env } = deps;
  const run = worker.run;
  if (!run) return refuse("it has not started yet.");
  const workspace = await serverRunWorkspace(store, run.id, { data, sealKey, env, ...(deps.makeDisk ? { makeDisk: deps.makeDisk } : {}) });
  const status = workspace?.lastPack ? { files_note: PACK_VIEW } : {};
  const shownFiles = (answer: string) => workspace?.lastPack ? JSON.stringify({ ...JSON.parse(answer), ...status }) : answer;
  const { path, from = 0, save } = args;
  if (save != null && (typeof save !== "boolean" || path == null)) return refuse("save is true, with path: the file is copied into your own folder.");
  if (path == null) {
    // Read before its words: a worker said to have ended has its last ones here.
    const { state } = await standing(store, worker, now);
    const cut = await cutOf(deps, run.id);
    const { words, question: asked, letters } = await saidBy(store, run.id);
    // The question it waits on now, never one its person has answered.
    const question = (await momentOverStore(store, run.id))?.awaitingAnswer ? asked : undefined;
    const files = workspace ? (await listFiles(workspace, FILE_LIST_CAP, { owned: (name) => name === RECORDINGS })).files.map((file) => cut(file.path)).sort() : [];
    return checked(deps, shownFiles(readAnswer({ name: worker.name, runId: run.id, state, words: cut(words), ...(question === undefined ? {} : { question: cut(question) }), letters: letters.map(cut), files })), args);
  }
  if (typeof path !== "string" || typeof from !== "number" || !Number.isSafeInteger(from) || from < 0) return refuse("path is one of its files, and from a place in it, 0 or more.");
  let rel: string;
  try {
    rel = checkedPath(path, "the worker's own, not a file it wrote");
  } catch {
    return refuse("path is one of its files, as read lists them.");
  }
  // The server chooses the place a saved file takes, by the worker's name and the file's own path.
  const to = `${TEAM_DIR}/${worker.name}/${rel}`;
  const wrong = save ? savePathWrong(to) : undefined;
  if (wrong !== undefined) return refuse(`not saved: ${wrong}.`);
  const entry = workspace && (await fileEntry(workspace, rel));
  if (!workspace || !entry) return refuse("it has no such file.");
  if (entry.unreadable || !cutsAsText(typeOf(rel)) || entry.size > RUN_FILE_CUT_MAX) return refuse(`only a text file of at most ${RUN_FILE_CUT_MAX} bytes can be read here.`);
  const bytes = entry.size === 0 ? new Uint8Array(0) : await workspace.read(rel, { offset: 0, length: entry.size });
  const shown = await fileUnderCut(store, run.id, { rel, bytes }, sealKey, () => heldOf(deps, run.id), cutFileText);
  if ("notText" in shown) return refuse("that file is not text.");
  if ("withheld" in shown) return refuse(FILE_WITHHELD);
  const { text } = shown;
  if (save) {
    // The whole of it passes the check before any of it lies in the lead's folder, where no read of it is checked again.
    for (let at = 0; at < text.length; at += FILE_PART) {
      const part = text.slice(at, at + FILE_PART);
      const said = deps.moderate ? await deps.moderate(part, args) : { text: part };
      if (said.withheld || said.text !== part) return refuse("not saved: this server's result check did not pass the whole file.");
    }
    // The run's process writes it, as it writes any file of its folder (team-tool.ts). The text goes in a block of its
    // own: what is cut from it on the way there must not break the words around it.
    return forModelBlocks([{ type: "text", text: JSON.stringify({ name: worker.name, path: rel, save_to: to, ...status, chars: text.length, ...(shown.cut ? { cut: true } : {}) }) }, { type: "text", text }]);
  }
  return checked(deps, shownFiles(filePartAnswer({ name: worker.name, path: rel, from, text })), args);
}

/** How many messages the team `lead` leads has sent: each is a row, one to the lead too (noteLetter). */
const sentIn = async (store: Store, lead: string): Promise<number> => (await teamRows(store, lead)).filter((row) => (row.target as { kind: string }).kind === "message_run").length;

/** The message of call `callId` of worker `me` (run `runId`) to its lead, kept as a row that never fires and holds no
 *  words: the lead reads those in the worker's own record. What counts it is written in the turn that read the count.
 *  False where the lead's agent takes no row any more: it is archived, or being deleted. */
async function noteLetter(store: Store, me: { readonly lead: string; readonly name: string }, runId: string, callId: string, now: number): Promise<boolean> {
  const id = `trg_${hash("team message", me.lead, runId, LEAD, callId).slice(0, 24)}`;
  const of = await store.runs.get(me.lead);
  if (!of) return false;
  try {
    await store.triggers.create({ id, agentId: of.agentId, name: `message ${id.slice(4, 16)}`, enabled: false, source: { kind: "schedule", at: iso(now) }, target: { kind: "message_run", run_id: me.lead, input: { content: "" }, team: { lead: me.lead, name: LEAD, from: me.name } } as never, nextAt: null, catchupWindowS: 3600 });
  } catch (error) {
    if (error instanceof AgentArchived || error instanceof AgentDeleting) return false;
    if (!(error instanceof StoreConstraint && (await store.triggers.get(id)))) throw error;
  }
  return true;
}

/** The line a lead's wake is told of a message from run `runId`: it reads the words itself. */
async function tellLead(store: Store, lead: string, runId: string, callId: string, now: number): Promise<boolean> {
  const wake = await teamWake(store, lead);
  if (!wake) return false;
  const key = `fir_${hash("wrote", wake.id, runId, callId).slice(0, 32)}`;
  const made = await store.triggers.record(wake.id, [{ key, by: "run", nominalAt: Math.floor(now / 1000) * 1000, status: "due", payload: `Run ${runId} wrote to you.` }]);
  if (made?.created[0]) await store.triggers.settle(wake.id, key, { retryAt: now + LEAD_SETTLE_MS });
  return true;
}

/** `content` to run `to` of the team `lead` leads, from `from` (LEAD or a worker's name): delivered as a trigger's
 *  message, at its next step or as it wakes. The row keeps the words as written; whoever delivers them marks them as
 *  another agent's (triggers.ts inputOf, or the launch hook's host). */
async function send(deps: TeamDeps, lead: string, sender: TeamRun, to: Worker, from: string, content: string, callId: string, now: number): Promise<ToolExecutionResult> {
  const run = to.run;
  if (!run) return refuse("it has not started yet: send it once list shows it working.");
  const id = `trg_${hash("team message", lead, sender.runId, to.name, callId).slice(0, 24)}`;
  // Only the lead can resume news after a failed delivery. A person's stop stands even if it lands during this send.
  const wake = await deps.store.triggers.get(teamWakeId(lead));
  if (!wake || offReason(wake.disabled) === AUTO_PAUSED) {
    if (sender.runId === lead) await ensureTeamWake(deps.store, sender);
  } else if (!wake.enabled && wakeOf(wake.target)) {
    const retry = sender.runId === lead && offReason(wake.disabled) === WAKE_RESTS && !endedByPerson(wake);
    if (wake.disabled === null || retry) await deps.store.triggers.update(wake.id, { enabled: true, disabled: null }, undefined, { ifDisabled: wake.disabled });
  }
  await dueNow(deps.store, id, run.agentId, "message", { kind: "message_run", run_id: run.id, input: { content }, team: { lead, name: to.name, from } }, now);
  return json({ sent: to.name });
}

/** A message of `run`, a team's lead or its worker `me`, to one of the same team. */
async function message(deps: TeamDeps, run: TeamRun, me: { readonly lead: string; readonly name: string } | undefined, args: Record<string, unknown>, call: string, now: number): Promise<ToolExecutionResult> {
  const { store } = deps;
  const { content } = args;
  const lead = me?.lead ?? run.runId;
  const to = (me ? args.to : args.name) ?? args.name;
  if (typeof content !== "string" || !content.trim()) return refuse("content is what you tell it.");
  const workers = await workersOf(store, lead);
  const bounds = await boundsOf(store, lead);
  const most = teamMessagesMax(bounds);
  if ((await sentIn(store, lead)) >= most) return refuse(`this team has sent ${most} messages, the most one may.`);
  if (me && to === LEAD) {
    if (!(await noteLetter(store, me, run.runId, call, now))) return refuse("your lead takes no message: its agent is archived. Finish your task without it.");
    return json({ sent: LEAD, lead_is_woken: await tellLead(store, lead, run.runId, call, now) });
  }
  const worker = typeof to === "string" ? workers.get(to) : undefined;
  if (!worker || worker.run?.id === run.runId) return refuse(NOT_YOURS);
  if (offReason(worker.row?.disabled) === TEAM_STOPPED) return refuse("that worker was stopped: start another one for what is left.");
  const stands = worker.run && (await personStopOf(store, worker.run.id))?.stands;
  if (stands) return refuse(stands.cancelled ? `${worker.name} was cancelled by its person: it takes no more messages.` : PERSON_STOPPED);
  const shut = await mayNotOpen(store, run, me?.lead, worker, workers, bounds, now);
  if (shut) return refuse(shut);
  return send(deps, lead, run, worker, me ? me.name : LEAD, content, call, now);
}

/** `work` with no other start or message of the team run `lead` leads written meanwhile, by the lead or by a worker on
 *  another runner: how many are open and what the cap leaves is read, then the row written. A stop never waits for it. */
async function inTurn(store: Store, lead: string, work: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult> {
  try {
    return await storeTurns(store, { keyOf: (name) => `team.turn.${name}`, what: "the team of" })(lead, work);
  } catch (error) {
    if (error instanceof ApiError && error.code === "unavailable") return refuse("another start or message of this team is being written: send this again in a moment.");
    throw error;
  }
}

/** One call of the team tool by `run`, answered in the model's words; `now` in ms. */
export async function teamCall(deps: TeamDeps, run: TeamRun, args: Record<string, unknown>, callId: string | undefined, now: number): Promise<ToolExecutionResult> {
  const { store } = deps;
  if (!isObject(args)) return refuse("give an action.");
  const { action } = args;
  if (typeof action !== "string" || !Object.hasOwn(FIELDS, action)) return refuse('action is "start", "list", "read", "message" or "stop".');
  const odd = Object.keys(args).find((field) => args[field] !== undefined && args[field] !== null && !FIELDS[action]!.includes(field));
  if (odd !== undefined) return refuse(`${JSON.stringify(odd.slice(0, 40))} does not go with ${action}.`);
  // Which half: a worker never starts, reads or stops.
  const me = await workerOf(store, run.runId, run.labels);
  const lead = me?.lead;
  if (me && action !== "list" && action !== "message") return refuse("another run started you: you may only list and message.");
  // Only messages to workers go through message delivery. Check before taking the store turn.
  if (action === "message" && !(me && (args.to ?? args.name) === LEAD) && typeof args.content === "string") {
    const delivered = teamMessageContent(me?.name ?? LEAD, args.content);
    if (messageTooLong(delivered)) {
      return refuse(`This would send ${delivered.length} characters (${args.content.length} in content plus the sender lines). The limit is ${MAX_MESSAGE}. Send a shorter text or split it into two messages.`);
    }
  }
  if (action === "list") return list(deps, run, lead, args, now);
  if (action === "start") return inTurn(store, run.runId, () => start(deps, run, args, now));
  if (action === "message") return inTurn(store, lead ?? run.runId, () => message(deps, run, me, args, callId ?? String(now), now));
  const worker = typeof args.name === "string" ? (await workersOf(store, run.runId)).get(args.name) : undefined;
  if (!worker) return refuse(NOT_YOURS);
  if (action === "read") return read(deps, worker, args, now);
  await endWorker(store, run.runId, worker.name, now, deps.sealKey);
  // Its end wakes nobody, so what is left of the team is said here.
  const waiting = await onlyWaiting(store, run.runId, now, worker.name).catch(() => []);
  return json({ stopped: worker.name, ...(waiting.length ? { waiting: waiting.map(({ name, kind }) => workerWaitsLine(name, kind)) } : {}) });
}
