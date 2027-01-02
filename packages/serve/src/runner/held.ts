// What a run's own process (run-child.ts) asks its runner for, in place of the seal key it never holds. The runner opens
// each for the one claim the process runs (run-child-host.ts heldFor), from its own reads of that claim's run, agent and
// revision: an argument from the run's process names nothing the runner then trusts (a run id, an agent, a path), and
// what comes back is the claim's own (its model's tier keys, its MCP tools, its GitHub token, its sign-in).
//
// It is set once per process, at the run's start, and read by the few functions that would open a sealed value: with no
// seal key (a run's process) they ask it; with one (a runner, a test's in-process runner) they never do.
import type { Web } from "@parcha/agentrun-web";
import type { KeepNote } from "../workspace/keep-computer.js";
import { KEEP_ENV } from "../env-switch.js";
import type { HeldStateSeed } from "@parcha/agentrun-harness-codex";
import type { PlanReader } from "../chatgpt-plan.js";
import type { Tier } from "../model.js";
import type { RunSignIn } from "../sign-ins-store.js";
import type { PlaneBrowsers } from "./plane-browser.js";
import type { ViewerPublication, ViewerReceipt } from "../browser-live.js";
import type { ComputerHoldChange } from "./computer-journal.js";
import type { ApprovalPrice, ToolEffect } from "../tool-gate.js";
import type { ServerKind } from "../email/names.js";
import type { EmailMode, HostVerdict, ModelLoginAnswer } from "../learning-judge.js";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import type { UploadedFile } from "../uploads.js";
import type { Answered } from "./message-files.js";
import type { Workspace } from "../workspace/workspace.js";
import type { Pieces } from "../workspace/pieced.js";
import type { LiveAsk } from "../live-place.js";
import type { GithubAppAccessAt } from "./github-app.js";
import type { OperatorToken } from "./operator-github.js";
import type { HarnessInstallEntry, HarnessPins } from "../harness-install.js";
import type { HarnessLook } from "./harness-look.js";
import type { AlsoRow } from "../store/store.js";
import type { RunModelKey } from "../store/seal.js";
import type { EndOfRunKept, EndOfRunTurn } from "./loop-contract.js";
import type { LearnedFirst } from "./learned-first.js";
import type { ProjectCheckpoint } from "../source-sync/checkpoints.js";
import type { PaidBooking } from "../paid-calls.js";
import type { BrowserHoldWriter } from "../browser-hold.js";
import type { BrowserWaitWriter } from "../browser-wait-ended.js";
import type { Refusal } from "@parcha/agentrun-kernel";
import type { AttachCaller } from "../run-caller.js";
import type { HeldQuestion, StoppedAnswer } from "./codex-run-front.js";

/** One MCP tool of the claim, its call made by the runner (mcp-run.ts mcpForClaim), with what the gate reads of it. */
export interface HeldMcpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly catalog: string;
  readonly arguments?: readonly string[];
  readonly price?: ApprovalPrice;
  readonly effect?: ToolEffect;
  /** ClaimMcp.annotationsOf: the tool's annotations as the run's pin holds them. */
  readonly annotations?: Readonly<Record<string, unknown>>;
  /** `whole`: McpCallContext's; `unanswered`: McpToolAnswer's (mcp-run.ts). */
  call(args: unknown, context: { readonly signal?: AbortSignal; readonly callId?: string; readonly whole?: true }): Promise<{ text: string; isError?: true; unanswered?: true }>;
}

/** The most characters of one monid answer's JSON text one channel message carries (held.monidCall): at most 8 MiB as
 *  the channel writes it, well inside its frame limit (run-channel.ts MAX_FRAME). */
export const MONID_PART_CHARS = 4 * 1024 * 1024;

/** A monid answer as the runner hands it to the run's process (held.monidCall). */
export type HeldMonidAnswer = { readonly json: string } | { readonly parts: number; part(index: number): Promise<string> };

/** The claim's MCP as the runner holds it: its tools, and its credentials' refresh and release. */
export interface HeldMcp {
  recoverCuts?(steps: readonly string[]): Promise<void>;
  readonly admissionVersion?: 1;
  readonly tools: readonly HeldMcpTool[];
  /** The servers left out of `tools` for want of the run's credential (mcp-run.ts ClaimMcp.unconnected). */
  readonly unconnected?: readonly string[];
  /** ClaimMcp.fresh: the servers still handed no credential. */
  fresh(): Promise<readonly string[]>;
  /** ClaimMcp.settleOpen: each paid step a call left open settled at its hold. */
  settleOpen?(): Promise<void>;
  release(): Promise<void>;
}

/** What the run's process gives mcpForClaim on the runner: its grants and harness are its revision's, which the runner
 *  reads itself. */
export interface HeldMcpAsk {
  /** The run's journal commit, for a call's record on the run's root (mcp-gateway.ts commit): an entry appended. */
  readonly appendRoot: (entry: unknown) => Promise<void>;
}

/** What the run's process gives the runner's computerForClaim (workspace/computer-for-claim.ts): its callbacks, and the
 *  kind its journal says an earlier claim's deny turned off (ComputerForClaimDeps.turnedOff), read there as hadComputer
 *  is. The run, its epoch, its folder, its mode and its revision are the runner's own reads of the claim. */
export interface HeldComputerAsk {
  readonly hadComputer: () => Promise<boolean>;
  /** The run's one ledger, which lives in the run's process (ComputeLedger less `judges`, whose answer can't cross the
   *  channel at once: `judged` says when it turns true): the runner's meter of the claim's computers books their time on
   *  it, as computerForClaim's in-process caller hands it (ComputerForClaimDeps.compute). Absent: a run with no ledger,
   *  whose computers' time is on the usage read alone. */
  readonly compute?: { readonly paid: PaidBooking; readonly pause?: (refusal: Refusal) => Promise<void>; readonly judged: () => Promise<void> };
  /** Stops the run for good in its words (ComputerForClaimDeps.stopRun): a lost sandbox past its bound ends the run from
   *  any caller, one outside a tool call too. */
  readonly stopRun?: (words: string) => Promise<void>;
  readonly turnedOff?: string;
  readonly signal?: AbortSignal;
  readonly say?: (words: string) => void;
  readonly onImageWait?: (making: boolean, image: string) => void;
  readonly onStarting?: (said: string) => void;
  readonly onConnected?: (said: string) => void;
  readonly onSandbox?: import("../sandbox-policy.js").SandboxReport;
  readonly onComputerNote?: (words: string) => void;
  /** The claim made the run's own computer, of this kind (ComputerForClaimDeps.onMade): the run's journal records it. */
  readonly onMade?: (kind: string) => Promise<void>;
  /** ComputerForClaimDeps.onRefused and refusedLast: the run's journal records a refused start, and says of one before. */
  readonly onRefused?: (words: string, reason: import("../computer-capacity.js").PassingRefusal, calls: readonly string[]) => Promise<void>;
  readonly refusedLast?: () => Promise<boolean>;
  /** The claim's sandbox was found lost (ComputerForClaimDeps.onSandboxLost): its background commands end with it. */
  readonly onSandboxLost?: () => void;
  /** The run's sandbox starts at the claim, not at its first call (ComputerForClaimDeps.startNow). */
  readonly startNow?: true;
}

export interface HeldProjectCheckpoint {
  readonly checkpoint: ProjectCheckpoint;
  readonly backgroundEnded: number;
}

export interface Held {
  /** The host captures this claim's placed project once after draining its exported capabilities, returning the
   * checkpoint alongside how many background commands its own tools ended while settling and cleaning up. No
   * child-selected identifiers, paths, callbacks, workspace or secret values cross this boundary. */
  projectCheckpoint(signal?: AbortSignal): Promise<HeldProjectCheckpoint>;
  /** The ChatGPT sign-in's reader (chatgpt-plan.ts planReaderOf), for a run whose models reach the plan; else none. */
  plan(): Promise<PlanReader | undefined>;
  /** Claude Code's login on this machine, for a claim of a run that goes on it (claude-login.ts loginForRun, the
   *  claim's own harness and place, and no model key of its own): its access token alone, read by the runner at each ask
   *  and renewed by it when near its end (claude-login-token.ts LoginTokens), which throws in words where there is none
   *  to hand; `refused(sent)` tells the runner Anthropic refused `sent` (the CLI's 401), so the next ask renews it. Else
   *  none, and the claim does not go on the login: the one answer to that, since the process can read neither the
   *  setting's machine id nor the login's folder. A claim that read the login on has the runner read the setting again
   *  here, at the start, and is refused in fixed words (claude-login-token.ts LOGIN_CHANGED_SINCE_CLAIM, no folder in
   *  them) when that read names none or another folder, never left to a model key. A claim on a login other than
   *  AgentRun's own folder is refused at the claim (run-child-host.ts staysInRunner, LOGIN_MACHINE_NEEDS_SERVER_USER),
   *  before this is asked. */
  claudeLogin(): Promise<{ token(): Promise<string>; refused(sent: string): Promise<void> } | undefined>;
  /** A run on a model login its host supplies (model-access.ts): one ask of the host for the login, with the X25519
   *  public key the process made for the claim (`workerPublicKey`, base64url) and, after a token the provider refused,
   *  that token's fingerprint alone (`refusedFingerprint`). The runner names the run, its epoch and turn, and its
   *  connection and generation from its own reads of the claim, and answers the host's envelope as the host sealed it
   *  (only the process's private key opens it) with the ask's event id, or a typed refusal (learning-judge.ts
   *  modelLoginOf). Never a token. */
  modelLogin(ask: { readonly workerPublicKey: string; readonly refusedFingerprint?: string }): Promise<ModelLoginAnswer>;
  /** Whether a browser sign-in handed to the run reads back here (sign-ins-store.ts handedSignInReadsBack). */
  signInReadsBack(): Promise<boolean>;
  /** The run's browser sign-in for vendor `resolution` (sign-ins-store.ts runSignIn). */
  runSignIn(resolution: string): Promise<RunSignIn | undefined>;
  /** The plane's browser for the claim (plane-browser.ts PlaneBrowsers): which vendors' keys the runner holds for it, and
   *  each vendor's browser the runner opens on them. The run's process is handed no vendor key (run-secrets.ts
   *  SERVER_ONLY); a session's CDP URL, bytes and usage are what it gets, through the runner's calls. */
  planeBrowsers(): Promise<PlaneBrowsers>;
  /** The run's kept sign-in marked verified at `at` (sign-ins-store.ts verifyRunSignIn). */
  verifySignIn(kept: RunSignIn, at: number): Promise<boolean>;
  /** The claim's MCP (mcp-run.ts mcpForClaim); none when its revision grants no MCP tool. */
  mcp(ask: HeldMcpAsk): Promise<HeldMcp | undefined>;
  webSearch(args: Record<string, unknown>, signal?: AbortSignal): ReturnType<Web["search"]>;
  webFetch(args: Record<string, unknown>, signal?: AbortSignal, workflow?: boolean): ReturnType<Web["fetch"]>;
  recoverDirectCuts(steps: readonly string[]): Promise<void>;
  /** One call of the claim's monid endpoint `name` (its catalog name, `monid:<provider>/<endpoint>`) with `input`, made by
   *  the runner on the monid key it holds (monid-run.ts monidCaller), which no run's process is handed: a paid step on the
   *  run's one ledger, which the call carries. Only an endpoint of the pin the runner reads from the claim's revision is
   *  sent; any other name is refused unsent. monid's answer as JSON text, cut by the runner's redactor: whole (`json`), or
   *  for one longer than MONID_PART_CHARS in `parts` pieces read in order with `part(index)`, so an answer of any size
   *  crosses the channel's frame limit and reaches the run's files. */
  monidCall(name: string, input: unknown, context: { readonly signal?: AbortSignal; readonly callId?: string }): Promise<HeldMonidAnswer>;
  /** The GitHub App's access for the run's pull-request checkout (pr-checkout.ts): none unless its revision checks one
   *  out and its launch's payload names the pull request. Its mint makes a token of that repository alone, contents
   *  read, whatever the process names; its MCP mints on the runner (mcp). */
  githubAppAccess(): Promise<GithubAppAccessAt | undefined>;
  /** The claim's GitHub token from its operator's launch hook (operator-github.ts), for a run started with
   *  `github: "operator"`: the runner's own claim's tokens, asked, held in its redactor and revoked at its release by the
   *  runner. None when command grants are disabled, the launch omits GitHub or the operator gave none. */
  githubToken(): Promise<OperatorToken | undefined>;
  /** The saved model keys of the models of the claim's subagent tiers (claim-secrets.ts subagentTierKeys asks): an agentic
   *  run granted the subagent tool gets its routed tiers' keys; a replay's or an audit's grader, its fast tier's key alone
   *  (none when its revision names agree_on or routes no fast tier: its grader is then the run's own model, on the key
   *  the run already holds). None to any other run, to one that holds a model key
   *  of its own, or to a held run its model kept from running. */
  subagentTierKeys(): Promise<Record<string, string>>;
  /** The model keys the host's models of `tiers` need (claim-secrets.ts tierModelKeys), the plan's reader with them: of
   *  the tiers the claim's learned workflows name, as the runner chose them (learnedFirst), alone. */
  tierModelKeys(tiers: readonly Tier[]): Promise<{ readonly keys: Record<string, string>; readonly plan?: PlanReader }>;
  /** The run's own model key, opened from the claim's run's launch (claim-secrets.ts claimModelKey): none where it holds
   *  none; throws, in words, where the launch does not open under the runner's seal key. Asked again for each message's
   *  key (ClaimModelKey.fresh). */
  runModelKey(): Promise<RunModelKey | undefined>;
  /** The run's own 1Password service account token, opened from the claim's run's launch (claim-secrets.ts
   *  openRunOnePassword) and held in the runner's redactor for the run. Withheld when command grants are disabled. Throws where
   *  the launch does not open under the runner's seal key. */
  runOnePassword(): Promise<string | undefined>;
  /** Whether the server has a gateway and holds no key for it (claim-secrets.ts serverKeyless): a boolean, never a key. */
  serverKeyless(): Promise<boolean>;
  /** The zone the claim's run's day is told in (environment.ts runZone): its trigger's, read by the runner from the
   *  claim's own launch, else the server's. A zone's name, never the trigger's row. */
  runZone(): Promise<string>;
  turnBudget(): ReturnType<import("../store/store.js").Runs["turnBudget"]>;
  /** The keys saved for the claim's own harness alone (harness-keys.ts openHarnessKeys), by name, opened by the runner:
   *  none unless that harness is a plan-billed recipe, and none unless they are bound to `digest`, the sha256 of the
   *  recipe file the process loaded itself (a file swapped since the runner read its table never takes the first's).
   *  The process lays them on its adapter's environment alone. */
  harnessKeys(digest: string): Promise<Record<string, string>>;
  /** The host's keys of the decision providers `providers` (claim-secrets.ts hostDecisionKeys): of the providers the
   *  claim's learned workflows' questions name, as the runner chose them (learnedFirst), alone. */
  decisionKeys(providers: readonly string[]): Promise<Record<string, string>>;
  /** A browser session's viewer handed over, and taken back (browser-live.ts). */
  liveViewerPut(handover: ViewerPublication): Promise<boolean>;
  liveViewerDrop(receipt: ViewerReceipt): Promise<void>;
  /** The claim's session's front handed over for the attach route (codex-run-front.ts), and taken back: its token alone,
   *  on the listener its runner made and handed the process, under the CLI its runner reads from the claim's harness
   *  (Codex's, or Claude Code's on a claude-agent run). */
  codexAttachPut(token: string): Promise<boolean>;
  codexAttachDrop(): Promise<void>;
  /** A client's turn on the claim's Codex session: the run's next message, as a console's (codex-run-front.ts attachMessage),
   *  from the person the server named at its attach (`caller`, with the server's proof: the runner checks it), whom its
   *  message check names. `ownKey` as attachMessage's. */
  codexAttachMessage(text: string, id: string, caller?: AttachCaller, again?: boolean, ownKey?: boolean, asked?: string | null): Promise<void>;
  /** The question the claim's run waits on (codex-run-front.ts attachQuestion), for a client of its held session. */
  codexAttachQuestion(): Promise<HeldQuestion | undefined>;
  /** The answers a person stopped in the claim's run (codex-run-front.ts attachStopped), for a client of its held session. */
  codexAttachStopped(signal?: AbortSignal): Promise<readonly StoppedAnswer[]>;
  /** A client's stop of its message that waits (Store.stopWaiting, on the claim's own run). */
  codexAttachStop(id: string): Promise<boolean>;
  /** A person's `!command` on the claim's Codex session held to a turn's checks before it runs (codex-run-front.ts
   *  attachCheck), as the person the server named at its attach (`caller`, with its proof: the runner checks it): the
   *  text to run and record, cut once. Nothing is written. */
  codexAttachCheck(text: string, caller?: AttachCaller): Promise<string>;
  /** The record of that `!command` goes to the model next (codex-run-front.ts attachWrote). */
  codexAttachWrote(caller?: AttachCaller): Promise<void>;
  /** A change of the claim's computer's hold, committed to the run's journal here: signalled on the runner, whose live
   *  view of the computer tells its open viewer (computer-journal.ts heardComputerHold). */
  computerHold(change: ComputerHoldChange): Promise<void>;
  /** The MCP credentials run `from` was handed, and its own model key when `keyed` (store/seal.ts sealHandedLaunch),
   *  sealed again for run `id`, a run this one starts (promotion.ts, audit.ts): none unless `from` is the claim's own run. */
  handOn(from: string, id: string, keyed: boolean): Promise<Uint8Array | undefined>;
  /** What the replays the claim's own run started on its own key took beside it (learning-work.ts keyedBesideOf), read by
   *  the runner: its learning_work row and those replays' rows and launches, none of which the run's process reads. */
  keyedBeside(): Promise<number | null>;
  /** The run's agent's live sign-in pointer for `resolution`, and its forgotten ones (sign-ins-store.ts signInReads): what
   *  its learning end holds to refuse a pointer in what the run learned. */
  signInPeek(resolution: string): Promise<unknown>;
  signInForgotten(resolution: string): Promise<unknown>;
  /** Account operations run on the runner. Filing needs just the layout, and a send's approval check only the reasons. */
  emailKind(): Promise<ServerKind | undefined>;
  emailChecks(args: Record<string, unknown>, previous: readonly string[]): Promise<string | undefined>;
  emailCall(name: string, args: Record<string, unknown>, callId?: string, signal?: AbortSignal): Promise<ToolExecutionResult>;
  /** One email_send call of the claim's own run put to the server's email hook (learning-judge.ts emailSendOf), by the
   *  runner, which names the run and its agent itself: its event id `<run id>:<call_id>`. The run's process holds no
   *  secret to sign it with. Unjudged for a run whose revision grants no email_send. */
  emailSend(send: HeldEmailSend): Promise<HostVerdict>;
  /** Where the server sends its runs' mail (learning-judge.ts emailModeOf), by its row as the runner reads it: the run's
   *  process reads no server row itself. */
  emailMode(): Promise<EmailMode>;
  /** The bounded, scrubbed result of one calendar window. */
  calendarEvents(args: Record<string, unknown>, callId?: string, signal?: AbortSignal): Promise<ToolExecutionResult>;
  /** One call of the wake tool, for the claim's own run (wake-rows.ts). */
  wakeCall(args: Record<string, unknown>, callId?: string): Promise<ToolExecutionResult>;
  /** One call of the team tool, for the claim's own run (team-rows.ts). */
  teamCall(args: Record<string, unknown>, callId?: string): Promise<ToolExecutionResult>;
  /** Where the person who shares it with the claim's own run is now, in words, or once they have moved (live-place.ts waitLive). */
  personLocation(ask?: LiveAsk, signal?: AbortSignal): Promise<string>;
  /** Whether the claim's own run may take a second computer (offload-names.ts). */
  offloadOffered(): Promise<boolean>;
  keepOffered(): Promise<boolean>;
  keepNote(): Promise<KeepNote | undefined>;
  keepNoted(note: KeepNote): Promise<void>;
  /** One command on the claim's own run's second computer (workspace/offload-run.ts); `say`: told what it waits for. */
  offloadCall(args: Record<string, unknown>, callId?: string, signal?: AbortSignal, say?: (words: string) => void): Promise<ToolExecutionResult>;
  /** Whether the claim's own run has a wake standing (wake-rows.ts wakeStands). */
  wakeStands(): Promise<boolean>;
  /** The harness `name`'s install for the claim (harness-install.ts installForClaim), run by the runner. */
  install(name: string, signal?: AbortSignal): Promise<void>;
  /** The runner's look at the image's install of the claim's own harness, taken for this claim (harness-look.ts
   *  runnerHarnessLook): checked against its seal by the runner, which the process holds it to by stat alone. */
  harnessLook(): Promise<HarnessLook>;
  /** The seed of Codex's state databases its runner holds in memory (adapters.ts heldCodexStateSeed), for a claim of
   *  Codex alone: the bytes the process writes into its own session's CODEX_HOME. None for another harness's claim. */
  codexStateSeed(): Promise<HeldStateSeed | undefined>;
  /** The claim's computer (workspace/computer-for-claim.ts), made and held by the runner. */
  computer(ask: HeldComputerAsk): Promise<unknown>;
  /** The writer for one binding of the claim's browser take. Its receipts stay in the parent. */
  browserHold(): Promise<BrowserHoldWriter>;
  /** The bound writer for this browser binding's ended waits. */
  browserWait(): Promise<BrowserWaitWriter>;
  /** A Mode 2 claim: the run's folder on its Archil disk, as the runner opens it; its mount credential's revoke. `pieces`:
   *  the runner's pieced write on that Workspace (big-writes.ts), what a write bigger than a piece goes through.
   *  Only a runner with regional accounts supplies the disk's region. */
  archil(): Promise<{ readonly region?: string; readonly workspace: Workspace; readonly pieces?: Pieces; revoke(): Promise<void>; inherit(): Promise<void>; release(): Promise<void> } | undefined>;
  /** The claim's end-of-run step (learning-end.ts learningEndOfRun), run by the runner over its own reads of the claim:
   *  what the run's learning must never keep is every secret the runner holds, which no run's process is given. Its
   *  turns are asked through `input.ask`, the run's own session; `input.keptOf` is read once, for the round the runner
   *  reads. */
  endOfRun(input: HeldEndOfRunInput): Promise<Awaited<ReturnType<EndOfRunTurn>>>;
  /** The claim's learned first choice (learned-first.ts learnedFirst), run by the runner over the workflows it reads at the
   *  claim's seed: `laid` says only whether the process's seed lay laid any (false: none is laid). Its audits, promotion
   *  and replay reads are the runner's. */
  learnedFirst(ask: { readonly laid: boolean }): Promise<LearnedFirst>;
  /** The files the run's message of row `commandId` names (message-files.ts), and a piece of its file `index`: read by
   *  the runner off that row, so the process reaches no other upload. */
  messageFiles(commandId: number): Promise<Answered<readonly UploadedFile[]>>;
  messageFile(commandId: number, index: number, offset: number): Promise<Answered<Uint8Array>>;
  /** The runner's live address (live-reach.ts runnerLiveOf) with what checks a request for this run's viewers alone
   *  (liveForRun): the claim's own HMAC proof key, or the server's public keys (each SPKI PEM) where the runner has
   *  them, and then no HMAC key. None on a runner on its server's machine. */
  liveAt(): Promise<({ readonly host: string; readonly bind: string } & ({ readonly key: Uint8Array } | { readonly publicKeys: readonly string[] })) | undefined>;
}

/** One email_send call as a run's process hands it to its runner: the call's id, and what the model asked to send. */
export type HeldEmailSend = { readonly call_id: string; readonly to: readonly string[]; readonly cc: readonly string[]; readonly subject: string; readonly text: string; readonly in_reply_to: string | null };

/** What a run's process hands its runner for the end-of-run step: EndOfRunTurn's input, its keptOf asked over the
 *  channel (so answered later), and `openHolds`, what the paid steps of the process's own ledger hold open now
 *  (setProcessHolds), asked over the channel too: a browser session's reserve is held there alone, never on the runner's
 *  ledger, and its learning room under the turn's guard counts it (learning-end.ts guardRoomOf). */
export type HeldEndOfRunInput = Omit<Parameters<EndOfRunTurn>[0], "keptOf"> & { readonly keptOf?: (round: number) => Promise<EndOfRunKept | undefined>; readonly openHolds?: () => Promise<ProcessHolds | null> };

/** What a run's process's ledger holds open (setProcessHolds): `heldUsd`, all of it as its cap reads it, its computers'
 *  stretches with the rest (learning-end.ts processRoomReads). Handed over the run's channel at its end step, never stored. */
export type ProcessHolds = { readonly heldUsd: number };

let current: Held | undefined;
let processHolds: (() => ProcessHolds | null) | undefined;

/** Sets what the paid steps of this process's run ledger hold open (adapter-loop.ts RunLedger, as its cap reads them):
 *  the loop that builds that ledger, in a run's own process. Unset, the process's holds can't be read: its learning
 *  under the turn's guard gets no room (learning-end.ts processRoomReads). */
export function setProcessHolds(read: () => ProcessHolds | null): void {
  processHolds = read;
}

/** Sets this process's runner seam: run-child.ts, once, before the run's loop starts. */
export function setHeld(held: Held): void {
  current = held;
}

/** This process's runner seam: set in a run's own process, never in a runner or a server. */
export function held(): Held | undefined {
  return current;
}

/** This process's runner seam, where a caller with no seal key needs one: a runner or a server that reaches here with
 *  no key is a bug, said in words, never a quiet answer of nothing. */
export function heldOrThrow(what: string): Held {
  if (!current) throw new Error(`${what} needs the server's seal key, and this process has neither it nor a runner to ask`);
  return current;
}

/** signInReads (sign-ins-store.ts) in a run's own process: the claim's agent's, read by its runner. */
export function heldSignInReads(): { peek(agentId: string, resolution: string): Promise<never>; forgotten(agentId: string, resolution: string): Promise<never> } {
  const at = heldOrThrow("a run's sign-in reads");
  return {
    peek: (_agentId, resolution) => at.signInPeek(resolution) as Promise<never>,
    forgotten: (_agentId, resolution) => at.signInForgotten(resolution) as Promise<never>,
  };
}

/** A learning run's end-of-run step in a run's own process (learning-end.ts learningEndOfRun): its runner's
 *  (Held.endOfRun), whatever deps the process would have built it with. */
export function heldEndOfRun(): EndOfRunTurn {
  return async ({ keptOf, ...input }) => heldOrThrow("a run's end-of-run step").endOfRun({ ...input, ...(keptOf ? { keptOf: async (round: number) => keptOf(round) } : {}), openHolds: async () => (processHolds ? processHolds() : null) });
}

/** A runner's install of a harness, as a run's process asks it (AdapterSpecDeps.installForClaim): the harness's name
 *  alone crosses; the runner reads its entry, folder and pins itself. */
export const heldInstall = async (entry: HarnessInstallEntry, _dir: string, _pins: () => Promise<HarnessPins>, given: { signal?: AbortSignal } = {}): Promise<void> =>
  heldOrThrow("a harness's install").install(entry.id, given.signal);

export function keepNotesFor(env: NodeJS.ProcessEnv | undefined, store: Pick<import("../store/store.js").Store, "settings">,
  run: string, cut: (words: string) => string, log: (line: string) => void): Pick<Held, "keepNote" | "keepNoted"> {
  return {
    async keepNote() {
      if (env?.[KEEP_ENV] !== "1") return;
      try {
        const note = await (await import("../workspace/keep-computer.js")).keepNote(store.settings, run);
        return note && { ...note, words: cut(note.words) };
      } catch { log("Could not read the kept computer."); }
    },
    async keepNoted(note) {
      if (env?.[KEEP_ENV] !== "1") return;
      try { await (await import("../workspace/keep-computer.js")).keepNoted(store.settings, run, note); } catch { log("Could not record the kept computer notice."); }
    },
  };
}
